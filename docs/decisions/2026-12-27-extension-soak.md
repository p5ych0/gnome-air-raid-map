# Decision: the 24-hour test of the live extension

Date: 2026-12-27. Issue
[#24](https://github.com/p5ych0/gnome-air-raid-map/issues/24). The rules are in
section 7 of the
[design of the extension](../superpowers/specs/2026-12-24-shell-extension-design.md).

## Decision

1. **The extension passes the long test.** All checks of the second run
   passed, and each message has a known cause.
2. **The two memory verdicts of the first run do not count.** The test did not
   count the pages in swap, and the swap of the host was almost full at the
   end of that run.
3. **The first run counts for the other checks.**

Units: 1 unit is 8,100 KB, one picture buffer of 1920 × 1080 × 4 bytes. KB is
1,024 bytes, and MB is 1,024 KB.

## How we tested

- Two GNOME 50 sessions in containers (Fedora 44) at the same time, one with
  the extension and one without it (the control). Each session has one
  1920×1080 monitor and software rendering.
- The helper asked NEPTUN for data every 30 seconds.
- A sample every minute. A memory probe every hour: three proven garbage
  collections and `malloc_trim(0)` in `gnome-shell`.
- The command is `tests/leak/soak.sh 86400 extension control`. The verdicts
  come from `tests/leak/summarize.js --soak --expect 86400`.

## Results

| Check | Limit | First run | Second run |
|---|---|---|---|
| Start (UTC) | | 2026-12-25 05:35 | 2026-12-26 05:58 |
| Commit | | 2ee4f6d | b2fbb2f (the same files as f5ceb42 on `main`) |
| Live memory of `gnome-shell`: rise of the extension minus rise of the control | 16,200 KB | 14,456 KB, does not count | 264 KB (1,220 KB minus 956 KB) |
| Memory of the helper: rise from the first to the second half | 8,100 KB | -10,268 KB, does not count | 4,952 KB |
| Runtime folder: rise | 8,100 KB | 44 KB | 0 KB |
| CPU that the extension adds, helper included | 1 % of one core | 0.417 % | 0.493 % |
| Longest time after a poll of the helper | 90 s | 30 s | 30 s |
| Probes with a map on each wallpaper actor | all | 23 of 23 | 23 of 23 |
| Samples with an error of a feed | known cause | 37 of 1,441 | 145 of 1,441 |
| Restarts of `gnome-shell` and of the helper | known cause | 0 | 0 |

The memory of the helper is not flat, but it does not rise all the time. The
largest value of each hour was 41 MB at the start, 53 MB in hour 20, and 47 to
49 MB in the last three hours.

## Why the first memory verdicts do not count

The proportional memory (PSS) of a process does not count its pages in swap.
In the first run, the live memory of both sessions fell by 62 to 76 MB. Most
of it fell in one hour, between hours 6 and 7. The system most probably moved
these pages to swap: at the end of the run, 7.7 of the 8 GB of swap were in
use. The run did not record the swap of each process. The two sessions did not
lose the same amount, so the difference between them says nothing about a leak.
The same is true for the memory of the helper.

#37 adds `SwapPss` to each sample and to each memory verdict. In the second
run, at most 924 KB of `gnome-shell` and 368 KB of the helper were in swap, so
the swap did not change the verdicts.

## Known causes of the messages

- **An unknown region.** NEPTUN sent alerts for the raion `шептицький`, but
  its boundary files have the old key `червоноградський`. The second run
  logged this 4 times with the name of the raion. The first run logged an
  unknown region 3 times without its name, so it was most probably the same
  raion. All alerts were stale during that time. #38 fixes it.
- **HTTP errors of NEPTUN.** The second run logged HTTP 503 for the threats
  two times. The next polls worked.
- **"Error connecting to the screencast service"**, one time at the start of
  the second run. It comes from GNOME Shell, not from the extension: in the
  first run, the control had the same message.

## Time of an update

`tests/gnome/scenarios/extension-timing.sh` measures how long GNOME Shell needs
to show a new picture. We ran it on 2026-12-25 with the code of #35, with
software rendering and a load of 6 to 12 on 16 processors. Each value is from
100 updates. The first two updates after the start do not count. The table
gives the median, the 95th value, and the largest value in ms.

| GNOME | 1920×1080 (limits: 16 and 50) | 3840×2160 (limits: 40 and 100) |
|---|---|---|
| 46 | 5.3, 7.5, 8.2 | 19.8, 20.9, 30.1 |
| 47 | 3.1, 6.0, 8.0 | 11.3, 28.4, 29.5 |
| 48 | 5.6, 7.2, 8.3 | 23.3, 33.1, 68.3 |
| 49 | 6.0, 7.9, 10.1 | 26.5, 36.1, 40.5 |
| 50 | 5.2, 6.9, 8.9 | 17.3, 20.9, 23.9 |
| 51 | 5.2, 6.3, 7.6 | 17.8, 21.0, 25.3 |

With a load of 30 to 39, an earlier version did not pass on any GNOME version:
the 95th value was 14 to 28 ms at 1920×1080, and 48 to 74 ms at 3840×2160.

## Limits of this test

- Both runs used the code before #38. #38 changes only how the program finds
  the region of an alert. The unit tests cover it.
- The containers have no real GPU and no real suspend.
- One monitor, one size, and one GNOME version. Other tests cover the monitor
  layouts and GNOME 46 to 51.
