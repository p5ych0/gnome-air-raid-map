# Scenario: the GNOME Shell extension on the desktop (sourced by session.sh). run.sh builds
# the package, and this script installs it. The data comes from a local fixture server.
# 1. The map is on each monitor of the layouts of layouts.sh, and new data gives a new map.
# 2. After "disable" nothing of the extension stays. The same after 20 times off and on.
# 3. A scripted helper (scripted-helper.js) sends bad picture files, and 100 updates that
#    must not make a GSettings object or a wallpaper object in the Shell.
# The wallpaper settings stay the same, and the Shell log has no error of the extension.
# Prints "ok <check>" or "FAILED <check>" for each check, and "#" lines.
# Files: layout-<n>/ has screen.png (screenshot), picture.png and layout.json (frame-png.js).
UUID=gnome-air-raid-map@p5ych0.github.io
INSTALLED=$HOME/.local/share/gnome-shell/extensions/$UUID
FRAMES=$XDG_RUNTIME_DIR/$UUID
SCRIPT=$XDG_RUNTIME_DIR/scripted-helper
FIXTURE=$XDG_RUNTIME_DIR/extension-fixture
PORT=8765
# No map has this color, so it shows where the wallpaper is visible.
WALLPAPER='#ff00ff'
status=0

# check <name> <command...>: runs the command, and prints the result.
check() {
    local name=$1
    shift
    if "$@"; then echo "ok $name"; else echo "FAILED $name"; status=1; fi
}

# until_ok <seconds> <command...>: waits until the command succeeds.
until_ok() {
    local i seconds=$1
    shift
    for ((i = 0; i < seconds * 4; i++)); do
        "$@" && return 0
        sleep 0.25
    done
    echo "# timeout after $seconds s: $*"
    return 1
}

# equal <actual> <expected>
equal() {
    [ "$1" = "$2" ] || { echo "# expected $2, got $1"; return 1; }
}

is_false() { ! "$@"; }

wallpaper_settings() { gsettings list-recursively org.gnome.desktop.background; }

# [m]: the pattern must not find grep itself. A process can end during the search.
no_helper() { ! grep -qs "$UUID/renderer/[m]ain.js" /proc/[0-9]*/cmdline; }
no_frames() { ! compgen -G "$FRAMES/frame-*" > /dev/null; }

# Functions in the Shell for the checks. test.isOriginal needs the extension to be off now.
prepare_shell() {
    shell_eval '
        const manager = Main.layoutManager._bgManagers[0].constructor.prototype;
        const all = actor => [actor, ...actor.get_children().flatMap(all)];
        const {Gio, Meta, St} = imports.gi;
        globalThis.test = {
            create: manager._createBackgroundActor,
            isOriginal: () => manager._createBackgroundActor === test.create,
            actors: () => all(global.stage).length,
            maps: () => all(global.stage).filter(a => a.name === "gnome-air-raid-map"),
            shown: () => test.maps().filter(a => a.content).length,
            // Each wallpaper actor shows a map: on the desktop, and in the hidden overview.
            isCovered: () => all(Main.uiGroup).filter(a => a instanceof Meta.BackgroundActor)
                .every(a => a.get_children().some(child => child.name === "gnome-air-raid-map" && child.content)),
            extension: () => Main.extensionManager.lookup("'"$UUID"'").stateObj,
            // The last picture messages of the monitors. test.last can also have a picture of the
            // old layout that the helper sent just before the redraw.
            messages: () => [...new Set(Main.layoutManager.monitors.map(m =>
                test.last[[m.x, m.y, m.width, m.height]]))],
            // Counts the calls of a method in test.counts[name], and keeps their stacks.
            counts: {},
            stacks: {},
            count(name, object, method) {
                const original = object[method];
                test.counts[name] = 0;
                test.stacks[name] = [];
                object[method] = function (...args) {
                    const {stack} = new Error();
                    // GNOME fills its app grid at any time, and makes GSettings objects for it.
                    if (!stack.includes("/appDisplay.js")) {
                        test.counts[name]++;
                        test.stacks[name].push(name + ": " + stack);
                    }
                    return original.apply(this, args);
                };
                // mapLayer.js looks at the length of set_bytes.
                Object.defineProperty(object[method], "length", {value: original.length});
            },
            countUploads: () => test.count("uploads", St.ImageContent.prototype, "set_bytes"),
            spy() {
                test.count("settings", Gio.Settings.prototype, "_init");
                test.count("backgrounds", Meta.Background.prototype, "_init");
                test.count("actors", manager, "_createBackgroundActor");
            },
        }; true' > /dev/null
}

