# Scenario: the GNOME Shell extension on the desktop (sourced by session.sh). run.sh builds
# the package, and this script installs it. The data comes from a local fixture server.
# 1. The map is on each monitor of the layouts of layouts.sh, and new data gives a new map.
# 2. After "disable" nothing of the extension stays. The same after 20 times off and on.
# 3. A scripted helper (scripted-helper.js) sends bad picture files, and 100 updates that
#    must not make a GSettings object or a wallpaper object in the Shell.
# The wallpaper settings stay the same, and the Shell log has no error of the extension.
# Prints "ok <check>" or "FAILED <check>" for each check, and "#" lines.
# Files: layout-<n>/ has screen.png (screenshot), picture.png and layout.json (frame-png.js).
. "$HERE/extension-lib.sh"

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

# addCorners fails after its first signal handler: the extension is on, and has the maps.
error_of_corners() {
    local code
    shell_eval '{
        const {connectObject} = global.display;
        global.display.connectObject = function (...args) {
            if (args.at(-1).name === "gnome-air-raid-map") throw new Error("test error");
            connectObject.apply(this, args);
        };
    } true' > /dev/null
    turn_on && wait_shell 10 'test.isCovered()'
    code=$?
    shell_eval 'delete global.display.connectObject' > /dev/null
    turn_off
    return $code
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
check 'on: the search finds signal handlers' equal "$(shell_eval 'test.connected.size > 0')" true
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

cp "$HERE/scenarios/scripted-helper.js" "$INSTALLED/renderer/main.js"
shell_eval 'test.countUploads(); true' > /dev/null
bad_file 'missing file'
bad_file 'file one byte too short' $((5760 * 1080 - 1))
bad_file 'file one byte too long' $((5760 * 1080 + 1))
check 'updates' updates
check 'updates: off' equal "$(shell_eval 'test.maps().length')" 0
check 'an error of addCorners' error_of_corners
check 'an error of addCorners: off' equal "$(shell_eval '[test.maps().length, test.connected.size]')" '[0,0]'

check 'wallpaper settings after the run' equal "$(wallpaper_settings)" "$settings_before"
check 'no error of the extension in the Shell log' no_error_in_log
exit $status
