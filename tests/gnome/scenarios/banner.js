// SPDX-License-Identifier: MIT
// Helper of scenarios/extension-failures.sh: checks the failure banner on a screenshot.
// Usage: gjs -m banner.js <screen.png> <stage width> <monitors> <banners>
// monitors: how many there are. Each one must have a banner.
// banners: [{monitor: <index>, center: [x, y], zoom, visible: [x, y, width, height], corner}, ...] in stage
// pixels, as JSON. visible: the part that nothing covers. zoom: the size of the text, 1 on a
// desktop with scale 1. corner: the size of the round corners.
// The visible part must have the background color of the banner, and the three lines of the text
// in the center, complete, in their colors and sizes. So nothing of a map is visible.
// Prints a line for each banner. Exit 1 if a check fails.
import GdkPixbuf from 'gi://GdkPixbuf';
import System from 'system';
import {parseColor} from '../../../core/canvas.js';
import {pixelReaderFromPath} from '../../lib/pixels.js';
import {BACKGROUND, LINES} from '../../../updater/banner.js';

// The width of the lines in px at zoom 1, for the fonts of all test images.
const WIDTHS = [[300, 360], [380, 450], [380, 450]];

const [path, stageWidth, monitors, banners] = ARGV;
const [, width] = GdkPixbuf.Pixbuf.get_file_info(path);
const ratio = width / Number(stageWidth);
const at = pixelReaderFromPath(path);
const rgb = hex => parseColor(hex).slice(0, 3).map(v => v * 255);
const distance = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
const background = rgb(BACKGROUND);

// The lines of the text: groups of rows with a pixel that is not the background.
function linesOf(left, top, right, bottom, corner) {
    const lines = [];
    let line = null;
    for (let y = top; y < bottom; y++) {
        const inset = y < top + corner || y >= bottom - corner ? corner : 0;
        let isEmpty = true;
        for (let x = left + inset; x < right - inset; x++) {
            const pixel = at(x, y);
            if (distance(pixel, background) <= 6) continue;
            if (!line) lines.push(line = {left: x, right: x, top: y, bottom: y, off: LINES.map(() => 255)});
            line.left = Math.min(line.left, x);
            line.right = Math.max(line.right, x);
            line.bottom = y;
            LINES.forEach(({color}, i) => {
                line.off[i] = Math.min(line.off[i], distance(pixel, rgb(color)));
            });
            isEmpty = false;
        }
        if (isEmpty) line = null;
    }
    return lines;
}

let status = 0;
const list = JSON.parse(banners);
for (const {center, zoom, visible, corner} of list) {
    // The border of the visible part can be half a pixel.
    const [x, y, w, h] = visible.map(v => v * ratio), [cx, cy] = center.map(v => v * ratio);
    const lines = linesOf(Math.ceil(x) + 2, Math.ceil(y) + 2, Math.floor(x + w) - 2, Math.floor(y + h) - 2,
        Math.ceil(corner * ratio));
    const size = zoom * ratio;
    const widths = lines.map(line => Math.round((line.right - line.left + 1) / size));
    const isGood = lines.length === 3 && lines.every((line, i) =>
        widths[i] >= WIDTHS[i][0] && widths[i] <= WIDTHS[i][1] &&
        Math.abs((line.left + line.right) / 2 - cx) <= 4 * size + 1 &&
        // Small text has few pixels with the full color.
        line.off[i] <= 40) &&
        Math.abs((lines[0].top + lines[2].bottom) / 2 - cy) <= 12 * size + 1;
    print(`# banner ${Math.round(w)}x${Math.round(h)}, zoom ${size.toFixed(2)}: ${lines.length} lines, widths ` +
        `${widths.slice(0, 5)}, color differences ${lines.slice(0, 3).map((l, i) => Math.round(l.off[i]))}`);
    if (!isGood) status = 1;
}
for (let index = 0; index < Number(monitors); index++) {
    if (list.some(({monitor}) => monitor === index)) continue;
    print(`# no wallpaper to check on monitor ${index + 1}`);
    status = 1;
}
System.exit(status);
