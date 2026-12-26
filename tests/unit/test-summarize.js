// SPDX-License-Identifier: MIT
// tests/leak/summarize.js on small made-up inputs. Each test writes the input files to a
// new folder and runs summarize.js in a new process.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {test, run, assertEqual, assertTrue} from '../lib/assert.js';
import {removeTree} from '../lib/files.js';

const SUMMARIZE = GLib.filename_from_uri(
    GLib.Uri.resolve_relative(import.meta.url, '../leak/summarize.js', GLib.UriFlags.NONE))[0];

// files: {path in the folder: text}. In args, '@' is the folder. Returns the exit status
// and the output.
function summarize(files, args) {
    const dir = GLib.dir_make_tmp('air-raid-summarize-XXXXXX');
    try {
        for (const [name, text] of Object.entries(files)) {
            const path = GLib.build_filenamev([dir, name]);
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
            GLib.file_set_contents(path, text);
        }
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
        });
        const process = launcher.spawnv(['gjs', '-m', SUMMARIZE, ...args.map(arg => arg.replace('@', dir))]);
        const [, output] = process.communicate_utf8(null, null);
        return {status: process.get_exit_status(), output, lines: output.split('\n')};
    } finally {
        removeTree(dir);
    }
}

// "PASS" or "FAIL": the verdict of the one verdict line whose text starts with text.
function verdictOf({output, lines}, text) {
    const found = lines.filter(line => /^(PASS|FAIL): /.test(line) && line.slice(6).startsWith(text));
    assertEqual(found.length, 1, `verdict lines for "${text}" in:\n${output}`);
    return found[0].slice(0, 4);
}

test('a run that the time limit of run-many.sh stopped (exit 124) fails the exit check', () => {
    const result = summarize({'leak.txt': [
        '# 2026-10-24T00:00:00+00:00 gjs 1.88.1, display 1920x1080@1, 3 runs',
        '1 72000 0.17 0.02 0',
        '2 35000 0.02 0.00 124',
        '3 72100 0.17 0.02 0',
        '# runs that did not exit 0: 1',
    ].join('\n')}, ['@/leak.txt']);
    assertTrue(result.lines.includes('runs: 3; exit 0: 2; other exits: run 2 exit 124'), result.output);
    assertEqual(verdictOf(result, 'every run exits 0'), 'FAIL');
    assertEqual(result.status, 1, 'exit status');
});

// The columns of tests/gnome/soak-sampler.sh.
const SAMPLE_COLUMNS = ['epoch', 'elapsed_s', 'shell_pid', 'shell_pss_kb', 'shell_pss_anon_kb', 'shell_pss_shmem_kb',
    'shell_rss_kb', 'shell_cpu_s', 'group_pss_kb', 'group_mem_bytes', 'group_cpu_us', 'journal_lines',
    'shell_journal_lines', 'metadata_write_bytes', 'shell_swap_pss_kb'];
// A GC probe: three proven GC passes, then malloc_trim(0). The four samples are before the
// probe, after the first GC pass, after the third, and 5 s after the trim.
const GC_COLUMNS = ['epoch', 'elapsed_s', 'shell_pid', 'collected', 'gc_passes', 'trim', 'trim_detail',
    ...['before', 'gc1', 'gc3', 'trim'].flatMap(when => ['pss', 'anon', 'shmem', 'rss', 'swap'].map(kind => `${kind}_${when}_kb`)),
    'end_epoch'];
const RUN_COLUMNS = ['start_epoch', 'unit', 'invocation', 'result', 'status', 'seconds', 'peak_bytes',
    'swap_peak_bytes', 'cpu_ns'];
const tsv = (columns, rows) => `# ${columns.join('\t')}\n${rows.map(row => `${row.join('\t')}\n`).join('')}`;
// One step of the free heap memory of gnome-shell: one 1920x1080 RGBA picture buffer.
const UNIT = 8100;

