# Live GNOME Shell Extension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A GNOME Shell extension that shows the live air-raid map on the desktop background and does not change the wallpaper settings.

**Architecture:** A helper process (`renderer/`) polls NEPTUN, draws one picture for each monitor with `core/`, writes raw RGB pixels to `$XDG_RUNTIME_DIR`, and tells the Shell on standard output. The extension (`extension/`) uploads the pixels into one shared image for each monitor and shows it as a child of each wallpaper actor.

**Tech Stack:** GJS ES modules; Shell side: Clutter, Cogl, St, Meta, Shell, Gio, GLib; helper: Cairo, Pango, Gdk 4 (only `pixbuf_get_from_surface`), libsoup 3; Bash and Podman for the tests.

**Spec:** `docs/superpowers/specs/2026-12-24-shell-extension-design.md` (read it with this plan).

## Global Constraints

- GNOME 46, 47, 48, 49, 50, and 51.
- `core/` does not change. The updater does the same as before for its users.
- Files in `extension/` never import Gdk, Gtk, Adw, Cairo, or Soup, and make no blocking file or network call. `Gio.Subprocess` and a read of a mapped file in RAM are allowed.
- Files in `renderer/` never import Clutter, Cogl, Meta, St, or Shell.
- Nothing is made, connected, or changed before `enable()`. `disable()` removes all of it.
- An update (a picture message or `{}`) never makes a `Gio.Settings` or a `Meta.Background` object in the Shell.
- UUID: `gnome-air-raid-map@p5ych0.github.io`.
- Poll period 30 s. Request deadline 15 s. Boundary check every hour. Silence limit 90 s, with one clock for the banner and one clock for each helper. Restart delays 5 s, doubled up to 300 s; back to 5 s after a helper worked for 300 s.
- No NEPTUN GeoJSON file in the repository.
- Each JavaScript file starts with `// SPDX-License-Identifier: MIT`.
- Each task is one pull request. `tests/run.sh` passes at the end of each task.

## Review Focus

- The monitor layout changes while the helper draws: the Shell answers `shown` for a picture of a monitor that is gone, sends `redraw`, and the new monitor gets its picture (Task 7).
- The screen locks and unlocks quickly: `disable()` and `enable()` run before the old helper stopped. The Shell deletes only the files of the old helper (Tasks 3, 4, and 5).
- `$XDG_RUNTIME_DIR` is full: the helper stops with an error, and the banner comes after 90 s (Tasks 3 and 8).
- The network is down after an unlock with saved boundaries: the map comes at once with stale marks (Task 4).
- Each helper stops just after its first draw: no `{}` ever comes, so the banner comes at 90 s (Tasks 4 and 5).
- Two monitors with the same size and different scales: two pictures, not one (Task 3).

---

### Task 1: Test images for GNOME 47, 48, 49, and 51

**Files:**
- Create: `tests/gnome/Containerfile.fedora41` (GNOME 47), `.fedora42` (48), `.fedora43` (49), `.fedora45` (51)
- Modify: `tests/gnome/run.sh` (the image list and the usage text), `README.md` (the image list in "Development")

**Interfaces:**
- Produces: `tests/gnome/run.sh <fedora41|fedora42|fedora43|fedora44|fedora45|ubuntu2404> <scenario> [monitor…]`.

- [ ] **Step 1:** Copy `Containerfile.fedora44` for each version. Change the base image and the comment.
- [ ] **Step 2:** Accept the new names in `run.sh`.
- [ ] **Step 3:** Run `tests/gnome/run.sh <image> run` for the four new images, at the same time. Expected: each prints its GNOME version. The scenario belongs to the updater: record each failure as a fact in the PR, and do not fix the updater here.
- [ ] **Step 4:** Commit.

### Task 2: Move the poll of one run to `updater/poll.js`

**Files:**
- Create: `updater/poll.js`, `tests/unit/test-poll.js`
- Modify: `updater/run.js`, `updater/store.js`, `tests/unit/test-store.js`

**Interfaces:**
- Produces, in `updater/poll.js`:
  - `isFeed(value) -> boolean` (moved from `run.js`)
  - `async poll({session, base, loadBoundaries, now, alerts, threats}) -> {alerts, threats, geometry, geometryVersion, warnings}`. `loadBoundaries` is an async function that returns what `loadGeometry` returns. `poll` never rejects. Without boundaries, `geometry` and `geometryVersion` are `null`. The warning texts are those of `run.js` now.
