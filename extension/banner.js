// SPDX-License-Identifier: MIT
// The failure banner (2026-12-24-shell-extension-design.md, section 5.5).
import Clutter from 'gi://Clutter';
import St from 'gi://St';
import {BACKGROUND, GAPS, LINES} from './bannerText.js';

// Covers a map actor with an opaque banner, so that no old map is visible. The banner is a
// child of the map actor, so the effect of corners.js rounds its corners too.
export function addBanner(actor, monitor) {
    const banner = new St.Widget({
        name: 'gnome-air-raid-map-banner',
        width: monitor.width,
        height: monitor.height,
        layout_manager: new Clutter.BinLayout(),
        style: `background-color: ${BACKGROUND};`,
    });
    const lines = new St.Widget({
        layout_manager: new Clutter.BoxLayout({orientation: Clutter.Orientation.VERTICAL}),
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        x_expand: true,
        y_expand: true,
    });
    LINES.forEach(({text, font, color}, i) => lines.add_child(new St.Label({
        text,
        style: `font: ${font}; color: ${color}; margin-bottom: ${GAPS[i] ?? 0}px;`,
        x_align: Clutter.ActorAlign.CENTER,
    })));
    banner.add_child(lines);
    // The overview makes the map actor smaller. The text does not follow that without a scale.
    const update = () => {
        const [width, height] = actor.allocation.get_size();
        // A new map actor has no size.
        if (Number.isFinite(width)) banner.set_scale(width / monitor.width, height / monitor.height);
    };
    try {
        actor.connectObject('notify::allocation', update, banner);
        update();
        actor.add_child(banner);
    } catch (e) {
        // This removes the signal handler too. The extension tries again with a new banner.
        banner.destroy();
        throw e;
    }
}
