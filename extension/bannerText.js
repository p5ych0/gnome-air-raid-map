// SPDX-License-Identifier: MIT
// The text of the failure banner, the same as in updater/banner.js. A unit test compares the
// two files, so this file imports nothing: plain gjs has no St.

export const BACKGROUND = '#0e1722';
// font is a value of the CSS property "font". St reads it, and parseFont of core/canvas.js too.
export const LINES = [
    {text: 'НЕ ОНОВЛЮЄТЬСЯ', font: '700 34px sans-serif', color: '#f2c879'},
    {text: 'Дані на шпалерах можуть бути застарілими', font: '400 20px sans-serif', color: '#e6edf5'},
    {text: 'Дотримуйтеся офіційних сигналів тривоги.', font: '400 20px sans-serif', color: '#a8bdcf'},
];
// The space below the title and below the second line, in px.
export const GAPS = [18, 6];
