import { bench, run } from 'mitata';
import { saveRun } from './save-run.js';

/**
 * The benchmarks to run: all of them, or only the one named by `ONLY`.
 * With `LIST` set, print every name as JSON and exit.
 * `run.js` starts one process per benchmark this way, so no other
 * benchmark's setup or JIT feedback leaks into the measurement.
 * @template T
 * @param {T[]} list - `[name, expectedKey, setup]` entries
 * @returns {T[]}
 */
export function selectBenches(list) {
    if (process.env.LIST) {
        console.log(JSON.stringify(list.map(entry => entry[0])));
        process.exit(0);
    }
    const only = process.env.ONLY;
    return only ? list.filter(entry => entry[0] === only) : list;
}

/**
 * Register a benchmark. A setup returns either the function to time, or a
 * `{ prepare, run }` pair: `prepare` builds a fresh input for every
 * iteration outside the timing, and `run` consumes it.
 * @param {string} name
 * @param {Function | { prepare: () => any, run: (input: any) => any }} fn
 */
export function addBench(name, fn) {
    if (typeof fn === 'function') {
        bench(name, fn);
    } else {
        bench(name, function* () {
            yield { [0]: fn.prepare, bench: fn.run };
        });
    }
}

/**
 * Turn a setup result into one call of the timed work, for validation.
 * @param {Function | { prepare: () => any, run: (input: any) => any }} fn
 * @returns {() => any}
 */
export function once(fn) {
    return typeof fn === 'function' ? fn : () => fn.run(fn.prepare());
}

/**
 * Run the registered benchmarks. Under `run.js` (`RUNNER` set), print one
 * `RESULT` line per benchmark instead of the table and saved run. With
 * `VALIDATE` set, stop after the setups: each one has checked its counter.
 * @param {string} name - library name for the saved run
 */
export async function finish(name) {
    if (process.env.VALIDATE) {
        console.log(`ok  ${name}: every counter matches`);
        return;
    }
    if (process.env.RUNNER) {
        const results = await run({ format: 'quiet' });
        for (const b of results.benchmarks) {
            const stats = b.runs[0].stats;
            console.log('RESULT ' + JSON.stringify({
                name: b.alias,
                avg: stats.avg,
                min: stats.min,
                p50: stats.p50,
                p75: stats.p75,
                p99: stats.p99,
                samples: stats.samples.length,
            }));
        }
        return;
    }
    saveRun(name, await run());
}

/**
 * Write schedule for the 128-source fan benchmark: 1024 steps of 8 distinct
 * source indices each, from a fixed LCG so every library writes the same.
 * @returns {Uint8Array}
 */
export function fanSchedule() {
    const steps = 1024;
    const out = new Uint8Array(steps * 8);
    let seed = 0x9e3779b9;
    for (let step = 0; step < steps; step++) {
        const used = new Set();
        while (used.size < 8) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            used.add(seed >>> 25);
        }
        let i = step * 8;
        for (const index of used) {
            out[i++] = index;
        }
    }
    return out;
}

/**
 * Sources of one node in a layered DAG: `fanIn` nodes of the previous row,
 * spread apart by a stride (volynetstyle js-reactivity-benchmark).
 * @template T
 * @param {T[]} prevRow
 * @param {number} nodeDex
 * @param {number} fanIn
 * @param {number} layer
 * @returns {T[]}
 */
export function layeredSources(prevRow, nodeDex, fanIn, layer) {
    const out = new Array(fanIn);
    const base = (nodeDex * 13 + layer * 17) % prevRow.length;
    const step = Math.max(1, Math.floor(prevRow.length / Math.max(1, fanIn * 8)));
    for (let i = 0; i < fanIn; i++) {
        out[i] = prevRow[(base + i * step) % prevRow.length];
    }
    return out;
}

/**
 * Sources of one node in a diamond mesh: neighbouring nodes read
 * overlapping clusters of the previous row, each source twice.
 * @template T
 * @param {T[]} prevRow
 * @param {number} nodeDex
 * @param {number} fanIn
 * @param {number} layer
 * @returns {T[]}
 */
export function meshSources(prevRow, nodeDex, fanIn, layer) {
    const out = new Array(fanIn);
    const clusterSize = Math.max(2, Math.floor(fanIn / 2));
    const clusterBase = (Math.floor(nodeDex / clusterSize) * clusterSize + layer * clusterSize) % prevRow.length;
    for (let i = 0; i < fanIn; i++) {
        out[i] = prevRow[(clusterBase + Math.floor(i / 2)) % prevRow.length];
    }
    return out;
}
