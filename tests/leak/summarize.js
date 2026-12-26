// SPDX-License-Identifier: MIT
// Evaluates the leak checks (spec 7.4, plan Task 11). It works for any number of
// runs and any soak duration.
//
// gjs -m tests/leak/summarize.js [--peak-limit <KB>] <run-many output>
//   Reads the output of tests/leak/run-many.sh: "<run> <peak KB> <user s> <sys s> <exit>"
//   lines ("#" lines are notes). Prints the maximum peak, the least-squares trend
//   in KB per 100 runs, and the maximum CPU time (user + sys) of one run.
//   Pass: every run exits 0; the trend is less than 1 % of the mean peak per 100
//   runs; each run uses less than 1 s of CPU time; with --peak-limit, every peak
//   is below the limit. The file checks of run-many.sh are its "# files:" line.
//
// gjs -m tests/leak/summarize.js --soak [--expect <seconds>] <soak-dir>
//   Reads the output folder of tests/leak/soak.sh: control/ and one or more of the roles
//   updater/, updater-unchanged/ and extension/, each with samples.tsv, gc.tsv, runs.tsv,
//   journal.txt and soak-info.txt. Each role is checked against the control.
//   Data (any role): no "aborted" file; no gap between samples above 150 s; with
//   --expect, the samples cover the expected seconds (90 s slack); every GC probe has
//   3 proven GC passes, a malloc_trim(0) that ran, and a sample after it. A failed probe
//   is listed with its reason, and its sample does not count. A probe that an updater run
//   overlapped in each of its 3 tries (the sampler repeats it) is a failed probe.
//   The probes must cover the soak: the interval is the "GC probe every <n> s" of
//   soak-info.txt (3600 if it is missing); there is a probe every interval, with 720 s of
//   lateness allowed (3 tries of 240 s) and 720 s at the end (the end margin of the
//   sampler), each added to the interval. The time of the soak is --expect, or else the
//   last sample.
//   Updater runs: no gap between run starts above 90 s (with the gaps from the first
//   sample to the first run and from the last run to the last sample); at least 90 %
//   of the runs that 30 s steps allow (one run of slack at the end); MemoryPeak
//   recorded for every run; the peak trend is less than 1 % of the mean peak per
//   100 runs; the CPU time of all runs
//   is less than 1 % of the time (864 s in 24 hours, goal 6). Each run that did not
//   succeed is listed with a REVIEW line: its cause must be known (spec 7.4, check
//   4). REVIEW does not change the exit status.
//   gnome-shell (spec 7.4, check 5): shell in both containers for the whole soak;
//   the live memory, which is the anonymous PSS + SwapPss 5 s after the malloc_trim(0) of each
//   good probe after the warm-up: the largest value in the second half of the soak
//   minus the largest value in the first half, minus the same rise of the control, is
//   at most 2 units (16,200 KB; one unit is one 1920x1080 RGBA picture buffer); the
//   updater adds less than 1 % of one core to the shell service with its children (the
//   glycin image loaders). The trends of the raw samples (every 60 s) and of the
//   one-GC samples (after the first GC pass of each probe) are printed, but not judged:
//   they also count the free memory that glibc keeps in gnome-shell after picture
//   changes (docs/decisions/2026-10-25-shell-memory.md). The CPU of the gnome-shell
//   process alone is printed too.
//   Extension (2026-12-24-shell-extension-design.md, section 7): the checks of the data and
//   of gnome-shell above; its helper process is in the Shell service, so the CPU check
//   counts it. Also helper.tsv, gc.tsv and shell-journal.txt: the values of the helper are
//   known all over the soak (no gap above 150 s); the last poll is at most 90 s old in each
//   sample; the largest value in the second half is at most 8,100 KB more than in the first
//   half, for the anonymous + shmem PSS + SwapPss and for the runtime folder; each GC probe
//   found a map on every wallpaper actor; the journal is complete. REVIEW lines: a restart of the helper,
//   samples without a helper, with more than one, or with an error in a feed, each different journal message of
//   the extension or its helper, each different message of the Shell during the soak that the
//   control does not have or has much less, and data that did not come from NEPTUN.
//   Swap (any role): the PSS does not count a page in swap, so each memory verdict adds the
//   SwapPss. It does not count shmem pages in swap. A sample or a step of a probe without it is missing data, and fails. A folder of
//   an older sampler has no such column: a REVIEW line, and the verdicts without the swap.
//
// Exit status: 0 if every check passes, 1 if a check fails, 2 for a usage error.
import GLib from 'gi://GLib';
import System from 'system';

const usage = () => {
    printerr('usage: summarize.js [--peak-limit <KB>] <run-many output>\n' +
        '       summarize.js --soak [--expect <seconds>] <soak-dir>');
    System.exit(2);
};

const readText = path => new TextDecoder().decode(GLib.file_get_contents(path)[1]);
const readLines = path => readText(path).split('\n').filter(line => line.trim() && !line.startsWith('#'));
const fixed = (value, digits = 1) => Number.isFinite(value) ? value.toFixed(digits) : 'n/a';
const mean = values => values.reduce((a, b) => a + b, 0) / values.length;

// Least-squares slope of y over x.
function slope(xs, ys) {
    const mx = mean(xs), my = mean(ys);
    let num = 0, den = 0;
    for (let i = 0; i < xs.length; i++) {
        num += (xs[i] - mx) * (ys[i] - my);
        den += (xs[i] - mx) ** 2;
    }
    return den > 0 ? num / den : 0;
}

function maxBy(items, key) {
    return items.reduce((best, item) => (key(item) > key(best) ? item : best));
}

