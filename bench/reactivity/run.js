/**
 * Compare libraries with one fresh process per benchmark and library.
 *
 *   node bench/reactivity/run.js [--rounds 3] [--filter regex] [--timeout 30] [lib ...]
 *
 * A lib is a suite name (`anod-ref` runs `anod-ref.js`) or `label=file.js`,
 * optionally with environment variables: `reflex-sab=reflex.js?REFLEX_STRATEGY=sab`.
 * The default libs are anod-ref, alien-signals and reflex; the first lib is
 * the baseline for the ratio columns.
 *
 * A process measures a single benchmark (the suite's `ONLY` filter), so no
 * other benchmark's graphs, garbage or JIT feedback share its heap. Every
 * round visits each benchmark once, in suite order, with the libraries in a
 * new seeded shuffle, so drift on the machine spreads across libraries
 * instead of landing on whichever ran last. The table shows, per library,
 * the median across rounds of each process's mitata p50, and the range of
 * the per-round ratios against the baseline.
 *
 * A process that runs longer than `--timeout` seconds is killed, and its
 * cell reads `>30 s` (`timeout` in the saved run). It isn't run again in
 * later rounds: what blows up once blows up every time. A cell also says
 * `failed` when every round's process crashed, and `unsupported` when the
 * library's suite doesn't define the benchmark.
 */
import { spawnSync } from 'child_process';
import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import os from 'os';

/** Another suite's runner (bench/async/run.js) points this at its own folder. */
const __dirname = process.env.BENCH_SUITE_DIR || dirname(fileURLToPath(import.meta.url));

let rounds = 3;
let filter = null;
let timeout = 30;
const specs = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--rounds') {
        rounds = Number(argv[++i]);
    } else if (argv[i] === '--filter') {
        filter = new RegExp(argv[++i]);
    } else if (argv[i] === '--timeout') {
        timeout = Number(argv[++i]);
    } else {
        specs.push(argv[i]);
    }
}
if (specs.length === 0) {
    specs.push(...(process.env.BENCH_DEFAULT_LIBS || 'anod-ref,alien-signals,reflex').split(','));
}

/** @type {{ label: string, file: string, env: Object<string, string> }[]} */
const libs = specs.map(spec => {
    const [head, query = ''] = spec.split('?');
    const [label, file = label + '.js'] = head.split('=');
    const env = Object.fromEntries(new URLSearchParams(query));
    return { label, file: join(__dirname, file), env };
});

/**
 * Run one suite process and return its output, whether it was killed for
 * running past `--timeout`, and how long it took.
 * @param {{ file: string, env: Object<string, string> }} lib
 * @param {Object<string, string>} extra
 */
function spawn(lib, extra) {
    const start = Date.now();
    const out = spawnSync(process.execPath, ['--expose-gc', lib.file], {
        env: { ...process.env, ...lib.env, ...extra },
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: timeout * 1000,
        killSignal: 'SIGKILL',
    });
    return {
        stdout: out.stdout ?? '',
        stderr: out.stderr ?? '',
        status: out.status,
        timedOut: out.error?.code === 'ETIMEDOUT',
        ms: Date.now() - start,
    };
}

/**
 * Benchmarks any library defines, in the first library's order, then the
 * others' extras. A library runs only the ones it defines; the rest of its
 * column reads `unsupported`.
 */
const lists = libs.map(lib => {
    const out = spawn(lib, { LIST: '1' });
    if (out.status !== 0) {
        throw new Error(`${lib.label}: cannot list benchmarks\n${out.stderr}`);
    }
    return JSON.parse(out.stdout.trim().split('\n').pop());
});
const names = [...new Set(lists.flat())].filter(name => !filter || filter.test(name));
const defines = (lib, name) => lists[libs.indexOf(lib)].includes(name);