- Produces, in `updater/store.js`:
  - `cachedGeometry(cacheDir) -> {geometry, version} | null`: both files from the cache without a request, or `null` if one is missing or damaged. `version` has the format of `loadGeometry`.

- [ ] **Step 1:** Write `test-poll.js` with the fixture server: a good poll gives two feeds without an error, the geometry, and no warnings; a 500 answer for the alerts keeps the last payload, sets `error`, and gives one warning `alerts: HTTP 500`; a `loadBoundaries` that rejects gives `geometry === null` and one warning that starts with `boundaries: `; the three loads start at the same time.
- [ ] **Step 2:** Write the tests of `cachedGeometry`: `null` for an empty folder and for one damaged file; after `loadGeometry`, the same `version` as `loadGeometry` and no request on the server.
- [ ] **Step 3:** Run both files. Expected: they fail, because the exports are missing.
- [ ] **Step 4:** Move the code. `run.js` calls `poll` with `loadBoundaries: () => loadGeometry(session, base, paths.cacheDir, now)`.
- [ ] **Step 5:** Run `tests/run.sh`. Expected: all pass, with no change in `test-run.js`. Commit.

### Task 3: Pixel files for the Shell

**Files:**
- Create: `renderer/frames.js`, `tests/unit/test-frames.js`

**Interfaces:**
- Produces:
  - `framePlan(display) -> [{width, height, scale, layout, monitors: [{x, y, width, height}]}]`: `display` is the result of `updater/display.js`. One entry for each different size and scale. `layout` is `pictureLayout({mode, monitors: [monitor]})`. `monitors` has the Mutter rectangles that share the picture.
  - `class FrameStore { constructor(dir, pid); write(entry, geometry, view) -> message; keepOnly(plan); clear() }`. `message` is `{path, width, height, stride, monitors}`. The file name is `frame-<pid>-<width>x<height>@<scale>.rgb`.

- [ ] **Step 1:** Write the tests of `framePlan`: one monitor; two equal monitors give one entry with two rectangles; equal size with scales 1 and 2 gives two entries; logical mode 1920×1080 at scale 2 gives 3840×2160 pixels and the rectangle 1920×1080; a monitor above 16.6 megapixels gets the cap.
- [ ] **Step 2:** Write the tests of `FrameStore`:
  - The pixels are equal to those of `GdkPixbuf` from the PNG of `renderPicture` for the same view, for widths 1920 and 1366 (row padding).
  - `stride` is `ceil(width × 3 / 4) × 4`, and the file has `stride × height` bytes, also for the last row.
  - A second `write` keeps the inode: a `GLib.MappedFile` made before it shows the new pixels.
  - A write that fails (a folder without write permission; `/dev/full` through a link; a file size limit for a short write) throws and leaves no file.
  - The constructor makes the folder with mode 0700 and deletes `frame-<pid>-*` files of processes that do not run. Files of a running process stay.
  - `clear()` deletes only the files of this process.
- [ ] **Step 3:** Run it. Expected: it fails, because the module is missing.
- [ ] **Step 4:** Implement. Use `Gdk.pixbuf_get_from_surface` and one full write of all bytes from offset 0. `GdkPixbuf` can leave out the padding of the last row: add it.
- [ ] **Step 5:** Run `tests/run.sh`. Commit.

### Task 4: The helper process

**Files:**
- Create: `renderer/main.js`, `renderer/loop.js`, `tests/unit/test-renderer.js`

**Interfaces:**
- Consumes: `poll`, `isFeed`, `cachedGeometry`, `loadGeometry`, `framePlan`, `FrameStore`.
- Produces: `gjs -m renderer/main.js <uuid>`, with the messages of spec 5.2. Environment for tests: `AIR_RAID_MAP_API_BASE`, `AIR_RAID_MAP_DISPLAY`, `AIR_RAID_MAP_POLL_SECONDS` (default 30, minimum 5; other values give a warning and 30). Paths: `$XDG_RUNTIME_DIR/<uuid>/` and `$XDG_CACHE_HOME/<uuid>/`. Saved data: `feeds.json` with `{version: 1, alerts, threats}`.
- `renderer/loop.js` has `class Loop` with the state and no process code: `constructor({poll, loadBoundaries, readDisplay, frames, send, save, now, warn})`, `start(saved)`, `tick()`, `redraw()`, `shown()`.

