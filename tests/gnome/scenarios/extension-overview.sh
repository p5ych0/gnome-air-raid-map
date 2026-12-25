# Scenario: the GNOME Shell extension in the overview and after changes of the screen (sourced
# by session.sh; extension-lib.sh has the shared functions).
# 1. The map after layout A, layout B with scale 1.25, layout C with one monitor, and layout A
#    again. The overview is open at the change to B and to C.
# 2. The workspace switch animation, and the session mode of the lock screen.
# 3. With the scripted helper: the round corners in the overview, and new pictures after a
#    resume, after the loss of video memory, and after a monitor change. The failure banner has
#    the same round corners.
# Prints "ok <check>" or "FAILED <check>" for each check, and "#" lines.
# Files: layout-<n>/ as in extension.sh, overview.png (the map in the overview), and
# <name>-wallpaper.png and <name>-map.png of the checks of the corners.
. "$HERE/extension-lib.sh"

# change_layout <folder in $OUT> "<scale ...>" [first]: new pictures on each monitor in 5 s.
# first: the helper just starts, and the scales are those of the start. This call does not
# depend on a signal of GNOME, and waits longer.
change_layout() {
    local expected seconds=5
    shell_eval 'test.last = {}; test.isCurrent = false; true' > /dev/null
    # shellcheck disable=SC2086 # one argument for each scale
    expected=$(gjs -m "$HERE/scenarios/monitors.js" $2) || return 1
    if [ "${3:-}" = first ]; then
        shell_eval 'Main.layoutManager.emit("monitors-changed"); true' > /dev/null
        seconds=20
    fi
    echo "# $1: expected [x, y, width, height, scale] $expected"
    wait_shell "$seconds" "test.isCovered() && $expected.every(([x, y, w, h]) => test.last[[x, y, w, h]])" || return 1
    wait_pictures "$expected" && desktop_shows_map "$1"
}

# overview_corners <name>: the white map covers exactly the wallpaper in the overview.
overview_corners() {
    local count
    count=$(shell_eval 'Main.layoutManager.monitors.length')
    sleep 0.5
    screenshot "$OUT/$1-map.png" || return 1
    sleep 1
    shell_eval 'test.maps().forEach(a => a.hide()); true' > /dev/null
    sleep 0.5
    screenshot "$OUT/$1-wallpaper.png" || return 1
    sleep 1
    shell_eval 'test.maps().forEach(a => a.show()); true' > /dev/null
    equal "$(shell_eval 'test.workspaces().length')" "$count" || return 1
    gjs -m "$HERE/scenarios/corners.js" "$OUT/$1-wallpaper.png" "$OUT/$1-map.png" \
        "$(shell_eval 'global.stage.width')" "$(shell_eval 'test.workspaces()')"
}

# The effect costs one more texture, so it must be off on the desktop.
corners_are_off() {
    equal "$(shell_eval '[...new Set(test.maps().map(a => a.get_effects().map(e => e.enabled).join()))]')" '["false"]'
}

# new_picture <color> <lines of the helper>: the redraw gave the next picture of the script.
new_picture() { until_ok 5 helper_got "$2" && desktop_shows_color "$1"; }

emit_sleep() { shell_eval "test.loginManager.emit('prepare-for-sleep', $1); true" > /dev/null; }
emit_purge() { shell_eval 'global.display.emit("gl-video-memory-purged"); true' > /dev/null; }

if gsettings list-keys org.gnome.mutter | grep -qx experimental-features; then
    # Scale 1.25 needs the logical layout mode. GNOME 51 has no other mode and no key.
    gsettings set org.gnome.mutter experimental-features "['scale-monitor-framebuffer']"
fi
stop_shell
start_shell 1920x1080 2560x1080 || exit 1
prepare_shell || exit 1
turn_on || exit 1
record || exit 1
# true or false: GNOME 51 does not have this signal.
has_purge=$(shell_eval 'imports.gi.GObject.signal_lookup("gl-video-memory-purged", imports.gi.Meta.Display) > 0')

check 'layout A' change_layout layout-a "1 1" first
check 'desktop: the effect is off' corners_are_off
check 'overview opens' open_overview
check 'overview: each wallpaper actor has the map' equal "$(shell_eval 'test.isCovered()')" true
sleep 0.5
screenshot "$OUT/overview.png"
sleep 1
check 'layout B with scale 1.25' change_layout layout-b "1.25 1"
# With animations, the round corners go step by step while the second monitor is already gone.
shell_eval 'imports.gi.St.Settings.get().uninhibit_animations(); true' > /dev/null
check 'overview opens with animations' open_overview
check 'layout C without the second monitor' change_layout layout-c "1 0"
shell_eval 'imports.gi.St.Settings.get().inhibit_animations(); true' > /dev/null
# New data, so that the old pictures of layout A are different.
for file in "$FIXTURE"/alerts-?.json; do echo '{"oblasts": [], "raions": []}' > "$file"; done
check 'layout A again' change_layout layout-a2 "1 1"

