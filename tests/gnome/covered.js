// SPDX-License-Identifier: MIT
// GNOME Shell runs this through org.gnome.Shell.Eval, for the soak. The result is true if
// every wallpaper actor, also in the hidden overview, shows a map of the extension.
{
    const all = actor => [actor, ...actor.get_children().flatMap(all)];
    const wallpapers = all(Main.uiGroup).filter(a => a instanceof imports.gi.Meta.BackgroundActor);
    wallpapers.length > 0 && wallpapers.every(a =>
        a.get_children().some(child => child.name === 'gnome-air-raid-map' && child.content));
}