let failed = false;
function verdict(ok, text) {
    if (!ok) failed = true;
    print(`${ok ? 'PASS' : 'FAIL'}: ${text}`);
}

function runMany(path, peakLimit) {
    const runs = readLines(path).map(line => {
        const [run, peak, user, sys, exit] = line.trim().split(/\s+/).map(Number);
        if (![run, peak, user, sys, exit].every(Number.isFinite))
            throw new Error(`${path}: bad line: ${line}`);
        return {run, peak, cpu: user + sys, exit};
    });
    if (runs.length < 2) throw new Error(`${path}: fewer than 2 runs`);
    const peaks = runs.map(r => r.peak);
    const top = maxBy(runs, r => r.peak);
    const busiest = maxBy(runs, r => r.cpu);
    const meanPeak = mean(peaks);
    const trend = slope(runs.map(r => r.run), peaks) * 100;
    const bad = runs.filter(r => r.exit !== 0);
    print(`runs: ${runs.length}; exit 0: ${runs.length - bad.length}; other exits: ` +
        (bad.length ? bad.slice(0, 10).map(r => `run ${r.run} exit ${r.exit}`).join(', ') : 'none'));
    print(`peak KB: max ${top.peak} (run ${top.run}), mean ${fixed(meanPeak)}, min ${Math.min(...peaks)}`);
    for (let start = 0; start < runs.length; start += 100) {
        const block = runs.slice(start, start + 100);
        print(`  runs ${block[0].run}-${block[block.length - 1].run}: mean peak ${fixed(mean(block.map(r => r.peak)))} KB, ` +
            `max ${Math.max(...block.map(r => r.peak))} KB, mean CPU ${fixed(mean(block.map(r => r.cpu)), 3)} s`);
    }
    print(`trend: ${trend >= 0 ? '+' : ''}${fixed(trend)} KB per 100 runs (${fixed(trend / meanPeak * 100, 3)} % of the mean peak)`);
    print(`CPU (user + sys) s: max ${fixed(busiest.cpu, 2)} (run ${busiest.run}), ` +
        `mean ${fixed(mean(runs.map(r => r.cpu)), 3)}, total ${fixed(runs.reduce((a, r) => a + r.cpu, 0))}`);
    verdict(bad.length === 0, 'every run exits 0');
    verdict(Math.abs(trend) < meanPeak / 100, 'the peak trend is less than 1 % of the mean peak per 100 runs');
    verdict(busiest.cpu < 1, 'each run uses less than 1 s of CPU time (user + sys)');
    if (peakLimit !== null)
        verdict(top.peak < peakLimit, `every peak is below ${peakLimit} KB`);
}

// A TSV file with a "# name name ..." header line; returns objects with number values.
// A missing file gives no rows.
function readTable(path, {optional = false} = {}) {
    if (optional && !GLib.file_test(path, GLib.FileTest.EXISTS)) return [];
    const text = readText(path);
    const header = text.split('\n').find(line => line.startsWith('# '));
    if (!header) throw new Error(`${path}: no header line`);
    const names = header.slice(2).trim().split(/\s+/);
    return readLines(path).map(line => {
        const values = line.split('\t');
        return Object.fromEntries(names.map((name, i) => {
            const number = Number(values[i]);
            return [name, values[i] !== undefined && values[i] !== '' && Number.isFinite(number) ? number : values[i]];
        }));
    });
}

const hours = seconds => seconds / 3600;
const hms = seconds => {
    const s = Math.round(seconds);
    return `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, '0')}m`;
};
const file = (dir, name) => GLib.build_filenamev([dir, name]);
const isDir = path => GLib.file_test(path, GLib.FileTest.IS_DIR);
const maxGap = (times) => Math.max(0, ...times.slice(1).map((t, i) => t - times[i]));

// Limits of the data checks (fix round 1 of Task 11).
const MAX_SAMPLE_GAP_S = 150;   // samples every 60 s
const MAX_RUN_GAP_S = 90;       // a run every 30 s
const MIN_RUN_SHARE = 0.9;      // of the runs that 30 s steps allow
const EXPECT_SLACK_S = 90;      // the last sample can be up to one step early
const DEFAULT_GC_INTERVAL_S = 3600;  // GNOME_TEST_SOAK_GC_INTERVAL of an older soak-info.txt
const PROBE_RETRY_S = 3 * 240;  // 3 tries of up to 240 s (soak-sampler.sh): a probe can be this late
const PROBE_END_MARGIN_S = 720; // the sampler starts no probe in the last 720 s (PROBE_MARGIN)

// Check 5 (docs/decisions/2026-10-25-shell-memory.md).
const DECISION = 'docs/decisions/2026-10-25-shell-memory.md';
const GC_PASSES = 3;            // proven GC passes in each probe
const PROBE_TRIES = 3;          // tries of a probe (the sampler repeats a probe that a run overlaps)
const UNIT_KB = 8100;           // one 1920x1080 RGBA picture buffer
const LIVE_LIMIT_UNITS = 2;     // the added rise of the live memory

// The extension (2026-12-24-shell-extension-design.md, section 7).
const MAX_POLL_AGE_S = 90;      // the helper polls every 30 s
const HELPER_LIMIT_KB = 8100;   // the rise of the largest memory of the helper

