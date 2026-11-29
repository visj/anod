/**
 * Build the results page from saved runs.
 *
 *   node bench/report.js [--sync file.json] [--async file.json] [--out file.html]
 *                        [--conditions "machine state"] [--fragment]
 *
 * `--conditions` describes how the machine was set up for the run (power,
 * governor, pinning); the page prints it beside the CPU and runtime.
 * By default it takes the newest bench/reactivity/runs/compare-*.json and
 * bench/async/runs/compare-*.json and writes bench/report.html. The page
 * is bench/report.template.html with the data inlined, so it opens from
 * disk with no server. `--fragment` leaves out the document skeleton, for
 * hosts that add their own.
 */
import { readFileSync, writeFileSync, readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import { createRequire } from 'module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const require = createRequire(join(root, 'package.json'));

const args = process.argv.slice(2);
const opt = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : fallback;
};

function newest(dir) {
    const files = readdirSync(dir).filter(f => /^compare-.*\.json$/.test(f)).sort();
    return files.length ? join(dir, files[files.length - 1]) : null;
}

function version(pkg) {
    try {
        return require(pkg + '/package.json').version;
    } catch {
        return null;
    }
}

const anodVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
let anodCommit = '';
try {
    anodCommit = execSync('git rev-parse --short HEAD', { cwd: root, encoding: 'utf8' }).trim();
} catch { }

/* === What each library is === */

const ANOD = { pkg: 'anod', version: anodVersion + (anodCommit ? ' · ' + anodCommit : '') };

/** label → { name, kind, pkg, version, note } */
const LIBS = {
    'anod': { ...ANOD, name: 'anod', kind: 'anod',
        note: 'anod as it is meant to be written, with its full API: computes bound to their dep (c.compute(dep, fn)) skip dependency tracking. The baseline.' },
    'anod-ref': { ...ANOD, name: 'anod (ref)', kind: 'anod',
        note: 'anod written with c.compute() and c.effect() only, the API the other libraries have.' },
    'alien-signals': { name: 'alien-signals', pkg: 'alien-signals', kind: 'lib',
        note: 'Native signal, computed, effect and effectScope.' },
    'reflex': { name: 'reflex', pkg: '@volynets/reflex', kind: 'lib',
        note: 'Runs with the "eager" effect strategy, so effects run once a write settles, as in every other suite. Has no owner scope.' },
    'solid': { name: 'Solid', pkg: '@solidjs/signals', kind: 'lib',
        note: 'Solid 2.0 signals. A write becomes visible at the flush() after it, so each benchmark flushes where the others write. Memos are eager.' },
    'preact-signals': { name: 'Preact Signals', pkg: '@preact/signals-core', kind: 'lib',
        note: 'Has no effect scope: Lifecycle disposes its 32 effects one by one.' },
    'vue': { name: 'Vue', pkg: '@vue/reactivity', kind: 'lib',
        note: 'shallowRef, computed and effect. Vue has no public batch, so batches go through an effect scheduler and a queue, as in the js-reactivity-benchmark adapter.' },
    'cause-effect': { name: 'Cause & Effect', pkg: '@zeix/cause-effect', kind: 'lib',
        note: 'createState, createMemo, createEffect and createScope. Every set() and get() runs a guard check that cannot be turned off.' },
    'usignal': { name: 'uSignal', pkg: 'usignal', kind: 'lib',
        note: 'No equality cutoff: a write re-runs every effect below it. Has no effect scope.' },
    'reactively': { name: 'Reactively', pkg: '@reactively/core', kind: 'lib',
        note: 'Effects run at stabilize(), called where the other libraries run effects. Has no disposal: Lifecycle detaches each node.' },
    's-js': { name: 'S.js', pkg: 's-js', kind: 'lib',
        note: 'Push-only and eager: no equality cutoff and no lazy pull, so every node below a write re-runs.' },
    'thane': { name: 'thane', pkg: 'thane', kind: 'lib',
        note: 'Not glitch-free: a node runs once per path from a write, so work doubles at each diamond. The seven deepest graphs don\'t finish within the timeout.' },
    'anod-sync': { ...ANOD, name: 'anod (sync form)', kind: 'anod',
        note: 'anod written line for line like the reflex suite: tasks await plain promises, consumers check c.loading(). The like-for-like comparison with Solid and reflex.' },
    'floor-sync': { name: 'floor · sync', kind: 'floor', pkg: null, version: 'plain JS',
        note: 'The shape in plain JavaScript with no framework: every consumer is a plain call from one reaction. The best a sync engine can reach.' },
    'floor-then': { name: 'floor · then', kind: 'floor', pkg: null, version: 'plain JS',
        note: 'Plain JavaScript with one reaction per consumer and step, each with a staleness check. The floor of anod\'s callback form.' },
};
LIBS['anod'].nameAsync = 'anod';
LIBS['anod'].noteAsync ='anod with callbacks: c.suspend(x, onResolve, onReject) continuations, chains of steps.';
LIBS['reflex'].noteAsync = 'Reflex with @volynets/reflex-async: asyncDerived sources capture their inputs before the first await.';
LIBS['solid'].noteAsync = 'Async memos return promises; a read of a pending memo throws NotReadyError and suspends the reader.';
const ASYNC_PKGS = { reflex: '@volynets/reflex-async' };

