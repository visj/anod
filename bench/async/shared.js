import { bench, run } from 'mitata';

/**
 * Simulated I/O: an already-resolved promise. Every library awaits the
 * same thing, so what the benchmarks measure is the framework's overhead
 * around the await, not the I/O.
 * @template T
 * @param {T} value
 * @returns {Promise<T>}
 */
export function io(value) {
    return Promise.resolve(value);
}

/** Thrown by the error benchmark's loader, carrying the value it failed on. */
export class LoadError extends Error {
    /** @param {number} v */
    constructor(v) {
        super('load failed');
        this.v = v;
    }
}

/**
 * Completion of one iteration. `wait(target, need)` arms it and returns a
 * promise that resolves once consumers have reported `target` through
 * `hit()` `need` times. Arm it before the write: a library that settles
 * synchronously reports during the write itself.
 */
export class Gate {
    constructor() {
        this.target = NaN;
        this.need = 0;
        this.extra = 0;
        this.resolve = null;
    }

    /**
     * @param {number} target
     * @param {number=} need
     * @returns {Promise<void>}
     */
    wait(target, need = 1) {
        this.target = target;
        this.need = need;
        return new Promise(resolve => {
            this.resolve = resolve;
        });
    }

    /** @param {*} value */
    hit(value) {
        if (value !== this.target) {
            return;
        }
        if (this.need === 0) {
            this.extra++;
            return;
        }
        if (--this.need === 0) {
            const resolve = this.resolve;
            this.resolve = null;
            /** A microtask later, so that a consumer that reports from an
             *  async continuation settles before the next iteration's
             *  writes: otherwise they land while it is still running. */
            queueMicrotask(resolve);
        }
    }
}

/**
 * The benchmarks to run: all of them, or only the one named by `ONLY`.
 * With `LIST` set, print every name as JSON and exit.
 * @template T
 * @param {T[]} list - `[name, setup]` entries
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
 * Run a setup's iteration a few times before timing it: each must finish
 * within a second, which catches a library that never reports the target
 * (a wrong value, or a hang). A consumer that reports the target again
 * after the iteration finished is logged: it did work twice.
 * @param {string} name
 * @param {() => Promise<void>} iteration
 * @param {Gate} gate
 */
export async function validate(name, iteration, gate) {
    for (let i = 0; i < 3; i++) {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`"${name}": iteration ${i} did not finish`)), 1000);
        });
        await Promise.race([iteration(), timeout]);
        clearTimeout(timer);
    }
    await new Promise(resolve => setTimeout(resolve, 5));
    if (gate.extra !== 0 && !process.env.RUNNER) {
        console.error(`"${name}": ${gate.extra} extra reports after the iteration ended`);
    }
}

/**
 * Validate and register every selected benchmark, then run them. A setup
 * returns `{ gate, iteration }`. Under `run.js` (`RUNNER` set), print one
 * `RESULT` line per benchmark instead of mitata's table. With `VALIDATE`
 * set, only validate.
 * @param {Array<[string, () => { gate: Gate, iteration: () => Promise<void> }]>} list
 */
export async function runSuite(list) {
    for (const [name, setup] of selectBenches(list)) {
        const { gate, iteration } = setup();
        await validate(name, iteration, gate);
        if (process.env.VALIDATE) {
            console.log(`ok  ${name}`);
            continue;
        }
        bench(name, iteration);
    }
    if (process.env.VALIDATE) {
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
    await run();
}

/** @param {number[]} values */
export function sum(values) {
    let total = 0;
    for (let i = 0; i < values.length; i++) {
        total += values[i];
    }
    return total;
}