// Why a GC probe gives no good sample of the live memory, or null for a good probe.
function probeProblem(g) {
    if (String(g.collected).includes('shell restarted')) return 'gnome-shell restarted during the probe';
    if (String(g.collected).includes('updater overlap'))
        return `an updater run overlapped each of ${PROBE_TRIES} tries of the probe`;
    if (String(g.collected).includes('no poll')) return 'the helper of the extension did not poll before the probe';
    if (g.trim === undefined) return 'no malloc_trim (a probe of an older sampler, with one GC pass)';
    if (g.gc_passes !== GC_PASSES)
        return `${Number.isFinite(g.gc_passes) ? g.gc_passes : 0} of ${GC_PASSES} GC passes proven (${g.collected})`;
    if (g.trim !== 'ok') return `malloc_trim failed: ${g.trim_detail || 'no reason'}`;
    if (typeof g.anon_trim_kb !== 'number') return 'no sample after the trim';
    return null;
}

// The use of a CPU counter (key, with unit per second) between its first and its last value:
// {used, share}. NaN, which fails each check, if they do not span the soak.
function cpuUse(role, key, unit = 1) {
    const rows = role.samples.filter(s => typeof s[key] === 'number');
    const first = rows[0], last = rows[rows.length - 1];
    if (rows.length < 2 || first.elapsed_s > MAX_SAMPLE_GAP_S || role.cut - last.elapsed_s > MAX_SAMPLE_GAP_S)
        return {used: NaN, share: NaN};
    const used = (last[key] - first[key]) / unit;
    return {used, share: used / (last.elapsed_s - first.elapsed_s) * 100};
}

// Linear trend in KB per hour of y over the samples, and the growth over their span.
function trendOf(rows, x, y) {
    const use = rows.filter(r => typeof r[y] === 'number');
    if (use.length < 2) return {slope: NaN, points: use.length};
    return {slope: slope(use.map(r => hours(r[x])), use.map(r => r[y])), points: use.length};
}

// One container: the samples (cut at the end, see soak()), the GC probes, the runs.
function loadRole(dir, name) {
    const all = readTable(file(dir, 'samples.tsv'));
    const gc = readTable(file(dir, 'gc.tsv'), {optional: true});
    const runs = readTable(file(dir, 'runs.tsv'), {optional: true});
    let info = '';
    try {
        info = readText(file(dir, 'soak-info.txt'));
    } catch (e) {
        // An older soak has no soak-info.txt.
    }
    // The swap column of each kind of sample; an older sampler has none.
    const hasSwap = all.length > 0 && 'shell_swap_pss_kb' in all[0];
    for (const g of gc) {
        g.swap_kb = hasSwap ? g.swap_trim_kb : 0;
        g.live_kb = typeof g.anon_trim_kb === 'number' && typeof g.swap_kb === 'number' ? g.anon_trim_kb + g.swap_kb : NaN;
    }
    const label = /^label mode: (.*)$/m.exec(info);
    // The first line of soak-info.txt: "role <role>, <n> s, GC probe every <n> s, start ...".
    const interval = /GC probe every (\d+) s/.exec(info);
    const source = /^data source: (.*)$/m.exec(info);
    return {
        name, dir, all, gc, runs, hasSwap, label: label ? label[1] : null, samples: all,
        source: source ? source[1] : null,
        gcInterval: interval ? Number(interval[1]) : DEFAULT_GC_INTERVAL_S,
    };
}

// The largest live value in each half of the soak (the halves split at mid), and the rise
// from the first half to the second.
function liveRise(probes, mid) {
    const largest = list => (list.length ? maxBy(list, g => g.live_kb) : null);
    const first = largest(probes.filter(g => g.elapsed_s < mid));
    const second = largest(probes.filter(g => g.elapsed_s >= mid));
    return {first, second, rise: first && second ? second.live_kb - first.live_kb : NaN};
}