/* === What each benchmark does === */

const SYNC = [
    ['Kairo', 'Kairo: deep propagation', 'A chain of 50 computeds under one effect. One write runs the whole chain.'],
    ['Kairo', 'Kairo: broad propagation', 'One source feeding 50 branches of two computeds and an effect each.'],
    ['Kairo', 'Kairo: diamond', 'Five computeds over one source, summed by one computed with an effect.'],
    ['Kairo', 'Kairo: triangle', 'A chain of 10 where a last computed sums every link.'],
    ['Kairo', 'Kairo: mux', '100 sources gathered into one computed and split back into 100 chains with effects. One source changes per write.'],
    ['Kairo', 'Kairo: unstable', 'A computed that switches between two dependencies on every write and reads them 20 times.'],
    ['Kairo', 'Kairo: avoidable propagation', 'A chain whose second computed always returns 0, so everything below it can be skipped.'],
    ['Kairo', 'Kairo: repeated observers', 'One computed that reads the same source 30 times.'],
    ['CellX & $mol_wire', 'CellX 10 layers', 'The CellX grid: layers of four interlinked computeds with eight effects each. Four writes in one batch, then four reads at the bottom.'],
    ['CellX & $mol_wire', 'CellX 1000 layers', 'The CellX grid, 1,000 layers deep.'],
    ['CellX & $mol_wire', 'CellX 2500 layers', 'The CellX grid, 2,500 layers deep.'],
    ['CellX & $mol_wire', '$mol_wire', 'The $mol_wire graph: conditional reads and expensive computeds (fib(16)), two batches per iteration.'],
    ['Creation', 'Create 1k signals', 'Create 1,000 signals.'],
    ['Creation', 'Create 1k computations', 'Create 1,000 computeds over one source, each with an effect.'],
    ['Creation', 'Create 1k computations: 1 to 1', 'Create 1,000 computeds, each over its own fresh source, and read each once.'],
    ['Creation', 'Create 1k computations: 4 to 1', 'Create 250 computeds that each read four sources.'],
    ['Creation', 'Create 1k computations: 1000 to 1', 'Create one computed that reads 1,000 sources.'],
    ['Creation', 'Create 1k computations: 1 to 4', 'Create 1,000 computeds where every four share one source.'],
    ['Fan & objects', 'Fan: 96 effects on one source', '48 effects on a source and 48 on a computed over it.'],
    ['Fan & objects', 'Fan: 128 sources, 8 writes per batch', '128 sources summed by a computed with an effect, plus an effect on every 16th source. Eight writes per batch.'],
    ['Fan & objects', 'Lifecycle: create, update, dispose 32', 'Create 32 computeds with effects in a scope, write once, dispose the scope, write again.'],
    ['Fan & objects', 'Object: immutable replacement', 'Write a new object to a signal every iteration.'],
    ['Fan & objects', 'Object: in-place versioned', 'Mutate one object in place and publish it by bumping a version signal.'],
    ['Large graphs', 'Push: 32x8 graph, effect per leaf', 'A static graph 32 wide and 8 deep with an effect on every leaf. One source write per iteration.'],
    ['Large graphs', 'Layered: full drain, fan-in 4', '32 layers of 512 computeds over 256 sources, each reading 4 nodes above. One write, then read all 512 leaves.'],
    ['Large graphs', 'Layered: burst of 16 writes, fan-in 8', 'The layered graph with fan-in 8. Sixteen writes in one batch, then read all leaves.'],
    ['Large graphs', 'Diamond mesh: fan-in 8', 'Neighbouring nodes read overlapping clusters of the row above. One write, then read all leaves.'],
    ['Dynamic build', 'Dynamic build: simple component', 'Build a graph 10 wide and 5 deep (2 sources per node) and read every leaf.'],
    ['Dynamic build', 'Dynamic build: large web app', 'Build a graph 1,000 wide and 12 deep, 95% static, and read every leaf.'],
    ['Dynamic build', 'Dynamic build: wide dense', 'Build a graph 1,000 wide and 5 deep where each node reads 25 sources, and read every leaf.'],
    ['Dynamic update', 'Dynamic update: simple component', 'Write one source of a 10×5 graph and read 20% of the leaves.'],
    ['Dynamic update', 'Dynamic update: dynamic component', 'Write one source of a 10×10 graph, 25% of it with conditional reads, and read 20% of the leaves.'],
    ['Dynamic update', 'Dynamic update: large web app', 'Write one source of a 1,000×12 graph and read every leaf.'],
    ['Dynamic update', 'Dynamic update: wide dense', 'Write one source of a 1,000×5 graph with 25 sources per node and read every leaf.'],
    ['Dynamic update', 'Dynamic update: deep', 'Write one source of a graph 5 wide and 500 deep and read every leaf.'],
    ['Dynamic update', 'Dynamic update: dashboard selective reads', 'Write one source of a 64×6 graph and read only 12% of the leaves.'],
    ['Dynamic update', 'Dynamic update: very dynamic', 'Write one source of a 100×15 graph where half the nodes read conditionally, and read every leaf.'],
];