// A soak folder with a control and an updater role over 4 hours: a sample every 60 s, a GC
// probe every 30 minutes (7 probes: 3 in the first half, 4 in the second), and an updater
// run every 30 s, all with flat memory. Options of the soak: hours (the duration), and
// probeTimes (the start times of the probes in seconds, instead of one every 30 minutes),
// with probeInterval (the interval in soak-info.txt; none: the file is missing). Options of
// each role:
// shellCpu and groupCpu: the CPU use of gnome-shell and of all processes of its service
// (the Shell and its children), as a share of one core.
// raw: KB added to the raw samples and to the pre-trim samples of the probes, a function of
// the time in seconds.
// live: the post-trim anonymous PSS of each probe above its base, in units (an array of 7).
// swap: the SwapPss of gnome-shell at each probe, in units (an array of 7).
// probes: fields that replace the values of a good probe, by probe index.
// journalLines: the number of lines of shell-journal.txt ('': the read failed).
// peakGrowth: the growth of MemoryPeak from the first to the last run, as a share.
function soakFiles({control = {}, updater = {}, peakGrowth = 0.005, hours = 4, probeTimes = null, probeInterval = null} = {}) {
    const start = 1793000000, seconds = hours * 3600, first = 15, last = seconds - 15, peak = 36 * 1048576;
    const files = {};
    const roles = {
        control: {shellCpu: 0.02, groupCpu: 0.025, ...control},
        updater: {shellCpu: 0.023, groupCpu: 0.029, ...updater},
    };
    for (const [role, options] of Object.entries(roles)) {
        const {raw = () => 0, live = [], swap = [], probes: replaced = {}, journalLines = 0} = options;
        const samples = [], probes = [], runs = [];
        for (let t = 0; t <= seconds; t += 60) {
            samples.push([start + t, t, 4242, 200000 + raw(t), 100000 + raw(t), 5000, 300000,
                (options.shellCpu * t).toFixed(2), 250000 + raw(t), 400000000, Math.round(options.groupCpu * t * 1e6),
                0, journalLines, '', 0]);
        }
        const times = probeTimes ?? Array.from({length: seconds / 1800 - 1}, (_, i) => 1800 * (i + 1));
        for (const [i, t] of times.entries()) {
            const probe = {collected: 'true,true,true', gc_passes: 3, trim: 'ok', trim_detail: 'malloc_trim returned 1',
                ...replaced[i]};
            const anon = 80000 + (live[i] ?? 0) * UNIT;
            probes.push([start + t, t, 4242, probe.collected, probe.gc_passes, probe.trim, probe.trim_detail,
                200000 + raw(t), 100000 + raw(t), 5000, 300000, 0,
                190000 + raw(t), 95000 + raw(t), 5000, 290000, 0,
                189000 + raw(t), 94000 + raw(t), 5000, 289000, 0,
                anon + 90000, anon, 5000, anon + 180000, (swap[i] ?? 0) * UNIT, start + t + 20]);
        }
        for (let t = first; role === 'updater' && t <= last; t += 30) {
            runs.push([start + t, 'gnome-air-raid-map.service', `run-${t}`, 'success', 0, '0.400',
                Math.round(peak * (1 + peakGrowth * (t - first) / (last - first))), 0, 200000000]);
        }
        files[`${role}/samples.tsv`] = tsv(SAMPLE_COLUMNS, samples);
        files[`${role}/gc.tsv`] = tsv(GC_COLUMNS, probes);
        files[`${role}/runs.tsv`] = tsv(RUN_COLUMNS, runs);
        files[`${role}/journal.txt`] = '';
        if (probeInterval !== null)
            files[`${role}/soak-info.txt`] = `role ${role}, ${seconds} s, GC probe every ${probeInterval} s, start 2026-10-25T00:00:00+00:00\n`;
    }
    return files;
}

const soak = (options, args = []) => summarize(soakFiles(options), ['--soak', ...args, '@']);

test('a soak with flat memory and little CPU use passes every check', () => {
    const result = soak();
    assertEqual(result.lines.filter(line => line.startsWith('FAIL')).length, 0, `FAIL lines in:\n${result.output}`);
    assertEqual(verdictOf(result, 'updater: gnome-shell: the updater adds less than 1 % of one core'), 'PASS');
    assertEqual(result.status, 0, 'exit status');
});

test('the gnome-shell CPU check judges the shell service with its children', () => {
    // gnome-shell alone adds 0.5 % of one core; with its children (the glycin image
    // loaders of the picture updates), the service adds 1.5 %.
    const result = soak({updater: {shellCpu: 0.025, groupCpu: 0.04}});
    assertTrue(result.lines.includes('  CPU: 0.500 % of one core (with the children of the shell: 1.500 %)'),
        `both CPU numbers in:\n${result.output}`);
    assertEqual(verdictOf(result, 'updater: gnome-shell: the updater adds less than 1 % of one core'), 'FAIL');
    assertEqual(result.status, 1, 'exit status');
});

// Check 5 judges the live memory of gnome-shell: the post-trim anonymous PSS of the probes.
// The largest value in the second half minus the largest value in the first half, minus the
// same rise of the control, must be at most 2 units.
const LIVE = 'updater: gnome-shell live memory';

test('a plateau of the live memory passes check 5', () => {
    // The level rises by 3 units in the first half, then moves in steps of one unit.
    const result = soak({updater: {live: [0, 2, 3, 2, 3, 3, 2]}});
    assertEqual(verdictOf(result, LIVE), 'PASS');
    assertTrue(result.output.includes('added rise 0 KB'), `the added rise in:\n${result.output}`);
    assertEqual(result.status, 0, 'exit status');
});

test('a steady climb of the live memory fails check 5', () => {
    // One unit per probe: the largest values are 2 units (first half) and 6 units (second half).
    const result = soak({updater: {live: [0, 1, 2, 3, 4, 5, 6]}});
    assertEqual(verdictOf(result, LIVE), 'FAIL');
    assertTrue(result.output.includes(`added rise ${4 * UNIT} KB`), `the added rise in:\n${result.output}`);
    assertEqual(result.status, 1, 'exit status');
});

test('check 5 subtracts the rise of the control from the rise of the updater', () => {
    // The updater rises by 3 units, the control by 2 units: the updater adds 1 unit.
    const result = soak({updater: {live: [0, 0, 0, 3, 3, 3, 3]}, control: {live: [0, 0, 0, 2, 2, 2, 2]}});
    assertEqual(verdictOf(result, LIVE), 'PASS');
    assertTrue(result.output.includes(`added rise ${UNIT} KB`), `the added rise in:\n${result.output}`);
    assertEqual(result.status, 0, 'exit status');
});