- [ ] **Step 1:** Write the tests of `Loop` with fakes:
  - `start` with saved feeds and cached boundaries sends pictures before the first poll ends. Both feeds are marked as stale in them, also when the data is new. It sends no `{}`; the first poll does.
  - `redraw()` during a poll cancels the rest of that poll: no `{}` until the poll after the redraw ends. A late result of the cancelled poll is not drawn and not saved.
  - After a poll with the same render key, it sends only `{}`.
  - With two entries, the second picture goes out only after `shown()`. `{}` goes out after the last `shown()`.
  - `redraw()` reads the layout, gives every picture again before its poll, and marks old feeds as stale. During a wait for `shown()`, it starts after that `shown()`.
  - Two calls of `redraw()` in 5 s start one poll.
  - Without valid boundaries, each `tick()` loads them again. With them, the next load comes after one hour. A reload that rejects keeps the boundaries in memory, warns, and runs again at the next poll.
  - The same warning text in two polls calls `warn` once.
  - A `write` that throws makes `tick()` reject.
- [ ] **Step 2:** Write process tests against the fixture server: the first line on standard output is a picture message for a file that exists; the process stops within 2 s after standard input closes, with status 0, and its files are gone; SIGTERM gives the same; a regular file in the place of the runtime folder gives status 1 and one line on standard error (this also fails for root); with the server down and a filled cache, a picture still comes within 2 s.
- [ ] **Step 3:** Run it. Expected: it fails.
- [ ] **Step 4:** Implement. Boundaries stay in memory for one hour after a good load. Save the feeds after each poll with `writeJsonAtomic`. A failed save is a warning. At the start, delete leftover `.goutputstream-*` files.
- [ ] **Step 5:** Run `tests/run.sh`. Commit.

### Task 5: The extension starts, watches, and restarts the helper

**Files:**
- Create: `extension/renderer.js`, `extension/rules.js`, `tests/unit/test-extension-renderer.js`, `tests/unit/test-rules.js`

**Interfaces:**
- Produces, in `extension/rules.js` (pure, times in ms):
  - `class Rules { constructor(now, silenceMs = 90000); message(now); current(now); started(now); stopped(now) -> delayMs; silent(now) -> boolean; mustKill(now) -> boolean }`. `silent` is the banner clock; only `current` (a `{}`) sets it back. `mustKill` is the clock of the current helper: always 90,000 ms.
- Produces, in `extension/renderer.js` (Gio and GLib only, so that plain `gjs` can test it):
  - `class Renderer { constructor({argv, runtimeDir, onFrame, onSilent, onCurrent, onStopped, clock}); start(); redraw(); stop() }`. `onFrame(message)` returns `true` when the picture is shown or not needed, and `false` for a bad file. `onSilent()` runs once at 90 s. `onCurrent()` runs at each `{}`. `onStopped()` runs after each exit that `stop()` did not cause. The default clock is `GLib.get_monotonic_time()`, so the time of a suspend does not count.

- [ ] **Step 1:** Write the tests of `Rules`: silent at 90,000 ms and not at 89,999 ms, also if no helper ever started; the delays are 5, 10, 20, 40, 80, 160, 300, 300 s; a helper that worked for 299 s does not reset the delay, one that worked for 300 s does; a picture message sets back only the clock of the helper, `{}` sets back both clocks, and neither sets back the delay; a picture at 60 s after the last `{}` does not move the silence past 90 s; another `silenceMs` changes only `silent`, not `mustKill` and not the delays; a helper that starts at 155,000 ms of silence is not killed before 245,000 ms.
- [ ] **Step 2:** Write the tests of `Renderer` with small GJS scripts as helpers: each picture message calls `onFrame`, and the script gets `shown` 50 ms or more after it; `redraw()` sends `redraw`; an invalid line and `onFrame` that returns `false` kill the helper; a helper that hangs gets SIGKILL at 90 s (test clock); `stop()` closes standard input, kills the helper (also a hung one), leaves no timer, and calls no callback later; each exit of a helper deletes the `frame-<pid>-*` files of that helper only, also when `stop()` comes during the restart delay; an `argv` that does not exist counts as a stop, and `start()` does not throw.
- [ ] **Step 3:** Run it. Expected: it fails. Implement. Run `tests/run.sh`. Commit.

