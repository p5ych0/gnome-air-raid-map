// SPDX-License-Identifier: MIT
// The watcher of tests/leak/soak.sh. A copy of soak.sh runs in a temporary tree with a
// fake run-systemd.sh, a fake podman and a fake gdb, so no container starts and gdb
// attaches to nothing. The name of a fake container is its output folder; the container
// stops when the file "stopped" is there.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {test, run, assertEqual, assertTrue} from '../lib/assert.js';
import {removeTree} from '../lib/files.js';

const SOAK = GLib.filename_from_uri(
    GLib.Uri.resolve_relative(import.meta.url, '../leak/soak.sh', GLib.UriFlags.NONE))[0];
// The outer time limit of one soak.sh run. A run of these tests ends in a few seconds.
const LIMIT_S = 20;

const PODMAN = `#!/bin/bash
# The containers that a fake launcher created are the lines of "created" in the folder of
# the soak.sh copy. "ps --filter name=<regex>" lists the matching ones, and "rm" adds the
# names to "removed".
here=$(cd "$(dirname "$0")/.." && pwd)
case $1 in
    ps) while [ $# -gt 0 ]; do
            case $1 in name=*) grep -e "\${1#name=}" "$here/created" 2> /dev/null ;; esac
            shift
        done; true ;;
    rm) shift; for name in "$@"; do [[ $name == -* || $name =~ ^[0-9]+$ ]] || echo "$name" >> "$here/removed"; done ;;
    build) cat > /dev/null ;;
    container) [ "$2" = exists ] && [ -d "$3" ] ;;
    # The PID of the first process of a container: the fake gnome-shell of its sampler.
    inspect) if [ "$3" = '{{.State.Pid}}' ]; then cat "\${!#}/init-pid"
        elif [ -e "\${!#}/stopped" ]; then echo false; else echo true; fi ;;
    unshare) shift; exec "$@" ;;
    *) echo "fake podman: $*" >&2; exit 1 ;;
esac
`;

// Like the real run-systemd.sh: the sampler runs before the container name is written.
const RUN_SYSTEMD = `#!/bin/bash
here=$(cd "$(dirname "$0")" && pwd)
out=$here/out/$GNOME_TEST_OUT_NAME
mkdir -p "$out"
bash "$here/sampler-$GNOME_TEST_SOAK_ROLE.sh" "$out"
echo "$out" > "$out/container"
`;

// Writes its arguments to gdb-args in the folder of the soak.sh copy, and prints what
// gdb 17 prints for the trim.
const GDB = `#!/bin/bash
printf '%s\\n' "$@" > "$(dirname "$0")/../gdb-args"
echo '$1 = 1'
echo '[Inferior 1 (process 4242) detached]'
`;

const HEADER = ['epoch', 'elapsed_s', 'shell_pid', 'shell_pss_kb', 'shell_pss_anon_kb', 'shell_pss_shmem_kb',
    'shell_rss_kb', 'shell_cpu_s', 'group_pss_kb', 'group_mem_bytes', 'group_cpu_us', 'journal_lines',
    'shell_journal_lines', 'metadata_write_bytes'].join('\t');

// The fake sampler of one role writes one sample that is age seconds old. ended: it wrote
// "sampler end" at once. stopAfter: the sampler ends and the container stops after that
// many seconds (null: the container runs until soak.sh stops). trim: it asks for a
// malloc_trim(0) in gnome-shell (request 17), as soak-sampler.sh does. The fake container
// has no PID namespace of its own: its "gnome-shell" is a sleep process on the host, so
// its container PID is its host PID. pids: the host PID of the container init and the
// container PID of gnome-shell in the request, for a fake proc folder. more: more lines of
// the script.
function sampler({age, ended = false, stopAfter = null, trim = false, pids = null, more = ''}) {
    // age null: the sampler writes the header, but no data row.
    return `#!/bin/bash
out=$1
${trim ? `sleep 10 < /dev/null > /dev/null 2>&1 &
shell=$!
echo "${pids ? pids.init : '$shell'}" > "$out/init-pid"
printf '17\\t%s\\n' "${pids ? pids.shell : '$shell'}" > "$out/trim-request"` : ''}
printf '# %s\\n' '${HEADER}' > "$out/samples.tsv"
${age === null ? '' : `printf '%s\\t0\\t4242\\t1000\\t500\\t10\\t2000\\t1.00\\t1500\\t3000000\\t1000000\\t0\\t0\\t\\n' \\
    $(($(date +%s) - ${age})) >> "$out/samples.tsv"`}
echo "sampler start" > "$out/sampler.log"
${more}${ended ? 'echo "sampler end" >> "$out/sampler.log"' : ''}
${stopAfter === null ? '' : `(sleep ${stopAfter}; echo "sampler end" >> "$out/sampler.log"; touch "$out/stopped"
    ${trim ? 'kill "$shell"' : ''}) > /dev/null 2>&1 &`}
`;
}

function write(path, text, mode = 0o644) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
    GLib.file_set_contents(path, text);
    Gio.File.new_for_path(path).set_attribute_uint32('unix::mode', mode, Gio.FileQueryInfoFlags.NONE, null);
}

