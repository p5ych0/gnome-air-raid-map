// SPDX-License-Identifier: MIT
// The metadata and the imports of the extension package.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {test, run, assertDeepEqual, assertEqual, assertTrue} from '../lib/assert.js';
import {removeTree} from '../lib/files.js';

const repo = GLib.path_get_dirname(GLib.path_get_dirname(
    GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0])));
const UUID = 'gnome-air-raid-map@p5ych0.github.io';

// The modules that the review rules and the plan allow inside GNOME Shell.
const SHELL_SIDE = /^(gi:\/\/(Clutter|Cogl|Gio|GLib|GObject|Meta|Shell|St)|resource:\/\/\/org\/gnome\/shell\/.+)$/;
const SHELL_ONLY = /^(gi:\/\/(Clutter|Cogl|Meta|Shell|St)\b|resource:)/;

// Returns a Map: path in the package -> text of the file.
function packageFiles() {
    const root = GLib.dir_make_tmp('airmap-package-XXXXXX');
    const files = new Map();
    const read = prefix => {
        const folder = Gio.File.new_for_path(`${root}/${prefix}`);
        for (const info of folder.enumerate_children('standard::*', Gio.FileQueryInfoFlags.NONE, null)) {
            const name = prefix + info.get_name();
            if (info.get_file_type() === Gio.FileType.DIRECTORY) read(`${name}/`);
            else files.set(name, new TextDecoder().decode(GLib.file_get_contents(`${root}/${name}`)[1]));
        }
    };
    try {
        const build = Gio.Subprocess.new([`${repo}/tools/build-extension.sh`, '--unpacked', root], Gio.SubprocessFlags.NONE);
        build.wait_check(null);
        read('');
    } finally {
        removeTree(root);
    }
    return files;
}

const files = packageFiles();
const scripts = [...files.keys()].filter(name => name.endsWith('.js'));

// The modules that a file imports: import ... from 'x', import 'x', import('x'), export ... from 'x'.
const importsOf = name => [...files.get(name).matchAll(/^(?:import\s*|(?:import|export|\})[^'"\n]*?\bfrom\s*)['"]([^'"\n]+)['"]|\bimport\(\s*['"]([^'"\n]+)['"]/gm)]
    .map(match => match[1] ?? match[2]);

// The path in the package of a relative import.
function resolve(name, module) {
    const path = Gio.File.new_for_path(`/${name}`).get_parent().resolve_relative_path(module).get_path();
    return path.slice(1);
}

const isRelative = module => module.startsWith('.');

test('the metadata has the UUID and the GNOME versions', () => {
    const metadata = JSON.parse(files.get('metadata.json'));
    assertEqual(metadata.uuid, UUID);
    assertDeepEqual(metadata['shell-version'], ['46', '47', '48', '49', '50', '51']);
    assertTrue(metadata.name && metadata.description && metadata.url, 'a text is missing');
    // The lock screen shows the wallpaper of the user.
    assertEqual(metadata['session-modes'], undefined);
});

test('the package has the license, and every script has its line', () => {
    assertTrue(files.get('LICENSE').startsWith('MIT License'), 'no license');
    for (const name of scripts)
        assertTrue(files.get(name).startsWith('// SPDX-License-Identifier: MIT\n'), name);
});

test('the code in GNOME Shell imports only allowed modules', () => {
    const shell = scripts.filter(name => !name.includes('/'));
    assertDeepEqual(shell.sort(), ['banner.js', 'bannerText.js', 'corners.js', 'extension.js', 'mapLayer.js',
        'renderer.js', 'rules.js']);
    for (const name of shell) {
        assertTrue(!/\bimports\./.test(files.get(name)), `${name} uses the old imports`);
        for (const module of importsOf(name))
            assertTrue(isRelative(module) ? !resolve(name, module).includes('/') : SHELL_SIDE.test(module),
                `${name} imports ${module}`);
    }
});

test('the code of the helper imports no module of GNOME Shell', () => {
    for (const name of scripts.filter(n => n.includes('/')))
        for (const module of importsOf(name)) assertTrue(!SHELL_ONLY.test(module), `${name} imports ${module}`);
});

// Also finds a file that the package does not need, for example the backup of an editor.
test('the package has the scripts of the two programs, and no other file', () => {
    const found = new Set(['extension.js', 'renderer/main.js']);
    for (const name of found) {
        for (const module of importsOf(name).filter(isRelative)) {
            const target = resolve(name, module);
            assertTrue(files.has(target), `${name} imports ${module}, which is not in the package`);
            found.add(target);
        }
    }
    assertDeepEqual([...files.keys()].sort(), [...found, 'LICENSE', 'metadata.json'].sort());
});

run();