# Records the messages of the running helper from now on. test.last has the last picture
# message of each monitor, and test.isCurrent is true after a {} that follows them.
record() {
    shell_eval '{
        const {_layer: layer, _renderer: renderer} = test.extension();
        const show = layer.show, onCurrent = renderer._onCurrent;
        Object.assign(test, {last: {}, pictures: 0, isCurrent: false});
        layer.show = message => {
            test.pictures++;
            test.isCurrent = false;
            for (const m of message.monitors) test.last[[m.x, m.y, m.width, m.height]] = message;
            return show.call(layer, message);
        };
        renderer._onCurrent = () => {
            test.isCurrent = true;
            onCurrent();
        };
    } true' > /dev/null
}

# Each monitor [x, y, width, height, scale] of $1 has a current picture at its scale.
wait_pictures() {
    wait_shell 20 "test.isCurrent && $1.every(([x, y, w, h, scale]) =>
        test.last[[x, y, w, h]]?.path.endsWith('@' + scale + '.rgb'))"
}

# The screen shows the last pictures of the helper: desktop_shows_map <folder in $OUT>.
desktop_shows_map() {
    local dir=$OUT/$1 count i messages=() try
    mkdir -p "$dir"
    for try in 1 2 3; do
        count=$(shell_eval 'test.pictures') || return 1
        messages=()
        for ((i = 0; i < $(shell_eval 'test.messages().length'); i++)); do
            messages+=("$(shell_eval "test.messages()[$i]")")
        done
        gjs -m "$HERE/scenarios/frame-png.js" "$dir" "${messages[@]}" || return 1
        sleep 0.5
        screenshot "$dir/screen.png" || return 1
        # The Shell can still write the file after the call returns.
        sleep 1
        # A poll can change the files between the two steps.
        [ "$(shell_eval 'test.pictures')" = "$count" ] && break
        echo "# $1: a new picture came during try $try"
    done
    gjs -m "$HERE/compare.js" "$dir/picture.png" "$dir/screen.png" "$dir/layout.json" |
        sed "s/^\(# \)\?/# $1: /"
    return "${PIPESTATUS[0]}"
}

# The screen has only this color. Each monitor must have scale 1.
desktop_shows_color() {
    shell_eval 'Main.layoutManager.monitors.map(m => [m.x, m.y, m.width, m.height, m.geometry_scale])' \
        > "$OUT/monitors.json"
    sleep 0.5
    screenshot "$OUT/color.png" || return 1
    sleep 1
    gjs -m "$HERE/scenarios/centered.js" "$OUT/color.png" "$OUT/monitors.json" "$1" | sed 's/^\(# \)\?/# color: /'
    return "${PIPESTATUS[0]}"
}

# "gnome-extensions enable" and "disable" call these methods of the Shell. The command can
# wait 25 s for its D-Bus service just after a start of the Shell, so it is not used here.
turn_on() {
    shell_eval "Main.extensionManager.enableExtension('$UUID')" > /dev/null
    wait_shell 10 "Main.extensionManager.lookup('$UUID').state === 1"
}

turn_off() {
    shell_eval "Main.extensionManager.disableExtension('$UUID')" > /dev/null
    wait_shell 10 "Main.extensionManager.lookup('$UUID').state !== 1"
}

# nothing_stays <name>: the state after "disable".
nothing_stays() {
    check "$1: no map actor" equal "$(shell_eval 'test.maps().length')" 0
    check "$1: the original _createBackgroundActor" equal "$(shell_eval 'test.isOriginal()')" true
    check "$1: no helper" until_ok 5 no_helper
    check "$1: no pixel file" until_ok 5 no_frames
}