// The samples of one container: PSS trends after the warm-up, the one-GC trends, the live
// memory of the good probes, CPU use.
function shellSummary(role, warmup) {
    const samples = role.samples;
    const alive = samples.filter(s => typeof s.shell_pid === 'number' && s.shell_pid > 0 && typeof s.shell_pss_kb === 'number');
    if (alive.length < 2) throw new Error(`${role.name}: fewer than 2 samples with gnome-shell`);
    const pids = new Set(alive.map(s => s.shell_pid));
    const late = alive.filter(s => s.elapsed_s >= warmup);
    const use = late.length >= 2 ? late : alive;
    const first = alive[0], last = alive[alive.length - 1];
    const seconds = last.elapsed_s - first.elapsed_s;
    const gcLate = role.gc.filter(g => g.elapsed_s >= warmup && g.elapsed_s <= role.cut);
    // The sample after the first GC pass (an older sampler: 30 s after its one GC pass).
    const oneGc = (g, kind) => g[`${kind}_gc1_kb`] ?? g[`${kind}_after_kb`];
    const oneGcRows = gcLate.map(g => ({elapsed_s: g.elapsed_s, pss: oneGc(g, 'pss'), anon: oneGc(g, 'anon')}));
    const live = gcLate.filter(g => probeProblem(g) === null);
    const result = {
        name: role.name, samples: samples.length, alive: alive.length, restarts: pids.size - 1,
        pss: trendOf(use, 'elapsed_s', 'shell_pss_kb'),
        anon: trendOf(use, 'elapsed_s', 'shell_pss_anon_kb'),
        group: trendOf(use, 'elapsed_s', 'group_pss_kb'),
        gcPss: trendOf(oneGcRows, 'elapsed_s', 'pss'),
        gcAnon: trendOf(oneGcRows, 'elapsed_s', 'anon'),
        live: liveRise(live, role.cut / 2),
        liveProbes: live.length,
        gcProbes: role.gc.length,
        shellJournal: last.shell_journal_lines,
        cpu: cpuUse(role, 'shell_cpu_s'),
        groupCpu: cpuUse(role, 'group_cpu_us', 1e6),
    };
    print(`${role.name}: ${samples.length} samples over ${hms(seconds)}; gnome-shell PID changes: ${result.restarts}; ` +
        `samples without gnome-shell: ${samples.length - alive.length}`);
    print(`  gnome-shell PSS KB: first ${first.shell_pss_kb}, last ${last.shell_pss_kb}, ` +
        `min ${Math.min(...alive.map(s => s.shell_pss_kb))}, max ${Math.max(...alive.map(s => s.shell_pss_kb))}; ` +
        `anonymous part: first ${first.shell_pss_anon_kb}, last ${last.shell_pss_anon_kb}; ` +
        `swap: first ${first.shell_swap_pss_kb ?? 'n/a'}, last ${last.shell_swap_pss_kb ?? 'n/a'}`);
    print(`  raw trend after ${hms(warmup)} warm-up (${use.length} samples): PSS ${fixed(result.pss.slope)} KB/h, ` +
        `anonymous ${fixed(result.anon.slope)} KB/h, all processes of the shell service ${fixed(result.group.slope)} KB/h`);
    print(`  GC probes: ${result.gcProbes}, good ${role.gc.filter(g => probeProblem(g) === null).length}; ` +
        `one-GC trend after the warm-up (${gcLate.length} probes): PSS ${fixed(result.gcPss.slope)} KB/h, ` +
        `anonymous ${fixed(result.gcAnon.slope)} KB/h`);
    const value = v => v ?? 'n/a';
    for (const g of role.gc) {
        print(`    probe at ${hms(g.elapsed_s)}: GC passes ${value(g.gc_passes)} (${g.collected}); ` +
            `malloc_trim ${value(g.trim)}${g.trim_detail ? ` (${g.trim_detail})` : ''}; anonymous PSS KB: ` +
            `before ${value(g.anon_before_kb)}, after 1 GC ${value(oneGc(g, 'anon'))}, ` +
            `after ${GC_PASSES} GCs ${value(g.anon_gc3_kb)}, after the trim ${value(g.anon_trim_kb)} ` +
            `and swap ${value(g.swap_trim_kb)}`);
    }
    print(`  CPU: gnome-shell ${fixed(result.cpu.used)} s (${fixed(result.cpu.share, 3)} % of one core), ` +
        `shell service with its children ${fixed(result.groupCpu.used)} s (${fixed(result.groupCpu.share, 3)} %)`);
    const metadata = alive.filter(s => typeof s.metadata_write_bytes === 'number');
    print(`  gnome-shell journal lines: ${result.shellJournal}; gvfsd-metadata write_bytes: ` +
        (metadata.length ? `${metadata[metadata.length - 1].metadata_write_bytes} at the end` : 'no gvfsd-metadata process'));
    return result;
}

// Why the probes (their start times, in seconds from the start of the sampler) do not cover
// a soak of that duration, or null. A probe is due every interval; a retried probe is late.
function coverageProblem(times, interval, duration) {
    const points = [0, ...times, duration];
    for (let i = 1; i < points.length; i++) {
        const last = i === points.length - 1;
        const limit = interval + (last ? PROBE_END_MARGIN_S : PROBE_RETRY_S);
        if (points[i] - points[i - 1] <= limit) continue;
        const from = i === 1 ? 'the start' : `the probe at ${hms(points[i - 1])}`;
        const to = last ? 'the end' : `the probe at ${hms(points[i])}`;
        return `no probe between ${from} and ${to} (${hms(points[i] - points[i - 1])}; ` +
            `at most ${hms(limit)} with the interval of ${interval} s)`;
    }
    return null;
}

// The data checks of one container (fix round 1, finding 1): the sample gaps and the duration.
function dataChecks(role, expect) {
    const times = role.all.map(s => s.epoch);
    const gap = maxGap(times);
    const duration = role.all.length ? role.all[role.all.length - 1].elapsed_s : 0;
    print(`  ${role.name}: ${role.all.length} samples, largest gap between samples ${gap} s, last sample at ${duration} s`);
    verdict(role.all.length >= 2 && gap <= MAX_SAMPLE_GAP_S,
        `data: ${role.name}: no gap between samples above ${MAX_SAMPLE_GAP_S} s (largest ${gap} s)`);
    if (expect !== null)
        verdict(duration >= expect - EXPECT_SLACK_S, `data: ${role.name}: the samples cover the expected ${expect} s (${duration} s)`);
    if (role.hasSwap) {
        const keys = ['before', 'gc1', 'gc3', 'trim'].map(step => `swap_${step}_kb`);
        const blank = role.all.filter(s => s.shell_pid !== 0 && typeof s.shell_swap_pss_kb !== 'number').length +
            role.gc.filter(g => !keys.every(key => typeof g[key] === 'number')).length;
        verdict(blank === 0, `data: ${role.name}: the swap of gnome-shell is known in each sample and probe (${blank} without it)`);
    } else {
        print(`REVIEW: ${role.name}: swap is not known (an older sampler): a page in swap is missing from the memory verdicts`);
    }
    // A failed trim never counts as a good sample of the live memory.
    const bad = role.gc.map(g => [g, probeProblem(g)]).filter(([, problem]) => problem !== null);
    for (const [g, problem] of bad)
        print(`  ${role.name}: probe at ${hms(g.elapsed_s)}: ${problem}`);
    verdict(role.gc.length >= 1 && bad.length === 0,
        `data: ${role.name}: every GC probe has ${GC_PASSES} proven GC passes, a good malloc_trim ` +
        `and no updater overlap (${role.gc.length - bad.length} of ${role.gc.length})`);
    // Raw memory growth is not judged, so the live memory check needs probes all over the soak.
    const covered = coverageProblem(role.gc.map(g => g.elapsed_s).sort((a, b) => a - b), role.gcInterval,
        expect ?? duration);
    if (covered !== null) print(`  ${role.name}: ${covered}`);
    verdict(covered === null,
        `data: ${role.name}: the GC probes cover the soak (one every ${role.gcInterval} s, ${role.gc.length} probes)`);
}