// Runs a copy of soak.sh for 5 s with a watcher poll of 1 s. roles: the sampler of each
// role. env: more environment variables. args: the roles on the command line of soak.sh. Returns the exit status, the lines of soak.log,
// the trim-result file of each role that has one, and the arguments of the fake gdb.
function soakWith(roles, env = {}, args = []) {
    const dir = GLib.dir_make_tmp('air-raid-soak-XXXXXX');
    try {
        write(`${dir}/tests/leak/soak.sh`, GLib.file_get_contents(SOAK)[1]);
        write(`${dir}/tests/gnome/Containerfile.fedora44-systemd`, '');
        write(`${dir}/tests/gnome/run-systemd.sh`, RUN_SYSTEMD, 0o755);
        for (const [role, options] of Object.entries(roles))
            write(`${dir}/tests/gnome/sampler-${role}.sh`, sampler(options));
        write(`${dir}/bin/podman`, PODMAN, 0o755);
        write(`${dir}/bin/gdb`, GDB, 0o755);
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
        });
        launcher.setenv('PATH', `${dir}/bin:${GLib.getenv('PATH')}`, true);
        launcher.setenv('GNOME_TEST_SOAK_POLL', '1', true);
        for (const [name, value] of Object.entries(env))
            launcher.setenv(name, value.replace('@', dir), true);
        const process = launcher.spawnv(['timeout', `${LIMIT_S}`, 'bash', `${dir}/tests/leak/soak.sh`, '5', ...args]);
        const [, output] = process.communicate_utf8(null, null);
        const log = `${dir}/tests/gnome/out/soak-latest/soak.log`;
        const read = path => (GLib.file_test(path, GLib.FileTest.EXISTS)
            ? new TextDecoder().decode(GLib.file_get_contents(path)[1]) : null);
        const lines = (read(log) ?? '').split('\n').filter(line => line);
        const results = Object.fromEntries(Object.keys(roles)
            .map(role => [role, read(`${dir}/tests/gnome/out/soak-latest/${role}/trim-result`)])
            .filter(([, text]) => text !== null));
        const gdbArgs = read(`${dir}/gdb-args`);
        const shellPid = (read(`${dir}/tests/gnome/out/soak-latest/updater/init-pid`) ?? '').trim();
        return {status: process.get_exit_status(), output, lines, results, gdbArgs, shellPid};
    } finally {
        removeTree(dir);
    }
}

const fails = lines => lines.filter(line => / FAIL: /.test(line));