### Task 6: The map on the desktop, and the package

**Files:**
- Create: `extension/metadata.json`, `extension/extension.js`, `extension/mapLayer.js`, `tools/build-extension.sh`, `tests/gnome/scenarios/extension.sh`, `tests/gnome/scenarios/frame-png.js`, `tests/gnome/scenarios/scripted-helper.js`, `tests/unit/test-extension-files.js`
- Modify: `.gitignore` (`/dist/`)

**Interfaces:**
- Consumes: `Renderer`.
- Produces:
  - `tools/build-extension.sh` writes `dist/<uuid>.shell-extension.zip` with `metadata.json` and the files of `extension/` at the top, and `core/`, `renderer/`, the used files of `updater/`, and `LICENSE`.
  - `class MapLayer { constructor(); enable(); show(message) -> boolean; dropMaps(); disable() }`. `dropMaps()` forgets the memory maps of the pixel files and keeps the pictures on the screen. `extension.js` calls it at `onStopped` and at `monitors-changed`.
  - `tests/gnome/scenarios/frame-png.js <out dir> <message…>` makes one PNG of the whole layout and its `layout.json` from the `.rgb` files, for `compare.js`.
  - `tests/gnome/scenarios/scripted-helper.js`: a helper that sends the lines of a file and writes down each line that it gets. A scenario copies it over `renderer/main.js` of the installed extension, so the extension needs no code for tests.
  - Each map actor has the name `gnome-air-raid-map`, for the tests.

- [ ] **Step 1:** Write `test-extension-files.js`: `shell-version` is `["46","47","48","49","50","51"]`; no file in `extension/` imports a forbidden module, and none in `renderer/` imports a Shell module; every relative import in the package points to a file in the package.
- [ ] **Step 2:** Write the scenario: build the package, install it with `gnome-extensions install`, enable it, and check with `compare.js` that the desktop shows the map on each of the five layouts of `layouts.sh`. After `gnome-extensions disable`: the screenshot is the wallpaper, no actor has the name, no helper runs, no `frame-*` file exists, and `BackgroundManager.prototype._createBackgroundActor` is the original function. Do this 20 times and compare the number of actors. After that, emit `monitors-changed`: no helper starts. The Shell log has no JavaScript error from the extension. The dump of `org.gnome.desktop.background` is the same before, during, and after.
- [ ] **Step 3:** Add to the scenario, with the scripted helper:
  - A picture message with a file that is one byte too short: the Shell does not map or upload it, kills the helper, and still runs. The same for a file that is one byte too long.
  - 100 picture messages and `{}`: a spy on `Gio.Settings`, `Meta.Background`, and `BackgroundManager.prototype._createBackgroundActor` in the Shell counts no new object.
- [ ] **Step 4:** Run it on `fedora44`. Expected: it fails.
- [ ] **Step 5:** Implement. `St.ImageContent.set_bytes` takes a Cogl context as its first argument from GNOME 48 on (`set_bytes.length` is 6, and 5 before). Map a file once for each path, until `dropMaps()`. Check the size first. One picture is one `St.ImageContent`, shared by all its monitors.
- [ ] **Step 6:** Run it on all six images, at most three at the same time. Expected: pass. Commit.

### Task 7: Overview corners, monitor changes, and memory purge

**Files:**
- Create: `extension/corners.js`
- Modify: `extension/mapLayer.js`, `extension/extension.js`, `tests/gnome/scenarios/extension.sh`

**Interfaces:**
- Produces: `addCorners(actor, backgroundContent)`: an effect that follows `rounded-clip-radius` and the clip bounds of the content, and is off at radius 0.

- [ ] **Step 1:** Add to the scenario: in the overview, the four corner pixels of the workspace show the overview color and the center shows the map; the map has the size of the workspace; after a layout change through `ApplyMonitorsConfig`, each monitor shows its map within 5 s; layout A, then B, then A again shows new pictures on A (the helper deleted the first files of A); a layout with scale 1.25 shows the map; with the scripted helper, a picture for a monitor that is gone still gets `shown`, then `redraw` arrives, and the picture for the new monitor shows; an emitted `gl-video-memory-purged` (GNOME 46 to 50) and an emitted resume signal of the login manager give new pictures; the workspace switch animation has a map actor for each wallpaper actor; the session mode `unlock-dialog` removes the map, and the mode after it brings the map back.
- [ ] **Step 2:** Run it. Expected: it fails at the corners. Implement: `Shell.GLSLEffect` if it exists, `Clutter.ShaderEffect` with `vfunc_get_static_snippet` if not.
- [ ] **Step 3:** Run it on all six images. Commit.