# layout <n> "<scale ...>" <virtual-monitor ...>
layout() {
    local name=$1 scales=$2 expected
    shift 2
    stop_shell
    start_shell "$@" || return 1
    prepare_shell || return 1
    # GNOME turns the extension on at the start of the Shell from the second layout on.
    turn_on || return 1
    record || return 1
    # shellcheck disable=SC2086 # one argument for each scale
    expected=$(gjs -m "$HERE/scenarios/monitors.js" $scales) || return 1
    # GNOME sends no signal if the scales are those of the start, so send one here.
    shell_eval 'test.last = {}; test.isCurrent = false; Main.layoutManager.emit("monitors-changed"); true' > /dev/null
    echo "# layout $name: virtual monitors $*, expected [x, y, width, height, scale] $expected"
    wait_pictures "$expected" && desktop_shows_map "layout-$name"
}

# Layout 5 in the logical layout mode of Mutter. GNOME 51 has no other mode and no key.
logical_layout_5() {
    local code
    gsettings set org.gnome.mutter experimental-features "['scale-monitor-framebuffer']"
    layout 5l "1 2" 1920x1080 3840x2160
    code=$?
    gsettings reset org.gnome.mutter experimental-features
    return $code
}

# The red channel of a screen pixel in the alert area of the fixture, away from the symbols.
red_at_alert() {
    gjs -c 'const screen = imports.gi.GdkPixbuf.Pixbuf.new_from_file(ARGV[0]);
        print(screen.new_subpixbuf(960, 700, 1, 1).get_pixels()[0]);' "$OUT/$1/screen.png"
}

# The alerts go away, so the helper writes other pixels to the same files.
new_data() {
    local file
    shell_eval 'test.last = {}; test.isCurrent = false; true' > /dev/null
    for file in "$FIXTURE"/alerts-?.json; do echo '{"oblasts": [], "raions": []}' > "$file"; done
    wait_pictures "$1" && desktop_shows_map new-data || return 1
    echo "# new data: red $(red_at_alert layout-4) with the alert, $(red_at_alert new-data) without it"
    [ "$(red_at_alert layout-4)" -gt 150 ] && [ "$(red_at_alert new-data)" -lt 100 ]
}

# off_and_on <times>: every second time, the extension goes off before its first picture.
off_and_on() {
    local i
    for ((i = 0; i < $1; i++)); do
        turn_on || return 1
        [ $((i % 2)) -eq 0 ] || wait_shell 10 'test.isCovered()' || return 1
        turn_off || return 1
    done
}

# picture_message <path> <height of the picture> <monitor>...
picture_message() {
    local path=$1 height=$2
    shift 2
    local IFS=,
    printf '{"path":"%s","width":1920,"height":%s,"stride":5760,"monitors":[%s]}\n' "$path" "$height" "$*"
}

# gray_file <path> <bytes> <octal byte>
gray_file() { head -c "$2" /dev/zero | tr '\0' "\\$3" > "$1"; }

scripted_helper_is_gone() {
    local pid
    pid=$(sed -n '1s/^start //p' "$SCRIPT.log" 2> /dev/null)
    [ -n "$pid" ] && [ ! -e "/proc/$pid" ]
}

