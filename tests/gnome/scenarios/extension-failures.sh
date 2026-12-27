# Scenario: the failure banner of the GNOME Shell extension (sourced by session.sh;
# extension-lib.sh has the shared functions). It moves the clock of the extension, so that the
# 90 s until the banner go by at once.
# 1. The helper is killed, hangs, cannot start, and cannot write: the banner covers each
#    monitor. When the cause is gone, the map comes back and the banner goes.
# 2. With the scripted helper: only {} removes the banner, not a picture.
# Prints "ok <check>" or "FAILED <check>" for each check, and "#" lines.
# Files: banner-<name>.png, and map-<name>/ as in extension.sh.
. "$HERE/extension-lib.sh"

# The second monitor is a portrait one.
RECTS=('{"x":0,"y":0,"width":1920,"height":1080}' '{"x":1920,"y":0,"width":1080,"height":1920}')

set_shell_env() { shell_eval "imports.gi.GLib.setenv('$1', '$2', true); true" > /dev/null; }

# Moves the clock of the rules forward, so that the test does not wait for the kill of a helper
# that hangs (90 s), or for the restart delay. After 300 s, the delay is 5 s again.
skip_seconds() {
    shell_eval "{ const renderer = test.extension()._renderer, clock = renderer._clock;
        renderer._clock = () => clock() + $1 * 1000; } true" > /dev/null
}

# Stops the clock of the rules, so that no 90 s end while a slow computer makes screenshots.
hold_clock() {
    shell_eval '{ const renderer = test.extension()._renderer, now = renderer._clock();
        test.clock = renderer._clock;
        renderer._clock = () => now; } true' > /dev/null
}

release_clock() { shell_eval 'test.extension()._renderer._clock = test.clock; true' > /dev/null; }

# The time without {} until the banner, in ms.
set_limit() { shell_eval "test.extension()._renderer._rules._silenceMs = $1; true" > /dev/null; }

# hang <pid>: stops the helper, and waits for the banner. The kill comes at 90 s too, so the
# banner has a shorter limit here. Then the clock stands still.
hang() {
    local code
    kill -STOP "$1"
    set_limit 3000
    wait_shell 12 'test.isWarned()'
    code=$?
    hold_clock
    set_limit 90000
    return $code
}

# Waits until no helper runs. The next one starts only after "allow_helper".
no_more_helper() {
    wait_shell 5 '{ const renderer = test.extension()._renderer;
        if (!renderer._helper) renderer._restartAt = Infinity;
        !renderer._helper; }'
}

allow_helper() { shell_eval 'test.extension()._renderer._restartAt = 0; true' > /dev/null; }

start_extension() { turn_on && record; }

helper_pid() { shell_eval 'Number(test.extension()._renderer._helper?.process.get_identifier() ?? 0)'; }

# new_helper <pid>: another helper than this one runs.
new_helper() {
    local pid
    pid=$(helper_pid) && [ "$pid" -gt 0 ] && [ "$pid" != "$1" ]
}

# banner_on_screen <name>: each monitor shows the banner, or each workspace in the overview.
banner_on_screen() {
    sleep 0.5
    screenshot "$OUT/banner-$1.png" || return 1
    sleep 1
    gjs -m "$HERE/scenarios/banner.js" "$OUT/banner-$1.png" "$(shell_eval 'global.stage.width')" \
        "$(shell_eval 'Main.layoutManager.monitors.length')" "$(shell_eval '{
        const {Meta, St} = imports.gi;
        const all = actor => [actor, ...actor.get_children().flatMap(all)];
        const {scale_factor} = St.ThemeContext.get_for_stage(global.stage);
        all(Main.uiGroup)
            .filter(a => a instanceof Meta.BackgroundActor && a.mapped &&
                Main.overview.visible === a.content.rounded_clip_radius > 0)
            .map(a => {
                const monitor = Main.layoutManager.monitors[a.content.monitor];
                const area = Main.layoutManager.getWorkAreaForMonitor(a.content.monitor);
                const [x, y] = a.get_transformed_position(), [width, height] = a.get_transformed_size();
                const zoom = width / monitor.width;
                return {monitor, center: [x + width / 2, y + height / 2], zoom: zoom * scale_factor,
                    corner: a.content.rounded_clip_radius * zoom,
                    visible: [x + (area.x - monitor.x) * zoom, y + (area.y - monitor.y) * zoom,
                        area.width * zoom, area.height * zoom]};
            })
            // The edge of the next workspace is also on the screen.
            .filter(({monitor, center: [x]}) => x > monitor.x && x < monitor.x + monitor.width)
            .map(banner => ({...banner, monitor: banner.monitor.index}));
    }')" | sed "s/^# /# $1: /"
    return "${PIPESTATUS[0]}"
}