test('the watcher reports a sampler that stopped', () => {
    const {status, output, lines} = soakWith({
        updater: {age: 0}, 'updater-unchanged': {age: 0}, control: {age: 200},
    });
    const stopped = lines.filter(line => / FAIL: control: the sampler stopped \(the last sample is \d+ s old/.test(line));
    assertEqual(stopped.length, 1, `FAIL lines for the control sampler in:\n${output}`);
    assertTrue(!lines.some(line => / FAIL: updater(-unchanged)?: the sampler stopped/.test(line)),
        `a FAIL line for a sampler that runs:\n${output}`);
    assertEqual(status, 1, 'exit status');
});

test('the watcher accepts a new sample, and an old sample after the sampler ended', () => {
    const {status, output, lines} = soakWith({
        updater: {age: 0, stopAfter: 3}, 'updater-unchanged': {age: 200, ended: true, stopAfter: 3},
        control: {age: 0, stopAfter: 3},
    });
    assertEqual(fails(lines).length, 0, `FAIL lines:\n${output}`);
    assertTrue(lines.some(line => / done; evaluate with: /.test(line)), `no done line:\n${output}`);
    assertEqual(status, 0, 'exit status');
});

test('the watcher reports a sampler that wrote no sample since the start', () => {
    // The container of the control role runs, but its sampler wrote only the header. The age
    // counts from the time the watcher registered the container. The updater samplers wrote
    // "sampler end" at once, so the age limit of 2 s does not apply to them while their
    // containers run for 3 s.
    const {status, output, lines} = soakWith({
        updater: {age: 0, ended: true, stopAfter: 3}, 'updater-unchanged': {age: 0, ended: true, stopAfter: 3},
        control: {age: null},
    }, {GNOME_TEST_SOAK_MAX_SAMPLE_AGE: '2'});
    const stopped = lines.filter(line => / FAIL: control: the sampler stopped \(no sample since the start, \d+ s ago, more than 2 s\)/.test(line));
    assertEqual(stopped.length, 1, `FAIL lines for the control sampler in:\n${output}`);
    assertTrue(!lines.some(line => / FAIL: updater(-unchanged)?: /.test(line)), `a FAIL line for a sampler that runs:\n${output}`);
    assertEqual(status, 1, 'exit status');
});

// Lines of a fake sampler that write helper.tsv. Each row: [age of the row in seconds, PID,
// poll_age_s].
const helperRows = (...rows) => `{ printf '# header\\n'; ${rows.map(([age, pid, poll]) =>
    `printf '%s\\t0\\t${pid}\\t61234\\t1.50\\t30000\\t5000\\t${poll}\\t0\\t6100\\n' $(($(date +%s) - ${age}));`)
    .join(' ')} } > "$out/helper.tsv"\n`;

test('soak.sh runs only the roles of its arguments, and shows the helper of the extension', () => {
    const helper = helperRows([0, 777, 10]);
    const {status, output, lines} = soakWith({
        extension: {age: 0, stopAfter: 3, more: helper}, control: {age: 0, stopAfter: 3},
    }, {}, ['extension', 'control']);
    assertEqual(status, 0, `exit status; output:\n${output}`);
    assertTrue(lines.some(line => / start: 5 s, roles extension control, /.test(line)), `the roles in:\n${output}`);
    assertTrue(lines.some(line => /; extension helper PID 777, PSS 61234 KB, CPU 1\.50 s/.test(line)),
        `the helper in:\n${output}`);
    assertTrue(!/updater/.test(lines.join('\n')), `no updater in:\n${output}`);
});

// Runs the roles extension and control for 3 s, with these rows in helper.tsv. more: more
// lines of the fake sampler.
const watchHelper = (rows, more = '') => soakWith({
    extension: {age: 0, stopAfter: 3, more: helperRows(...rows) + more}, control: {age: 0, stopAfter: 3},
}, {}, ['extension', 'control']);

test('the watcher stops the soak when the helper of the extension is gone or does not poll', () => {
    const cases = [
        ['no helper for 200 s', [[200, 777, 10], [0, 0, 10]], /FAIL: extension: no helper for 20\d s/],
        ['a blank PID for 200 s', [[200, 777, 10], [0, '', 10]], /FAIL: extension: no helper for 20\d s/],
        ['a PID that is a text for 200 s', [[200, 777, 10], [0, 'x', 10]], /FAIL: extension: no helper for 20\d s/],
        ['no helper for 100 s', [[100, 777, 10], [0, 0, 10]], null],
        ['no poll for 151 s', [[0, 777, 151]], /FAIL: extension: the helper does not poll \(last poll 151 s ago/],
        ['a poll 150 s ago', [[0, 777, 150]], null],
        ['no feeds.json', [[0, 777, '']], /FAIL: extension: the helper does not poll \(last poll unknown s ago/],
    ];
    for (const [name, rows, expected] of cases) {
        const {status, output, lines} = watchHelper(rows);
        assertEqual(fails(lines).length > 0, expected !== null, `${name}: a FAIL line in:\n${output}`);
        if (expected) assertTrue(lines.some(line => expected.test(line)), `${name}: ${expected} in:\n${output}`);
        assertEqual(status, expected ? 1 : 0, `${name}: exit status`);
    }
});

test('the watcher logs a NOTE for a new PID of the helper', () => {
    const later = `(sleep 2; ${helperRows([0, 888, 10]).trim()}) > /dev/null 2>&1 &\n`;
    const {status, output, lines} = watchHelper([[0, 777, 10]], later);
    assertEqual(lines.filter(line => / NOTE: extension: the helper PID changed: 777 -> 888$/.test(line)).length, 1, output);
    assertEqual(status, 0, 'exit status');
});

test('soak.sh refuses a wrong list of roles', () => {
    const wrong = [['extension'], ['control'], ['updater', 'extension'], ['extension', 'extension', 'control'],
        ['helper', 'control']];
    for (const args of wrong) {
        const {status, output, lines} = soakWith({}, {}, args);
        assertEqual(status, 2, `exit status for ${args}; output:\n${output}`);
        assertEqual(lines.length, 0, `soak.log for ${args}`);
    }
});

// A fake launcher that is still starting when soak.sh gets SIGTERM. Like run-systemd.sh, it
// names its container gnome-air-raid-map-<name with / as ->-<PID>. On SIGTERM it creates its
// container (podman run -d was in progress) before it ends, and it never writes the file
// "container", so soak.sh has no name to remove. The fake podman records the created and the
// removed names.
const SLOW_RUN_SYSTEMD = `#!/bin/bash
here=$(cd "$(dirname "$0")" && pwd)
out=$here/out/$GNOME_TEST_OUT_NAME
mkdir -p "$out"
trap 'echo "gnome-air-raid-map-\${GNOME_TEST_OUT_NAME//\//-}-$$" >> "$here/../../created"; exit 143' TERM
touch "$out/starting"
sleep 30 &
wait $!
`;

// Runs a copy of soak.sh with the fake launcher runSystemd, waits until 3 files named marker
// are in the output folders, sends SIGTERM to soak.sh, and waits for it. Then it waits
// afterS s more, for a process that survived. Returns the exit status, the output, and the
// sorted lines of "created" and "removed" (the names that the fake podman has).
function termWith(runSystemd, marker, afterS) {
    const dir = GLib.dir_make_tmp('air-raid-soak-XXXXXX');
    try {
        write(`${dir}/tests/leak/soak.sh`, GLib.file_get_contents(SOAK)[1]);
        write(`${dir}/tests/gnome/Containerfile.fedora44-systemd`, '');
        write(`${dir}/tests/gnome/run-systemd.sh`, runSystemd, 0o755);
        write(`${dir}/bin/podman`, PODMAN, 0o755);
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
        });
        launcher.setenv('PATH', `${dir}/bin:${GLib.getenv('PATH')}`, true);
        const script = `bash "${dir}/tests/leak/soak.sh" 5 & soak=$!
for ((i = 0; i < 100; i++)); do
    [ "$(find "${dir}/tests/gnome/out" -name ${marker} 2> /dev/null | wc -l)" -ge 3 ] && break
    sleep 0.1
done
kill -TERM $soak
wait $soak
status=$?
sleep ${afterS}
exit $status`;
        const process = launcher.spawnv(['timeout', `${LIMIT_S}`, 'bash', '-c', script]);
        const [, output] = process.communicate_utf8(null, null);
        const read = path => (GLib.file_test(path, GLib.FileTest.EXISTS)
            ? new TextDecoder().decode(GLib.file_get_contents(path)[1]) : '');
        const names = text => text.split('\n').filter(line => line).sort();
        return {
            status: process.get_exit_status(), output,
            created: names(read(`${dir}/created`)), removed: names(read(`${dir}/removed`)),
        };
    } finally {
        removeTree(dir);
    }
}

test('SIGTERM during the start removes the containers that the launchers create, also unregistered ones', () => {
    const {status, output, created, removed} = termWith(SLOW_RUN_SYSTEMD, 'starting', 0);
    assertEqual(created.length, 3, `containers that the launchers created; output:\n${output}`);
    assertTrue(created.every(name => /^gnome-air-raid-map-soak-\d{8}-\d{6}-\d+-(updater|updater-unchanged|control)-\d+$/.test(name)),
        `names of the created containers: ${created}`);
    assertEqual(removed.join(' '), created.join(' '), `removed containers; output:\n${output}`);
    assertEqual(status, 143, 'exit status of soak.sh');
});

// The launcher starts a child (a bash), and the child starts a grandchild that creates the
// container 1 s later, as the podman run of run-systemd.sh does. A kill of the launcher and
// its direct children leaves the grandchild alive. soak.sh stops the whole process group.
const DEEP_RUN_SYSTEMD = `#!/bin/bash
here=$(cd "$(dirname "$0")" && pwd)
out=$here/out/$GNOME_TEST_OUT_NAME
mkdir -p "$out"
bash -c '( touch "$1/grandchild"; sleep 1; echo "$2" >> "$3" ) & wait' child "$out" \
    "gnome-air-raid-map-\${GNOME_TEST_OUT_NAME//\//-}-$$" "$here/../../created" &
wait
`;

test('SIGTERM during the start stops the grandchildren of the launchers too', () => {
    const {status, output, created, removed} = termWith(DEEP_RUN_SYSTEMD, 'grandchild', 2);
    assertEqual(created.join(' '), '', `containers that a grandchild created after the stop; output:\n${output}`);
    assertEqual(removed.join(' '), '', 'removed containers');
    assertEqual(status, 143, 'exit status of soak.sh');
});

// The sampler runs in the container, and the image has no gdb. So soak.sh answers the trim
// requests with the gdb of the host: it attaches to the host PID of gnome-shell, uses the
// libraries of the container (sysroot), calls malloc_trim(0) and detaches.
test('the watcher calls malloc_trim(0) in gnome-shell for the trim request of a sampler', () => {
    const {status, output, lines, results, gdbArgs, shellPid} = soakWith({
        updater: {age: 0, stopAfter: 3, trim: true}, 'updater-unchanged': {age: 0, stopAfter: 3},
        control: {age: 0, stopAfter: 3},
    }, {GNOME_TEST_SOAK_GDB: '@/bin/gdb'});
    assertEqual(results.updater, '17\tok\tmalloc_trim returned 1\n', `trim-result of the updater; soak.log:\n${output}`);
    assertEqual(Object.keys(results).length, 1, 'trim-result files');
    const args = (gdbArgs ?? '').split('\n');
    assertTrue(/^[0-9]+$/.test(shellPid), `the PID of the fake gnome-shell: ${shellPid}`);
    for (const arg of ['-batch', '-p', shellPid, `set sysroot /proc/${shellPid}/root`, 'call (int) malloc_trim(0)', 'detach'])
        assertTrue(args.includes(arg), `gdb argument "${arg}" in:\n${gdbArgs}`);
    assertTrue(lines.some(line => / updater: malloc_trim\(0\) in gnome-shell: ok: malloc_trim returned 1$/.test(line)),
        `the trim line in soak.log:\n${lines.join('\n')}`);
    assertEqual(status, 0, 'exit status');
});

// host_pid reads the NSpid line of each status file of the proc folder. A process can exit
// after the glob and before cat opens its status file. The fake proc folder has such a
// file (1/status, a link to nothing) before the status file of gnome-shell. gnome-shell
// has the container PID 55 and the host PID 8888, in the PID namespace of the container
// init (host PID 700).
test('the host PID scan skips a status file that is gone, and finds gnome-shell', () => {
    const proc = GLib.dir_make_tmp('air-raid-proc-XXXXXX');
    const link = (path, target) => {
        GLib.mkdir_with_parents(GLib.path_get_dirname(`${proc}/${path}`), 0o700);
        Gio.File.new_for_path(`${proc}/${path}`).make_symbolic_link(target, null);
    };
    try {
        link('1/status', 'gone');
        link('700/ns/pid', 'pid:[4026532001]');
        link('8888/ns/pid', 'pid:[4026532001]');
        GLib.file_set_contents(`${proc}/8888/status`, 'Name:\tgnome-shell\nNSpid:\t8888\t55\n');
        const {results, gdbArgs} = soakWith({
            updater: {age: 0, stopAfter: 3, trim: true, pids: {init: 700, shell: 55}},
            'updater-unchanged': {age: 0, stopAfter: 3}, control: {age: 0, stopAfter: 3},
        }, {GNOME_TEST_SOAK_GDB: '@/bin/gdb', GNOME_TEST_SOAK_PROC: proc});
        assertEqual(results.updater, '17\tok\tmalloc_trim returned 1\n', 'trim-result of the updater');
        const args = (gdbArgs ?? '').split('\n');
        assertEqual(args[args.indexOf('-p') + 1], '8888', `the PID of gdb in:\n${gdbArgs}`);
    } finally {
        removeTree(proc);
    }
});

test('a trim request fails with the reason when gdb is not installed on the host', () => {
    const {results, gdbArgs} = soakWith({
        updater: {age: 0, stopAfter: 3, trim: true}, 'updater-unchanged': {age: 0, stopAfter: 3},
        control: {age: 0, stopAfter: 3},
    }, {GNOME_TEST_SOAK_GDB: 'gdb-not-installed'});
    assertEqual(results.updater, '17\tfail\tgdb-not-installed is not installed on the host\n', 'trim-result');
    assertEqual(gdbArgs, null, 'a gdb ran');
});

// The GC probe of tests/gnome/soak-sampler.sh. The sampler runs on the host in a temporary
// folder with a fake id, getent, runuser, systemctl, gdbus, journalctl and sleep, so it
// needs no container and no gnome-shell, and its journal cursors are in that folder. The
// fake gnome-shell is a sleep process. The fake gdbus counts its calls (6 for each try of a
// probe: 2 Evals for each of 3 collections) and, at the calls in the lists, it changes the
// InvocationID of the updater service (bump) or its ActiveState (activate, idle), as a run
// of the updater does, or it stops the fake gnome-shell service (restart: MainPID 0). The
// fake systemctl gives the LoadState "loaded" for the updater service when it exists, and
// "not-found" in the control container. With FAILED_READ, its first read with LoadState
// (the start read of the first try) fails: it prints no line, as systemctl does when the
// bus or the user manager does not answer. The fake sleep takes 10 ms, and it answers the trim request of the sampler with TRIM_RESULT, as
// tests/leak/soak.sh does.
const SAMPLER = GLib.filename_from_uri(
    GLib.Uri.resolve_relative(import.meta.url, '../gnome/soak-sampler.sh', GLib.UriFlags.NONE))[0];
const REAL_SLEEP = GLib.find_program_in_path('sleep');
const FAKES = {
    id: 'echo 1000',
    getent: 'echo tester:x:1000:1000::/home/tester:/bin/bash',
    journalctl: 'exit 0',
    // runuser -u tester -- env -i VAR=value ... command args: runs the command.
    runuser: 'shift 5; while [[ $1 == *=* ]]; do shift; done; exec "$@"',
    // The arguments of sleep show where the sampler is: only its waits for a poll have 1 s.
    // AGE: at the third call, the last poll is 60 s old. HELPER_POLLS: the helper polls when
    // the sampler waits for a poll, that is before the Evals of each try.
    sleep: `if [ "$AGE" = 1 ]; then
            echo >> "$STATE/naps"
            [ "$(wc -l < "$STATE/naps")" != 3 ] || touch -d '60 seconds ago' "$FEEDS"
        fi
        tries=$(grep -c 'GC probe try' "$OUT/sampler.log")
        if [ "$HELPER_POLLS" = 1 ] && [ "$1" = 1 ] && [ "$(cat "$STATE/calls" 2> /dev/null || echo 0)" = $((6 * tries)) ]; then
            echo 1 > "$FEEDS"
        fi
        id=$(cut -f1 "$OUT/trim-request" 2> /dev/null) && printf '%s\\t%s\\n' "$id" "$TRIM_RESULT" > "$OUT/trim-result"
        exec ${REAL_SLEEP} 0.01`,
    // systemctl poweroff --no-block, or systemctl --user show <options> <unit>.
    systemctl: `[ "$1" != poweroff ] || exit 0
        shift 2
        props=() value=0 unit=
        while [ $# -gt 0 ]; do
            case $1 in
                --timestamp=*) ;;
                --value) value=1 ;;
                -p) props+=("$2"); shift ;;
                -p*) props+=("\${1#-p}") ;;
                *) unit=$1 ;;
            esac
            shift
        done
        if [ -n "$FAILED_READ" ] && [[ " \${props[*]} " == *" LoadState "* ]] &&
            mkdir "$STATE/failed-read" 2> /dev/null; then
            echo 'Failed to connect to bus: Connection refused' >&2
            exit 1
        fi
        for prop in "\${props[@]}"; do
            case $unit:$prop in
                gnome-test-shell.service:ControlGroup) v=$FAKE_CGROUP ;;
                gnome-test-shell.service:MainPID) v=$(cat "$STATE/pid" 2> /dev/null || echo "$FAKE_SHELL_PID") ;;
                gnome-air-raid-map.service:InvocationID) v=$(cat "$STATE/id" 2> /dev/null) ;;
                gnome-air-raid-map.service:ActiveState) v=$(cat "$STATE/active" 2> /dev/null) ;;
                gnome-air-raid-map.service:LoadState) if [ -e "$STATE/id" ]; then v=loaded; else v=not-found; fi ;;
                *) v= ;;
            esac
            if [ $value = 1 ]; then printf '%s\\n' "$v"; else printf '%s=%s\\n' "$prop" "$v"; fi
        done`,
    // The Eval of covered.js does not count.
    gdbus: `if [[ $* == *BackgroundActor* ]]; then echo "(true, '$COVERED')"; exit; fi
        n=$(($(cat "$STATE/calls" 2> /dev/null || echo 0) + 1))
        echo $n > "$STATE/calls"
        for c in $BUMP; do [ "$c" != $n ] || echo "bump-$n" > "$STATE/id"; done
        for c in $ACTIVATE; do [ "$c" != $n ] || echo activating > "$STATE/active"; done
        for c in $IDLE; do [ "$c" != $n ] || echo inactive > "$STATE/active"; done
        for c in $RESTART; do [ "$c" != $n ] || echo 0 > "$STATE/pid"; done
        for c in $POLL; do [ "$c" != $n ] || echo $n > "$FEEDS"; done
        echo "(true, 'true')"`,
    // GONE: the helper ends just before the sampler reads its memory. DRAW: the helper polls
    // at that number of such reads, from the first.
    awk: `if [[ $* == *Pss_Shmem*/smaps_rollup ]]; then
            file=\${!#}
            if tr '\\0' ' ' < "\${file%/*}/cmdline" | grep -q renderer/main.js; then
                echo read >> "$STATE/reads"
                [ "$(wc -l < "$STATE/reads")" -gt "$DRAW" ] || touch -d '30 seconds ago' "$FEEDS"
                if [ "$GONE" = 1 ]; then
                    pid=\${file#/proc/}
                    kill -KILL "\${pid%/*}"
                    while [ -s "\${file%/*}/cmdline" ] && [ -n "$(tr -d '\\0' < "\${file%/*}/cmdline")" ]; do :; done
                fi
            fi
        fi
        exec ${GLib.find_program_in_path('awk')} "$@"`,
};

// Runs one GC probe of the sampler. updater: the updater service exists (the control
// container has none). bump, activate, idle, restart: the calls of the fake gdbus that
// change the services. failedRead: the first start read fails. trim: the
// answer to the trim request. extension: the role is "extension"; feeds: its helper has
// saved its feeds, and feedsText is the text; helperPolls: it polls when the sampler waits for
// that; poll: the calls of the fake gdbus that save the feeds again; covered: the result of
// covered.js; age, gone, draw: see the fake sleep and the fake awk; helpers: the
// number of helper processes in the control group of the Shell service. journalFails: each
// journalctl fails. Returns the lines of gc.tsv (without the header), the number of gdbus
// calls, the lines of sampler.log, the rows of samples.tsv, helper.tsv (null: no file), and
// the PIDs of the helpers.
function probeWith({updater = true, bump = [], activate = [], idle = [], restart = [], failedRead = false,
    trim = 'ok\tmalloc_trim returned 1', extension = false, feeds = true, feedsText = '{"error":""}',
    helperPolls = true, poll = [], covered = 'true', age = false, gone = false, draw = 0, helpers = 0,
    journalFails = false} = {}) {
    const dir = GLib.dir_make_tmp('air-raid-sampler-XXXXXX');
    const shell = new Gio.Subprocess({argv: [REAL_SLEEP, '60'], flags: Gio.SubprocessFlags.NONE});
    shell.init(null);
    const processes = [];
    try {
        GLib.mkdir_with_parents(`${dir}/state`, 0o700);
        GLib.mkdir_with_parents(`${dir}/out`, 0o700);
        GLib.mkdir_with_parents(`${dir}/cursors`, 0o700);
        if (updater) {
            GLib.file_set_contents(`${dir}/state/id`, 'start\n');
            GLib.file_set_contents(`${dir}/state/active`, 'inactive\n');
        }
        for (const [name, body] of Object.entries(FAKES))
            write(`${dir}/bin/${name}`, `#!/bin/bash\n${body}\n`, 0o755);
        if (journalFails) write(`${dir}/bin/journalctl`, '#!/bin/bash\nexit 1\n', 0o755);
        const feedsPath = `${dir}/run/gnome-air-raid-map@p5ych0.github.io/feeds.json`;
        GLib.mkdir_with_parents(GLib.path_get_dirname(feedsPath), 0o700);
        if (feeds) GLib.file_set_contents(feedsPath, feedsText);
        // The arguments of the real helper, without the poll. gnome-shell is in the group too.
        const main = `${dir}/gnome-air-raid-map@p5ych0.github.io/renderer/main.js`;
        write(main, 'read -r');
        for (let i = 0; i < helpers; i++)
            processes.push(Gio.Subprocess.new(['bash', main, 'uuid'], Gio.SubprocessFlags.STDIN_PIPE));
        const helperPids = processes.map(process => process.get_identifier());
        write(`${dir}/cgroup/shell/cgroup.procs`, `${[shell.get_identifier(), ...helperPids].join('\n')}\n`);
        write(`${dir}/cgroup/shell/memory.current`, '1000\n');
        write(`${dir}/cgroup/shell/cpu.stat`, 'usage_usec 5000\n');
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE,
        });
        const env = {
            PATH: `${dir}/bin:${GLib.getenv('PATH')}`, OUT: `${dir}/out`, STATE: `${dir}/state`,
            FAKE_SHELL_PID: shell.get_identifier(), BUMP: bump.join(' '), ACTIVATE: activate.join(' '),
            IDLE: idle.join(' '), RESTART: restart.join(' '), FAILED_READ: failedRead ? '1' : '', TRIM_RESULT: trim,
            GNOME_TEST_SOAK_OUT: `${dir}/out`, FEEDS: feedsPath, POLL: poll.join(' '),
            HELPER_POLLS: extension && feeds && helperPolls ? '1' : '', COVERED: covered, AGE: age ? '1' : '',
            GONE: gone ? '1' : '', DRAW: `${draw}`,
            GNOME_TEST_SOAK_ROLE: extension ? 'extension' : 'updater', GNOME_TEST_SOAK_RUNTIME: `${dir}/run`,
            GNOME_TEST_SOAK_CGROUPS: `${dir}/cgroup`, FAKE_CGROUP: helpers ? '/shell' : '',
            GNOME_TEST_SOAK_CURSOR_DIR: `${dir}/cursors`, GNOME_TEST_SOAK_POWEROFF: '0',
            // The probe starts 2 s after the sampler and may end after it: no margin.
            GNOME_TEST_SOAK_GC_INTERVAL: '2', GNOME_TEST_SOAK_PROBE_MARGIN: '0',
        };
        for (const [name, value] of Object.entries(env)) launcher.setenv(name, value, true);
        const process = launcher.spawnv(['timeout', '60', 'bash', SAMPLER, '3']);
        const [, output] = process.communicate_utf8(null, null);
        const read = path => (GLib.file_test(path, GLib.FileTest.EXISTS)
            ? new TextDecoder().decode(GLib.file_get_contents(path)[1]) : '');
        const lines = path => read(path).split('\n').filter(line => line);
        return {
            output, status: process.get_exit_status(),
            gc: lines(`${dir}/out/gc.tsv`).filter(line => !line.startsWith('#')).map(line => line.split('\t')),
            calls: Number(read(`${dir}/state/calls`) || 0),
            log: lines(`${dir}/out/sampler.log`),
            reads: lines(`${dir}/state/reads`).length,
            samples: lines(`${dir}/out/samples.tsv`).slice(1).map(line => line.split('\t')),
            helper: GLib.file_test(`${dir}/out/helper.tsv`, GLib.FileTest.EXISTS)
                ? lines(`${dir}/out/helper.tsv`).map(line => line.split('\t')) : null,
            helperPids,
        };
    } finally {
        for (const process of processes) process.force_exit();
        shell.force_exit();
        removeTree(dir);
    }
}
// The columns of gc.tsv: 3 is "collected", 4 is gc_passes, 5 is trim.
const overlaps = log => log.filter(line => / an updater run overlapped it; the sample is discarded$/.test(line));

