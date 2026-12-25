# Scenario: how long an update stops GNOME Shell (sourced by session.sh; extension-lib.sh has the
# shared functions). Run it alone on a quiet computer: other work makes the times longer.
# The scripted helper sends the same picture again and again. The Shell uploads it each time.
# 1. 100 updates after the first two, at 1920x1080 and at 3840x2160: the time from the message
#    to the end of the upload, against goal 3 of 2026-12-24-shell-extension-design.md.
# 2. Two equal monitors and a third one: two uploads for each update, at least 50 ms apart.
# Prints "ok <check>" or "FAILED <check>" for each check, and "#" lines with the times and the
# load of the computer.
. "$HERE/extension-lib.sh"

load() { echo "# load of the computer ($(nproc) processors): $(cat /proc/loadavg)"; }

# message <width> <height> <monitor>...: makes the picture, and prints its message.
message() {
    local width=$1 height=$2 path=$FRAMES/$1x$2.rgb
    shift 2
    gray_file "$path" $((width * 3 * height)) 200
    local IFS=,
    printf '{"path":"%s","width":%s,"height":%s,"stride":%s,"monitors":[%s]}\n' \
        "$path" "$width" "$height" $((width * 3)) "$*"
}

# measure <updates> <message>...: sends the messages in turn. Then test.times has [start, end] in
# ms of the work for each message, and test.uploads the same for each upload.
measure() {
    local updates=$1 i
    shift
    {
        echo redraw
        for ((i = 0; i < updates; i++)); do printf '%s\n' "$@"; done
        echo '{}'
    } > "$SCRIPT.txt"
    rm -f "$SCRIPT.log"
    turn_on && record || return 1
    shell_eval '{
        const {GLib, St} = imports.gi, renderer = test.extension()._renderer;
        const now = () => GLib.get_monotonic_time() / 1000;
        const watch = (object, method, times) => {
            const original = object[method];
            object[method] = function (...args) {
                const start = now();
                original.apply(this, args);
                times.push([start, now()]);
            };
            // mapLayer.js looks at the length of set_bytes.
            Object.defineProperty(object[method], "length", {value: original.length});
        };
        Object.assign(test, {times: [], uploads: []});
        watch(renderer, "_receive", test.times);
        watch(St.ImageContent.prototype, "set_bytes", test.uploads);
        renderer.redraw();
    } true' > /dev/null
    wait_shell 60 'test.isCurrent' && equal "$(shell_eval 'test.uploads.length')" $((updates * $#))
}

# time_limits <ms for 95 of 100> <ms for all>
time_limits() {
    # The last time is the one of {}.
    [ "$(shell_eval "{
        const times = test.times.slice(2, -1).map(([start, end]) => end - start).sort((a, b) => a - b);
        const [median, high, largest] = [49, 94, 99].map(i => times[i].toFixed(1) + ' ms');
        test.result = '# 100 updates: median ' + median + ', 95th value ' + high + ' (limit $1), largest ' +
            largest + ' (limit $2)';
        times.length === 100 && times[94] < $1 && times[99] < $2;
    }")" = true ]
    local code=$?
    shell_eval 'test.result' | tr -d '"'
    return $code
}

# layout <virtual-monitor ...>: $rects gets the monitors of the Shell, one for each line.
layout() {
    stop_shell
    start_shell "$@" && prepare_shell || return 1
    rects=$(shell_eval 'Main.layoutManager.monitors.map(({x, y, width, height}) => ({x, y, width, height}))' |
        grep -o '{[^}]*}')
}

# timing <width> <height> <ms for 95 of 100> <ms for all>
timing() {
    layout "$1x$2" || exit 1
    load
    check "$1x$2: 102 updates" measure 102 "$(message "$1" "$2" "$rects")"
    check "$1x$2: the times" time_limits "$3" "$4"
    load
    # Without this, GNOME starts the extension together with the next Shell.
    turn_off
}

cp "$HERE/scenarios/scripted-helper.js" "$INSTALLED/renderer/main.js"
# The runtime folder of a real session is a RAM disk.
mkdir -p "$FRAMES"
mount -t tmpfs -o size=100m,mode=700 tmpfs "$FRAMES" || exit 1
timing 1920 1080 16 50
timing 3840 2160 40 100

layout 1920x1080 1920x1080 2560x1080 || exit 1
mapfile -t rects <<< "$rects"
check 'three monitors, two of them equal: two uploads for each update' measure 10 \
    "$(message 1920 1080 "${rects[0]}" "${rects[1]}")" "$(message 2560 1080 "${rects[2]}")"
check 'three monitors, two of them equal: each one has its picture' equal "$(shell_eval '[test.isCovered(),
    new Set(test.maps().map(a => a.content)).size]')" '[true,2]'
gap=$(shell_eval 'Math.min(...test.uploads.slice(1).map(([start], i) => start - test.uploads[i][1]))')
echo "# shortest time between two uploads: ${gap%.*} ms"
check 'at least 50 ms between two uploads' equal "$(shell_eval "$gap >= 50")" true
check 'no error of the extension in the Shell log' no_error_in_log
exit $status