check 'workspace switch: each wallpaper actor has the map' equal "$(shell_eval '{
    const animation = Main.wm._workspaceAnimation, before = test.shown();
    animation._prepareWorkspaceSwitch();
    const result = [test.shown() - before > 0, test.isCovered()];
    animation._finishWorkspaceSwitch(animation._switchData);
    result;
}')" '[true,true]'

shell_eval 'Main.sessionMode.pushMode("unlock-dialog"); true' > /dev/null
check 'lock screen: the extension is off' wait_shell 5 "Main.extensionManager.lookup('$UUID').state !== 1"
nothing_stays 'lock screen'
shell_eval 'Main.sessionMode.popMode("unlock-dialog"); true' > /dev/null
check 'after the lock screen: the map is back' wait_shell 10 'test.isCovered()'
turn_off

cp "$HERE/scenarios/scripted-helper.js" "$INSTALLED/renderer/main.js"
gray_file "$FRAMES/white.rgb" $((5760 * 1080)) 377
gray_file "$FRAMES/gray.rgb" $((5760 * 1080)) 200
{
    picture_message "$FRAMES/white.rgb" 1080 "${RECTS[@]}"
    echo redraw
    picture_message "$FRAMES/gray.rgb" 1080 "${RECTS[@]}"
    echo redraw
    picture_message "$FRAMES/white.rgb" 1080 "${RECTS[@]}"
    echo redraw
    # The first monitor of layout A is gone: the Shell answers and does not read the file.
    picture_message "$FRAMES/no-file.rgb" 1080 "${RECTS[0]}"
    picture_message "$FRAMES/white.rgb" 1080 '{"x":0,"y":0,"width":1536,"height":864}' \
        '{"x":1536,"y":0,"width":2560,"height":1080}'
    echo '{}'
} > "$SCRIPT.txt"
rm -f "$SCRIPT.log"
turn_on
check 'the first picture' new_picture '#ffffff' 'start shown'
open_overview
check 'overview: the corners' overview_corners corners
# The banner must be white for corners.js. The maps are gone, so only the banner is white.
workspaces=$(shell_eval 'test.workspaces()')
shell_eval 'test.extension()._layer.setBanner(true);
    test.banners().forEach(b => { b.style = "background-color: #ffffff;"; b.get_first_child().hide(); });
    test.maps().forEach(a => { a.content = null; }); true' > /dev/null
check 'overview: the corners of the banner' overview_corners corners-banner
check 'overview: the workspaces keep their size with the banner' \
    equal "$(shell_eval 'test.workspaces()')" "$workspaces"
shell_eval '{
    const layer = test.extension()._layer, [{content}] = layer._pictures.values();
    layer.setBanner(false);
    test.maps().forEach(a => { a.content = content; });
} true' > /dev/null
shell_eval 'test.strut = new imports.gi.St.Widget({x: 0, y: 0, width: 200, height: 1080});
    Main.layoutManager.addChrome(test.strut, {affectsStruts: true}); true' > /dev/null
check 'overview: the work area gets smaller' wait_shell 5 \
    'Main.layoutManager.getWorkAreaForMonitor(0).x === 200'
check 'overview: the corners follow the work area' overview_corners corners-strut
shell_eval 'test.strut.destroy(); true' > /dev/null
close_overview
check 'after the overview: the effect is off' corners_are_off

emit_sleep true
sleep 1
check 'suspend: no redraw' helper_got 'start shown'
emit_sleep false
check 'resume: a new picture' new_picture '#808080' 'start shown redraw shown'
if $has_purge; then
    name='loss of video memory'
    emit_purge
else
    name='second resume'
    emit_sleep false
fi
check "$name: a new picture" new_picture '#ffffff' 'start shown redraw shown redraw shown'
gjs -m "$HERE/scenarios/monitors.js" 1.25 1 > /dev/null
check 'monitor change: an answer for the monitor that is gone' until_ok 5 \
    helper_got 'start shown redraw shown redraw shown redraw shown shown'
check 'monitor change: the map is on the new monitors' wait_shell 5 'test.isCovered()'
open_overview
check 'overview with scale 1.25: the corners' overview_corners corners-scale
close_overview

turn_off
nothing_stays 'off'
emit_sleep false
if $has_purge; then emit_purge; fi
sleep 3
check 'off: no helper after these signals' no_helper
check 'wallpaper settings after the run' equal "$(wallpaper_settings)" "$settings_before"
check 'no error of the extension in the Shell log' no_error_in_log
exit $status
