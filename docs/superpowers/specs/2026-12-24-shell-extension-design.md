# Live GNOME Shell extension: design

- Date: 2026-12-24
- Status: the owner asked for the design and the build without a review stop
  (2026-12-24). Each decision below is a decision of the designer, unless it
  says "owner".
- Issue: [#24](https://github.com/p5ych0/gnome-air-raid-map/issues/24)
- Builds on: section 9 of
  [the first design](2026-10-23-gnome-air-raid-map-design.md)

## 1. Intent

The extension shows the live air-raid map on the desktop background of GNOME.
The picture is the same as the picture of the wallpaper updater. The extension
is for people who want the map without a change to their wallpaper settings and
without a systemd timer.

What the user gets, compared with the updater:

| | Updater | Extension |
|---|---|---|
| Wallpaper settings | Changes them, and puts them back at uninstall | Never touches them |
| Turn off | `./install.sh --uninstall` | The switch in the Extensions app; the wallpaper is back at once |
| Monitor change | New picture in 30 s or less | New picture at once |
| Picture change | 1 s fade by GNOME | No fade |
| Memory between updates | None | One helper process |

The updater stays, and it does not change for its users.

## 2. Goals, non-goals, anti-goals

### 2.1 Goals

1. The map content, the data rules, and the NEPTUN terms are those of the
   first design (sections 4.1 and 6).
2. The extension uses `core/` without changes.
3. An update of a 1920×1080 monitor blocks GNOME Shell for less than one
   frame (16 ms at 60 Hz) in 95 of 100 updates, and never for more than 50 ms.
   For a 3840×2160 monitor, the limits are 40 ms and 100 ms (section 3).
4. `disable()` removes every object, signal, timer, pixel file, and process
   that `enable()` made. Only the saved data and the boundary cache stay
   (section 6).
5. The memory of `gnome-shell` does not grow because of map updates.
6. The map shows on the desktop, in the overview, and in the workspace
   switch animation, with the rounded corners that GNOME uses there.
7. GNOME 46, 47, 48, 49, 50, and 51 work. Each one passes the GNOME test.
8. The code follows the review rules of extensions.gnome.org.

### 2.2 Non-goals

- Preferences, a panel button, notifications, sound, and clicks on the map.
- The lock screen. It shows the wallpaper of the user, as before.
- X11 sessions of GNOME 46 to 48 are not tested.
- The upload to extensions.gnome.org (section 8).

### 2.3 Anti-goals

- The map shows old data as current data.
- The desktop stutters more than goal 3 allows.
- A crash of the map code stops GNOME Shell.
- The user sees the map after they turned the extension off.

## 3. Measurements that decide the design

A prototype ran on 2026-12-24 on the development machine (i7-11850H) and in
containers with software rendering, with the NEPTUN boundaries and all
oblasts red. The containers had GNOME 46 (Ubuntu 24.04) and GNOME 47 to 51
(Fedora 41 to 45). On each version, the map was on the desktop and in the
overview, and `disable()` removed it. The times are from GNOME 46, 50, and 51.
The prototype and the images for GNOME 47, 48, 49, and 51 are not part of the
repository; the plan adds the images.

| Step | 1920×1080 | 3840×2160 |
|---|---|---|
| Draw one map with `core/` | 65 ms (container: 68 to 126 ms) | 115 to 124 ms (container: 160 to 224 ms) |
| Read and prepare the boundaries | 11 ms | 11 ms |
| Show a ready picture in GNOME Shell (upload of the pixels) | 3 to 5 ms, first two times 5 to 12 ms | 18 to 35 ms, first two times 70 to 90 ms |

- GNOME Shell runs JavaScript on the thread that draws the desktop. A draw
  inside the Shell would skip 4 to 8 frames each minute.
- At 3840×2160, one upload can skip one or two frames, and the first uploads
  can skip more. We accept this: the map changes at most about once each
  minute. The containers have no GPU, so a real computer can differ.
- 300 uploads in one loop added 12 KB (GNOME 50), 4 KB (GNOME 51), and
  8 MB (GNOME 46) to the memory of `gnome-shell`. In a stress test, the
  updater method kept about 50 picture buffers of 8 MB
  ([`2026-10-25-shell-memory.md`](../../decisions/2026-10-25-shell-memory.md)).

## 4. Approaches

1. **Draw inside `gnome-shell`.** One process and the least code. Rejected:
   it breaks goal 3.
2. **Let GNOME load a picture file** (the updater method, without the
   settings). GNOME does the rounded corners. Rejected: GNOME 51 replaced
   that loader, so two code paths are necessary. The loader also keeps dead
   buffers. And each new background makes a `GSettings` object, which is a
   condition of the freeze in
   [#10](https://github.com/p5ych0/gnome-air-raid-map/issues/10).
3. **A helper process draws; the Shell only shows the pixels. Chosen.** The
   Shell work is one upload. A crash or a leak in the map code stays outside
   the Shell. An update makes no `GSettings` object in the Shell. The cost is
   one more process.

Section 9 of the first design says that the extension draws "inside
`gnome-shell`". With approach 3, the Shell shows the map and the helper draws
it. The measurements are the reason for the change.

## 5. Parts

```
extension/   Runs inside gnome-shell
  metadata.json
  extension.js       enable() and disable(); connects the parts
  renderer.js        Starts, watches, and restarts the helper
  mapLayer.js        Puts the map on the background actors
  banner.js          The failure banner
  bannerText.js      Its text, fonts, and colors; imports nothing
  corners.js         Rounded corners in the overview
renderer/    The helper process: gjs -m renderer/main.js
  main.js            The loop: poll, draw, send
  frames.js          Draws one picture for each monitor; writes the pixels
core/        No change
updater/     Shared: net.js, store.js, display.js, and one new module, poll.js
```

`renderer/` is next to `core/` and `updater/` in the repository and in the
extension package. So the imports are the same in both places.

One part of the updater moves to its own module, `updater/poll.js`: the
requests, the checks, and the stale rules of one run (now in `run.js`). The
updater does the same as before.

### 5.1 The helper

1. At the start, it reads the saved data of the last helper in this login
   session, the boundary cache, and the monitor layout. It draws at once. So
   the map is back quickly after an unlock. These pictures always have the
   stale marks, because no poll of this helper confirmed the data. Then the
   first poll starts at once.
2. It polls every 30 s, as the updater does. A poll ends in 15 s or less.
3. It builds the view and the render key with `core/view.js`. If the key did
   not change, it draws nothing.
4. It draws one picture for each monitor, at the real pixel size of that
   monitor. One call of `pictureLayout` (`core/layout.js`) for each monitor
   gives the size, so the cap of 16.6 megapixels applies to each monitor.
   Monitors with the same size and scale share one picture.
5. It writes the pixels to a file in RAM and sends a message to the Shell.
6. At `redraw` from the Shell, it reads the monitor layout, draws all pictures
   again at once, and then polls (at most one poll every 5 s).
7. Valid boundaries stay in memory. It loads them again after one hour. If that
   fails, the old ones stay in use. Without valid boundaries, it tries again at
   each poll.

If the helper cannot draw a picture or cannot write it, it stops with an
error. So a helper that sends `{}` delivered every current picture.

The time labels use the mode `updated`, the default of the updater.

### 5.2 Messages

Each message is one line.

Helper to Shell, on standard output, in JSON:

```json
{"path": "/run/user/1000/gnome-air-raid-map@p5ych0.github.io/….rgb",
 "width": 1920, "height": 1080, "stride": 5760,
 "monitors": [{"x": 0, "y": 0, "width": 1920, "height": 1080}]}
{}
```

- The first form is one new picture. `monitors` has the rectangles in Shell
  coordinates of all monitors that show it.
- The second form ends each poll, after the pictures of that poll. It says that
  every picture is current. The first draw and a redraw do not send it; the
  poll after them does.

Shell to helper, on standard input:

- `shown`: the Shell uploaded the picture, or it has no use for it (for
  example, the monitor is gone). The helper sends one picture and then waits
  for `shown` before it does anything else. So the helper never changes a file
  that the Shell reads. The Shell sends `shown` 50 ms after the upload. So it
  can paint about three frames between two uploads, and the uploads of several
  monitors do not add up to one long stop. The Shell does not wait for a
  painted frame, because it paints none while the screen is off.
- `redraw`: the helper must draw and send all pictures again. If it comes while
  the helper waits for `shown`, the helper remembers it and does it after
  `shown`. A `redraw` during a poll cancels the rest of that poll, so its
  `{}` is not sent. The poll after the redraw sends it.

The Shell reads a picture file only between the message and its `shown`.

The Shell sends `redraw` in three cases:

- After its own `monitors-changed` signal. So the Shell always knows the new
  monitors before their pictures come.
- After the computer resumes from suspend. The old map then gets its stale
  marks at once, and new data follows.
- When the GPU driver loses its memory (section 5.4).

`disable()` closes the standard input of the helper and kills the helper. This
also works for a helper that hangs. When the process is gone, the Shell deletes
the pixel files of that process. If the Shell itself stops, the helper sees the
closed standard input, deletes its files, and stops.

### 5.3 Pixels

- Format: RGB, 8 bits for each channel, rows aligned to 4 bytes.
- The helper gets the pixels from Cairo with
  `Gdk.pixbuf_get_from_surface` (GTK 4). GNOME Shell depends on GTK 4 on
  every distribution. GTK is only in the helper, never in the Shell.
- The file name has the size, the scale, and the process number. A file never
  changes its size: a cut file under a memory map would stop the Shell.
- The Shell maps the file into memory once and uses that map for each update.
  So an update makes no garbage in the Shell. It forgets all maps after a
  monitor change and after a helper stopped, because the helper can then delete
  a file and make a new one with the same name.
- The helper names a file in a message only after it wrote every byte. A file
  with a hole on a full RAM disk would also stop the Shell. If a write fails,
  the helper deletes the file and stops with an error.
- The Shell checks that the file has `stride × height` bytes before it uses it.
- The folder is `$XDG_RUNTIME_DIR/<uuid>/`, mode 0700. The helper deletes its
  files when it stops, and the files of dead helpers when it starts.

### 5.4 The map layer in the Shell

- GNOME makes one `Meta.BackgroundActor` for each place that shows the
  wallpaper. The extension adds one child actor with the map to each one: to
  those that exist at `enable()`, and to each new one through
  `BackgroundManager._createBackgroundActor` (with `InjectionManager`).
- One picture is one `St.ImageContent`. All actors of all monitors in its
  message share it, so each message causes one upload.
- An actor shows only a picture for its exact monitor rectangle. Until that
  picture arrives, the wallpaper of the user is visible.
- In the overview, GNOME rounds the corners of the wallpaper with a clip that
  does not apply to child actors. A shader effect (`corners.js`) follows the
  radius of the GNOME clip. GNOME 51 has another class for shader effects, so
  this file has a small branch.
- Some GPU drivers lose their memory at suspend. On the
  `gl-video-memory-purged` signal, the extension sends `redraw`. GNOME 51 does
  not have that signal; there, the `redraw` after resume does the work.
- An update must not make a `GSettings` object in the Shell (section 4).

### 5.5 When the helper fails

Two rules work independently. The first one is what the user sees. The second
one repairs.

**The banner rule.** One clock starts at `enable()`, and only `{}` sets it back
to zero. A picture message does not, because the other monitors can still show
an old picture. At 90 s, the failure banner ("НЕ ОНОВЛЮЄТЬСЯ") covers every
monitor. The next `{}` removes it, because then every monitor has a current
picture. 90 s is the stale limit of the map data.
The clock does not care about the reason: a helper that never started, that
stopped, that waits for a restart, or that hangs gives the same banner.

**The restart rule.**

- When the helper stops, the extension starts it again after 5 s, then 10 s,
  20 s, and so on, up to 5 minutes. The delay goes back to 5 s only after a
  helper worked for 5 minutes. So a helper that stops soon after each start
  does not start every 5 s forever.
- Each helper has its own clock. It starts when the helper starts, and every
  message sets it back to zero. At 90 s, the extension kills the helper. The
  kill counts as a stop. So a new helper always has 90 s for its first message,
  also when the banner is already visible.
- A message that the Shell cannot read, or a file with a wrong size, also
  counts as a stop: the extension kills the helper.

**The banner** has the text and the colors of the updater banner. It is opaque
and covers the whole monitor, so no old map is visible. The Shell makes it from
`St` labels, because it must work without a helper. In the overview, it gets
smaller together with the wallpaper.

**A failed request** is not a failure of the helper. The picture then shows
the stale marks of the first design (section 6.2).

The helper prints a warning only when its text changes. So a long network
outage does not fill the journal.

### 5.6 Lock screen

GNOME turns extensions off when the screen locks, and on again at unlock. The
extension does not ask for the `unlock-dialog` mode. The lock screen shows the
wallpaper of the user. At unlock, the new helper draws the saved data first.

## 6. Files of the extension

| File | Location | Lifetime |
|---|---|---|
| Extension | `~/.local/share/gnome-shell/extensions/<uuid>/` | Until the user removes it |
| Boundary cache | `$XDG_CACHE_HOME/<uuid>/` | Survives a reboot |
| Saved data and pixels | `$XDG_RUNTIME_DIR/<uuid>/` | Data: until logout. Pixels: until the helper stops |

The UUID is `gnome-air-raid-map@p5ych0.github.io`. The extension and the
updater share no folder, so each one can go without an effect on the other.
Both can run at the same time, but the map of the extension covers the map of
the updater. The README tells the user to use one.

## 7. Tests

- **Unit tests** (`tests/run.sh`, only `gjs`): the pixels against the PNG of
  the updater, the messages, the two rules of section 5.5 with a test clock,
  the banner text against the updater, and the unchanged behavior of the
  updater after the move.
- **GNOME test** (`tests/gnome/run.sh <image> extension`) on GNOME 46 to 51,
  with a local fixture server. The plan adds the images for 47, 48, 49, and 51.
  - The map is on each monitor of the five layouts of the first design.
  - The map is in the overview, with rounded corners.
  - After `disable()`: the old wallpaper, no map actor, no helper process, no
    pixel file, and the original `_createBackgroundActor`. The same after
    `disable()` while the helper hangs.
  - The wallpaper settings are the same before, during, and after the run.
  - The map is in the workspace switch animation.
  - The session mode of the lock screen turns the extension off, and the map
    comes back after it. A real lock needs GDM, which the containers do not have.
  - A resume signal gives new pictures.
  - 20 times off and on: the counts do not grow.
  - The helper is killed: the map comes back. The helper hangs, cannot start,
    or cannot write: the banner. Then the cause goes away: the map.
  - Goal 3: 100 picture changes for each of the two sizes. The Shell measures
    the time from the message to the end of the upload, without the 50 ms pause.
    The first two do not count. Two monitors of different sizes give two uploads
    that are at least 50 ms apart. Two equal monitors give one upload. Software rendering
    copies the pixels with the CPU; the test does not measure a real GPU.
  - The Shell log has no JavaScript error from the extension.
- **Long test:** 24 hours against NEPTUN in a GNOME session, next to a session
  without the extension. Pass:
  - the memory of `gnome-shell` passes the plateau rule of check 5 of the
    first design (section 7.4), with its limit of 2 units (16,200 KB);
  - the memory of the helper: the largest anonymous + shmem PSS + `SwapPss` in the
    second half of the run is at most 8,100 KB more than the largest in the first
    half. The PSS does not count the pages in swap, so both memory checks add
    `SwapPss`. It does not count shmem pages in swap; the helper uses no shmem. The
    whole PSS also changes when another container of the same image starts or
    stops, so it is only information. No sample is taken during a draw;
  - the size of the runtime folder of the extension: the same limit;
  - the last poll of the helper is at most 90 s old in each sample;
  - every wallpaper actor shows a map at each GC probe;
  - the extension adds less than 1 % of one core, helper included;
  - every journal warning has a known cause. The same for a restart of the
    helper, and for an error of a feed.

  The soak tools watch the systemd service of the updater now. The plan adds
  the extension to them.

## 8. Delivery

- A script builds the package
  `gnome-air-raid-map@p5ych0.github.io.shell-extension.zip`.
- It is a file of the GitHub release. The user installs it with
  `gnome-extensions install <file>`.
- **Upload to extensions.gnome.org: a decision of the owner.** The review
  rules reject code that looks AI-generated, and the author must be able to
  explain the code. The owner decides after they read it. The code follows
  the other rules, so the upload needs no redesign.
- A new GNOME release needs one new test image and one run of the GNOME test.
  Then its number goes into `metadata.json`.
- The README says "in development" until the long test passes.

## 9. Pull requests

The work is a series of small pull requests. Each one has one topic, its own
tests, and leaves `main` in a working state. The plan lists them.