banner_comes() { wait_shell 12 'test.isWarned()' && banner_on_screen "$1"; }

# map_comes_back <name>: {} of a helper removes the banner.
map_comes_back() {
    wait_shell 20 'test.isCurrent && test.messages().every(Boolean) && test.isCovered() &&
        test.banners().length === 0' && desktop_shows_map "map-$1"
}

forget_pictures() { shell_eval 'test.last = {}; test.isCurrent = false; true' > /dev/null; }

# While a helper is stopped, the banner is on the new monitors of a layout.
banner_on_layout() {
    local expected
    # shellcheck disable=SC2086 # one argument for each scale
    expected=$(gjs -m "$HERE/scenarios/monitors.js" $2) || return 1
    wait_shell 5 "test.isWarned() && JSON.stringify(Main.layoutManager.monitors.map(m =>
        [m.x, m.y, m.width, m.height])) === JSON.stringify($expected.map(m => m.slice(0, 4)))" || return 1
    banner_on_screen "$1"
}

send_redraw() { shell_eval 'test.extension()._renderer.redraw(); true' > /dev/null; }

if gsettings list-keys org.gnome.mutter | grep -qx experimental-features; then
    # Scale 1.25 needs the logical layout mode. GNOME 51 has no other mode and no key.
    gsettings set org.gnome.mutter experimental-features "['scale-monitor-framebuffer']"
fi
# The RAM disk of the pictures, which the scenario can fill.
mkdir -p "$FRAMES"
mount -t tmpfs -o size=100m,mode=700 tmpfs "$FRAMES" || exit 1
stop_shell
start_shell 1920x1080 1080x1920 || exit 1
prepare_shell || exit 1

start_extension || exit 1
check 'start: a map without a redraw' wait_shell 20 'test.isCovered()'
# The helper can send a picture before "record", so it sends all of them again.
send_redraw
check 'start: the map' map_comes_back start
# 120 s in all, with a {} in the middle.
skip_seconds 60
forget_pictures
check 'a helper that works: the next {}' wait_shell 20 'test.isCurrent'
skip_seconds 60
# The rules look at the clock each second.
sleep 2
check 'a helper that works: no banner' equal "$(shell_eval 'test.banners().length')" 0

forget_pictures
pid=$(helper_pid)
kill -KILL "$pid"
check 'killed: a new helper' until_ok 10 new_helper "$pid"
kill -KILL "$(helper_pid)"
check 'killed two times: no helper' no_more_helper
skip_seconds 90
check 'killed two times: the banner' banner_comes killed
allow_helper
check 'killed two times: the map' map_comes_back killed

pid=$(helper_pid)
check 'hangs: the banner' hang "$pid"
check 'hangs: the banner on the screen' banner_on_screen hangs
check 'hangs: new wallpaper actors have the banner' \
    equal "$(shell_eval 'Main.layoutManager._updateBackgrounds(); test.isWarned()')" true
open_overview
check 'hangs: the banner in the overview' banner_on_screen overview
close_overview
check 'hangs: the banner at scale 1.25' banner_on_layout scale-1.25 "1.25 1.25"
check 'hangs: the banner at scale 2' banner_on_layout scale-2 "2 2"
gjs -m "$HERE/scenarios/monitors.js" 1 0 > /dev/null
check 'hangs: only one monitor' wait_shell 5 'Main.layoutManager.monitors.length === 1'
check 'hangs: the banner on a monitor that appears' banner_on_layout appears "1 1"
forget_pictures
release_clock
skip_seconds 300
check 'hangs: the Shell kills the helper' until_ok 10 new_helper "$pid"
check 'hangs: the map' map_comes_back hangs