test('a failed trim fails the data check, and its sample does not count', () => {
    // Probe 4 has no trim; its sample is 10 units high. The other probes are flat.
    const result = soak({updater: {
        live: [0, 0, 0, 0, 10, 0, 0],
        probes: {4: {trim: 'fail', trim_detail: 'gdb is not installed on the host'}},
    }});
    assertEqual(verdictOf(result, 'data: updater: every GC probe has 3 proven GC passes, a good malloc_trim and no updater overlap'), 'FAIL');
    assertTrue(result.lines.some(line => line.includes('2h30m') && line.includes('gdb is not installed on the host')),
        `the reason of the failed probe in:\n${result.output}`);
    assertEqual(verdictOf(result, 'data: control: every GC probe has 3 proven GC passes, a good malloc_trim and no updater overlap'), 'PASS');
    assertEqual(verdictOf(result, LIVE), 'PASS');
    assertEqual(result.status, 1, 'exit status');
});

test('a probe that an updater run overlapped in 3 tries fails the data check, and its sample does not count', () => {
    // The sampler writes "updater overlap" for such a probe. Its sample is 10 units high.
    const result = soak({updater: {
        live: [0, 0, 0, 0, 10, 0, 0],
        probes: {4: {collected: 'updater overlap'}},
    }});
    assertEqual(verdictOf(result, 'data: updater: every GC probe has 3 proven GC passes, a good malloc_trim and no updater overlap'), 'FAIL');
    assertTrue(result.lines.some(line => line.includes('2h30m') && line.includes('an updater run overlapped each of 3 tries')),
        `the reason of the failed probe in:\n${result.output}`);
    assertEqual(verdictOf(result, 'data: control: every GC probe has 3 proven GC passes, a good malloc_trim and no updater overlap'), 'PASS');
    assertEqual(verdictOf(result, LIVE), 'PASS');
    assertEqual(result.status, 1, 'exit status');
});

test('a probe with fewer than 3 proven GC passes fails the data check', () => {
    const result = soak({updater: {probes: {1: {collected: 'true,false,true', gc_passes: 2}}}});
    assertEqual(verdictOf(result, 'data: updater: every GC probe has 3 proven GC passes, a good malloc_trim and no updater overlap'), 'FAIL');
    assertTrue(result.lines.some(line => line.includes('1h00m') && line.includes('2 of 3 GC passes proven')),
        `the reason of the failed probe in:\n${result.output}`);
    assertEqual(result.status, 1, 'exit status');
});

test('the raw and the one-GC trends are printed, but not judged', () => {
    // The raw samples and the pre-trim samples climb by 20 units in 4 hours; the live memory is flat.
    const result = soak({updater: {raw: t => Math.round(20 * UNIT * t / (4 * 3600))}});
    assertEqual(result.lines.filter(line => line.startsWith('FAIL')).length, 0, `FAIL lines in:\n${result.output}`);
    assertTrue(result.lines.some(line => /^ {2}raw anonymous PSS: trend 40500\.0 KB\/h, .*\(not judged\)$/.test(line)),
        `the raw trend in:\n${result.output}`);
    assertTrue(result.lines.some(line => /^ {2}one-GC anonymous PSS: trend 40500\.0 KB\/h, .*\(not judged\)$/.test(line)),
        `the one-GC trend in:\n${result.output}`);
    assertTrue(result.lines.some(line => line.includes('not judged') && line.includes('allocator retention') &&
        line.includes('docs/decisions/2026-10-25-shell-memory.md')), `the reason line in:\n${result.output}`);
    assertEqual(result.status, 0, 'exit status');
});

// Check 5 needs probes all over the soak: raw memory growth is not judged, so a soak with
// probes only at the start would pass the live memory check with no data for the rest.
const COVER = 'data: updater: the GC probes cover the soak';
const hourly = (from, to) => Array.from({length: to - from + 1}, (_, i) => (from + i) * 3600);

test('probes only at hours 3 and 13 of a 24-hour soak fail the coverage check', () => {
    const result = soak({hours: 24, probeTimes: [3 * 3600, 13 * 3600]}, ['--expect', '86400']);
    assertEqual(verdictOf(result, COVER), 'FAIL');
    assertTrue(result.lines.some(line => line.includes('no probe between the start and the probe at 3h00m')),
        `the reason in:\n${result.output}`);
    assertEqual(result.status, 1, 'exit status');
});

test('probes that stop before the end fail the coverage check, with the reason', () => {
    const result = soak({hours: 24, probeTimes: hourly(1, 12)}, ['--expect', '86400']);
    assertEqual(verdictOf(result, COVER), 'FAIL');
    assertTrue(result.lines.some(line => line.includes('no probe between the probe at 12h00m and the end')),
        `the reason in:\n${result.output}`);
});

test('23 probes on time pass the coverage check', () => {
    const result = soak({hours: 24, probeTimes: hourly(1, 23)}, ['--expect', '86400']);
    assertEqual(verdictOf(result, COVER), 'PASS');
    assertEqual(result.lines.filter(line => line.startsWith('FAIL')).length, 0, `FAIL lines in:\n${result.output}`);
    assertEqual(result.status, 0, 'exit status');
});