# bad_file <name> [<bytes>]: the Shell must not use the file, and must kill the helper.
bad_file() {
    rm -f "$FRAMES/bad.rgb"
    [ $# -eq 1 ] || gray_file "$FRAMES/bad.rgb" "$2" 377
    picture_message "$FRAMES/bad.rgb" 1080 "${RECTS[0]}" > "$SCRIPT.txt"
    rm -f "$SCRIPT.log"
    turn_on || return 1
    check "$1: the Shell kills the helper" until_ok 5 scripted_helper_is_gone
    check "$1: the Shell does not use the file" \
        equal "$(shell_eval '[test.shown(), test.counts.uploads]')" '[0,0]'
    turn_off
}

# Prints each different stack of the counted new objects as "#" lines, and fails if there is one.
no_new_objects() {
    local stacks
    equal "$(shell_eval '{ const {uploads, ...objects} = test.counts; objects; }')" \
        '{"settings":0,"backgrounds":0,"actors":0}' && return
    stacks=$(shell_eval '{ const {uploads, ...objects} = test.stacks; [...new Set(Object.values(objects).flat())]; }')
    # The reply has each line end as an escape sequence.
    printf '%s\n' "$stacks" | sed -E 's/\\+n/\n/g' | sed 's/^/# /'
    return 1
}

updates() {
    local i
    gray_file "$FRAMES/white.rgb" $((5760 * 1080)) 377
    gray_file "$FRAMES/gray.rgb" $((5760 * 1080)) 200
    # The first picture is for a monitor that is gone: the Shell answers and does not read it.
    picture_message "$FRAMES/no-file.rgb" 1080 '{"x":9999,"y":0,"width":1920,"height":1080}' > "$SCRIPT.txt"
    for ((i = 0; i < 50; i++)); do
        picture_message "$FRAMES/white.rgb" 1080 "${RECTS[@]}"
        picture_message "$FRAMES/gray.rgb" 1080 "${RECTS[@]}"
    done >> "$SCRIPT.txt"
    echo '{}' >> "$SCRIPT.txt"
    rm -f "$SCRIPT.log"
    turn_on || return 1
    record
    shell_eval 'test.spy(); true' > /dev/null
    wait_shell 40 'test.isCurrent' || return 1
    check 'updates: the counts of new objects' no_new_objects
    check 'updates: an answer to each picture, one helper' \
        equal "$(sort "$SCRIPT.log" | sed 's/^start .*/start/' | uniq -c | xargs)" '101 shown 1 start'
    check 'updates: one content for all monitors' \
        equal "$(shell_eval '[test.isCovered(), new Set(test.maps().map(a => a.content)).size]')" '[true,1]'
    check 'updates: the last picture is on the screen' desktop_shows_color '#808080'
    # New wallpaper actors get the map at once. The counters see new objects.
    check 'new wallpaper actors: each one has the map' \
        equal "$(shell_eval 'Main.layoutManager._updateBackgrounds(); test.isCovered()')" true
    check 'new wallpaper actors: no map and no error for a monitor that is gone' equal "$(shell_eval '{
        const container = new imports.gi.Clutter.Actor();
        const manager = new Main.layoutManager._bgManagers[0].constructor(
            {container, monitorIndex: 7, controlPosition: false});
        const count = manager.backgroundActor.get_n_children();
        manager.destroy();
        container.destroy();
        count;
    }')" 0
    check 'new wallpaper actors: no map on the lock screen' equal "$(shell_eval '{
        const container = new imports.gi.Clutter.Actor();
        Main.layoutManager.screenShieldGroup.add_child(container);
        const manager = new Main.layoutManager._bgManagers[0].constructor(
            {container, monitorIndex: 0, controlPosition: false});
        const count = manager.backgroundActor.get_n_children();
        manager.destroy();
        container.destroy();
        count;
    }')" 0
    # The first of the two actors has no map then.
    check 'new wallpaper actors: they come also after an error of the extension' equal "$(shell_eval '{
        const manager = Main.layoutManager, layer = test.extension()._layer, cover = layer._cover;
        layer._cover = () => {
            layer._cover = cover;
            throw new Error("test error");
        };
        manager._updateBackgrounds();
        const maps = manager._bgManagers.map(m => m.backgroundActor.get_n_children());
        manager._updateBackgrounds();
        maps;
    }')" '[0,1]'
    shell_eval 'new imports.gi.Gio.Settings({schema_id: "org.gnome.desktop.background"});
        new imports.gi.Meta.Background({meta_display: global.display}); true' > /dev/null
    check 'the counters work' equal "$(shell_eval 'Object.values(test.counts).every(n => n > 0)')" true
    # After a monitor is gone, its picture goes, and the other one stays on the screen.
    check 'dropMaps: the pictures of the other monitors stay' equal "$(shell_eval '{
        const manager = Main.layoutManager, {monitors} = manager, layer = test.extension()._layer;
        manager.monitors = monitors.slice(0, 1);
        layer.dropMaps();
        manager.monitors = monitors;
        [layer._maps.size, layer._pictures.size, test.isCovered()];
    }')" '[0,1,true]'
    turn_off
}