const ASYNC = [
    ['Raw overhead', 'Task: update', 'A write, a task that loads from it, and one consumer.'],
    ['Raw overhead', 'Task: await a settled task', 'A consumer that re-runs on a signal and reads a task that has already settled: no load in the iteration.'],
    ['Raw overhead', 'Spawn: update', 'An async side effect: a write, one load, a report.'],
    ['Raw overhead', 'Spawn: 100 awaits in a row', 'One activation awaiting 100 times: the cost of each await.'],
    ['Composition', 'Chain: 10 dependent tasks', 'Each task waits for the one before, then loads from its value.'],
    ['Composition', 'Waterfall: 5 requests in one task', 'Five sequential requests inside one task, each from the last result.'],
    ['Composition', 'Fan-in: await 10 tasks', 'Ten parallel loads and one consumer waiting for all of them.'],
    ['Composition', 'Fan-out: 1 task, 50 readers', 'One load feeding fifty consumers.'],
    ['Composition', 'Diamond: 2 async branches', 'A loads; B and C load from A; D combines them.'],
    ['Steps', 'Steps: 10 writes, each seen before a settled wait', 'Ten times: write a signal an effect reads, then wait on a settled task. In anod a step\'s writes land and their effects run before a settled next step does: the cost of that guarantee.'],
    ['Steps', 'Steps: 10 writes, each seen before a request', 'The same with a load after each write. The writes land before the load settles, so nothing waits.'],
    ['Steps', 'Post: guess, request, answer', 'A post writes a guess to a channel, sends a request and writes the answer. anod only.'],
    ['Application patterns', 'Typeahead: 10 keystrokes, last wins', 'Ten writes in a row: only the last query\'s result may land.'],
    ['Application patterns', 'Dashboard: 20 widgets reload', 'Twenty independent loads on a shared filter, each with its own consumer.'],
    ['Application patterns', 'Mount: 100 rows load, then unmount', 'Create 100 rows that each load their data, wait for all, dispose.'],
    ['Application patterns', 'Errors: every other load fails', 'A failing load and a consumer that shows a fallback.'],
];

