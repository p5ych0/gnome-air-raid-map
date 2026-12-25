// SPDX-License-Identifier: MIT
// Rounds the corners of a map actor in the overview. GNOME rounds the wallpaper there with a
// clip of its content, and that clip does not apply to child actors
// (2026-12-24-shell-extension-design.md, section 5.4).
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// size: of the monitor. bounds: left, top, right, and bottom of the clip on the monitor.
const DECLARATIONS = `
uniform vec2 size;
uniform vec4 bounds;
uniform float radius;`;
// The texture that Clutter makes for an effect has a border: about 2 pixels of the stage at the
// left and the top, and 1 at the right and the bottom. The numbers 4.0 and 2.5 are this border in
// pixels of the monitor, at the size of a workspace in the overview. The circle is half a pixel
// larger than the one of GNOME, so that the wallpaper does not show around the map. At scales 1
// and 2, a corner is wrong by one pixel of the screen at most. In the app grid, where a workspace
// is much smaller, GNOME has no round corners, so the effect is off.
const CODE = `
vec2 point = cogl_tex_coord_in[0].xy * (size + 4.0) - 2.5;
vec2 nearest = clamp(point, bounds.xy + radius, bounds.zw - radius);
cogl_color_out *= 1.0 - smoothstep(radius, radius + 1.0, distance(point, nearest));`;

// GNOME 51 replaced Shell.GLSLEffect with a new Clutter.ShaderEffect.
const Corners = GObject.registerClass(Shell.GLSLEffect
    ? class Corners extends Shell.GLSLEffect {
        vfunc_build_pipeline() {
            // GNOME 48 moved SnippetHook from Shell to Cogl.
            const {FRAGMENT} = Shell.SnippetHook ?? Cogl.SnippetHook;
            this.add_glsl_snippet(FRAGMENT, DECLARATIONS, CODE, false);
        }

        setUniform(name, values) {
            this.set_uniform_float(this.get_uniform_location(name), values.length, values);
        }
    }
    : class Corners extends Clutter.ShaderEffect {
        vfunc_get_static_snippet() {
            return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, CODE);
        }

        setUniform(name, values) {
            this.set_uniform_float(name, values.length, values);
        }
    });

// The map actor gets the corners of the wallpaper content. An effect draws the actor through
// one more texture, so it is off while the wallpaper has no round corners.
export function addCorners(actor, content) {
    const corners = new Corners({enabled: false});
    actor.add_effect(corners);
    const update = () => {
        const radius = content.rounded_clip_radius;
        const monitor = Main.layoutManager.monitors[content.monitor];
        corners.enabled = radius > 0;
        // The overview goes away in steps, also when a monitor is just gone.
        if (!corners.enabled || !monitor) return;
        // The content does not tell its clip bounds. GNOME uses the work area.
        const area = Main.layoutManager.getWorkAreaForMonitor(content.monitor);
        const [left, top] = [area.x - monitor.x, area.y - monitor.y];
        corners.setUniform('size', [monitor.width, monitor.height]);
        corners.setUniform('bounds', [left, top, left + area.width, top + area.height]);
        corners.setUniform('radius', [radius]);
        corners.queue_repaint();
    };
    // GNOME removes these handlers when it destroys the actor.
    content.connectObject('notify::rounded-clip-radius', update, actor);
    global.display.connectObject('workareas-changed', update, actor);
    update();
}