# An error of the extension has a path of the extension in its stack, or the UUID in its
# message. An error in the override gives a warning. Only the one of updates() is allowed.
# The container also logs errors of GNOME, which have none of these.
no_error_in_log() {
    grep -nP -A8 "extensions/$UUID/[^ ]*\.js:[0-9]+|JS ERROR.*$UUID|Extension $UUID:|cannot cover a wallpaper: (?!test error\$)" \
        "$OUT/shell.log"
    # 1: grep read the file and found nothing.
    [ $? -eq 1 ]
}

gjs -m "$HERE/scenarios/fixture.js" "$FIXTURE" || exit 1
gjs -m /repo/tests/lib/fixture-server.js "$PORT" "$FIXTURE" > "$OUT/fixture-server.log" 2>&1 &
SERVER_PID=$!
# The scenario runs in a subshell: it stops the Shell that it started itself.
trap 'kill "$SERVER_PID" 2> /dev/null; stop_shell' EXIT
# The helper gets these variables from the Shell.
export AIR_RAID_MAP_API_BASE=http://127.0.0.1:$PORT AIR_RAID_MAP_POLL_SECONDS=5

gsettings set org.gnome.desktop.background picture-options none
gsettings set org.gnome.desktop.background primary-color "$WALLPAPER"
settings_before=$(wallpaper_settings)
gnome-extensions install "$OUT/$UUID.shell-extension.zip" || exit 1

check 'layout 1' layout 1 "1" 1920x1080
check 'layout 2' layout 2 "2" 3840x2160
check 'layout 3' layout 3 "1" 1080x1920
check 'layout 5' layout 5 "1 2" 1920x1080 3840x2160
if gsettings list-keys org.gnome.mutter | grep -qx experimental-features; then
    check 'layout 5l' logical_layout_5
fi
# The rest runs on layout 4. Turn the extension off first, so that prepare_shell sees the
# original method, and "disable" can give back the first number of actors.
turn_off
check 'layout 4' layout 4 "1 1" 1920x1080 2560x1080
check 'new data' new_data '[[0, 0, 1920, 1080, 1], [1920, 0, 2560, 1080, 1]]'
check 'wallpaper settings during the run' equal "$(wallpaper_settings)" "$settings_before"

# Without this, a wrong pattern would pass the checks of nothing_stays.
check 'on: the search finds a helper' is_false no_helper
check 'on: the search finds a pixel file' is_false no_frames
turn_off
nothing_stays 'off'
check 'off: the wallpaper' desktop_shows_color "$WALLPAPER"
actors=$(shell_eval 'test.actors()')
check '20 times off and on' off_and_on 20
nothing_stays '20 times off and on'
check '20 times off and on: the number of actors' equal "$(shell_eval 'test.actors()')" "$actors"
shell_eval 'Main.layoutManager.emit("monitors-changed"); true' > /dev/null
sleep 3
check 'off: no helper after a monitor change' no_helper

RECTS=('{"x":0,"y":0,"width":1920,"height":1080}' '{"x":1920,"y":0,"width":2560,"height":1080}')
cp "$HERE/scenarios/scripted-helper.js" "$INSTALLED/renderer/main.js"
shell_eval 'test.countUploads(); true' > /dev/null
bad_file 'missing file'
bad_file 'file one byte too short' $((5760 * 1080 - 1))
bad_file 'file one byte too long' $((5760 * 1080 + 1))
check 'updates' updates
check 'updates: off' equal "$(shell_eval 'test.maps().length')" 0

check 'wallpaper settings after the run' equal "$(wallpaper_settings)" "$settings_before"
check 'no error of the extension in the Shell log' no_error_in_log
exit $status