test('a retried probe that is late (about 12 minutes, within 3 tries of 240 s) passes the coverage check', () => {
    // The probe at hour 10 lost two tries: its third try starts 700 s after its time.
    const times = hourly(1, 23).map(t => (t === 10 * 3600 ? t + 700 : t));
    const result = soak({hours: 24, probeTimes: times}, ['--expect', '86400']);
    assertEqual(verdictOf(result, COVER), 'PASS');
    assertEqual(result.status, 0, 'exit status');
});

test('the probe interval comes from soak-info.txt, and is 3600 s without it', () => {
    // The default probes of a 4-hour soak are 30 minutes apart.
    const short = soak({probeInterval: 600});
    assertEqual(verdictOf(short, COVER), 'FAIL');
    assertTrue(short.lines.some(line => line.includes('with the interval of 600 s')), `the interval in:\n${short.output}`);
    assertEqual(verdictOf(soak(), COVER), 'PASS');
});

// The role "extension" against the control, over 4 hours. The first half ends at 7185 s.
const HELPER_COLUMNS = ['epoch', 'elapsed_s', 'helper_pid', 'helper_pss_kb', 'helper_cpu_s', 'helper_pss_anon_kb',
    'helper_pss_shmem_kb', 'poll_age_s', 'feed_error', 'runtime_kb', 'helper_swap_pss_kb'];
const START = 1793000000;
const journalLine = (t, message, source = 'gnome-shell[4242]') =>
    `${GLib.DateTime.new_from_unix_utc(START + t).format('%FT%T')}.000000+0000 host ${source}: ${message}\n`;
const SHELL_LINE = journalLine(-9, 'Running GNOME Shell');

// extension, control: options of the roles of soakFiles. helper(t): the fields of the row of
// helper.tsv at that time that are not as in a good soak, an array for more than one row, or null for no row. covered: the
// last column of gc.tsv, for each probe. journal, controlJournal: more lines of
// shell-journal.txt. replace: other files, or null for no file. edit(text):
// changes the text of each file.
function extensionSoak({extension = {}, control = {}, helper = () => ({}), covered = () => 'true', journal = '',
    controlJournal = '', source = 'NEPTUN', replace = {}, edit = null} = {}, args = []) {
    const text = SHELL_LINE + journal;
    const all = soakFiles({control, updater: {journalLines: text.split('\n').length - 1, ...extension}});
    const files = Object.fromEntries(Object.entries(all).map(([name, value]) => [name.replace('updater/', 'extension/'), value]));
    const rows = [];
    for (let t = 0; t <= 4 * 3600; t += 60) {
        for (const row of [helper(t)].flat().filter(r => r)) rows.push([START + t, t, row.pid ?? 777, row.pss ?? 60000, row.cpu ?? (0.005 * t).toFixed(2),
            row.anon ?? 30000, row.shmem ?? 5000, row.age ?? 10, row.error ?? 0, row.runtime ?? 6100, row.swap ?? 0]);
    }
    const [header, ...probes] = files['extension/gc.tsv'].trimEnd().split('\n');
    files['extension/gc.tsv'] = [`${header}\tcovered`, ...probes.map((line, i) => `${line}\t${covered(i)}`), ''].join('\n');
    Object.assign(files, {
        'extension/runs.tsv': tsv(RUN_COLUMNS, []),
        'extension/helper.tsv': tsv(HELPER_COLUMNS, rows),
        'extension/shell-journal.txt': text,
        'control/shell-journal.txt': SHELL_LINE + controlJournal,
        'extension/soak-info.txt': `role extension, 14400 s, GC probe every 1800 s, start x\ndata source: ${source}\n`,
    }, replace);
    if (edit) for (const name of Object.keys(files)) files[name] = edit(files[name]);
    for (const name of Object.keys(files)) if (files[name] === null) delete files[name];
    return summarize(files, ['--soak', ...args, '@']);
}
const reviews = result => result.lines.filter(line => line.startsWith('REVIEW: '));
const failures = result => result.lines.filter(line => line.startsWith('FAIL: '));

const HELPER_MEMORY = 'extension: the largest anonymous + shmem + swap PSS of the helper';
const RUNTIME = 'extension: the largest size of the runtime folder';
const POLLED = 'extension: the helper polled at most 90 s before each sample';
const COVERED = 'extension: every wallpaper actor shows a map at each GC probe';
const NO_HELPER = {pid: 0, pss: '', cpu: '', anon: '', shmem: '', swap: ''};
const HELPER_DATA = 'data: extension: helper.tsv';
const JOURNAL_DATA = 'data: extension: shell-journal.txt';
const EXTENSION_CPU = 'extension: gnome-shell: the extension adds less than 1 % of one core';

test('extension: a good soak passes every check and needs no review', () => {
    const result = extensionSoak({}, ['--expect', '14400']);
    assertEqual(failures(result).length + reviews(result).length, 0, `FAIL and REVIEW lines in:\n${result.output}`);
    for (const text of [HELPER_MEMORY, RUNTIME, POLLED, COVERED, HELPER_DATA, JOURNAL_DATA, EXTENSION_CPU, 'extension: gnome-shell live memory'])
        assertEqual(verdictOf(result, text), 'PASS');
    assertEqual(result.status, 0, 'exit status');
});