/** Seeded Fisher–Yates shuffle (mulberry32). */
let seed = 0x5eed;
function shuffle(list) {
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i--) {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        const j = Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

/** results[name][label] = one stats object per round */
const results = {};
const failures = [];
/** Runs killed at the timeout; `lib|name` keys are skipped in later rounds. */
const timeouts = [];
const timedOut = new Set();
let slowest = 0;
const total = rounds * names.reduce((n, name) => n + libs.filter(lib => defines(lib, name)).length, 0);
let done = 0;
const started = Date.now();
for (let round = 0; round < rounds; round++) {
    for (const name of names) {
        results[name] ??= {};
        for (const lib of shuffle(libs)) {
            if (!defines(lib, name)) {
                continue;
            }
            if (timedOut.has(lib.label + '|' + name)) {
                done++;
                continue;
            }
            const out = spawn(lib, { ONLY: name, RUNNER: '1' });
            const line = out.stdout.split('\n').find(l => l.startsWith('RESULT '));
            done++;
            if (out.timedOut) {
                timedOut.add(lib.label + '|' + name);
                timeouts.push({ round, name, lib: lib.label });
                process.stderr.write(`\n${lib.label} / ${name}: timed out after ${timeout} s, not run again\n`);
                continue;
            }
            if (out.status !== 0 || !line) {
                const reason = (out.stderr.trim().split('\n').find(l => /Error/.test(l)) ?? `exit ${out.status}`);
                failures.push({ round, name, lib: lib.label, reason });
                process.stderr.write(`\n${lib.label} / ${name}: ${reason}\n`);
                continue;
            }
            slowest = Math.max(slowest, out.ms);
            (results[name][lib.label] ??= []).push({ ...JSON.parse(line.slice(7)), ms: out.ms });
            const eta = Math.round(((Date.now() - started) / done) * (total - done) / 1000);
            process.stderr.write(`\r[${done}/${total}] round ${round + 1}, ${name.padEnd(40)} eta ${eta}s   `);
        }
    }
}
process.stderr.write('\n');

/* === Report === */

const median = values => {
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

function fmtTime(ns) {
    if (ns >= 1e6) {
        return (ns / 1e6).toFixed(2) + ' ms';
    }
    if (ns >= 1e3) {
        return (ns / 1e3).toFixed(2) + ' µs';
    }
    return ns.toFixed(1) + ' ns';
}

const base = libs[0].label;
const others = libs.slice(1).map(lib => lib.label);
const nameW = 40;
const colW = 12;
const ratioW = 22;
let header = 'Benchmark'.padEnd(nameW) + libs.map(lib => (' ' + lib.label).padStart(colW)).join('');
header += others.map(label => ` ${label} / ${base}`.padStart(ratioW)).join('');
console.log();
console.log(`${os.cpus()[0].model}, node ${process.version}, ${rounds} rounds, metric: median of per-process p50`);
console.log(header);
console.log('-'.repeat(header.length));

const logRatios = Object.fromEntries(others.map(label => [label, []]));
const summary = {};
/** status[name][label]: why a cell has no time: `timeout`, `failed` or `unsupported`. */
const status = {};
const statusText = { timeout: `>${timeout} s`, failed: 'failed', unsupported: 'unsupported' };
for (const name of names) {
    const row = results[name];
    const medians = {};
    for (const lib of libs) {
        const runs = row[lib.label];
        medians[lib.label] = runs && runs.length ? median(runs.map(r => r.p50)) : null;
        if (medians[lib.label] == null) {
            (status[name] ??= {})[lib.label] = !defines(lib, name) ? 'unsupported'
                : timedOut.has(lib.label + '|' + name) ? 'timeout' : 'failed';
        }
    }
    summary[name] = medians;
    let line = name.padEnd(nameW);
    line += libs.map(lib => (medians[lib.label] != null ? fmtTime(medians[lib.label]) :
        statusText[status[name][lib.label]]).padStart(colW)).join('');
    for (const label of others) {
        if (medians[label] == null || medians[base] == null) {
            line += (medians[label] == null ? statusText[status[name][label]] : '-').padStart(ratioW);
            continue;
        }
        const ratio = medians[label] / medians[base];
        logRatios[label].push(Math.log(ratio));
        // Range of per-round ratios: each round pairs runs made close in time.
        const perRound = [];
        const a = row[base], b = row[label];
        for (let i = 0; i < Math.min(a.length, b.length); i++) {
            perRound.push(b[i].p50 / a[i].p50);
        }
        const lo = Math.min(...perRound), hi = Math.max(...perRound);
        const cell = `${ratio.toFixed(2)}x (${lo.toFixed(2)}–${hi.toFixed(2)})`;
        const color = lo > 1 ? '\x1b[32m' : hi < 1 ? '\x1b[31m' : '\x1b[90m';
        line += ' '.repeat(Math.max(1, ratioW - cell.length)) + color + cell + '\x1b[0m';
    }
    console.log(line);
}
console.log('-'.repeat(header.length));
let geo = 'Geometric mean'.padEnd(nameW) + ''.padStart(colW * libs.length);
for (const label of others) {
    const logs = logRatios[label];
    const g = Math.exp(logs.reduce((s, x) => s + x, 0) / logs.length);
    geo += `${g.toFixed(2)}x`.padStart(ratioW);
}
console.log(geo);
console.log();
console.log(`\x1b[90mratio > 1: ${base} is faster. Green/red: every round agrees; gray: the rounds disagree.\x1b[0m`);
if (timeouts.length) {
    console.log(`\n${timeouts.length} runs timed out after ${timeout} s (not run again in later rounds):`);
    for (const t of timeouts) {
        console.log(`  round ${t.round + 1} ${t.lib} / ${t.name}`);
    }
}
if (failures.length) {
    console.log(`\n${failures.length} failed runs:`);
    for (const f of failures) {
        console.log(`  round ${f.round + 1} ${f.lib} / ${f.name}: ${f.reason}`);
    }
}
console.log(`\nSlowest finished process: ${(slowest / 1000).toFixed(1)} s (timeout ${timeout} s).`);

mkdirSync(join(__dirname, 'runs'), { recursive: true });
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
const file = join(__dirname, 'runs', `compare-${stamp}.json`);
writeFileSync(file, JSON.stringify({
    date: new Date().toISOString(),
    cpu: os.cpus()[0].model,
    runtime: `node ${process.version}`,
    rounds,
    timeout,
    libs: libs.map(lib => ({ label: lib.label, file: lib.file, env: lib.env })),
    summary,
    status,
    results,
    failures,
    timeouts,
}, null, 2) + '\n');
console.log(`Saved to ${file}`);
