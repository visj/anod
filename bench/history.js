/**
 * Build the history page: anod's official runs over time, as charts.
 *
 *   node bench/history.js [--out bench/history.html]
 *
 * RUNS lists the full runs (3 rounds, every library, quiet machine), oldest
 * first. A run that also measured an older build of anod names it in
 * `control`: those columns ran in the same processes' rounds, so the step
 * to that build needs no comparison across nights. The page is one file
 * with the data inlined, and opens from disk.
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const out = outIndex >= 0 ? args[outIndex + 1] : join(__dirname, 'history.html');

/**
 * commit: the build in the anod columns. control: label → older build's
 * label, and the commit of that build. settings: the machine's settings
 * changed with this run; it needs a control, an older run's build, whose
 * two timings give the factor that the lines of absolute times divide
 * out.
 */
const RUNS = [
    {
        commit: '293b801',
        title: 'First official run',
        note: 'Dependencies tracked by stamp: every re-run stamps all its deps up front.',
        sync: 'reactivity/runs/compare-2026-11-28-18-25.json',
        async: 'async/runs/compare-2026-11-28-18-44.json',
    },
    {
        commit: 'db9ad11',
        title: 'Cursor tracking',
        note: 'A dynamic compute walks its old deps with a cursor and stamps only on a miss (325d161). Also the async queue and flush changes that landed the same night.',
        sync: 'reactivity/runs/compare-2026-11-29-02-50.json',
        async: 'async/runs/compare-2026-11-29-03-09.json',
    },
    {
        commit: '336b66b',
        title: 'Recursion hardening',
        note: 'fix/review-findings: notify and checkSingle get a depth budget, and two array-wait re-entrancy fixes. Measured beside db9ad11.',
        sync: 'reactivity/runs/compare-2026-11-29-12-53.json',
        async: 'async/runs/compare-2026-11-29-13-19.json',
        control: {
            commit: 'db9ad11',
            sync: { 'anod': 'anod-master', 'anod-ref': 'anod-ref-master' },
            async: { 'anod': 'anod-master', 'anod-sync': 'anod-sync-master' },
        },
    },
    {
        commit: 'a6234fa',
        title: 'Master after the merge',
        note: 'fix/review-findings merged, plus the async runtime split out of the engine, signal() and root() as context methods, an internal Scope, and contexts and fatals kept to their tree. Measured beside db9ad11.',
        sync: 'reactivity/runs/compare-2026-11-29-23-45.json',
        async: 'async/runs/compare-2026-11-30-00-12.json',
        control: {
            commit: 'db9ad11',
            sync: { 'anod': 'anod-db9ad11', 'anod-ref': 'anod-ref-db9ad11' },
            async: { 'anod': 'anod-db9ad11', 'anod-sync': 'anod-sync-db9ad11' },
        },
    },
    {
        commit: '4374a11',
        title: 'One CORE object',
        note: 'The async runtime and the DOM modules destructure the engine from one CORE object, so no engine function is called through a cross-chunk binding (bc1f7c3). Also the 13 commits merged from origin/master: anod/vdom, the shared _html module and the lint plugin. Measured beside a6234fa.',
        sync: 'reactivity/runs/compare-2026-11-30-15-04.json',
        async: 'async/runs/compare-2026-11-30-15-30.json',
        control: {
            commit: 'a6234fa',
            sync: { 'anod': 'anod-a6234fa', 'anod-ref': 'anod-ref-a6234fa' },
            async: { 'anod': 'anod-a6234fa', 'anod-sync': 'anod-sync-a6234fa' },
        },
    },
    {
        commit: 'c1e2f67',
        title: 'Loading flag, direct promise steps',
        note: 'The 34 commits of fixes and removals since 4374a11 (to ab7db5f), and two changes on top: a run that asks c.loading() is marked by a flag instead of linking a status signal per task, and a callback step whose promise settles at idle runs at once instead of through a flush. They recover the async slowdown the fixes caused. Measured beside 4374a11.',
        settings: 'The CPU runs at its base clock: performance governor, turbo off. It was powersave with turbo before, whose clock varies with heat.',
        sync: 'reactivity/runs/compare-2026-12-01-23-06.json',
        async: 'async/runs/compare-2026-12-01-23-33.json',
        control: {
            commit: '4374a11',
            sync: { 'anod': 'anod-4374a11', 'anod-ref': 'anod-ref-4374a11' },
            async: { 'anod': 'anod-4374a11', 'anod-sync': 'anod-sync-4374a11' },
        },
    },
    {
        commit: '54273d8',
        title: 'Clean slate',
        note: 'c1e2f67 merged with the closure type work from origin/master: types, TSDoc and the anod-dom and anod-vdom packages split out, with no change to the engine. The run to compare later fixes with. Measured beside c1e2f67. The async suite ran on its own an hour after the sync suite, its first run having been stopped to free the machine. The waiting form stays 6-8% behind 4374a11 on Chain, Fan-in and Diamond, by design: since 9398f5c (one delivery rule, no nesting) a resumed waiter, or an array wait\'s rescan, is queued as a step and run in the flush\'s write phase, where it was called inside the settle. The flushes are as many as before (11, 11 and 5 per iteration); each queued reaction adds queueStep, a step round in flush and a liveness check before the same relay, about 220 instructions, some 30 ns at base clock. Fan-in pays it on every member\'s settle, as each queues a rescan. The sync form doesn\'t wait, and is level.',
        sync: 'reactivity/runs/compare-2026-12-02-15-47.json',
        async: 'async/runs/compare-2026-12-02-17-12.json',
        control: {
            commit: 'c1e2f67',
            sync: { 'anod': 'anod-c1e2f67', 'anod-ref': 'anod-ref-c1e2f67' },
            async: { 'anod': 'anod-c1e2f67', 'anod-sync': 'anod-sync-c1e2f67' },
        },
    },
];