### Task 8: The failure banner, failures, and the time limit

**Files:**
- Create: `extension/banner.js`, `extension/bannerText.js`, `tests/gnome/scenarios/extension-failures.sh`, `tests/unit/test-extension-banner.js`
- Modify: `extension/mapLayer.js`, `extension/extension.js`, `updater/banner.js` (export `LINES`)

**Interfaces:**
- Produces: `extension/bannerText.js`: `LINES`, without an import, because plain `gjs` has no `St`. `extension/banner.js`: `addBanner(actor, monitor)`, which adds the banner to a map actor. `MapLayer.setBanner(visible)`.
- The extension has no code for tests. The scenario moves the clock of the running `Renderer`, or changes the silence limit of its `Rules`.

- [ ] **Step 1:** Unit test: the texts, fonts, and colors in `bannerText.js` are equal to those in `updater/banner.js`.
- [ ] **Step 2:** Scenario: kill the helper, and the map comes back; stop it with SIGSTOP, and the banner comes, then the map; stop it with SIGSTOP and disable the extension, and no process and no pixel file stays; with two monitors of different sizes, the banner stays on both until `{}`; put a broken `gjs` first in `PATH`, and the banner comes; fill the runtime folder (a small tmpfs that the scenario mounts) and change the monitor size, and the banner comes, because a write over an existing file still works on a full RAM disk; remove the cause, and the map comes. In the overview, the banner is inside the workspace.
- [ ] **Step 3:** Scenario: 100 picture changes after the first two, at 1920×1080 and at 3840×2160. 95 of 100 take less than 16 ms (40 ms) from the message to the end of the upload, and all less than 50 ms (100 ms). Two monitors of different sizes give two uploads that are at least 50 ms apart. Two equal monitors give one upload. Run this part alone: other containers on the same computer make the times two to three times longer. Print the median, the 95th value, and the largest value. The Shell log has no JavaScript error from the extension.
- [ ] **Step 4:** Implement. Run it on all six images. Commit.

### Task 9: The long test for the extension

**Files:**
- Modify: `tests/leak/soak.sh`, `tests/leak/summarize.js`, `tests/gnome/scenarios/soak.sh`, `tests/gnome/soak-sampler.sh`, `tests/unit/test-summarize.js`, `tests/unit/test-soak.js`

**Interfaces:**
- Produces: the role `extension` in `soak.sh`, with `helper.tsv` (one row each minute: `epoch`, `elapsed_s`, `helper_pid`, `helper_pss_kb`, `helper_cpu_s`, `helper_pss_anon_kb`, `helper_pss_shmem_kb`, `poll_age_s`, `feed_error`, `runtime_kb`, `helper_swap_pss_kb`), the column `covered` in `gc.tsv`, and the checks of spec section 7 in `summarize.js`.

- [ ] **Step 1:** Unit tests with made-up sample folders: a helper passes if its largest anonymous + shmem PSS + `SwapPss` in the second half is at most 8,100 KB more than in the first half, and fails at 8,101 KB; a restart of the helper gives a REVIEW line; each journal warning of the extension gives a REVIEW line; more than 1 % of one core for the Shell service and the helper, above the control, fails; the plateau rule of check 5 applies to the role `extension`.
- [ ] **Step 2:** Implement. Run a soak of 20 minutes for the roles `extension` and `control`. Expected: the summary reads all files.
- [ ] **Step 3:** Commit. Start the 24-hour run after the merge.

### Task 10: README, result of the long test, and release

**Files:**
- Create: `docs/decisions/<date>-extension-soak.md`
- Modify: `README.md`, `updater/version.js`

- [ ] **Step 1:** Write the record of the 24-hour run. Every check of spec section 7 must pass.
- [ ] **Step 2:** README: replace "in development" with how to install, update, and remove the extension, what it changes, its limits, and "use the extension or the updater, not both". Keep the common sections of the three projects.
- [ ] **Step 3:** A separate PR sets the version. Then tag, make the GitHub release, and attach the package.
