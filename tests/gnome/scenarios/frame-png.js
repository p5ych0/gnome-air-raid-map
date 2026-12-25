// SPDX-License-Identifier: MIT
// Makes the picture that the whole screen must show from the pixel files of the extension
// helper, for compare.js.
// Usage: gjs -m frame-png.js <out dir> <message...>
// Each message is a picture message of the helper (2026-12-24-shell-extension-design.md,
// section 5.2). Writes <out dir>/picture.png, and <out dir>/layout.json with
// {width, height, monitors: [{x, y, width, height, scale}]} in pixels of the picture.
import GdkPixbuf from 'gi://GdkPixbuf';
import GLib from 'gi://GLib';
import System from 'system';

const [out, ...lines] = ARGV;
if (lines.length === 0) {
    printerr('usage: frame-png.js <out dir> <message...>');
    System.exit(2);
}
const frames = lines.map(line => JSON.parse(line));
// Pixels of the result for each unit of the Shell coordinates: the sharpest monitor.
const ratio = Math.max(...frames.flatMap(f => f.monitors.map(m => f.width / m.width)));

const monitors = frames.flatMap(frame => {
    const bytes = GLib.Bytes.new(GLib.file_get_contents(frame.path)[1]);
    const pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(bytes, GdkPixbuf.Colorspace.RGB, false, 8,
        frame.width, frame.height, frame.stride);
    // The name of the file ends with @<picture pixels per logical pixel>.rgb.
    const scale = Number(/@([\d.]+)\.rgb$/.exec(frame.path)[1]);
    return frame.monitors.map(m => {
        const [x, y, width, height] = [m.x, m.y, m.width, m.height].map(v => Math.round(v * ratio));
        return {pixbuf, x, y, width, height, scale: scale * width / frame.width};
    });
});
const width = Math.max(...monitors.map(m => m.x + m.width));
const height = Math.max(...monitors.map(m => m.y + m.height));
const screen = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, width, height);
screen.fill(0);
for (const m of monitors) {
    m.pixbuf.scale_simple(m.width, m.height, GdkPixbuf.InterpType.BILINEAR)
        .copy_area(0, 0, m.width, m.height, screen, m.x, m.y);
}
screen.savev(GLib.build_filenamev([out, 'picture.png']), 'png', [], []);
GLib.file_set_contents(GLib.build_filenamev([out, 'layout.json']), JSON.stringify({width, height,
    monitors: monitors.map(({pixbuf: _pixbuf, ...m}) => m)}));
