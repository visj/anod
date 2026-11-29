# Running the official benchmarks

How to run the full comparison: the sync suite against eleven other libraries, then the async suite. It ends with the results page. Written as a handoff, so an agent on another machine can do it from start to finish.

**What to produce**
- `bench/reactivity/runs/compare-<stamp>.json`: the sync run, 12 libraries × 37 benchmarks × 3 rounds.
- `bench/async/runs/compare-<stamp>.json`: the async run, 4 libraries and 2 plain-JS floors × 16 benchmarks × 3 rounds.
- `bench/report.html`: the results page built from both runs. It is one file that opens from disk.
- A short written summary for the user (see [Report back](#7-report-back)).

The `runs/` folders and `report.html` are gitignored. Nothing here gets committed unless the user asks.

## 1. Set up

Use node 26; the last runs used v26.11.1. The repo uses bun 1.4 to install and build.

```sh
git checkout master && git pull
bun install
```

Check that node resolves the pinned versions. The libraries are pinned exactly in `package.json`:

```sh
for p in alien-signals @preact/signals-core @solidjs/signals @vue/reactivity @zeix/cause-effect \
         usignal s-js @reactively/core @volynets/reflex @volynets/reflex-runtime @volynets/reflex-async thane mitata; do
  echo "$p $(node -p "require('./node_modules/$p/package.json').version")"
done
```

Expected: alien-signals 3.2.1, @preact/signals-core 1.14.5, @solidjs/signals 2.0.4, @vue/reactivity 3.5.46, @zeix/cause-effect 1.6.1, usignal 0.10.0, s-js 0.4.9, @reactively/core 0.0.8, @volynets/reflex 3.0.3, @volynets/reflex-runtime 1.2.2, @volynets/reflex-async 0.2.3, thane 0.2.0, mitata 1.0.34.

**Trap:** if `node_modules` holds a real folder from an older install (not bun's symlink), `bun add`/`bun install` can leave it in place. Node then loads the old version while `package.json` and `bun.lock` claim the new one. This happened on the Mac. If a version is wrong, delete that folder (`rm -rf node_modules/<pkg>`) and run `bun install` again.

## 2. Build anod

The anod suites import `dist/index.js`, which is gitignored, so build it:

```sh
bun run make
git checkout mangle.json   # the build rewrites the name cache; keep the committed one
```

## 3. Validate every suite

Each suite checks, before any timing, that every benchmark runs the expected number of computations and effects (`bench/reactivity/expected.js`). `VALIDATE=1` runs only those checks. All must print `ok`:

```sh
cd bench/reactivity
for f in anod-ref anod alien-signals reflex solid preact-signals vue cause-effect usignal reactively s-js thane; do
  VALIDATE=1 node $f.js | tail -1
done
cd ../async
for f in anod anod-sync solid reflex baseline; do VALIDATE=1 node $f.js | grep -v '^ok' ; done   # no output = all ok
cd ../..
```

If a suite fails here, stop and report it. Never change a benchmark's work to make a count match.

## 4. Prepare the machine

Benchmarks are only as good as the machine is quiet. The user said they won't use the computer during the run. Before starting:

- Close everything else: browsers, editors, other agents' sessions. `uptime` should show a load average near 0 before you start.
- Plug in a laptop.
- Set the CPU governor to performance, if you are allowed to (needs root): `sudo cpupower frequency-set -g performance`, or write `performance` to `/sys/devices/system/cpu/cpu*/cpufreq/scaling_governor`. Leave turbo as it is, but record its state: `cat /sys/devices/system/cpu/intel_pstate/no_turbo` or `/sys/devices/system/cpu/cpufreq/boost`.
- Optionally pin the run to two physical cores with `taskset -c 2,3` (the child processes inherit the affinity). On a hybrid CPU, pick performance cores. Avoid core 0, which takes most interrupts.
- Keep the machine awake: run under `systemd-inhibit --what=sleep:idle` (Linux) or `caffeinate -dimsu` (macOS).
- Run inside `tmux` or with `nohup`, so a closed terminal doesn't kill the run.

Write down what you did: CPU model, kernel, governor, turbo, pinning, node version. It goes on the page through `--conditions`.

## 5. Run

Run the sync suite first, then the async one, in one go:

```sh
mkdir -p /tmp/anod-bench
systemd-inhibit --what=sleep:idle taskset -c 2,3 sh -c '
  node bench/reactivity/run.js --rounds 3 \
    anod-ref anod alien-signals reflex solid preact-signals vue cause-effect usignal reactively s-js thane \
    > /tmp/anod-bench/sync.txt 2> /tmp/anod-bench/sync.err
  node bench/async/run.js --rounds 3 \
    anod anod-sync solid reflex "floor-sync=baseline.js?FLOOR=sync" "floor-then=baseline.js?FLOOR=then" \
    > /tmp/anod-bench/async.txt 2> /tmp/anod-bench/async.err
'
```

How the runner works (`bench/reactivity/run.js`):
- Every benchmark of every library runs in its own `node --expose-gc` process, so no other benchmark's graphs, garbage or JIT feedback share its heap.
- Each round visits the benchmarks in order, with the libraries in a new seeded shuffle.
- The table shows the median over rounds of each process's mitata p50, and the range of the per-round ratios against the first library.
- The first library (`anod-ref`) is the baseline of the terminal table only; the page lets you pick any library as the baseline.
- A process that runs past `--timeout` seconds (default 30) is killed, and its cell reads `>30 s`. It is not run again in later rounds. A normal process takes about 5–8 s, most of it mitata's sampling, so only a benchmark that blows up hits the timeout: thane on the 7 deepest graphs, where one iteration doesn't finish in minutes.
- A library runs only the benchmarks it defines; its cell reads `unsupported` on the others (async: Post for anod-sync, Solid and reflex; six shapes for the floors). A cell reads `failed` when every round crashed.
- Timed-out, failed and unsupported cells are saved in the run's `status` (and `timeouts`, `failures`), shown as such on the page, and left out of every average.
- Results are saved only when a run finishes. Cancelling midway loses that suite's run.

How long it takes, from the M1 Pro: about 8 s per process (about 5.5 s on an i7-14700). Sync is 1,332 slots (12 libraries × 37 benchmarks × 3 rounds): 1,311 that finish, thane's 7 that run once into the 30 s timeout, and 14 skipped after it, about 2–3 hours. Async is 243 processes, about 25–35 minutes. `sync.err` shows progress and an ETA (`[n/1332] … eta …s`); check it now and then instead of waiting blindly.

Don't run anything else heavy on the machine meanwhile: no tests, no builds, no browser.

## 6. Build the page

```sh
node bench/report.js --conditions "Ryzen 9 7950X, Linux 6.x, performance governor, turbo on, pinned to cores 2–3"
```

- By default it takes the newest `compare-*.json` in each `runs/` folder and writes `bench/report.html`. `--sync` and `--async` pick other files.
- `--conditions` is free text that the page prints next to the CPU and runtime. Write the real conditions.
- Open `bench/report.html` in a browser. It works offline, except for the web fonts, which fall back to system fonts.
- To publish it as a claude.ai Artifact, build with `--fragment --out <file>` (no document skeleton) and publish that file.

What the page shows:
- **Overall:** each library's geometric mean of time ÷ baseline over the benchmarks shown, and on how many benchmarks it beats the baseline.
- **Where anod is slower:** every benchmark where another library is faster, sorted by how much.
- **Every benchmark:** the full matrix, coloured by ratio. Click a row for a log-scale dot plot of every library's time with its spread over rounds. Click a column header to sort.
- Filters: library chips, benchmark group chips, a search box, the baseline picker, and ratios or times in the cells.
- Italic cells: the rounds disagree on which library is faster, so treat that cell as noise.
- ⚑ cells: a known semantic difference. The notes for these live in `CAVEATS` in `bench/report.js`. The uSignal Lifecycle cell is left out of all averages (see below).

## 7. Report back

Send the user:
1. The overall table: geometric mean per library against `anod-ref`, and against `anod` for the bound API. Also, for async, against `anod` and `anod-sync`.
2. The benchmarks where another library beats anod, with the factor and whether the rounds agree.
3. Any timed-out and failed runs (listed at the end of `sync.txt` and `async.txt`, with the slowest finished process, which shows the margin to the timeout).
4. The `--conditions` you used, plus the load average before and after.
5. The path of the two JSON files and of `report.html`.

Keep the claims to what the data shows. A ratio whose per-round range crosses 1.00 is not a result. A single-round outlier needs a re-run before anyone believes it: `--rounds 3 --filter "<benchmark>"` with the same libraries.

## Known differences between the suites

Every suite is a line-for-line translation of `bench/reactivity/alien-signals.js` into the library's own API, with no adapters in the hot paths. Where a library can't do the same work, the suite says so in a comment, and the page marks the cell:

| Library | Difference |
|---|---|
| anod-ref | anod with `c.compute()` and `c.effect()` only, the API the others have. The main baseline. |
| anod | anod's full API: computes bound to their dep skip dependency tracking. |
| reflex | `effectStrategy: 'eager'`, so effects run once a write settles, as in every other suite. No owner scope. |
| Solid 2.0 | Writes become visible at `flush()`, called where the others write. Memos are eager, so "Dynamic update: dashboard" re-runs the whole cone (50 runs, not 13). |
| Preact Signals | No effect scope: Lifecycle disposes 32 effects one by one. |
| Vue | No public batch. Batches go through an effect `scheduler` and a queue (as in js-reactivity-benchmark), which costs extra on the batched benchmarks (CellX, $mol_wire, Fan 128, Layered burst). |
| Cause & Effect | Every `set()`/`get()` runs a guard check that can't be turned off. |
| uSignal | No equality cutoff (mux 301 runs, avoidable 6, $mol_wire 15). **Lifecycle leaks:** disposing an effect leaves it subscribed to the computed it read, so its time grows with the run. Left out of all averages. |
| Reactively | Effects run at `stabilize()`. No disposal: Lifecycle detaches each node with `set(void 0)`. |
| S.js | Push-only and eager: no equality cutoff, no lazy pull (mux 301, avoidable 6, $mol_wire 16, dashboard 50). |
| thane | Not glitch-free: a node runs once per path from a write. The 7 deepest graphs never finish: they run into the timeout and read `>30 s`. |

Async (`bench/async/README.md` has the details):
- `anod` is the callback form, with `c.suspend` steps.
- `anod-sync` is written line for line like the reflex suite, and is the like-for-like comparison with Solid and reflex.
- The floors are the same shapes in plain JavaScript. A library's gap to its floor is its own overhead.
