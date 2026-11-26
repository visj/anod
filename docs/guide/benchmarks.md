# Benchmarks

Most reactivity benchmarks measure deep chains and synthetic propagation patterns that rarely occur in real apps. This benchmark (`bench/app`) instead models a typical list view: 1,000 rows, each with its own state signals, computes derived from them, and effects that write DOM values. It is the shape most application code has: many signals feeding many computes, with effects mostly writing to the DOM.

Per row, three signals (`label`, `count`, `done`) feed three computes: a text from label and count, a filter check, and a class name from selection and theme. Selection goes through each library's selector, which flips only the previous and the next row: Solid's `createProjection`, and the same small hand-written keyed selector in anod and alien-signals, which have no built-in one. Five DOM writes follow, four with a single dependency and one with two. At app level, a count over all 1,000 rows feeds a footer, and one side effect persists the filter. DOM elements are plain objects, so the numbers measure the reactive engine, not a DOM.

Every suite builds the same graph, and checks at startup that each scenario runs exactly the same number of computes and effects. Each uses its library as documented. anod builds every node with the unbound API, `c.compute(fn)` and `c.effect(fn)`, which tracks dependencies the way alien-signals and Solid do. These tables don't use the bound API for single-dependency nodes (`c.compute(dep, fn)`), which a compiler like katode emits, or the `Mode.Stable` option, which the other libraries have no equivalent of. alien-signals uses `computed` and `effect` with one `effectScope` per row. Solid uses `createMemo`, `createRenderEffect` for DOM writes and one `createRoot` per row, ending each scenario with `flush()` as its renderer does.

| Scenario | What happens | Work per iteration |
| :-- | :-- | :-- |
| Mount + unmount 1k rows | build every row and the app, then dispose them | 3,001 computes, 5,002 effects |
| Edit one row | change one row's label | 1 compute, 2 effects |
| Toggle one row | flip one row's `done` | 1 compute (the 1,000-dep count), 2 effects |
| Select a row | change the selected id | 2 computes, 4 effects |
| Select a row, no selector | the same, with a compute per row over the selected id | 1,002 computes, 4 effects |
| Edit 10 rows in a batch | bump 10 rows' counts in one batch | 10 computes, 20 effects |
| Change filter | cycle all → done → open | 1,000 computes, up to 1,001 effects |
| Change theme | toggle light/dark | 1,000 computes, 1,000 effects |
| Remount 100 rows | dispose and rebuild 100 row components | 300 computes, 500 effects |

Time is the average per iteration, the median of 8 rounds run in rotated order. Alloc is the bytes one iteration allocates, the median across rounds, measured with V8's sampling heap profiler. It counts objects already collected, unlike mitata's heap column, which under-reports libraries that allocate a lot. Part of it is the benchmark's own strings, the same in every suite. Negative Δ = anod is faster / allocates less. Ran on an Apple M1 Pro on battery, in low power mode, with Node v26.11.1 on macOS 26.6.

## anod vs [alien-signals](https://github.com/stackblitz/alien-signals) by Stackblitz (Vue-js internal engine)

| Scenario | alien | anod | Δ time | alien | anod | Δ alloc |
| :-- | --: | --: | --: | --: | --: | --: |
| | **Time** | **Time** | | **Alloc** | **Alloc** | |
| Mount + unmount 1k rows | 1.16 ms | 1.06 ms | -9% | 3.7 MB | 3.1 MB | -18% |
| Edit one row | 239 ns | 191 ns | -20% | 177 B | 97 B | -45% |
| Toggle one row | 23.2 µs | 7,162 ns | -69% | 25 B | 25 B | 0% |
| Select a row | 567 ns | 450 ns | -21% | 97 B | 97 B | 0% |
| Select a row, no selector | 124 µs | 87.8 µs | -29% | 40.4 kB | 96 B | -100% |
| Edit 10 rows in a batch | 2,838 ns | 2,336 ns | -18% | 2.1 kB | 1.4 kB | -34% |
| Change filter | 130 µs | 91.5 µs | -29% | 26.8 kB | 21.4 kB | -20% |
| Change theme | 139 µs | 90.9 µs | -35% | 28.2 kB | 28.2 kB | 0% |
| Remount 100 rows | 102 µs | 93.5 µs | -9% | 296.0 kB | 231.7 kB | -22% |

## anod vs [@solidjs/signals](https://github.com/solidjs/solid) (Solid 2.0 beta)

| Scenario | solid | anod | Δ time | solid | anod | Δ alloc |
| :-- | --: | --: | --: | --: | --: | --: |
| | **Time** | **Time** | | **Alloc** | **Alloc** | |
| Mount + unmount 1k rows | 7.19 ms | 1.06 ms | -85% | 11.2 MB | 3.1 MB | -73% |
| Edit one row | 1,889 ns | 191 ns | -90% | 1.1 kB | 97 B | -91% |
| Toggle one row | 61.9 µs | 7,162 ns | -88% | 1.0 kB | 25 B | -98% |
| Select a row | 5,786 ns | 450 ns | -92% | 3.5 kB | 97 B | -97% |
| Select a row, no selector | 270 µs | 87.8 µs | -68% | 151.1 kB | 96 B | -100% |
| Edit 10 rows in a batch | 16.5 µs | 2,336 ns | -86% | 8.9 kB | 1.4 kB | -85% |
| Change filter | 633 µs | 91.5 µs | -86% | 389.6 kB | 21.4 kB | -95% |
| Change theme | 1.03 ms | 90.9 µs | -91% | 511.6 kB | 28.2 kB | -94% |
| Remount 100 rows | 690 µs | 93.5 µs | -86% | 991.9 kB | 231.7 kB | -77% |

Solid's projection also slows its scenarios that never touch the selection: in a run of just that scenario, a toggle is about 30% slower with it. Real Solid apps use stores throughout, so the suite keeps it; see [bench/app/README.md](../../bench/app/README.md).

Run them with `ANOD_API=unbound node bench/app/anod.js`, `node bench/app/alien-signals.js` and `node bench/app/solid.js` after `npm run make`. Without `ANOD_API=unbound`, `bench/app/anod.js` uses the bound API for single-dependency nodes and creates the 1,000-signal count with `Mode.Stable`. See [bench/app/README.md](../../bench/app/README.md) for the full graph.