test('a probe without an updater run in it makes one try and one line', () => {
    const {output, gc, calls, log} = probeWith();
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0].slice(3, 6).join(' '), 'true,true,true 3 ok', 'collected, passes, trim');
    assertEqual(calls, 6, 'Evals');
    assertEqual(overlaps(log).length, 0, `sampler.log:\n${log.join('\n')}`);
});

test('a new InvocationID during the probe discards the sample, and the second try is the sample', () => {
    const {output, gc, calls, log} = probeWith({bump: [3]});
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0].slice(3, 6).join(' '), 'true,true,true 3 ok', 'collected, passes, trim');
    assertEqual(calls, 12, 'Evals: two tries');
    assertEqual(overlaps(log).length, 1, `sampler.log:\n${log.join('\n')}`);
    assertTrue(/ try 1 of 3 took \d+ s: /.test(overlaps(log)[0]), `the try and its duration in:\n${log.join('\n')}`);
});

test('an updater run that is active at the end or at the start of a try discards the sample', () => {
    // The run is active from the 3rd Eval and ends at the first Eval of the second try. So
    // the run is active at the end of try 1 and at the start of try 2, and try 3 is the sample.
    const {output, gc, calls, log} = probeWith({activate: [3], idle: [7]});
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0][3], 'true,true,true', 'collected');
    assertEqual(calls, 18, 'Evals: three tries');
    assertEqual(overlaps(log).length, 2, `sampler.log:\n${log.join('\n')}`);
});