test('extension: the largest anonymous + shmem PSS of the helper can rise 8,100 KB, not 8,101 KB', () => {
    // One high sample in each half: the first at 1 h, the second at 3 h.
    const peaks = second => t => ({anon: {3600: 31000, 10800: 31000 + second}[t]});
    const good = extensionSoak({helper: peaks(8100)});
    assertEqual(verdictOf(good, HELPER_MEMORY), 'PASS');
    assertEqual(good.status, 0, 'exit status');
    const bad = extensionSoak({helper: peaks(8101)});
    assertEqual(verdictOf(bad, HELPER_MEMORY), 'FAIL');
    assertTrue(bad.output.includes('8101 KB'), `the rise in:\n${bad.output}`);
    assertEqual(bad.status, 1, 'exit status');
    // 5,000 KB more in each part.
    const both = extensionSoak({helper: t => (t === 10800 ? {anon: 35000, shmem: 10000} : {})});
    assertEqual(verdictOf(both, HELPER_MEMORY), 'FAIL');
    assertTrue(both.output.includes('anonymous + shmem + swap 45000, anonymous 35000, shmem 10000, swap 0, whole PSS 60000'), both.output);
    // The whole PSS rises when another container stops.
    const shared = extensionSoak({helper: t => ({pss: t < 7200 ? 60000 : 80000})});
    assertEqual(verdictOf(shared, HELPER_MEMORY), 'PASS');
});

test('extension: the runtime folder can grow 8,100 KB, not 8,101 KB', () => {
    const grow = second => ({helper: t => ({runtime: {3600: 7000, 10800: 7000 + second}[t]})});
    assertEqual(verdictOf(extensionSoak(grow(8100)), RUNTIME), 'PASS');
    const bad = extensionSoak(grow(8101));
    assertEqual(verdictOf(bad, RUNTIME), 'FAIL');
    assertEqual(bad.status, 1, 'exit status');
});

test('extension: a helper that lives but does not poll any more fails', () => {
    // It stops after 2 h. Its PID, its memory, and the feeds stay the same.
    const frozen = extensionSoak({helper: t => ({age: 10 + Math.max(0, t - 7200)})});
    assertEqual(verdictOf(frozen, POLLED), 'FAIL');
    assertEqual(verdictOf(frozen, HELPER_DATA), 'PASS');
    assertEqual(frozen.status, 1, 'exit status');
    const once = age => verdictOf(extensionSoak({helper: t => (t === 7200 ? {age} : {})}), POLLED);
    assertEqual(once(90), 'PASS');
    assertEqual(once(91), 'FAIL');
    assertEqual(once(''), 'FAIL', 'an age that is missing');
});

test('extension: a probe without a poll before it fails the data check', () => {
    const result = extensionSoak({extension: {probes: {4: {collected: 'no poll'}}}});
    assertEqual(verdictOf(result, 'data: extension: every GC probe has 3 proven GC passes'), 'FAIL');
    assertTrue(result.lines.some(line => line.includes('2h30m') && line.includes('did not poll')), result.output);
});

test('extension: a GC probe that finds a wallpaper actor without a map fails', () => {
    for (const value of ['false', 'error', '']) {
        const result = extensionSoak({covered: i => (i === 4 ? value : 'true')});
        assertEqual(verdictOf(result, COVERED), 'FAIL', `covered: "${value}"`);
        assertEqual(result.status, 1, 'exit status');
    }
});

test('extension: samples with an error in a feed give one REVIEW line', () => {
    const result = extensionSoak({helper: t => ({error: t >= 3600 && t < 7200 ? 1 : 0})});
    assertEqual(reviews(result).length, 1, `REVIEW lines in:\n${result.output}`);
    assertTrue(/a feed has an error in 60 samples \(first at 1h00m, last at 1h59m\)/.test(reviews(result)[0]), reviews(result)[0]);
    assertEqual(result.status, 0, 'exit status');
});

test('extension: the memory of helpers that run at the same time counts together', () => {
    // From 3 h, three helpers. Each one has 35,000 KB, as the one before.
    const several = [777, 778, 779].map(pid => ({pid}));
    const result = extensionSoak({helper: t => (t >= 10800 ? several : {})});
    assertEqual(verdictOf(result, HELPER_MEMORY), 'FAIL');
    assertTrue(result.output.includes('(70000 KB)'), `the rise in:\n${result.output}`);
    assertTrue(reviews(result).some(line => line.includes('more than one helper in 61 samples (first at 3h00m, last at 4h00m)')),
        `REVIEW lines in:\n${result.output}`);
});

test('extension: a restart of the helper gives a REVIEW line', () => {
    const result = extensionSoak({helper: t => ({pid: t < 7200 ? 777 : 888})});
    assertEqual(reviews(result).length, 1, `REVIEW lines in:\n${result.output}`);
    assertTrue(/extension: the helper restarted: PID 777 -> 888 at 2h00m/.test(reviews(result)[0]), reviews(result)[0]);
    assertEqual(result.status, 0, 'exit status');
});