// The runs of one updater role (spec 7.4, check 4, and goal 6).
function runChecks(role) {
    const runs = role.runs.filter(r => r.unit === 'gnome-air-raid-map.service');
    const banners = role.runs.filter(r => r.unit === 'gnome-air-raid-map-failed.service');
    const from = role.all[0].epoch, to = role.all[role.all.length - 1].epoch;
    const runTime = to - from;
    print(`updater runs of ${role.name} (label mode ${role.label ?? 'unknown'}; systemd, gnome-air-raid-map.service):`);
    if (runs.length === 0) {
        print('  no runs');
        verdict(false, `${role.name}: the timer runs the updater`);
        return;
    }
    const bad = runs.filter(r => r.result !== 'success' || r.status !== 0);
    // The gaps include the edges: the time from the first sample to the first run, and
    // from the last run to the last sample. A timer that stops is a gap at the end.
    const starts = runs.map(r => r.start_epoch);
    const gap = maxGap([from, ...starts, to]);
    const expectedRuns = runTime / 30;
    // systemd shows "[not set]" when the user manager has no memory controller: then
    // MemoryMax= does not apply either.
    const measured = runs.filter(r => typeof r.peak_bytes === 'number');
    const peaksMb = measured.map(r => r.peak_bytes / 1048576);
    const meanPeak = measured.length ? mean(peaksMb) : NaN;
    const trend = measured.length >= 2 ? slope(measured.map((r, i) => i + 1), peaksMb) * 100 : NaN;
    const perHour = measured.length >= 2
        ? slope(measured.map(r => hours(r.start_epoch - starts[0])), peaksMb) : NaN;
    const cpuTotal = runs.reduce((a, r) => a + r.cpu_ns / 1e9, 0);
    const busiest = maxBy(runs, r => r.cpu_ns);
    const longest = maxBy(runs, r => r.seconds);
    print(`  runs: ${runs.length} (${fixed(runs.length / expectedRuns * 100)} % of ${fixed(expectedRuns, 0)} possible in ` +
        `${runTime} s); success: ${runs.length - bad.length}; failure banner runs: ${banners.length}; ` +
        `largest gap between run starts (with the edges): ${gap} s`);
    for (const r of bad.slice(0, 20))
        print(`  not success: ${GLib.DateTime.new_from_unix_utc(r.start_epoch).format('%F %T')} UTC: result ${r.result}, status ${r.status}`);
    if (bad.length > 20) print(`  ... and ${bad.length - 20} more`);
    if (measured.length < runs.length)
        print(`  MemoryPeak is not set for ${runs.length - measured.length} of ${runs.length} runs: ` +
            'the user manager has no memory controller');
    if (measured.length)
        print(`  MemoryPeak MB: max ${fixed(Math.max(...peaksMb))}, mean ${fixed(meanPeak)}, min ${fixed(Math.min(...peaksMb))}; ` +
            `swap peak max ${fixed(Math.max(...measured.map(r => Number(r.swap_peak_bytes) || 0)) / 1048576)} MB`);
    const hourly = new Map();
    for (const r of runs) {
        const h = Math.floor(hours(r.start_epoch - starts[0]));
        if (!hourly.has(h)) hourly.set(h, []);
        hourly.get(h).push(r);
    }
    for (const [h, block] of hourly)
        print(`    hour ${h}: ${block.length} runs, mean peak ${fixed(mean(block.map(r => Number(r.peak_bytes) / 1048576)))} MB, ` +
            `mean CPU ${fixed(mean(block.map(r => r.cpu_ns / 1e9)), 3)} s`);
    print(`  peak trend: ${fixed(trend, 2)} MB per 100 runs (${fixed(trend / meanPeak * 100, 3)} % of the mean), ` +
        `${fixed(perHour, 3)} MB per hour`);
    print(`  CPU: total ${fixed(cpuTotal)} s in ${runTime} s (${fixed(cpuTotal / runTime * 100, 3)} % of one core); ` +
        `max one run ${fixed(busiest.cpu_ns / 1e9, 2)} s; longest run ${fixed(longest.seconds, 2)} s`);
    const messages = new Map();
    let journalLines = 0;
    try {
        for (const line of readText(file(role.dir, 'journal.txt')).split('\n')) {
            if (!line.trim()) continue;
            journalLines++;
            // The lines of the updater process: "... gjs[<pid>]: <message>".
            const match = /\s(?:gjs|gnome-air-raid-map)\[\d+\]: (.*)$/.exec(line);
            if (match) {
                const key = match[1].replace(/\d{2}:\d{2}(:\d{2})?/g, 'HH:MM');
                messages.set(key, (messages.get(key) || 0) + 1);
            }
        }
    } catch (e) {
        print(`  journal.txt: ${e.message}`);
    }
    print(`  journal: ${journalLines} lines; updater messages: ${[...messages.values()].reduce((a, b) => a + b, 0)}`);
    for (const [message, count] of [...messages].sort((a, b) => b[1] - a[1]).slice(0, 15))
        print(`    ${count} × ${message}`);

    verdict(gap <= MAX_RUN_GAP_S, `${role.name}: no gap between run starts above ${MAX_RUN_GAP_S} s (largest ${gap} s)`);
    // One run of slack: the last run can still be in progress when the sampler ends
    // (a 300 s soak has 9 complete runs of 10.1 possible). In 24 hours one run is 0.03 %.
    verdict(runs.length + 1 >= MIN_RUN_SHARE * expectedRuns,
        `${role.name}: at least ${MIN_RUN_SHARE * 100} % of the possible runs, with one run of slack at the end ` +
        `(${runs.length} of ${fixed(expectedRuns, 1)})`);
    verdict(measured.length === runs.length, `${role.name}: systemd records MemoryPeak for every run`);
    verdict(Math.abs(trend) < meanPeak / 100, `${role.name}: the MemoryPeak trend is less than 1 % of the mean peak per 100 runs`);
    verdict(cpuTotal < runTime / 100, `${role.name}: the CPU time of all runs is less than 1 % of the time (${fixed(runTime / 100)} s)`);
    // Spec 7.4, check 4: a failed run passes when it has a known cause (for example,
    // the network was down). That needs a person: the line says REVIEW, and it does
    // not change the exit status.
    if (bad.length === 0)
        print(`PASS: ${role.name}: every run exits 0`);
    else
        print(`REVIEW: ${role.name}: ${bad.length} runs did not succeed (listed above); each needs a known cause ` +
            '(see journal.txt at the same time)');
}

