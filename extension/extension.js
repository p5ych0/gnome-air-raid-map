// SPDX-License-Identifier: MIT
// The live air-raid map on the desktop background. A helper process draws the map
// (renderer.js), and GNOME Shell shows its pictures (mapLayer.js), or a banner when they are
// not current.
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {getLoginManager} from 'resource:///org/gnome/shell/misc/loginManager.js';
import {MapLayer} from './mapLayer.js';
import {Renderer} from './renderer.js';

export default class AirRaidMapExtension extends Extension {
    enable() {
        this._layer = new MapLayer();
        this._layer.enable();
        this._renderer = new Renderer({
            argv: ['gjs', '-m', GLib.build_filenamev([this.path, 'renderer', 'main.js']), this.uuid],
            runtimeDir: GLib.build_filenamev([GLib.get_user_runtime_dir(), this.uuid]),
            onFrame: message => this._layer.show(message),
            onSilent: () => this._layer.setBanner(true),
            onCurrent: () => this._layer.setBanner(false),
            onStopped: () => this._layer.dropMaps(),
        });
        this._renderer.start();
        Main.layoutManager.connectObject('monitors-changed', () => {
            this._layer.dropMaps();
            this._renderer.redraw();
        }, this);
        // After a resume, the old map must get its stale marks at once.
        getLoginManager().connectObject('prepare-for-sleep', (_manager, aboutToSuspend) => {
            if (!aboutToSuspend) this._renderer.redraw();
        }, this);
        // The GPU driver lost the pictures. GNOME 51 does not have this signal.
        if (GObject.signal_lookup('gl-video-memory-purged', Meta.Display))
            global.display.connectObject('gl-video-memory-purged', () => this._renderer.redraw(), this);
    }

    disable() {
        Main.layoutManager.disconnectObject(this);
        getLoginManager().disconnectObject(this);
        global.display.disconnectObject(this);
        this._renderer.stop();
        this._renderer = null;
        this._layer.disable();
        this._layer = null;
    }
}
