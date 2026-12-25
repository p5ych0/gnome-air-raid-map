# Functions of the extension scenarios (they source this file). It starts the fixture server and
# installs the package that run.sh built. The scenario ends with "exit $status".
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
    # An error before the end gives no "true".
    [ "$(shell_eval '(async () => {
        const manager = Main.layoutManager._bgManagers[0].constructor.prototype;
        const all = actor => [actor, ...actor.get_children().flatMap(all)];
        const {Clutter, Gio, GObject, Meta, St} = imports.gi;
        const {getLoginManager} = await import("resource:///org/gnome/shell/misc/loginManager.js");
        globalThis.test = {
            loginManager: getLoginManager(),
            create: manager._createBackgroundActor,
            isOriginal: () => manager._createBackgroundActor === test.create,
            actors: () => all(global.stage).length,
            maps: () => all(global.stage).filter(a => a.name === "gnome-air-raid-map"),
            shown: () => test.maps().filter(a => a.content).length,
            // Each wallpaper actor shows a map: on the desktop, and in the hidden overview.
            isCovered: () => all(Main.uiGroup).filter(a => a instanceof Meta.BackgroundActor)
                .every(a => a.get_children().some(child => child.name === "gnome-air-raid-map" &&
                    child.visible && child.content)),
            // The failure banners. Each wallpaper actor has one if test.isWarned() is true.
            banners: () => all(global.stage).filter(a => a.name === "gnome-air-raid-map-banner"),
            isWarned: () => all(Main.uiGroup).filter(a => a instanceof Meta.BackgroundActor)
                .every(a => a.get_children().some(child => child.name === "gnome-air-raid-map" &&
                    child.visible && child.get_last_child()?.name === "gnome-air-raid-map-banner")),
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
            // The wallpaper actors with round corners in the overview: the visible part of each one
            // on the stage, [x, y, width, height]. GNOME clips them to the work area. The edge of
            // the next workspace is also on the screen, and is not in the list.
            workspaces: () => all(Main.uiGroup)
                .filter(a => a instanceof Meta.BackgroundActor && a.mapped && a.content.rounded_clip_radius > 0)
                .map(a => {
                    const monitor = Main.layoutManager.monitors[a.content.monitor];
                    const area = Main.layoutManager.getWorkAreaForMonitor(a.content.monitor);
                    const [x, y] = a.get_transformed_position();
                    const zoom = a.get_transformed_size()[0] / monitor.width;
                    return {monitor, x: x + (area.x - monitor.x) * zoom, y: y + (area.y - monitor.y) * zoom,
                        width: area.width * zoom, height: area.height * zoom};
                })
                .filter(({monitor, x, width}) => x >= monitor.x && x + width <= monitor.x + monitor.width)
                .map(({x, y, width, height}) => [x, y, width, height]),
            // The signal handlers that the code of the extension connects from now on, without those
            // of actors: they go with the actor. The caller is the first frame of the stack that is
            // not this function or the connectObject of GNOME.
            connected: new Set(),
            watchHandlers(prototype) {
                const {connect, disconnect} = prototype;
                const isOurs = () => new Error().stack.split(String.fromCharCode(10)).slice(2)
                    .find(line => !["signalTracker", "signals", "environment"].some(name => line.includes("/" + name + ".js:")))
                    .includes("'"$UUID"'");
                prototype.connect = function (...args) {
                    const id = connect.apply(this, args);
                    if (!(this instanceof Clutter.Actor) && isOurs())
                        test.connected.add({object: this, id});
                    return id;
                };
                prototype.disconnect = function (id) {
                    test.connected.delete([...test.connected].find(h => h.object === this && h.id === id));
                    return disconnect.call(this, id);
                };
            },
        };
        test.watchHandlers(GObject.Object.prototype);
        test.watchHandlers(Object.getPrototypeOf(Object.getPrototypeOf(test.loginManager)));
        return true;
    })()')" = true ]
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

open_overview() {
    shell_eval 'Main.overview.show(); true' > /dev/null
    wait_shell 10 'Main.overview.visible && !Main.overview.animationInProgress'
}

close_overview() {
    shell_eval 'Main.overview.hide(); true' > /dev/null
    wait_shell 10 '!Main.overview.visible && !Main.overview.animationInProgress'
}

# nothing_stays <name>: the state after "disable".
nothing_stays() {
    check "$1: no map actor" equal "$(shell_eval 'test.maps().length')" 0
    check "$1: the original _createBackgroundActor" equal "$(shell_eval 'test.isOriginal()')" true
    check "$1: no signal handler" equal "$(shell_eval 'test.connected.size')" 0
    check "$1: no helper" until_ok 5 no_helper
    check "$1: no pixel file" until_ok 5 no_frames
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

# picture_message <path> <height of the picture> <monitor>...
picture_message() {
    local path=$1 height=$2
    shift 2
    local IFS=,
    printf '{"path":"%s","width":1920,"height":%s,"stride":5760,"monitors":[%s]}\n' "$path" "$height" "$*"
}

# gray_file <path> <bytes> <octal byte>
gray_file() { head -c "$2" /dev/zero | tr '\0' "\\$3" > "$1"; }

# The lines that the scripted helper got from the Shell.
helper_got() { [ "$(sed 's/^start .*/start/' "$SCRIPT.log" 2> /dev/null | xargs)" = "$1" ]; }

# An error of the extension has a path of the extension in its stack, or the UUID in its
# message. An error in the override or in addCorners gives a warning. Only those with
# the text "test error" are allowed.
# The container also logs errors of GNOME, which have none of these.
no_error_in_log() {
    grep -nP -A8 "extensions/$UUID/[^ ]*\.js:[0-9]+|JS ERROR.*$UUID|Extension $UUID:|cannot (cover a wallpaper|round the corners): (?!test error\$)" \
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

# The monitors of layout 4, for picture_message.
# shellcheck disable=SC2034
RECTS=('{"x":0,"y":0,"width":1920,"height":1080}' '{"x":1920,"y":0,"width":2560,"height":1080}')

gsettings set org.gnome.desktop.background picture-options none
gsettings set org.gnome.desktop.background primary-color "$WALLPAPER"
settings_before=$(wallpaper_settings)
gnome-extensions install "$OUT/$UUID.shell-extension.zip" || exit 1