test('extension: a sample without a helper gives a REVIEW line', () => {
    const result = extensionSoak({helper: t => (t === 7200 ? {...NO_HELPER, error: ''} : {})});
    assertEqual(reviews(result).length, 1, `REVIEW lines in:\n${result.output}`);
    assertTrue(/extension: no helper in 1 sample.*2h00m/.test(reviews(result)[0]), reviews(result)[0]);
    assertEqual(verdictOf(result, HELPER_DATA), 'PASS');
});

test('extension: missing or damaged helper data fails', () => {
    const cases = {
        'no file': {replace: {'extension/helper.tsv': null}},
        'no rows': {helper: () => null},
        'a gap of 3 minutes': {helper: t => (t === 6000 || t === 6060 ? null : {})},
        'no rows at the start': {helper: t => (t < 180 ? null : {})},
        'no rows at the end': {helper: t => (t > 14400 - 180 ? null : {})},
        'no helper for 3 minutes': {helper: t => (t === 6000 || t === 6060 ? NO_HELPER : {})},
        'a PSS that is not readable': {helper: t => (t === 6000 ? {pss: ''} : {})},
        'an anonymous PSS that is not readable': {helper: t => (t === 6000 ? {anon: ''} : {})},
        'a shmem PSS that is not readable': {helper: t => (t === 6000 ? {shmem: ''} : {})},
        'a swap that is not readable': {helper: t => (t === 6000 ? {swap: ''} : {})},
        'a feed error that is not known': {helper: t => (t === 6000 ? {error: ''} : {})},
        'a size of the runtime folder that is not readable': {helper: t => (t === 6000 ? {runtime: ''} : {})},
        'a blank PID': {helper: t => (t === 6000 ? {pid: ''} : {})},
        'a negative PID': {helper: t => (t === 6000 ? {pid: -1} : {})},
        'a PID that is not a whole number': {helper: t => (t === 6000 ? {pid: 7.5} : {})},
        'a blank PID without values': {helper: t => (t === 6000 ? {...NO_HELPER, pid: ''} : {})},
        'a PSS of 0': {helper: t => (t === 6000 ? {pss: 0} : {})},
        'no anonymous page in RAM or in swap': {helper: t => (t === 6000 ? {anon: 0} : {})},
        'a CPU time that is not readable': {helper: t => (t === 6000 ? {cpu: ''} : {})},
    };
    for (const [name, options] of Object.entries(cases)) {
        const result = extensionSoak(options);
        assertEqual(verdictOf(result, HELPER_DATA), 'FAIL', name);
        assertEqual(result.status, 1, `exit status: ${name}`);
    }
    // No sample in one half: there is nothing to compare.
    assertEqual(verdictOf(extensionSoak({helper: t => (t > 7000 ? null : {})}), HELPER_MEMORY), 'FAIL');
    const empty = extensionSoak({replace: {'extension/helper.tsv': ''}});
    assertEqual(empty.status, 2, `exit status of an empty file:\n${empty.output}`);
});

test('extension: each journal warning of the extension gives a REVIEW line', () => {
    const result = extensionSoak({journal: [
        journalLine(600, 'gnome-air-raid-map: the map helper stopped: the process ended'),
        journalLine(700, 'gnome-air-raid-map: warning: alerts: HTTP 502', 'gjs[777]'),
        journalLine(800, 'gnome-air-raid-map: warning: alerts: HTTP 502', 'gjs[777]'),
        journalLine(850, 'gnome-air-raid-map: warning: alerts: HTTP 503', 'gjs[777]'),
        // The name of the extension is only in the stack of the error.
        journalLine(900, 'JS ERROR: TypeError: x is null'),
        '                    show@file:///x/extensions/gnome-air-raid-map@p5ych0.github.io/mapLayer.js:1:1\n',
        // The helper process, without the name.
        journalLine(1000, 'Gjs-CRITICAL: bad', 'gjs[777]'),
    ].join('')});
    const lines = reviews(result);
    assertEqual(lines.length, 5, `REVIEW lines in:\n${result.output}`);
    for (const [i, text] of ['1 × gnome-air-raid-map: the map helper stopped', '2 × gnome-air-raid-map: warning: alerts: HTTP 502',
        '1 × gnome-air-raid-map: warning: alerts: HTTP 503', '1 × JS ERROR: TypeError: x is null', '1 × Gjs-CRITICAL: bad'].entries())
        assertTrue(lines[i].startsWith(`REVIEW: extension: journal message of the extension: ${text}`), lines[i]);
    assertTrue(/\(first \S+, last \S+\)/.test(lines[1]), `the times in: ${lines[1]}`);
    assertEqual(result.status, 0, 'exit status');
});

test('extension: a Shell message during the soak that the control does not have gives a REVIEW line', () => {
    const result = extensionSoak({
        journal: journalLine(600, 'texture 0x55aa failed') + journalLine(700, 'timer 12 is late') +
            journalLine(-5, 'only at the start'),
        controlJournal: journalLine(900, 'timer 345 is late'),
    });
    assertEqual(reviews(result).length, 1, `REVIEW lines in:\n${result.output}`);
    assertTrue(reviews(result)[0].includes('1 × texture 0x55aa failed'), reviews(result)[0]);
});

