// SPDX-License-Identifier: MIT
// Helper of scenarios/extension-overview.sh: checks that a white map in the overview has the
// size and the round corners that GNOME gives to the wallpaper.
// Usage: gjs -m corners.js <wallpaper.png> <map.png> <stage width> <workspaces>
// wallpaper.png: a screenshot of the overview without the map. The wallpaper is #ff00ff.
// map.png: the same screen with the map. workspaces: [[x, y, width, height], ...], the visible
// parts of the wallpapers on the stage, as JSON.
// Prints a line for each workspace. Exit 1 if a check fails.
import GdkPixbuf from 'gi://GdkPixbuf';
import System from 'system';
import {pixelReaderFromPath} from '../../lib/pixels.js';

// The soft edges of the four corners differ a little: 26 to 57 pixels. Without the correction for
// the border of the texture, 150 or more are different.
const MAX_DIFFERENT = 80;
// 0 to 6 pixels. A circle that is one pixel too small shows a line of 33 or more.
const MAX_WALLPAPER = 15;

const [wallpaperPath, mapPath, stageWidth, workspaces] = ARGV;
const [, width] = GdkPixbuf.Pixbuf.get_file_info(wallpaperPath);
const ratio = width / Number(stageWidth);
const wallpaper = pixelReaderFromPath(wallpaperPath), map = pixelReaderFromPath(mapPath);
const isWallpaper = ([r, g, b]) => r > 128 && g < 128 && b > 128;
const isMap = pixel => pixel.every(v => v > 128);

let status = 0;
const rects = JSON.parse(workspaces);
rects.forEach((rect, index) => {
    const [x, y, w, h] = rect.map(v => v * ratio);
    const [left, top, right, bottom] = [x, y, x + w - 1, y + h - 1].map(Math.round);
    let different = 0, visible = 0;
    for (let py = top - 3; py <= bottom + 3; py++) {
        for (let px = left - 3; px <= right + 3; px++) {
            if (isWallpaper(wallpaper(px, py)) !== isMap(map(px, py))) different++;
            if (isWallpaper(map(px, py))) visible++;
        }
    }
    const corners = [[left, top], [right, top], [left, bottom], [right, bottom]];
    const cut = corners.filter(([cx, cy]) => !isWallpaper(wallpaper(cx, cy)) && !isMap(map(cx, cy))).length;
    print(`# workspace ${index + 1}: ${right - left + 1}x${bottom - top + 1} at ${left},${top}, ` +
        `round corners ${cut}/4, different pixels ${different}, wallpaper pixels ${visible}`);
    if (cut !== 4 || different > MAX_DIFFERENT * ratio || visible > MAX_WALLPAPER) status = 1;
});
System.exit(rects.length > 0 ? status : 1);
