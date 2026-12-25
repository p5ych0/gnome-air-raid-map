// SPDX-License-Identifier: MIT
// Plans the pictures of the monitors and writes them as raw pixels for GNOME Shell
// (2026-12-24-shell-extension-design.md, section 5.3).
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';
import {pictureLayout} from '../core/layout.js';
import {renderPicture} from '../core/render.js';
import {removeFile} from '../updater/writer.js';

// One entry for each different picture. scale is picture pixels per logical pixel: it is
// the scale of the monitor, or less if the cap made the picture smaller.
export function framePlan({mode, monitors}) {
    const plan = [];
    for (const monitor of monitors) {
        const layout = pictureLayout({mode, monitors: [monitor]});
        const {width, height} = layout, {scale} = layout.monitors[0];
        let entry = plan.find(e => e.width === width && e.height === height && e.scale === scale);
        if (!entry) {
            entry = {width, height, scale, layout, monitors: []};
            plan.push(entry);
        }
        entry.monitors.push({x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height});
    }
    return plan;
}

// A pixbuf of the picture: RGB, rows aligned to 4 bytes.
function drawPixbuf({layout, width, height}, geometry, view) {
    const surface = renderPicture(layout, geometry, view);
    try {
        return Gdk.pixbuf_get_from_surface(surface, 0, 0, width, height);
    } finally {
        surface.finish();
    }
}

function openForWrite(path) {
    const file = Gio.File.new_for_path(path);
    try {
        return file.open_readwrite(null);
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) throw e;
        return file.create_readwrite(Gio.FileCreateFlags.PRIVATE, null);
    }
}

// Writes over the file from offset 0. The Shell can have the file in its memory map, so
// never replace the file or make it shorter: a read after its end stops the Shell.
function writePixels(path, parts) {
    const stream = openForWrite(path);
    try {
        for (const bytes of parts) {
            // GLib 2.80 logs an error for a write of no bytes.
            if (bytes.get_size() === 0) continue;
            // A disk that gets full can give a short write and no error.
            if (stream.get_output_stream().write_bytes(bytes, null) !== bytes.get_size())
                throw new Error(`The file ${path} is incomplete`);
        }
    } catch (e) {
        try {
            stream.close(null);
        } catch (closeError) {
            logError(closeError);
        }
        throw e;
    }
    stream.close(null);
}

// Returns the stride. A failed write leaves no file.
function writeFrame(path, entry, geometry, view) {
    try {
        const pixbuf = drawPixbuf(entry, geometry, view);
        const stride = pixbuf.get_rowstride();
        const pixels = pixbuf.read_pixel_bytes();
        // The pixbuf leaves out the padding of the last row.
        const padding = new GLib.Bytes(new Uint8Array(stride * entry.height - pixels.get_size()));
        writePixels(path, [pixels, padding]);
        return stride;
    } catch (e) {
        try {
            removeFile(path);
        } catch (removeError) {
            logError(removeError);
        }
        throw e;
    }
}

export class FrameStore {
    constructor(dir, pid) {
        this._dir = dir;
        this._prefix = `frame-${pid}-`;
        // Only the user can list the folder. mkdir does not change a folder that exists.
        if (GLib.mkdir_with_parents(dir, 0o700) !== 0)
            throw new Error(`Cannot create the folder ${dir}`);
        GLib.chmod(dir, 0o700);
        // If another process got the number of a dead helper, the file stays until a later start.
        this._remove(name => {
            const owner = /^frame-(\d+)-/.exec(name)?.[1];
            return owner && !GLib.file_test(`/proc/${owner}`, GLib.FileTest.EXISTS);
        });
    }

    // Draws the picture and writes its file. Returns the message for the Shell.
    write(entry, geometry, view) {
        const {width, height, monitors} = entry;
        const path = GLib.build_filenamev([this._dir, this._name(entry)]);
        try {
            const stride = writeFrame(path, entry, geometry, view);
            return {path, width, height, stride, monitors};
        } finally {
            // GJS does not count the memory of the pixels (57 MB for each write at 3840x2160),
            // so without this call it keeps them all, also after a failed write. The call
            // takes about 1 ms.
            System.gc();
        }
    }

    // Deletes the files of this process that are not in the plan.
    keepOnly(plan) {
        const names = plan.map(entry => this._name(entry));
        this._remove(name => name.startsWith(this._prefix) && !names.includes(name));
    }

    // Deletes all files of this process.
    clear() {
        this.keepOnly([]);
    }

    _name({width, height, scale}) {
        return `${this._prefix}${width}x${height}@${scale}.rgb`;
    }

    _remove(isOld) {
        const children = Gio.File.new_for_path(this._dir).enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        try {
            for (let info = children.next_file(null); info; info = children.next_file(null)) {
                if (isOld(info.get_name()))
                    removeFile(GLib.build_filenamev([this._dir, info.get_name()]));
            }
        } finally {
            children.close(null);
        }
    }
}