test('extension: a message that the control has only at its start gives a REVIEW line', () => {
    const result = extensionSoak({journal: journalLine(600, 'texture failed'), controlJournal: journalLine(-5, 'texture failed')});
    assertEqual(reviews(result).length, 1, `REVIEW lines in:\n${result.output}`);
});

test('extension: a message that is much more frequent than in the control gives a REVIEW line', () => {
    const times = (n, text) => Array.from({length: n}, (_, i) => journalLine(600 + i, `${text} ${i}`)).join('');
    const count = (n, control) => reviews(extensionSoak({journal: times(n, 'late'), controlJournal: times(control, 'late')}));
    assertEqual(count(16, 5).length, 1, '16 and 5');
    assertTrue(count(16, 5)[0].includes('more frequent than in the control (5 there): 16 × late 0'), count(16, 5)[0]);
    assertEqual(count(15, 5).length, 0, '15 and 5: not more than 3 times');
    assertEqual(count(11, 1).length, 1, '11 and 1');
    assertEqual(count(10, 1).length, 0, '10 and 1: not 10 more');
});

test('extension: a journal that is missing, empty, or not complete fails', () => {
    const cases = {
        'no file': {replace: {'extension/shell-journal.txt': null}},
        'an empty file': {replace: {'extension/shell-journal.txt': ''}, extension: {journalLines: 0}},
        'fewer lines than the sampler counted': {extension: {journalLines: 9}},
        'the last read failed': {extension: {journalLines: ''}},
    };
    for (const [name, options] of Object.entries(cases)) {
        const result = extensionSoak(options);
        assertEqual(verdictOf(result, JOURNAL_DATA), 'FAIL', name);
        assertEqual(result.status, 1, `exit status: ${name}`);
    }
});

test('extension: the CPU check judges the Shell service, which has the helper, above the control', () => {
    // The control uses 2.5 %.
    const good = extensionSoak({extension: {groupCpu: 0.0345}});
    assertEqual(verdictOf(good, EXTENSION_CPU), 'PASS');
    const bad = extensionSoak({extension: {groupCpu: 0.0355}});
    assertEqual(verdictOf(bad, EXTENSION_CPU), 'FAIL');
    assertEqual(bad.status, 1, 'exit status');
});