// The entries of shell-journal.txt: {time, pid, text}. text can have more than one line.
function readJournal(path) {
    if (!GLib.file_test(path, GLib.FileTest.EXISTS)) return {entries: [], lineCount: 0};
    const lines = readText(path).split('\n').slice(0, -1);
    const entries = [];
    for (const line of lines) {
        const match = /^(\d\S+) \S+ .*?\[(\d+)\]: (.*)$/.exec(line);
        if (match) entries.push({time: match[1], pid: Number(match[2]), text: match[3]});
        else if (entries.length) entries[entries.length - 1].text += `\n${line}`;
    }
    return {entries, lineCount: lines.length};
}

// Numbers and addresses are different in each message of the same kind.
const kindOf = text => text.split('\n')[0].replace(/0x[0-9a-f]+|\d+/g, 'N');

// One REVIEW line for each different kind(text).
function reviewMessages(name, what, entries, kind) {
    const kinds = new Map();
    for (const entry of entries) {
        const key = kind(entry.text);
        if (!kinds.has(key)) kinds.set(key, []);
        kinds.get(key).push(entry);
    }
    for (const list of kinds.values())
        print(`REVIEW: ${name}: ${what}: ${list.length} × ${list[0].text.split('\n')[0]} ` +
            `(first ${list[0].time}, last ${list[list.length - 1].time}); it needs a known cause`);
}