const NAMES = {
    'anod': 'anod', 'anod-ref': 'anod (ref)', 'anod-sync': 'anod (sync form)',
    'alien-signals': 'alien-signals', 'reflex': 'reflex', 'solid': 'Solid', 'preact-signals': 'Preact Signals',
    'vue': 'Vue', 'cause-effect': 'Cause & Effect', 'usignal': 'uSignal', 'reactively': 'Reactively',
    's-js': 'S.js', 'thane': 'thane', 'floor-sync': 'floor · sync', 'floor-then': 'floor · then',
};

/** Benchmarks left out of every average, as on the results page. */
const EXCLUDE = ['usignal|Lifecycle: create, update, dispose 32'];

/** Benchmark groups, read from the results page's list. */
const groups = {};
for (const m of readFileSync(join(__dirname, 'report.js'), 'utf8').matchAll(/^\s*\['([^']+)', '([^']+)', '/gm)) {
    groups[m[2]] = m[1];
}

/** Keep what the page draws: per library and benchmark, each round's p50. */
function slim(file, control) {
    const run = JSON.parse(readFileSync(join(__dirname, file), 'utf8'));
    const rename = Object.fromEntries(Object.entries(control ?? {}).map(([to, from]) => [from, to + '@control']));
    const label = l => rename[l] ?? l;
    const rounds = {};
    for (const name in run.results) {
        rounds[name] = {};
        for (const l in run.results[name]) {
            rounds[name][label(l)] = run.results[name][l].map(r => r.p50);
        }
    }
    const status = {};
    for (const name in run.status ?? {}) {
        status[name] = Object.fromEntries(Object.entries(run.status[name]).map(([l, s]) => [label(l), s]));
    }
    return {
        file,
        date: run.date,
        rounds: run.rounds,
        libs: run.libs.map(l => label(l.label)),
        names: Object.keys(run.summary),
        summary: Object.fromEntries(Object.entries(run.summary).map(([n, row]) =>
            [n, Object.fromEntries(Object.entries(row).map(([l, v]) => [label(l), v]))])),
        perRound: rounds,
        status,
        cpu: run.cpu,
        runtime: run.runtime,
        timeout: run.timeout,
    };
}

const missing = RUNS.filter(r => !existsSync(join(__dirname, r.sync)) || !existsSync(join(__dirname, r.async)));
for (const r of missing) {
    console.warn(`Skipping ${r.commit}: ${r.sync} or ${r.async} is missing`);
}
const runs = RUNS.filter(r => !missing.includes(r)).map(r => ({
    commit: r.commit,
    title: r.title,
    note: r.note,
    settings: r.settings ?? null,
    control: r.control ? r.control.commit : null,
    sync: slim(r.sync, r.control?.sync),
    async: slim(r.async, r.control?.async),
}));

/**
 * The machine's settings, as a factor on every time: 1 up to the first
 * change. At a change, the control build's time in that run over its
 * time in the run that measured it as its own, anod's geometric mean.
 */
let scale = { sync: 1, async: 1 };
for (const run of runs) {
    if (run.settings) {
        const own = runs.find(r => r.commit === run.control);
        if (!own) {
            throw new Error(`${run.commit}: its settings change needs ${run.control}'s own run`);
        }
        run.factor = {};
        for (const kind of ['sync', 'async']) {
            const xs = [];
            for (const n of run[kind].names) {
                const a = run[kind].summary[n]?.['anod@control'];
                const b = own[kind].summary[n]?.['anod'];
                if (typeof a === 'number' && typeof b === 'number') {
                    xs.push(Math.log(a / b));
                }
            }
            run.factor[kind] = Math.exp(xs.reduce((s, x) => s + x, 0) / xs.length);
        }
        scale = { sync: scale.sync * run.factor.sync, async: scale.async * run.factor.async };
    }
    run.scale = scale;
}

for (const kind of ['sync', 'async']) {
    const first = runs[0][kind].names.join('|');
    for (const r of runs) {
        if (r[kind].names.join('|') !== first) {
            throw new Error(`${r[kind].file}: its ${kind} benchmarks differ from the first run's`);
        }
    }
}

const data = { generated: new Date().toISOString(), names: NAMES, exclude: EXCLUDE, groups, runs };
const template = readFileSync(join(__dirname, 'history.template.html'), 'utf8');
writeFileSync(out, template.replace('/*DATA*/null', () => JSON.stringify(data)));
console.log(`Wrote ${out} (${runs.length} runs)`);