check 'hangs, then off: the banner' hang "$(helper_pid)"
turn_off
nothing_stays 'hangs, then off'
check 'hangs, then off: no banner' equal "$(shell_eval 'test.banners().length')" 0

mkdir "$XDG_RUNTIME_DIR/broken"
printf '#!/bin/sh\nexit 1\n' > "$XDG_RUNTIME_DIR/broken/gjs"
chmod +x "$XDG_RUNTIME_DIR/broken/gjs"
set_shell_env PATH "$XDG_RUNTIME_DIR/broken:$PATH"
start_extension
skip_seconds 90
check 'broken gjs: the banner' banner_comes broken
# The next start finds no program at all.
set_shell_env PATH "$XDG_RUNTIME_DIR/nothing"
skip_seconds 300
sleep 2
check 'no gjs: the banner stays' equal "$(shell_eval 'test.isWarned()')" true
set_shell_env PATH "$PATH"
skip_seconds 300
check 'broken gjs: the map' map_comes_back broken

# Only the picture of the second monitor is a new file. The first one can still be written.
gjs -m "$HERE/scenarios/monitors.js" 1 0 > /dev/null
wait_shell 5 'Main.layoutManager.monitors.length === 1'
wait_pictures '[[0, 0, 1920, 1080, 1]]'
# The Shell keeps the memory of deleted pixel files until its next garbage collection.
shell_eval 'imports.system.gc(); true' > /dev/null
head -c 100m /dev/zero > "$FRAMES/full" 2> /dev/null
forget_pictures
gjs -m "$HERE/scenarios/monitors.js" 1 1 > /dev/null
# After its end, no {} of the last poll can come.
check 'full RAM disk: the helper stops' wait_shell 12 '!test.extension()._renderer._helper'
skip_seconds 90
check 'full RAM disk: the banner' banner_comes full
check 'full RAM disk: the first picture came' \
    equal "$(shell_eval '"0,0,1920,1080" in test.last')" true
rm "$FRAMES/full"
forget_pictures
skip_seconds 300
check 'full RAM disk: the map' map_comes_back full

# The helper hangs, so the banner is on when the screen locks.
check 'lock screen: the banner before it' hang "$(helper_pid)"
shell_eval 'Main.sessionMode.pushMode("unlock-dialog"); true' > /dev/null
check 'lock screen: the extension is off' wait_shell 5 "Main.extensionManager.lookup('$UUID').state !== 1"
nothing_stays 'lock screen'
shell_eval 'Main.sessionMode.popMode("unlock-dialog"); true' > /dev/null
check 'after the lock screen: the map' wait_shell 10 'test.isCovered() && test.banners().length === 0'
turn_off

cp "$HERE/scenarios/scripted-helper.js" "$INSTALLED/renderer/main.js"
gray_file "$FRAMES/white.rgb" $((5760 * 1080)) 377
{
    picture_message "$FRAMES/white.rgb" 1080 "${RECTS[@]}"
    echo exit
} > "$SCRIPT.txt"
rm -f "$SCRIPT.log"
start_extension
check 'stops after each first picture: the first helper' until_ok 5 helper_got 'start shown'
skip_seconds 60
check 'stops after each first picture: the second helper' until_ok 5 helper_got 'start shown start shown'
# 100 s without {}, and 40 s after the last picture.
skip_seconds 40
check 'stops after each first picture: the banner' wait_shell 5 'test.isWarned()'
check 'stops after each first picture: a new picture' \
    until_ok 5 helper_got 'start shown start shown start shown'
sleep 1
check 'stops after each first picture: the banner stays' banner_on_screen first-picture
turn_off