test('CPU values that are missing fail the CPU check, for each role', () => {
    // The first and the last value are empty, so their difference is not 0.
    const blank = text => text.replace(/^((?:[^\t#]*\t){10})[^\t]*/gm, '$1');
    const files = soakFiles();
    files['updater/samples.tsv'] = blank(files['updater/samples.tsv']);
    assertEqual(verdictOf(summarize(files, ['--soak', '@']), 'updater: gnome-shell: the updater adds'), 'FAIL');
    const samples = blank(soakFiles({updater: {journalLines: 1}})['updater/samples.tsv']);
    assertEqual(verdictOf(extensionSoak({replace: {'extension/samples.tsv': samples}}), EXTENSION_CPU), 'FAIL');
});

test('the CPU check uses the first and the last value, and they must span the soak, for each role', () => {
    // No value of the CPU time of the service from one time to another.
    const blank = (text, from, to) => text.split('\n').map(line => {
        const values = line.split('\t');
        if (values.length > 10 && !line.startsWith('#') && values[1] >= from && values[1] <= to) values[10] = '';
        return values.join('\t');
    }).join('\n');
    // The samples of the last 30 s do not count.
    for (const [from, to, expected] of [[0, 60, 'PASS'], [0, 120, 'FAIL'], [14280, 14400, 'PASS'], [14220, 14400, 'FAIL']]) {
        const files = soakFiles({updater: {journalLines: 1}});
        const samples = blank(files['updater/samples.tsv'], from, to);
        files['updater/samples.tsv'] = samples;
        const updater = summarize(files, ['--soak', '@']);
        assertEqual(verdictOf(updater, 'updater: gnome-shell: the updater adds'), expected, `updater, ${from} to ${to}`);
        const extension = extensionSoak({replace: {'extension/samples.tsv': samples}});
        assertEqual(verdictOf(extension, EXTENSION_CPU), expected, `extension, ${from} to ${to}`);
        // A control without values would make the added CPU time wrong too.
        const control = extensionSoak({replace: {'control/samples.tsv': samples}});
        assertEqual(verdictOf(control, EXTENSION_CPU), expected, `control, ${from} to ${to}`);
    }
});

test('extension: the plateau rule of check 5 applies', () => {
    const LIVE_EXTENSION = 'extension: gnome-shell live memory';
    assertEqual(verdictOf(extensionSoak({extension: {live: [0, 2, 3, 2, 3, 3, 2]}}), LIVE_EXTENSION), 'PASS');
    assertEqual(verdictOf(extensionSoak({extension: {live: [0, 0, 0, 2, 2, 2, 2]}}), LIVE_EXTENSION), 'PASS');
    const climb = extensionSoak({extension: {live: [0, 1, 2, 3, 4, 5, 6]}});
    assertEqual(verdictOf(climb, LIVE_EXTENSION), 'FAIL');
    assertEqual(climb.status, 1, 'exit status');
    // The free memory of the Shell before a garbage collection is not judged.
    assertEqual(extensionSoak({extension: {raw: t => (t > 7200 ? 200000 : 0)}}).status, 0, 'a step in the raw memory');
});

// The PSS does not count a page in swap.
test('a leak whose pages are all in swap fails, for gnome-shell and for the helper', () => {
    const swap = [0, 1, 2, 3, 4, 5, 6];
    const updater = soak({updater: {swap}});
    assertEqual(verdictOf(updater, LIVE), 'FAIL');
    assertTrue(updater.output.includes(`${80000 + 6 * UNIT} KB (swap ${6 * UNIT}, at 3h30m)`), updater.output);
    assertEqual(verdictOf(extensionSoak({extension: {swap}}), 'extension: gnome-shell live memory'), 'FAIL');
    const helper = extensionSoak({helper: t => ({swap: Math.round(20000 * t / 14400)})});
    assertEqual(verdictOf(helper, HELPER_MEMORY), 'FAIL');
});

test('pages that move between swap and RAM without a rise pass', () => {
    // 6 units are in swap in the first half. The anonymous part alone rises by 6 units.
    const moved = {live: [-6, -6, -6, 0, 0, 0, 0], swap: [6, 6, 6, 0, 0, 0, 0]};
    assertEqual(verdictOf(soak({updater: moved}), LIVE), 'PASS');
    // The control: the anonymous part alone falls, which would look like a rise of the updater.
    assertEqual(verdictOf(soak({control: {live: [0, 0, 0, -6, -6, -6, -6], swap: [0, 0, 0, 6, 6, 6, 6]}}), LIVE), 'PASS');
    const helper = extensionSoak({helper: t => (t < 7200 ? {anon: 10000, swap: 20000} : {anon: 30000, swap: 0})});
    assertEqual(verdictOf(helper, HELPER_MEMORY), 'PASS');
    // All pages of the helper are in swap.
    assertEqual(extensionSoak({helper: t => (t === 6000 ? {anon: 0, swap: 30000} : {})}).status, 0);
});

// Changes the swap columns of a table, but not those of runs.tsv: change(values, index).
const editSwap = change => text => {
    if (!text?.startsWith('# epoch')) return text;
    const indexes = text.split('\n')[0].slice(2).split('\t').flatMap((name, i) => (name.includes('swap_') ? [i] : [])).reverse();
    return text.split('\n').map(line => {
        const values = line.split('\t');
        if (values.length > 1) for (const i of indexes) change(values, i);
        return values.join('\t');
    }).join('\n');
};

test('a folder of an older sampler gives a REVIEW line for the swap, and the old verdicts', () => {
    const edit = editSwap((values, i) => values.splice(i, 1));
    const good = extensionSoak({edit});
    assertEqual(failures(good).length, 0, `FAIL lines in:\n${good.output}`);
    assertEqual(reviews(good).filter(line => /: swap is not known/.test(line)).length, 2, `REVIEW lines in:\n${good.output}`);
    assertEqual(good.status, 0, 'exit status');
    assertTrue(good.output.includes('KB (swap not known, at'), good.output);
    assertTrue(good.output.includes('swap not known, whole PSS'), good.output);
    const climb = extensionSoak({edit, extension: {live: [0, 1, 2, 3, 4, 5, 6]}, helper: t => ({anon: t < 7200 ? 30000 : 40000})});
    assertEqual(verdictOf(climb, 'extension: gnome-shell live memory'), 'FAIL');
    assertEqual(verdictOf(climb, HELPER_MEMORY), 'FAIL');
});

test('swap values that are missing in a folder with the swap columns fail', () => {
    const SWAP = 'data: updater: the swap of gnome-shell is known in each sample and probe';
    assertEqual(verdictOf(soak(), SWAP), 'PASS');
    // One value of samples.tsv, and one of each step of a probe.
    for (const [name, column] of [['samples.tsv', 14], ['gc.tsv', 11], ['gc.tsv', 16], ['gc.tsv', 21], ['gc.tsv', 26]]) {
        const files = soakFiles();
        const lines = files[`updater/${name}`].split('\n');
        const values = lines[5].split('\t');
        assertEqual(values[column], '0', `${name}, column ${column}`);
        values[column] = '';
        lines[5] = values.join('\t');
        files[`updater/${name}`] = lines.join('\n');
        const result = summarize(files, ['--soak', '@']);
        assertEqual(verdictOf(result, SWAP), 'FAIL', `${name}, column ${column}`);
        assertEqual(result.status, 1, 'exit status');
    }
    // No row has a value: this is not an older folder.
    const blank = extensionSoak({edit: text => text?.replace(/^\d.*$/gm, line =>
        editSwap((values, i) => (values[i] = ''))(`${text.split('\n')[0]}\n${line}`).split('\n')[1])});
    assertEqual(verdictOf(blank, 'data: extension: the swap of gnome-shell is known'), 'FAIL');
    assertEqual(verdictOf(blank, HELPER_DATA), 'FAIL');
});

test('extension: data that did not come from NEPTUN gives a REVIEW line', () => {
    for (const options of [{source: 'fixture server'}, {replace: {'extension/soak-info.txt': null}}])
        assertTrue(reviews(extensionSoak(options)).some(line => line.includes('NEPTUN')), JSON.stringify(options));
});

await run();
