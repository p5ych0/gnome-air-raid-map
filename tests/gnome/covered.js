// SPDX-License-Identifier: MIT
// GNOME Shell runs this through org.gnome.Shell.Eval, for the soak. The result is true if
// every wallpaper actor, also in the hidden overview, shows a map of the extension. The failure
// banner is a child of the map actor and hides the map.
{
    const all = actor => [actor, ...actor.get_children().flatMap(all)];
    const wallpapers = all(Main.uiGroup).filter(a => a instanceof imports.gi.Meta.BackgroundActor);
    wallpapers.length > 0 && wallpapers.every(a =>
        a.get_children().some(child => child.name === 'gnome-air-raid-map' && child.visible && child.content &&
            child.get_n_children() === 0));
}