{
    echo redraw
    picture_message "$FRAMES/white.rgb" 1080 "${RECTS[0]}"
    echo redraw
    picture_message "$FRAMES/white.rgb" 1080 "${RECTS[1]}"
    echo redraw
    echo '{}'
} > "$SCRIPT.txt"
rm -f "$SCRIPT.log"
start_extension
shell_eval 'test.countUploads(); test.spy(); true' > /dev/null
set_limit 3000
check 'without pictures: the banner' wait_shell 12 'test.isWarned()'
set_limit 90000
send_redraw
check 'one picture came' until_ok 5 helper_got 'start redraw shown'
check 'one picture came: the banner stays' banner_on_screen one-picture
send_redraw
check 'all pictures came' until_ok 5 helper_got 'start redraw shown redraw shown'
check 'all pictures came: the banner stays' equal "$(shell_eval 'test.isWarned()')" true
send_redraw
check '{}: no banner' wait_shell 5 'test.isCurrent && test.banners().length === 0'
check '{}: the white map' desktop_shows_color '#ffffff'
check 'the banner and the updates make no new object' no_new_objects

check 'setBanner: a second call adds only what is missing' equal "$(shell_eval '{
    const layer = test.extension()._layer, count = test.maps().length;
    layer.setBanner(true);
    const [first, ...others] = test.banners();
    first.destroy();
    layer.setBanner(true);
    const isSame = others.every(banner => test.banners().includes(banner));
    [test.isWarned(), test.banners().length === count, others.length > 0 && isSame];
}')" '[true,true,true]'
# Only the first call of add_child of an St.Widget throws: the one for the first map actor.
check 'an error of the first banner: no old map, and the other banners come' equal "$(shell_eval '{
    const {St} = imports.gi, layer = test.extension()._layer, maps = test.maps();
    const isShown = a => a.visible && a.get_n_children() === 0;
    const isWarned = a => a.visible && a.get_n_children() === 1;
    const setBannerWithError = () => {
        St.Widget.prototype.add_child = () => {
            delete St.Widget.prototype.add_child;
            throw new Error("test error");
        };
        try {
            layer.setBanner(true);
            return "no error";
        } catch (e) {
            return e.message;
        }
    };
    layer.setBanner(false);
    const result = [maps.every(isShown), setBannerWithError(), maps.filter(a => !a.visible).length,
        maps.filter(isWarned).length === maps.length - 1];
    layer.setBanner(true);
    result.push(maps.every(isWarned));
    layer.setBanner(false);
    setBannerWithError();
    layer.setBanner(false);
    result.push(maps.every(isShown));
    layer.setBanner(true);
    result;
}')" '[true,"test error",1,true,true,true]'
check 'an error when the banner joins the map: the banner is destroyed' equal "$(shell_eval '{
    const layer = test.extension()._layer, [map] = test.maps();
    let made = 0, destroyed = 0;
    layer.setBanner(false);
    map.add_child = banner => {
        made++;
        banner.connect("destroy", () => destroyed++);
        throw new Error("test error");
    };
    for (let i = 0; i < 2; i++) {
        try {
            layer.setBanner(true);
        } catch (e) {}
    }
    delete map.add_child;
    layer.setBanner(true);
    [made, destroyed, test.isWarned()];
}')" '[2,2,true]'
# No old map without its banner. Only addBanner calls add_child of an St.Widget here.
check 'an error of the banner: no map on a new wallpaper actor' equal "$(shell_eval '{
    const {St} = imports.gi, before = test.maps().length;
    St.Widget.prototype.add_child = () => { throw new Error("test error"); };
    const container = new imports.gi.Clutter.Actor();
    const manager = new Main.layoutManager._bgManagers[0].constructor(
        {container, monitorIndex: 0, controlPosition: false});
    delete St.Widget.prototype.add_child;
    const count = manager.backgroundActor.get_n_children();
    manager.destroy();
    container.destroy();
    [count, test.maps().length - before];
}')" '[0,0]'

turn_off
nothing_stays 'off'

check 'wallpaper settings after the run' equal "$(wallpaper_settings)" "$settings_before"
check 'no error of the extension in the Shell log' no_error_in_log
exit $status