// The helper process and the journal of the extension.
function extensionChecks(role, control) {
    const {name} = role;
    const first = role.all[0], last = role.all[role.all.length - 1];
    if (role.source !== 'NEPTUN')
        print(`REVIEW: ${name}: the data did not come from NEPTUN (data source: ${role.source ?? 'unknown'})`);

    const rows = readTable(file(role.dir, 'helper.tsv'), {optional: true});
    const here = rows.filter(r => r.helper_pid > 0);
    const isNumber = value => typeof value === 'number';
    // The values of the process, and those of its files. Only the error of a feed can be
    // missing, in a sample without a helper.
    const good = here.filter(r => r.helper_pss_kb > 0 && isNumber(r.helper_pss_anon_kb) && isNumber(r.helper_pss_shmem_kb) &&
        isNumber(r.helper_cpu_s) && (!role.hasSwap || isNumber(r.helper_swap_pss_kb)) &&
        r.helper_pss_anon_kb + (role.hasSwap ? r.helper_swap_pss_kb : 0) > 0);
    const unreadable = here.length - good.length +
        rows.filter(r => !(Number.isInteger(r.helper_pid) && r.helper_pid >= 0) ||
            ![r.poll_age_s, r.runtime_kb].every(isNumber) || (r.helper_pid !== 0 && !isNumber(r.feed_error))).length;
    const gap = maxGap([first.elapsed_s, ...good.map(r => r.elapsed_s), last.elapsed_s]);
    const pids = [...new Set(here.map(r => r.helper_pid))];
    print(`helper of ${name}: ${rows.length} rows, ${good.length} with a helper and its values, PIDs ${pids.join(', ') || 'none'}`);
    verdict(good.length > 0 && unreadable === 0 && gap <= MAX_SAMPLE_GAP_S,
        `data: ${name}: helper.tsv has all values of the helper all over the soak ` +
        `(largest gap ${gap} s, ${unreadable} times values not readable)`);
    // A failed poll is a poll too. An age that is missing gives NaN.
    const oldest = Math.max(...rows.map(r => (isNumber(r.poll_age_s) ? r.poll_age_s : NaN)));
    verdict(rows.length > 0 && oldest <= MAX_POLL_AGE_S,
        `${name}: the helper polled at most ${MAX_POLL_AGE_S} s before each sample (largest ${oldest} s)`);
    const covered = role.gc.filter(g => g.covered === 'true').length;
    verdict(role.gc.length > 0 && covered === role.gc.length,
        `${name}: every wallpaper actor shows a map at each GC probe (${covered} of ${role.gc.length})`);
    const errors = rows.filter(r => r.feed_error > 0);
    if (errors.length)
        print(`REVIEW: ${name}: a feed has an error in ${errors.length} samples (first at ${hms(errors[0].elapsed_s)}, ` +
            `last at ${hms(errors[errors.length - 1].elapsed_s)}); it needs a known cause`);
    for (let i = 1; i < pids.length; i++)
        print(`REVIEW: ${name}: the helper restarted: PID ${pids[i - 1]} -> ${pids[i]} at ` +
            `${hms(here.find(r => r.helper_pid === pids[i]).elapsed_s)}; it needs a known cause`);
    const away = rows.filter(r => r.helper_pid === 0);
    if (away.length)
        print(`REVIEW: ${name}: no helper in ${away.length} samples (first at ${hms(away[0].elapsed_s)}, ` +
            `last at ${hms(away[away.length - 1].elapsed_s)}); it needs a known cause`);

    // A leak is in the anonymous or in the shmem part, or in swap. The whole PSS also changes
    // when another container of the same image starts or stops.
    // Helpers that run at the same time count together.
    const samples = [...new Set(good.map(r => r.epoch))].map(epoch => {
        const list = good.filter(r => r.epoch === epoch);
        const sum = key => list.reduce((total, r) => total + r[key], 0);
        return {elapsed_s: list[0].elapsed_s, helpers: list.length, pss: sum('helper_pss_kb'),
            anon: sum('helper_pss_anon_kb'), shmem: sum('helper_pss_shmem_kb'),
            swap: role.hasSwap ? sum('helper_swap_pss_kb') : 0, runtime_kb: list[0].runtime_kb};
    });
    const several = samples.filter(r => r.helpers > 1);
    if (several.length)
        print(`REVIEW: ${name}: more than one helper in ${several.length} samples (first at ${hms(several[0].elapsed_s)}, ` +
            `last at ${hms(several[several.length - 1].elapsed_s)}); it needs a known cause`);
    const own = r => r.anon + r.shmem + r.swap;
    const halvesOf = list => [r => r.elapsed_s < role.cut / 2, r => r.elapsed_s >= role.cut / 2]
        .map(isIn => list.filter(r => r.elapsed_s <= role.cut && isIn(r)));
    const most = (list, value) => Math.max(...list.map(value));
    // A half without samples gives -Infinity or NaN, and fails.
    const judge = (list, value, what) => {
        const [before, after] = halvesOf(list).map(half => most(half, value));
        verdict(Number.isFinite(after - before) && after - before <= HELPER_LIMIT_KB,
            `${name}: ${what} in the second half is at most ${HELPER_LIMIT_KB} KB more than in the first half ` +
            `(${fixed(after - before, 0)} KB)`);
    };
    for (const [i, half] of halvesOf(samples).entries()) {
        if (half.length === 0) continue;
        print(`  ${i ? 'second' : 'first'} half: ${half.length} samples; largest KB: anonymous + shmem + swap ${most(half, own)}, ` +
            `anonymous ${most(half, r => r.anon)}, shmem ${most(half, r => r.shmem)}, swap ${role.hasSwap ? most(half, r => r.swap) : 'not known'}, ` +
            `whole PSS ${most(half, r => r.pss)} (not judged); runtime folder ${most(half, r => r.runtime_kb)} KB`);
    }
    // The largest CPU time of each process counts from its start.
    const cpu = pids.reduce((sum, pid) => sum + Math.max(0, ...good.filter(r => r.helper_pid === pid).map(r => r.helper_cpu_s)), 0);
    print(`  CPU time of the helper: ${fixed(cpu)} s (it is a part of the Shell service below)`);
    judge(samples, own, 'the largest anonymous + shmem + swap PSS of the helper');
    judge(rows, r => r.runtime_kb, 'the largest size of the runtime folder');

    const journal = readJournal(file(role.dir, 'shell-journal.txt'));
    verdict(journal.lineCount > 0 && journal.lineCount === last.shell_journal_lines,
        `data: ${name}: shell-journal.txt is complete (${journal.lineCount} lines, the last sample counted ` +
        `${last.shell_journal_lines === '' ? 'none' : last.shell_journal_lines})`);
    const isOwn = entry => entry.text.includes('gnome-air-raid-map') || pids.includes(entry.pid);
    const ownEntries = journal.entries.filter(isOwn);
    print(`  journal of the Shell: ${journal.entries.length} messages, ${ownEntries.length} of the extension and its helper`);
    reviewMessages(name, 'journal message of the extension', ownEntries, text => text);
    // An effect of the extension can give a message of the Shell without the name of the
    // extension, or more messages of a kind that the control has too. The messages of the
    // login are different in each session, so the first sample of each session is the start.
    const during = (entries, {epoch}) => entries.filter(({time}) =>
        !(Date.parse(time.replace(/(\d\d)(\d\d)$/, '$1:$2')) < epoch * 1000));
    const controlKinds = during(readJournal(file(control.dir, 'shell-journal.txt')).entries, control.all[0])
        .map(entry => kindOf(entry.text));
    const others = during(journal.entries, first).filter(entry => !isOwn(entry));
    for (const kind of new Set(others.map(entry => kindOf(entry.text)))) {
        const list = others.filter(entry => kindOf(entry.text) === kind);
        const count = controlKinds.filter(k => k === kind).length;
        if (count === 0)
            reviewMessages(name, 'message of the Shell that the control does not have', list, kindOf);
        else if (list.length > 3 * count && list.length >= count + 10)
            reviewMessages(name, `message of the Shell that is more frequent than in the control (${count} there)`, list, kindOf);
    }
}