test('three overlaps give a line with "updater overlap" in place of the collections', () => {
    const {output, gc, calls, log} = probeWith({bump: [3, 9, 15]});
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0][3], 'updater overlap', 'collected');
    assertEqual(calls, 18, 'Evals: three tries');
    assertEqual(overlaps(log).length, 3, `sampler.log:\n${log.join('\n')}`);
});

test('a shell restart and three overlaps give both reasons in "collected"', () => {
    // The fake gnome-shell service stops in the last try.
    const {output, gc, calls} = probeWith({bump: [3, 9, 15], restart: [16]});
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0][3], 'shell restarted,updater overlap', 'collected');
    assertEqual(calls, 18, 'Evals: three tries');
});

test('a start read that fails discards the sample', () => {
    const {output, gc, calls, log} = probeWith({failedRead: true});
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0][3], 'true,true,true', 'collected');
    assertEqual(calls, 12, 'Evals: two tries');
    assertEqual(overlaps(log).length, 1, `sampler.log:\n${log.join('\n')}`);
    assertTrue(/ try 1 of 3 took \d+ s: /.test(overlaps(log)[0]), `the try and its duration in:\n${log.join('\n')}`);
});

// A failed trim fails the probe anyway. Another try would only hide the reason.
test('a try with a failed trim is the result, also when an updater run overlapped it', () => {
    const {output, gc, calls, log} = probeWith({bump: [3], trim: 'fail\tgdb is not installed on the host'});
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0].slice(3, 7).join(' | '), 'true,true,true | 3 | fail | gdb is not installed on the host',
        'collected, passes, trim, trim_detail');
    assertEqual(calls, 6, 'Evals: one try');
    assertEqual(overlaps(log).length, 0, `sampler.log:\n${log.join('\n')}`);
});

