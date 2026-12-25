// SPDX-License-Identifier: MIT
// The failure banner of the extension has the look of the banner of the updater.
import {test, run, assertDeepEqual, assertEqual} from '../lib/assert.js';
import * as extension from '../../extension/bannerText.js';
import * as updater from '../../updater/banner.js';

test('the texts, the fonts, and the colors are those of the updater', () => {
    assertEqual(extension.LINES.length, 3);
    assertDeepEqual(extension.LINES, updater.LINES);
    assertEqual(extension.BACKGROUND, updater.BACKGROUND);
    assertDeepEqual(extension.GAPS, updater.GAPS);
});

run();
