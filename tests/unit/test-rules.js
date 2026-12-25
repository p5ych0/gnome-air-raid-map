// SPDX-License-Identifier: MIT
import {test, run, assertEqual, assertDeepEqual} from '../lib/assert.js';
import {Rules} from '../../extension/rules.js';

const SECOND = 1000;

test('silent at 90 s and not before, also if no helper ever started', () => {
    const rules = new Rules(7);
    assertEqual(rules.silent(7 + 89999), false);
    assertEqual(rules.silent(7 + 90000), true);
    assertEqual(rules.mustKill(7 + 90000), false, 'no helper to kill');
});

test('the restart delay doubles from 5 s up to 300 s', () => {
    const rules = new Rules(0);
    const delays = [];
    for (let i = 0; i < 8; ++i) {
        rules.started(i * SECOND);
        delays.push(rules.stopped(i * SECOND + 1) / SECOND);
    }
    assertDeepEqual(delays, [5, 10, 20, 40, 80, 160, 300, 300]);
});

test('only a helper that worked for 300 s sets back the restart delay', () => {
    const rules = new Rules(0);
    rules.started(0);
    assertEqual(rules.stopped(0), 5000);
    rules.started(1000);
    assertEqual(rules.stopped(1000 + 299 * SECOND), 10000);
    rules.started(400 * SECOND);
    assertEqual(rules.stopped(700 * SECOND), 5000);
    rules.started(800 * SECOND);
    assertEqual(rules.stopped(800 * SECOND), 10000, 'the delay doubles again');
});

test('a picture message sets back only the clock of the helper', () => {
    const rules = new Rules(0);
    rules.started(0);
    rules.message(60000);
    assertEqual(rules.silent(89999), false);
    assertEqual(rules.silent(90000), true);
    assertEqual(rules.mustKill(149999), false);
    assertEqual(rules.mustKill(150000), true);
});

test('{} sets back both clocks', () => {
    const rules = new Rules(0);
    rules.started(0);
    rules.current(60000);
    assertEqual(rules.silent(149999), false);
    assertEqual(rules.mustKill(149999), false);
    assertEqual(rules.silent(150000), true);
    assertEqual(rules.mustKill(150000), true);
});

test('no message sets back the restart delay', () => {
    const rules = new Rules(0);
    rules.started(0);
    rules.stopped(0);
    rules.started(5000);
    rules.message(6000);
    rules.current(7000);
    assertEqual(rules.stopped(8000), 10000);
});

test('a new helper has 90 s, also when the silence is already long', () => {
    const rules = new Rules(0);
    rules.started(0);
    rules.stopped(150000);
    assertEqual(rules.mustKill(154999), false, 'a stopped helper has no clock');
    rules.started(155000);
    assertEqual(rules.silent(155000), true);
    assertEqual(rules.mustKill(244999), false);
    assertEqual(rules.mustKill(245000), true);
});

test('another silence limit changes only the clock of the banner', () => {
    const rules = new Rules(0, 3000);
    rules.started(0);
    assertEqual(rules.silent(2999), false);
    assertEqual(rules.silent(3000), true);
    assertEqual(rules.mustKill(89999), false);
    assertEqual(rules.mustKill(90000), true);
    const delays = [];
    for (let i = 0; i < 8; ++i) {
        rules.started(0);
        delays.push(rules.stopped(0) / SECOND);
    }
    assertDeepEqual(delays, [5, 10, 20, 40, 80, 160, 300, 300]);
});

run();