test('the control container, with no updater service, makes one try', () => {
    const {output, gc, calls, log} = probeWith({updater: false, bump: [3]});
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0][3], 'true,true,true', 'collected');
    assertEqual(calls, 6, 'Evals');
    assertEqual(overlaps(log).length, 0, `sampler.log:\n${log.join('\n')}`);
});

// The extension has no service. Its helper saves feeds.json after each poll, and draws then.
test('extension: a poll of the helper during the probe discards the sample', () => {
    const {output, gc, calls, log} = probeWith({updater: false, extension: true, poll: [3]});
    assertEqual(gc.length, 1, `lines of gc.tsv; output:\n${output}`);
    assertEqual(gc[0].slice(3, 6).join(' '), 'true,true,true 3 ok', 'collected, passes, trim');
    assertEqual(calls, 12, 'Evals: two tries');
    assertEqual(overlaps(log).length, 1, `sampler.log:\n${log.join('\n')}`);
});

test('extension: a probe without a poll in it makes one try', () => {
    const {gc, calls} = probeWith({updater: false, extension: true});
    assertEqual(gc.length, 1, 'lines of gc.tsv');
    assertEqual(gc[0][3], 'true,true,true', 'collected');
    assertEqual(calls, 6, 'Evals');
});

test('extension: a helper that lives but does not poll any more gives a bad probe', () => {
    const {gc, calls, log} = probeWith({updater: false, extension: true, helpers: 1, helperPolls: false});
    assertEqual(gc[0]?.[3], 'no poll', 'collected');
    assertEqual(calls, 18, 'Evals: three tries');
    assertEqual(log.filter(line => / no poll before it; the sample is discarded$/.test(line)).length, 3, log.join('\n'));
});