/**
 * Cells to read with care. `exclude` keeps a cell out of the averages:
 * its time measures something else than the benchmark means to.
 */
const CAVEATS = {
    'usignal|Lifecycle: create, update, dispose 32': { exclude: true,
        text: 'Not comparable: disposing a uSignal effect leaves it subscribed to the computed it read, so subscribers pile up and the time grows the longer the benchmark runs, until it may not finish within the timeout. Left out of the averages.' },
    'usignal|Kairo: mux': { text: 'No equality cutoff: every chain and effect re-runs (301 runs where the others make 103).' },
    'usignal|Kairo: avoidable propagation': { text: 'No equality cutoff: the chain below the constant re-runs (6 runs where the others make 2).' },
    'usignal|$mol_wire': { text: 'No equality cutoff: 15 runs where the others make 13.' },
    's-js|Kairo: mux': { text: 'Push-only: every chain and effect re-runs (301 runs where the others make 103).' },
    's-js|Kairo: avoidable propagation': { text: 'Push-only: the chain below the constant re-runs (6 runs where the others make 2).' },
    's-js|$mol_wire': { text: 'Push-only: 16 runs where the others make 13.' },
    's-js|Kairo: unstable': { text: 'Push-only: 4 runs where the others make 3.' },
    'thane|Kairo: diamond': { text: 'Not glitch-free: a node runs once per path from the write (15 runs where the others make 7).' },
    'thane|Kairo: triangle': { text: 'Not glitch-free: 20 runs where the others make 11.' },
    'thane|CellX 10 layers': { text: 'Not glitch-free: 1,822 runs where the others make 120. The deeper CellX grids never finish.' },
    'thane|$mol_wire': { text: 'Not glitch-free: 29 runs where the others make 13.' },
    'thane|Push: 32x8 graph, effect per leaf': { text: 'Not glitch-free: 16,739 runs per write.' },
    'thane|Dynamic update: dynamic component': { text: 'Not glitch-free: 492,115 runs per write.' },
    'thane|Dynamic update: large web app': { text: 'Not glitch-free: 595,528 runs per write.' },
    'thane|Dynamic update: wide dense': { text: 'Not glitch-free: 1,996 runs per write.' },
    'thane|Dynamic update: dashboard selective reads': { text: 'Not glitch-free: 164 runs where the others make 13.' },
    'solid|$mol_wire': { text: '14 runs where the others make 13.' },
    's-js|Dynamic update: dashboard selective reads': { text: 'Push-only: re-runs the whole cone below the write (50 runs) where pull libraries evaluate only the 12% of leaves read (13).' },
    'solid|Dynamic update: dashboard selective reads': { text: 'Eager memos: re-runs the whole cone below the write (50 runs) where pull libraries evaluate only the leaves read (13).' },
    'preact-signals|Lifecycle: create, update, dispose 32': { text: 'No scope: 32 separate effect disposals.' },
    'reactively|Lifecycle: create, update, dispose 32': { text: 'No disposal: 64 nodes detached one by one.' },
};
/** Why a library has no version of a benchmark; without an entry the page says just that. */
const UNSUPPORTED = {
    'anod-sync|Post: guess, request, answer': 'Posting to a channel is part of anod\'s callback form; the sync form, like Solid and reflex, has no version of it.',
    'solid|Post: guess, request, answer': 'Needs a channel to post to, which only anod has.',
    'reflex|Post: guess, request, answer': 'Needs a channel to post to, which only anod has.',
};

for (const name of ['CellX 10 layers', 'CellX 1000 layers', 'CellX 2500 layers', '$mol_wire', 'Fan: 128 sources, 8 writes per batch', 'Layered: burst of 16 writes, fan-in 8']) {
    CAVEATS['vue|' + name] = { text: 'Batched: Vue has no public batch, so this goes through a scheduler queue that a native batch would not need.' };
}

