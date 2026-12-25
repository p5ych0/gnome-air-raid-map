# Air Raid Map for GNOME

This program shows the air-raid alerts across Ukraine as your GNOME desktop
wallpaper. It draws the map from live NEPTUN data with GJS and Cairo, and it
uses no browser. There are two ways to use it. Both show the same map:

- **The live extension** for GNOME Shell 46 to 51. It shows the map on the
  desktop background, and it does not change your wallpaper settings. A small
  helper process gets the data every 30 seconds and draws the map.
- **The wallpaper updater** for GNOME 46 or newer. A systemd user timer starts
  it every 30 seconds. Each run draws a new picture only when the content
  changes, sets the wallpaper, and exits. Nothing stays in memory between
  runs.

Use the extension or the updater, not both. If both run, the map of the
extension covers the map of the updater, and both ask NEPTUN for data.

**Original idea:** [FullyRealist/LivelyAirRaidAlert](https://github.com/FullyRealist/LivelyAirRaidAlert)
shows a live alert map on Windows through Lively Wallpaper. Credit for the
original wallpaper idea belongs to FullyRealist. This project brings the idea
to GNOME on Linux. It draws a native map from NEPTUN's public alert, threat,
and boundary data.

![The air-raid map as the GNOME wallpaper](docs/images/gnome-air-raid-map.png)

GNOME Shell 50 on Fedora 44, one 1920×1080 monitor, live NEPTUN data
(24 October 2026, 20:09 UTC).

## Requirements

- For the extension: GNOME Shell 46, 47, 48, 49, 50, or 51. We test each of
  these versions in a container, with a Wayland session. We do not test X11
  sessions.
- For the updater: GNOME 46 or newer, on Linux, and a systemd user session. We
  test on Fedora 44 (GNOME 50) and Ubuntu 24.04 (GNOME 46). Other
  distributions with GNOME 46 or newer, for example Ubuntu 26.04 LTS and
  Debian 13, should also work, but we do not test them.
- Internet access to `neptun.in.ua` over HTTPS, and the system CA
  certificates (package `ca-certificates`).

The program needs no root access, no browser, no Node.js, and no API key.

The extension needs the command `gjs`. On Fedora, GNOME Shell installs it. On
Debian and Ubuntu, install it with `sudo apt install gjs`. Without it, the
extension shows only the failure banner, after 90 seconds.

The installer of the updater checks for the items in this table. A standard
GNOME desktop has all of them. If one is missing, the installer prints the
package name and stops.

| Item | Fedora package | Debian and Ubuntu package |
|---|---|---|
| `gjs` | `gjs` | `gjs` |
| `gsettings` | `glib2` | `libglib2.0-bin` |
| `systemctl` | `systemd` | `systemd` |
| libsoup 3 | `libsoup3` | `gir1.2-soup-3.0` |
| Pango and PangoCairo | `pango` | `gir1.2-pango-1.0` |
| Cairo | `gobject-introspection` | `gir1.2-freedesktop` |
| The settings schema `org.gnome.desktop.background` | `gsettings-desktop-schemas` | `gsettings-desktop-schemas` |

To install these packages and the CA certificates on Fedora:

```sh
sudo dnf install gjs glib2 libsoup3 pango gobject-introspection gsettings-desktop-schemas ca-certificates
```

To install these packages and the CA certificates on Debian and Ubuntu:

```sh
sudo apt install gjs libglib2.0-bin gir1.2-soup-3.0 gir1.2-pango-1.0 gir1.2-freedesktop gsettings-desktop-schemas ca-certificates
```

## Install

### Live extension

If the updater is installed, [uninstall it](#uninstall-the-updater) first.

1. Download the package of the latest release and install it. Do not use
   `sudo`. If your computer does not have `curl`, download
   `gnome-air-raid-map.shell-extension.zip` with your browser from the
   [latest release](https://github.com/p5ych0/gnome-air-raid-map/releases/latest).

   ```sh
   curl -fLO https://github.com/p5ych0/gnome-air-raid-map/releases/latest/download/gnome-air-raid-map.shell-extension.zip
   gnome-extensions install --force gnome-air-raid-map.shell-extension.zip
   ```

2. Log out and log in again. GNOME Shell finds a new extension only at the
   login.
3. Turn the extension on:

   ```sh
   gnome-extensions enable gnome-air-raid-map@p5ych0.github.io
   ```

The map shows within a few seconds. To turn it off, use
`gnome-extensions disable` with the same name, or the app "Extensions" if it
is installed. Your own wallpaper then shows again.

To update the extension, do steps 1 and 2 again. To see its messages:

```sh
journalctl --user -b | grep gnome-air-raid-map
```

To remove the extension and its copy of the boundary files:

```sh
gnome-extensions uninstall gnome-air-raid-map@p5ych0.github.io
rm -r ~/.cache/gnome-air-raid-map@p5ych0.github.io
```

### Wallpaper updater

Run the installer as your normal user. Do not use `sudo`.

```sh
git clone https://github.com/p5ych0/gnome-air-raid-map.git
cd gnome-air-raid-map
./install.sh
```

The installer prints `gnome-air-raid-map: installed.` The wallpaper shows the
map within a few seconds.

If no graphical session runs (for example, over SSH), the installer only
enables the timer. The map then starts at your next graphical login.

To see the timer and the last runs:

```sh
systemctl --user list-timers gnome-air-raid-map.timer
journalctl --user -u gnome-air-raid-map.service -n 20
```

### Update the updater

```sh
cd gnome-air-raid-map
git pull
./install.sh
```

The installer replaces the program. It keeps the wallpaper settings that it
saved at the first install.

### Uninstall the updater

```sh
./install.sh --uninstall
```

The uninstall stops the timer and puts back your wallpaper settings from
before the first install. Then it deletes all files of the program.

### What the program changes

The program writes only in your home folder, in your user session, and in
your own GNOME settings. It does not change system files, the lock-screen
picture, or the settings of other users.

**The extension** does not change your wallpaper settings. It uses these
folders:

| Location | Content |
|---|---|
| `~/.local/share/gnome-shell/extensions/gnome-air-raid-map@p5ych0.github.io/` | The program |
| `~/.cache/gnome-air-raid-map@p5ych0.github.io/` | The NEPTUN boundary files |
| `$XDG_RUNTIME_DIR/gnome-air-raid-map@p5ych0.github.io/` | The pictures and the last data. This folder is in RAM, and the system deletes it at logout. |

**The updater** uses these folders:

| Location | Written by | Content |
|---|---|---|
| `~/.local/share/gnome-air-raid-map/` | Installer | The program (`core/`, `updater/`, `LICENSE`) and the failure banner `banner.png` |
| `~/.config/systemd/user/` | Installer | The units `gnome-air-raid-map.service`, `gnome-air-raid-map.timer`, and `gnome-air-raid-map-failed.service` |
| `~/.local/state/gnome-air-raid-map/previous-wallpaper` | Installer | Your wallpaper settings from before the first install |
| `~/.cache/gnome-air-raid-map/` | Updater | The NEPTUN boundary files, with their ETags and the time of the last check |
| `$XDG_RUNTIME_DIR/gnome-air-raid-map/` | Updater | The wallpaper picture and the state file. This folder is in RAM, and the system deletes it at logout. |

These paths are the defaults. If you set `XDG_DATA_HOME`, `XDG_CONFIG_HOME`,
`XDG_STATE_HOME`, or `XDG_CACHE_HOME`, the program uses those folders. The
installer reads them in the shell that runs it. It writes `XDG_CACHE_HOME`
into the service unit, so the updater uses the same cache folder, also when
the systemd user manager has another value. The uninstall reads the cache
folder from the unit. Run the uninstall from a shell with the same values of
the other three variables.

The installer enables the timer for `graphical-session.target`. The updater
sets these keys of `org.gnome.desktop.background`:

- `picture-uri` and `picture-uri-dark`: the picture in
  `$XDG_RUNTIME_DIR/gnome-air-raid-map/`.
- `picture-options`: `spanned`.

When a run fails, the failure unit sets `picture-uri` and `picture-uri-dark`
to the banner. It also sets `picture-options` to `centered` and
`primary-color` to `#0e1722`. The uninstall puts back all four keys.

## What the map shows

- The oblasts and raions (districts) of Ukraine, with the oblast names in
  Ukrainian.
- The red and yellow alert levels from NEPTUN. The map draws red after
  yellow, so a yellow alert cannot hide a red alert.
- Small white threat icons at the positions that NEPTUN reports. The types
  are drones, FPV drones, reconnaissance aircraft, cruise missiles, ballistic
  missiles, guided bombs (КАБ), MiG-31K aircraft, and unknown threats.
- Each icon is 12 to 16 logical pixels, with no background and no type label.
  A group shows only a small count, such as **×2** or **×3**. Advisory icons
  are blue.
- An icon turns to its direction only when NEPTUN gives a direction without
  its presumed-course flag. The program does not predict movement between
  pictures.
- A report outside the map area does not show. The program never moves it to
  the edge of the map.
- Reports with a region but no position show in a list at the left, never on
  the map. A long list ends with an overflow count. Advisory reports in the
  list have the label **Спостереження**.
- Top left: the title **ПОВІТРЯНІ ТРИВОГИ**.
- Top right: **Тривоги: оновлено HH:MM** and
  **Загрози: оновлено HH:MM · N повідомл.** HH:MM is the time of the last
  successful update of that feed. N is the number of active threat reports.
- Bottom left: the legend. Bottom right: **Дані: neptun.in.ua** and
  **Дотримуйтеся офіційних сигналів тривоги.** (Follow official air-raid
  alerts.)

### Stale data

The picture never shows old data as current data. It never shows "no alert"
after a failed request.

- Data is stale after a failed request or an invalid response. It is also
  stale 90 seconds after the last valid response.
- An alert for a region that is not in the NEPTUN boundary files makes the
  whole response invalid. The map then shows the last valid alerts with the
  stale marks, and the log names the region. The program knows the old names
  of the four raions that Parliament renamed in September 2024, because the
  boundary files still use them.
- An invalid response never replaces the last valid data.
- Stale alerts: the alert colors show at 40 % opacity. The status line shows
  **ДАНІ ЗАСТАРІЛИ**. The center of the map shows
  **Немає актуальних даних тривог**.
- Stale threats: the map shows no threat icons and no region list. The status
  line shows **Загрози: немає актуальних даних**.
- Before the first valid alert data, the status line shows
  **ОЧІКУВАННЯ ДАНИХ**.
- Without the boundary files (for example, NEPTUN is not available at the
  first run), the picture shows **Завантаження мапи…**.
- A failure of the threat feed does not stop the alert updates. A failure of
  the alert feed does not stop the threat updates.
- The picture is in RAM. After a logout or a reboot, GNOME cannot show an old
  map as current data.

### Failure banner

A failed request does not stop a run. The run draws the stale data with the
marks above. A run fails only on an error of its own. For example, a run
fails at the 25-second time limit or at the 300 MB memory limit.

When a run fails, a second unit shows the failure banner. The banner has
three lines:

- **НЕ ОНОВЛЮЄТЬСЯ** (not updating)
- **Дані на шпалерах можуть бути застарілими** (the wallpaper data can be
  out of date)
- **Дотримуйтеся офіційних сигналів тривоги.** (Follow official air-raid
  alerts.)

The banner shows no time. The next good run puts the live map back.

The extension shows the same banner when its helper stops, hangs, cannot
start, or cannot write its files. The banner covers the map on every monitor
90 seconds after the last time that all pictures were current. The extension
starts the helper again by itself. The banner goes away when all pictures are
current again.

## Multiple monitors

The extension draws one picture for each monitor, in the size and scale of
that monitor, up to the size cap (see "Limits"). After a change of the
monitors, it draws new pictures at once. We tested the layouts of the table
below on GNOME 46 to 51. The exception is layout 5 without "Fractional
Scaling": GNOME 51 does not have that mode.

The rest of this section is about the updater:

- The updater sets one picture for all monitors, with `picture-options` set
  to `spanned`.
- Each monitor gets its own full map, with all text, in the size and aspect
  ratio of that monitor.
- The picture has enough pixels for the monitor with the highest scale. Text
  and lines are sharp on each monitor.
- Each run reads the monitor layout from GNOME. After you change the
  resolution, rotation, scale, or monitors, the next run draws a new picture.
  This takes 30 seconds or less.
- The text starts 96 logical pixels from the left edge, so the Ubuntu Dock
  does not cover it. On the other edges, the margin is 64 logical pixels. On
  a monitor with scale 2, that is 192 and 128 physical pixels. The top bar
  does not cover the text.

We tested these layouts in GNOME 50 (Fedora 44) and GNOME 46 (Ubuntu 24.04):

| Layout | Monitors | Scales | GNOME 50 | GNOME 46 |
|---|---|---|---|---|
| 1 | 1920×1080 | 1 | Pass | Pass |
| 2 | 3840×2160 | 2 | Pass | Pass |
| 3 | 1080×1920 (portrait) | 1 | Pass | Pass |
| 4 | 1920×1080 and 2560×1080 | 1 and 1 | Pass | Pass |
| 5 | 1920×1080 and 3840×2160 | 1 and 2 | Pass | Pass, also with "Fractional Scaling" on |

"Pass" means that each monitor shows one whole map, centered, not cut, and
not stretched. All 25 test points on each monitor show the correct pixel of
the picture. Monitors with different scales work, so there is no limit for
mixed-scale setups. The details are in
[docs/decisions/2026-10-23-multi-monitor-mode.md](docs/decisions/2026-10-23-multi-monitor-mode.md).

We did not test these setups:

- Fractional scales, such as 125 % or 150 %. The picture can move by one
  pixel.
- Monitors above one another, or monitors with different top edges.

GNOME shows the failure banner (1200×360) at its own size, in the center of
each monitor. On a portrait monitor 1080 pixels wide, GNOME cuts 60 pixels of
plain background at each side of the banner. The text stays fully visible.

## Limits

- **A picture, not an interactive map.** You cannot zoom, pan, or click the
  map. The text `neptun.in.ua` on the picture is not a link. The picture has
  no animation and no sound.
- **Lock screen.** The lock screen shows your own wallpaper. The extension is
  off while the screen is locked, and it starts again after the unlock. The
  last map then shows at once with the stale marks, until NEPTUN answers.
- **Extension after a suspend.** The extension draws a new map after a resume.
  If its helper hangs at the suspend, an old map can stay for up to
  90 seconds.
- **Extension and text size of the banner.** GNOME 46 to 50 can use one text
  scale for all monitors. Then the text of the failure banner can have half
  its size on a second monitor with scale 2. The banner still covers that
  monitor. We did not test this case.
- **Extension and real hardware.** The tests of the extension run in
  containers, without a real GPU and without a real suspend.
- **Delay.** The program asks NEPTUN for data every 30 seconds. A change in
  the data shows on the desktop within 30 seconds plus the time to get the
  data and to draw. That usually takes less than 1 second. On a slow network,
  the requests can add up to 15 seconds (the time limit of a request).
- **Picture changes.** The status time changes each minute, so the picture
  changes at least once a minute. With the updater, GNOME fades to each new
  picture in 1 second. The extension changes the picture without a fade.
- **Size cap.** A picture has 16,600,000 pixels or fewer (the area of two 4K
  monitors). The program scales a larger picture down, and GNOME scales it up
  again. The aspect ratio does not change. The updater draws one picture for
  all monitors, so three or more 4K monitors lose some sharpness. The
  extension draws one picture for each monitor, so only a monitor larger than
  the cap (6K or 8K) loses some.
- **Trust store.** The program checks the NEPTUN certificate against the
  system CA file `/etc/ssl/certs/ca-certificates.crt`. On Debian and Ubuntu,
  that is the default trust store. On Fedora, it replaces the p11-kit trust
  store, to use less CPU time. On Fedora, `update-ca-trust` writes that file.
  On Debian and Ubuntu, `update-ca-certificates` writes it. Run that tool
  after you change the system trust. If the file is missing or empty, the
  program uses the default trust store.
- **Language.** The text on the picture is in Ukrainian only.
- **Memory of GNOME Shell with the updater.** GNOME Shell keeps some freed
  memory after picture changes. The amount stops at a ceiling. See "Resource
  use".
- **Freeze risk of the updater.** A rare GJS deadlock can freeze GNOME Shell
  when another program changes a setting at the same moment. See issue
  [#10](https://github.com/p5ych0/gnome-air-raid-map/issues/10). It can occur
  when GNOME loads a new wallpaper. A new picture of the extension does not
  load a wallpaper.

### Resource use

We measured the extension for 24 hours on Fedora 44 at 1920×1080, against
NEPTUN, next to a session without the extension:

- **CPU:** the extension and its helper use 0.5 % of one core.
- **Memory of the helper:** 41 to 53 MB.
- **Memory of GNOME Shell:** about 12 MB more than without the extension, in
  the first hour and in the last hour.
- **Files in RAM:** 6 MB.

The details are in
[docs/decisions/2026-12-27-extension-soak.md](docs/decisions/2026-12-27-extension-soak.md).

GNOME Shell must not stop for long when it shows a new picture. We measured
100 updates for each size, on GNOME 46 to 51, with software rendering, on a
computer with a load of 6 to 12 on 16 processors:

| Size | 95 of 100 updates | Longest update |
|---|---|---|
| 1920×1080 | 8 ms or less | 10 ms |
| 3840×2160 | 37 ms or less | 68 ms |

The first two updates after the start do not count, and they can take longer.
With a much higher load, the times are longer too.

We measured these values of the updater on Fedora 44:

- One run at 1920×1080 uses a median of 0.21 s of CPU time (max 0.31 s in
  1,000 runs) and 71 to 75 MB of peak memory.
- With the real timer against NEPTUN, at 1920×1080 with the default label
  mode, the updater used 0.76 % of one CPU core over 24 hours (the second
  soak). The soak ran three GNOME sessions on one host at the same time,
  and the earlier 35-minute measurements (0.68 %) measured one session each.
- At the size cap with two equal 4K monitors, a run uses 0.62 s of CPU time
  or less. With three different monitors at the cap, a run uses up to 0.95 s
  on a quiet machine. When other programs load the machine, a run can use
  about 1.3 s. We measured these values with an earlier build that kept a
  prepared copy of the boundary files. The current build uses about 5 ms
  more for each run.
- GNOME Shell in two 24-hour soaks, at 1920×1080, compared with a session
  without the updater. The first soak ran on 2026-10-24. The second soak
  ran on 2026-10-25 and 2026-10-26, with the current build.
  - In the first soak, with the default label mode, the updater added
    0.504 % of one CPU core to the Shell service (the Shell and its glycin
    image loaders).
  - In the first soak, the memory of `gnome-shell` rose for about 12 hours
    and then stopped at a ceiling. In the last 12 hours, its anonymous
    memory after one garbage collection stayed at about 200 to 240 MB.
  - The cause is the C library (glibc). It keeps the freed memory of old
    pictures inside `gnome-shell`, for later use. A call of `malloc_trim(0)`
    gives this memory back to the system.
  - The live memory of `gnome-shell` does not grow. A test of 4,176
    picture changes ran with `MALLOC_MMAP_THRESHOLD_=131072` set in the
    test Shell. This setting makes glibc give each freed picture back to
    the system at once. It was a test setting, not a recommendation. After
    three garbage collections, the memory of
    `gnome-shell` rose by 7.5 MB in the first 418 changes. In the next
    3,758 changes, it rose by 1 MB.
  - The second soak measured the live memory of `gnome-shell` each hour,
    after three garbage collections and `malloc_trim(0)`. The live memory
    did not grow. The plateau rule takes the rise of the largest value from
    the first half of the soak to the second half. It subtracts the same
    rise of the session without the updater. The result is -0.5 MB for the
    default label mode and +0.5 MB for the label mode `unchanged`. The limit
    is 15.8 MB.
  - In the second soak, the updater added 0.511 % of one CPU core to the
    Shell service with the default label mode, and 0.444 % with the label
    mode `unchanged`.
  - The details are in
    [docs/decisions/2026-10-25-shell-memory.md](docs/decisions/2026-10-25-shell-memory.md).
- The service limits each run to 300 MB of memory and 25 seconds.

## Development

The updater needs no build step, and `tools/build-extension.sh` packs the
extension into a zip file. The program uses GJS with ES modules, libsoup 3,
Cairo, Pango, and Gio. It has no npm packages, no Python, and no compiled
code.

Change `VERSION` in `updater/version.js` for each release. The render key
includes it, so the first run after an update draws the picture again.

Run the unit tests with the GJS of your computer:

```sh
tests/run.sh
```

The unit tests also need GTK 4 (`gtk4` on Fedora, `gir1.2-gtk-4.0` on Ubuntu),
because the helper of the extension uses it.

The GNOME tests use a headless GNOME Shell in a disposable Podman container.
They do not change your computer. There is one image for each GNOME version:

| Image | GNOME | GJS |
|---|---|---|
| `ubuntu2404` | 46 | 1.80 |
| `fedora41` | 47 | 1.82 |
| `fedora42` | 48 | 1.84 |
| `fedora43` | 49 | 1.86 |
| `fedora44` | 50 | 1.88 |
| `fedora45` | 51 | 1.90 |

```sh
tests/gnome/run.sh fedora44 unit
tests/gnome/run.sh ubuntu2404 unit
tests/gnome/run.sh fedora44 run 1920x1080
```

The general form is `tests/gnome/run.sh <image> <scenario> [monitor ...]`.
The output goes to `tests/gnome/out/<image>-<scenario>/`.

| Scenario | What it does |
|---|---|
| `unit` | Runs `tests/run.sh` with the GJS of the image. |
| `run` | Runs the updater 3 times against NEPTUN, 30 seconds apart, and takes a screenshot after each run. |
| `reload` | Writes 100 pictures with each reload method and checks that GNOME shows each one. |
| `layouts` | Checks the monitor layouts of the table in "Multiple monitors". |
| `extension` | Builds and installs the package of the extension, and checks the map on the desktop. This scenario and the next three need `zip` on your computer. |
| `extension-overview` | Checks the map in the overview, monitor changes, and the signals of a resume. |
| `extension-failures` | Causes failures of the helper, and checks the failure banner. |
| `extension-timing` | Measures the time of 100 updates for each of two sizes. Run it alone, on a computer that is not busy. |
| `install` | Installs the program, shows the failure banner, and uninstalls the program. |

`tests/gnome/run-systemd.sh <image> systemd` tests the real units and
`install.sh` under a real systemd user manager. It has only the images
`fedora44` and `ubuntu2404`.

### Leak checks

The 1,000-run checks use a local fixture server, not NEPTUN. They need `curl`
and GNU `time` (`/usr/bin/time`). First, download
the NEPTUN files once into `tests/leak/.cache/`. Git ignores this folder.
Do not commit these files.

```sh
tests/leak/fetch-geometry.sh
mkdir -p out
tests/leak/run-many.sh 1000 1920x1080@1 > out/leak-1080.txt
gjs -m tests/leak/summarize.js --peak-limit 122880 out/leak-1080.txt
tests/leak/run-many.sh 1000 3840x2160@1,3840x2160@1 > out/leak-cap.txt
gjs -m tests/leak/summarize.js --peak-limit 204800 out/leak-cap.txt
```

`run-many.sh` checks the files and the processes after the runs.
`summarize.js` checks the exit codes, the peak memory and its trend, and the
CPU time of each run.

The 24-hour soak runs the real timer against NEPTUN in three GNOME sessions.
Two sessions run the updater, and one session is a control without it. The
header of `tests/leak/soak.sh` gives the full command, which keeps the
computer awake. The soak needs `gdb` on the host: each hourly probe calls
`malloc_trim(0)` in `gnome-shell` of each session.

```sh
tests/leak/soak.sh 86400
gjs -m tests/leak/summarize.js --soak --expect 86400 tests/gnome/out/soak-latest
```

For the extension, start `tests/leak/soak.sh 86400 extension control`.

### Other tools

- `gjs -m tests/render-fixtures.js <folder>` draws the visual fixtures with
  synthetic data, at four sizes.
- `tests/check-labels.sh` downloads the NEPTUN boundaries and checks the
  oblast labels against them. It needs the network.
- These environment variables change a run for tests. The last two are only
  for the updater:
  - `AIR_RAID_MAP_API_BASE`: another server instead of `https://neptun.in.ua`.
  - `AIR_RAID_MAP_DISPLAY`: a fixed layout, for example `1920x1080@1`.
  - `AIR_RAID_MAP_LABEL_MODE`: `updated` (the default) or `unchanged`.
  - `AIR_RAID_MAP_PICTURE_OPTIONS`: `spanned` (the default) or `zoom`.
- The design is in
  [docs/superpowers/specs/](docs/superpowers/specs/2026-10-23-gnome-air-raid-map-design.md).
  The test results that decided the design are in [docs/decisions/](docs/decisions/).
- The design of the extension is in
  [docs/superpowers/specs/](docs/superpowers/specs/2026-12-24-shell-extension-design.md).

## Data and terms

- The data comes from [NEPTUN](https://neptun.in.ua/): the alerts, the
  threats, and the oblast and raion boundaries.
- The program sends only GET requests. The updater and the helper of the
  extension request `/api/v1/alerts` and `/api/v1/threats` every 30 seconds.
  The extension also asks for them when it starts, after a resume, after a
  change of the monitors, and after the graphics card loses its memory. It
  waits at least 5 seconds between two of these requests.
- The program keeps the boundary files in its folder in `~/.cache/`.
  Normally it checks them once an hour, with a conditional request. After an
  error, it can check them again every 30 seconds. The updater also does this
  when it cannot save its cache.
- This repository does not contain NEPTUN's GeoJSON files. The boundary
  data belongs to its owners (OpenStreetMap and others).
- Each map shows the attribution **Дані: neptun.in.ua**.

See [NEPTUN's API documentation](https://neptun.in.ua/developers) and
[terms](https://neptun.in.ua/api-terms).

NEPTUN is an information aggregator, not an official alert system. The
provider controls the availability and the accuracy of the data.
**Follow official air-raid alerts.**

## Other desktops

- KDE Plasma 6: [plasma-air-raid-map](https://github.com/p5ych0/plasma-air-raid-map),
  a native wallpaper plugin.
- GNOME: this project, a live GNOME Shell extension and a wallpaper updater
  with a systemd user timer.
- Hyprland, Sway, and niri: [wayland-air-raid-map](https://github.com/p5ych0/wayland-air-raid-map),
  a wallpaper updater with a systemd user timer and awww (or hyprpaper on Hyprland).

## Credits and license

- Original live-wallpaper idea: [FullyRealist/LivelyAirRaidAlert](https://github.com/FullyRealist/LivelyAirRaidAlert).
- The map, the data rules, and the threat icons come from the KDE Plasma 6
  version, [p5ych0/plasma-air-raid-map](https://github.com/p5ych0/plasma-air-raid-map).
  The GNOME version, [p5ych0/gnome-air-raid-map](https://github.com/p5ych0/gnome-air-raid-map),
  ports them. The Hyprland, Sway, and niri version,
  [p5ych0/wayland-air-raid-map](https://github.com/p5ych0/wayland-air-raid-map),
  copies the map code of the GNOME version 0.2.0.
- Alert, threat, and map-boundary data: [NEPTUN](https://neptun.in.ua/),
  under its provider terms.
- This project: MIT license. See [LICENSE](LICENSE).

The MIT license of this repository does not relicense provider content or
services.