test('extension: gc.tsv shows if every wallpaper actor has a map, for this role only', () => {
    for (const covered of ['true', 'false'])
        assertEqual(probeWith({updater: false, extension: true, covered}).gc[0].slice(28).join(), covered);
    assertEqual(probeWith().gc[0].length, 28, 'columns of the updater');
});

test('samples.tsv and each step of a probe have the SwapPss of gnome-shell', () => {
    const {samples, gc} = probeWith();
    assertTrue(/^\d+$/.test(samples[0][14]), `samples.tsv: ${samples[0].join()}`);
    for (const column of [11, 16, 21, 26]) assertTrue(/^\d+$/.test(gc[0][column]), `gc.tsv, column ${column}: ${gc[0].join()}`);
});

test('extension: without the saved feeds, the sampler cannot see a poll, so the probe fails', () => {
    const {gc, calls} = probeWith({updater: false, extension: true, feeds: false});
    assertEqual(gc[0]?.[3], 'no poll', 'collected');
    assertEqual(calls, 18, 'Evals: three tries');
});

test('extension: helper.tsv has one row for each helper process in the Shell service', () => {
    const {helper, helperPids, output} = probeWith({updater: false, extension: true, helpers: 2});
    assertEqual(helper[0].join(' '), '# epoch elapsed_s helper_pid helper_pss_kb helper_cpu_s helper_pss_anon_kb ' +
        'helper_pss_shmem_kb poll_age_s feed_error runtime_kb helper_swap_pss_kb',
        `output:\n${output}`);
    assertEqual(helper.slice(1).map(row => row[2]).sort().join(' '), helperPids.sort().join(' '), 'PIDs');
    for (const [epoch, elapsed, , pss, cpu, anon, shmem, , , runtime, swap] of helper.slice(1)) {
        assertTrue(Number(epoch) > 1e9 && /^\d$/.test(elapsed), `time: ${epoch} ${elapsed}`);
        assertTrue(Number(anon) > 0 && Number(pss) > Number(anon), `PSS: ${pss}, anonymous part: ${anon}`);
        assertTrue(/^\d+$/.test(shmem), `shmem part: ${shmem}`);
        assertTrue(/^\d+$/.test(swap), `SwapPss: ${swap}`);
        assertTrue(Number(runtime) > 0, `runtime folder: ${runtime}`);
        assertTrue(/^\d+\.\d\d$/.test(cpu), `CPU time: ${cpu}`);
    }
});