/* === Build === */

function suite(file, table, kind) {
    const run = JSON.parse(readFileSync(file, 'utf8'));
    const order = new Map(table.map(([group, name, desc], i) => [name, { group, desc, i }]));
    const libs = run.libs.map(({ label, env }) => {
        /** A label this file doesn't know is another build of anod, or a library. */
        const meta = LIBS[label] || (label.startsWith('anod')
            ? { ...ANOD, name: label, kind: 'anod', note: 'Another build of anod.' }
            : { name: label, kind: 'lib', note: '' });
        const pkg = (kind === 'async' && ASYNC_PKGS[label]) || meta.pkg;
        return {
            label,
            name: (kind === 'async' && meta.nameAsync) || meta.name,
            kind: meta.kind,
            pkg,
            version: meta.version || (pkg ? version(pkg) : null),
            note: (kind === 'async' && meta.noteAsync) || meta.note,
            env: env && Object.keys(env).length ? env : void 0,
        };
    });
    const benches = Object.keys(run.summary)
        .sort((a, b) => (order.get(a)?.i ?? 1e9) - (order.get(b)?.i ?? 1e9))
        .map(name => {
            const results = {};
            for (const lib of libs) {
                const rounds = run.results[name]?.[lib.label];
                if (!rounds || !rounds.length) {
                    /** timeout, failed or unsupported; runs saved before statuses existed have none. */
                    const status = run.status?.[name]?.[lib.label];
                    if (status) {
                        const why = UNSUPPORTED[lib.label + '|' + name];
                        const caveat = CAVEATS[lib.label + '|' + name];
                        results[lib.label] = {
                            median: null,
                            status,
                            ...(status === 'unsupported' && why ? { why } : {}),
                            ...(caveat ? { caveat: caveat.text, exclude: !!caveat.exclude } : {}),
                        };
                    }
                    continue;
                }
                const caveat = CAVEATS[lib.label + '|' + name];
                results[lib.label] = {
                    median: run.summary[name][lib.label],
                    rounds: rounds.map(r => r.p50),
                    p99: rounds.map(r => r.p99),
                    ...(caveat ? { caveat: caveat.text, exclude: !!caveat.exclude } : {}),
                };
            }
            return { name, group: order.get(name)?.group ?? 'Other', desc: order.get(name)?.desc ?? '', results };
        });
    return {
        date: run.date,
        cpu: run.cpu,
        runtime: run.runtime,
        rounds: run.rounds,
        /** anod's own API is the baseline; another anod build or the first library stands in without it. */
        baseline: (libs.find(l => l.label === 'anod') ?? libs.find(l => l.kind === 'anod') ?? libs[0]).label,
        libs,
        benches,
        failures: run.failures?.length ?? 0,
        timeout: run.timeout ?? null,
        timeouts: run.timeouts?.length ?? 0,
    };
}

const syncFile = opt('--sync', newest(join(__dirname, 'reactivity', 'runs')));
const asyncFile = opt('--async', newest(join(__dirname, 'async', 'runs')));
const data = {
    generated: new Date().toISOString(),
    conditions: opt('--conditions', null),
    suites: {
        ...(syncFile ? { sync: suite(syncFile, SYNC, 'sync') } : {}),
        ...(asyncFile ? { async: suite(asyncFile, ASYNC, 'async') } : {}),
    },
};

const template = readFileSync(join(__dirname, 'report.template.html'), 'utf8');
const json = JSON.stringify(data).replace(/</g, '\\u003c');
let page = template.replace('/*__DATA__*/null', () => json);
if (!args.includes('--fragment')) {
    page = '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n' + page + '\n</html>\n';
}
const out = opt('--out', join(__dirname, 'report.html'));
writeFileSync(out, page);
console.log(`Wrote ${out} (sync: ${syncFile ?? 'none'}, async: ${asyncFile ?? 'none'})`);