// Spec 7.4, check 5, for one role against the control: the live memory (the
// plateau rule) and the CPU time. The raw and the one-GC trends are information only.
function shellChecks(updater, control, span) {
    const added = (key) => updater[key].slope - control[key].slope;
    print(`added by ${updater.name} (over ${hms(span)} after the warm-up):`);
    print('  not judged: the raw and the one-GC trends also count the free memory that glibc keeps in ' +
        `gnome-shell after picture changes (allocator retention; ${DECISION})`);
    const trends = [
        ['pss', 'raw PSS'], ['anon', 'raw anonymous PSS'],
        ['gcPss', 'one-GC PSS'], ['gcAnon', 'one-GC anonymous PSS'],
    ];
    for (const [key, label] of trends) {
        const trend = added(key);
        print(`  ${label}: trend ${fixed(trend)} KB/h, growth ${fixed(trend * hours(span))} KB (not judged)`);
    }
    const limit = LIVE_LIMIT_UNITS * UNIT_KB;
    print(`  live memory: anonymous PSS + swap after ${GC_PASSES} proven GC passes and malloc_trim(0) ` +
        `(1 unit = ${UNIT_KB} KB):`);
    for (const shell of [updater, control]) {
        const {first, second, rise} = shell.live;
        const at = g => (g ? `${g.live_kb} KB (swap ${g.swap_trim_kb ?? 'not known'}, at ${hms(g.elapsed_s)})` : 'no good probe');
        print(`    ${shell.name}: ${shell.liveProbes} good probes; largest value in the first half ${at(first)}, ` +
            `in the second half ${at(second)}; rise ${fixed(rise, 0)} KB`);
    }
    const addedRise = updater.live.rise - control.live.rise;
    print(`  added rise ${fixed(addedRise, 0)} KB (${fixed(addedRise / UNIT_KB, 2)} units); ` +
        `the limit is ${LIVE_LIMIT_UNITS} units (${limit} KB)`);
    verdict(Number.isFinite(addedRise) && addedRise <= limit,
        `${updater.name}: gnome-shell live memory: the rise of the largest value from the first to the second half, ` +
        `minus the rise of the control, is at most ${LIVE_LIMIT_UNITS} units (added rise ${fixed(addedRise, 0)} KB)`);
    const addedCpu = updater.cpu.share - control.cpu.share;
    const addedGroupCpu = updater.groupCpu.share - control.groupCpu.share;
    print(`  CPU: ${fixed(addedCpu, 3)} % of one core (with the children of the shell: ${fixed(addedGroupCpu, 3)} %)`);
    // The verdict uses the shell service with its children: the Shell starts the glycin
    // image loaders in its service to decode each new picture, so the updater causes
    // that work too.
    const subject = updater.name === 'extension' ? 'extension' : 'updater';
    verdict(addedGroupCpu < 1, `${updater.name}: gnome-shell: the ${subject} adds less than 1 % of one core ` +
        `to the shell service with its children (${fixed(addedGroupCpu, 3)} %)`);
}

function soak(dir, expect) {
    if (!isDir(file(dir, 'control'))) throw new Error(`${dir}: no control folder`);
    const roleNames = ['updater', 'updater-unchanged', 'extension'].filter(name => isDir(file(dir, name)));
    if (roleNames.length === 0) throw new Error(`${dir}: no updater or extension folder`);
    const roles = [...roleNames, 'control'].map(name => loadRole(file(dir, name), name));
    // PSS divides shared pages between all processes that map them, also across the
    // containers. When one container stops, the PSS of the others jumps. The shell
    // trends use only the samples up to 30 s before the earliest last sample.
    const lastElapsed = r => (r.all.length ? r.all[r.all.length - 1].elapsed_s : 0);
    const cut = Math.min(...roles.map(lastElapsed)) - 30;
    for (const role of roles) {
        role.cut = cut;
        role.samples = role.all.filter(s => s.elapsed_s <= cut);
    }
    const duration = Math.max(0, cut);
    // gnome-shell grows after its start; the trend counts after the first hour, or
    // after the first 10 % of a run that is shorter than 10 hours.
    const warmup = Math.min(3600, duration / 10);
    print(`soak: ${dir}; ${hms(duration)} of shell samples used (${duration} s); roles: ${roles.map(r => r.name).join(', ')}` +
        (expect !== null ? `; expected ${expect} s` : ''));
    print('');
    print('data:');
    const aborted = file(dir, 'aborted');
    if (GLib.file_test(aborted, GLib.FileTest.EXISTS))
        print(`  aborted: ${readText(aborted).trim()}`);
    verdict(!GLib.file_test(aborted, GLib.FileTest.EXISTS), 'data: soak.sh ran to the end (no aborted file)');
    for (const role of roles) dataChecks(role, expect);
    print('');
    for (const role of roles.filter(r => r.name !== 'control')) {
        if (role.name === 'extension') extensionChecks(role, roles[roles.length - 1]);
        else runChecks(role);
        print('');
    }
    print('gnome-shell (spec 7.4, check 5):');
    const shells = Object.fromEntries(roles.map(r => [r.name, shellSummary(r, warmup)]));
    const control = shells.control;
    for (const name of roleNames) {
        verdict(shells[name].restarts === 0 && control.restarts === 0 &&
            shells[name].alive === shells[name].samples && control.alive === control.samples,
        `${name}: gnome-shell runs in this container and in the control for the whole soak`);
        shellChecks(shells[name], control, duration - warmup);
    }
}

const args = ARGV.slice();
try {
    if (args[0] === '--soak') {
        args.shift();
        let expect = null;
        if (args[0] === '--expect') {
            expect = Number(args[1]);
            if (!(expect > 0)) usage();
            args.splice(0, 2);
        }
        if (args.length !== 1) usage();
        soak(args[0], expect);
    } else {
        let peakLimit = null;
        if (args[0] === '--peak-limit') {
            peakLimit = Number(args[1]);
            if (!(peakLimit > 0)) usage();
            args.splice(0, 2);
        }
        if (args.length !== 1) usage();
        runMany(args[0], peakLimit);
    }
} catch (e) {
    printerr(`summarize.js: ${e.message}`);
    System.exit(2);
}
System.exit(failed ? 1 : 0);