test('extension: without a helper, the row has the PID 0 and no values', () => {
    const {helper} = probeWith({updater: false, extension: true});
    assertEqual(helper.length, 2, 'lines of helper.tsv');
    assertEqual(helper[1].slice(2, 7).join(','), '0,,,,', 'PID, PSS, CPU time, anonymous PSS, shmem PSS');
});

test('extension: a helper that ends during the read gives no row with blank values', () => {
    const {helper, reads} = probeWith({updater: false, extension: true, helpers: 1, gone: true});
    assertEqual(reads, 1, 'reads of the memory of the helper');
    assertEqual(helper.length, 2, 'lines of helper.tsv');
    assertEqual(helper[1].slice(2, 7).join(','), '0,,,,', 'PID and values');
});

test('extension: helper.tsv shows an error in a feed', () => {
    const error = feedsText => probeWith({updater: false, extension: true, helperPolls: false, feedsText}).helper[1][8];
    assertEqual(error('{"alerts":{"error":""},"threats":{"error":""}}'), '0');
    assertEqual(error('{"alerts":{"error":""},"threats":{"error":"HTTP 502"}}'), '1');
    for (const text of ['', '{"alerts":{"error":""},"thr', '{"alerts":{"error":""}}', '{"alerts":{"error":""},"threats":{"error":null}}'])
        assertEqual(error(text), '', `not readable: ${text}`);
    assertEqual(probeWith({updater: false, extension: true, feeds: false}).helper[1].slice(7, 9).join(), ',', 'no file');
});

test('extension: the sampler does not sample the helper just after a poll, when it draws', () => {
    // The feeds are new at the start, and 60 s old after 3 fake seconds.
    const options = {updater: false, extension: true, helpers: 1, helperPolls: false};
    const old = Number(probeWith({...options, age: true}).helper[1][7]);
    assertTrue(old >= 60 && old < 70, `poll_age_s: ${old}`);
    // The feeds stay new: a row comes after 10 fake seconds.
    assertEqual(probeWith(options).helper.length, 2, 'lines of helper.tsv');
    // A poll during the read: the sampler reads again.
    const {helper, reads} = probeWith({...options, age: true, draw: 1});
    assertEqual(reads, 2, 'reads of the memory of the helper');
    assertEqual(helper.length, 2, 'lines of helper.tsv');
    assertTrue(Number(helper[1][7]) < 60, `poll_age_s: ${helper[1][7]}`);
});

test('extension: polls during both reads give no row, and a line in sampler.log', () => {
    const {helper, reads, log} = probeWith({updater: false, extension: true, helpers: 1, helperPolls: false, age: true, draw: 2});
    assertEqual(reads, 2, 'reads of the memory of the helper');
    assertEqual(helper.length, 1, 'lines of helper.tsv');
    assertEqual(log.filter(line => / no helper sample: a poll came during both reads$/.test(line)).length, 1, log.join('\n'));
});

test('the other roles have no helper.tsv', () => {
    assertEqual(probeWith({helpers: 1}).helper, null);
});

test('a journal read that fails gives no line count', () => {
    assertEqual(probeWith({journalFails: true}).samples[0][12], '');
    assertEqual(probeWith().samples[0][12], '0');
});

await run();
