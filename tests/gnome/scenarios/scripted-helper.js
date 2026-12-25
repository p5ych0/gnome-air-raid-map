// SPDX-License-Identifier: MIT
// A helper for the extension scenarios. A scenario copies it over renderer/main.js of the
// installed extension. It sends the lines of $XDG_RUNTIME_DIR/scripted-helper.txt to the
// Shell. After a picture message, it waits for "shown". The line "redraw" is not a message:
// the helper waits there for "redraw". At the line "exit", it stops. Without that line, it runs
// until the Shell closes the pipe.
// $XDG_RUNTIME_DIR/scripted-helper.log gets "start <pid>" and each line of the Shell.
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import System from 'system';

const base = GLib.build_filenamev([GLib.getenv('XDG_RUNTIME_DIR'), 'scripted-helper']);
const input = new Gio.DataInputStream({base_stream: GioUnix.InputStream.new(0, false)});
const log = text => Gio.File.new_for_path(`${base}.log`).append_to(Gio.FileCreateFlags.NONE, null)
    .write_all(`${text}\n`, null);

function receive() {
    const [line] = input.read_line_utf8(null);
    if (line !== null) log(line);
    return line;
}

log(`start ${new Gio.Credentials().get_unix_pid()}`);
const script = new TextDecoder().decode(GLib.file_get_contents(`${base}.txt`)[1]);
let line = '';
for (const message of script.trim().split('\n')) {
    if (message === 'exit') System.exit(0);
    if (message !== 'redraw') print(message);
    const answer = message === 'redraw' ? 'redraw' : 'shown';
    if (message === 'redraw' || JSON.parse(message).path)
        do line = receive(); while (line !== answer && line !== null);
}
while (line !== null) line = receive();
