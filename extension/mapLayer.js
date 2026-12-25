// SPDX-License-Identifier: MIT
// Shows the pictures of the helper on the wallpaper actors of GNOME
// (2026-12-24-shell-extension-design.md, sections 5.3 and 5.4).
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {BackgroundManager} from 'resource:///org/gnome/shell/ui/background.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import {addBanner} from './banner.js';
import {addCorners} from './corners.js';

const rectOf = ({x, y, width, height}) => `${x},${y} ${width}x${height}`;

function upload(content, bytes, {width, height, stride}) {
    const args = [bytes, Cogl.PixelFormat.RGB_888, width, height, stride];
    // GNOME 48 added the Cogl context as the first argument.
    if (content.set_bytes.length === 6)
        args.unshift(global.stage.context.get_backend().get_cogl_context());
    content.set_bytes(...args);
}

export class MapLayer {
    constructor() {
        this._injections = new InjectionManager();
        // The path of a pixel file -> its memory map.
        this._maps = new Map();
        // The rectangle of a monitor -> its picture, {path, content}.
        this._pictures = new Map();
        // A map actor -> its monitor.
        this._actors = new Map();
        this._hasBanner = false;
    }

    enable() {
        const layer = this;
        this._injections.overrideMethod(BackgroundManager.prototype, '_createBackgroundActor',
            original => function (...args) {
                const background = original.apply(this, args);
                // An error here must not leave GNOME without its wallpaper.
                try {
                    layer._cover(background);
                } catch (e) {
                    console.warn(`gnome-air-raid-map: cannot cover a wallpaper: ${e.message}`);
                }
                return background;
            });
        // Not the whole stage: the plain color of the login animation is outside uiGroup.
        this._coverAll(Main.uiGroup);
    }

    // Shows the picture of the message on its monitors. Returns false if the file is not valid.
    show(message) {
        const {path, width, height, stride} = message;
        const monitors = Main.layoutManager.monitors.map(rectOf);
        const rects = message.monitors.map(rectOf).filter(rect => monitors.includes(rect));
        if (rects.length === 0) return true;

        // Monitors with the same picture share one content, so there is one upload.
        const picture = [...this._pictures.values()].find(p => p.path === path) ??
            {path, content: new St.ImageContent({preferred_width: width, preferred_height: height})};
        try {
            const bytes = this._maps.get(path) ?? GLib.MappedFile.new(path, false).get_bytes();
            // A read after the end of the file stops the Shell. This check is for a wrong size
            // at the first map. After that, the helper never makes a file shorter.
            if (bytes.get_size() !== stride * height) return false;
            this._maps.set(path, bytes);
            upload(picture.content, bytes, message);
        } catch (e) {
            console.warn(`gnome-air-raid-map: cannot show ${path}: ${e.message}`);
            return false;
        }
        for (const rect of rects) this._pictures.set(rect, picture);
        for (const [actor, monitor] of this._actors)
            if (rects.includes(rectOf(monitor))) actor.content = picture.content;
        return true;
    }

    // Call it when the monitors changed or the helper stopped: a new file can then get the
    // name of a deleted one. The pictures on the screen stay. The picture of a monitor that
    // is gone does not: it is old when the monitor comes back.
    dropMaps() {
        this._maps.clear();
        const monitors = Main.layoutManager.monitors.map(rectOf);
        for (const rect of this._pictures.keys())
            if (!monitors.includes(rect)) this._pictures.delete(rect);
    }

    // Covers all maps with the failure banner, or removes it. A new map actor gets it too. The
    // extension calls this again when nothing changed, and after an error of the first call.
    setBanner(visible) {
        this._hasBanner = visible;
        let error = null;
        for (const [actor, monitor] of this._actors) {
            try {
                if (!visible) actor.destroy_all_children();
                else if (actor.get_n_children() === 0) addBanner(actor, monitor);
                actor.show();
            } catch (e) {
                // Without its banner, an old map must not stay. The other monitors get theirs.
                actor.hide();
                error ??= e;
            }
        }
        if (error) throw error;
    }

    disable() {
        this._injections.clear();
        for (const actor of [...this._actors.keys()]) actor.destroy();
        this._maps.clear();
        this._pictures.clear();
    }

    _coverAll(actor) {
        if (actor instanceof Meta.BackgroundActor) this._cover(actor);
        else actor.get_children().forEach(child => this._coverAll(child));
    }

    // Adds a map actor to a wallpaper actor. Without a picture, it is transparent.
    _cover(background) {
        // The lock screen shows the wallpaper of the user, also while it slides away at the unlock.
        // GNOME puts a new wallpaper into the lock screen only after this call, so this does not
        // find it. At the lock that has no effect: disable() follows and removes the map actor.
        if (Main.layoutManager.screenShieldGroup.contains(background)) return;
        const monitor = Main.layoutManager.monitors[background.content.monitor];
        // The overview can make a wallpaper actor for a monitor that is just gone.
        if (!monitor) return;
        const actor = new Clutter.Actor({
            name: 'gnome-air-raid-map',
            content: this._pictures.get(rectOf(monitor))?.content ?? null,
            // Without this, the banner makes the workspaces of the overview wider. The constraint
            // sets the real size.
            width: 0,
            height: 0,
        });
        // The overview changes the size of the wallpaper actor.
        actor.add_constraint(new Clutter.BindConstraint({
            source: background,
            coordinate: Clutter.BindCoordinate.SIZE,
        }));
        // Before the actor is on the screen: an error here must not show an old map.
        if (this._hasBanner) addBanner(actor, monitor);
        background.add_child(actor);
        this._actors.set(actor, monitor);
        actor.connect('destroy', () => this._actors.delete(actor));
        // A map with square corners is better than no map.
        try {
            addCorners(actor, background.content);
        } catch (e) {
            console.warn(`gnome-air-raid-map: cannot round the corners: ${e.message}`);
        }
    }
}
