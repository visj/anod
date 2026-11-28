/**
 * The floor: each benchmark's shape in plain JavaScript, with no
 * framework. Loads are the same `io()` promises the libraries await, and
 * the gate is the same. What is left is what the shape costs in the
 * engine, so the gap between a library and its floor is the library's own
 * overhead. Set FLOOR to pick how consumers and steps wait:
 *
 * - `sync`: every consumer of a load is a plain call from one reaction on
 *   it, and steps are raw awaits. What a sync engine (reflex, Solid,
 *   anod-sync) can reach at best.
 * - `then`: one reaction per consumer, and steps chain reactions, each
 *   with a staleness check. The floor of anod's callback form.
 * - `await`: one async function per consumer, raw awaits.
 * - `guard`: as `await`, and each await goes through one reaction that
 *   checks staleness first. The floor of anod's `await c.suspend()`.
 */
import { io, LoadError, Gate, runSuite } from './shared.js';

const FLOOR = process.env.FLOOR || 'guard';

/** Bumped by each iteration: a check from an older one gives REGRET. */
let TIME = 0;
const REGRET = { then() { } };

/** A reaction that lets the value through while `time` is current. */
function check(time) {
    return (v) => (time === TIME ? v : REGRET);
}

/**
 * Loads `n` times in a row from `v`, each from the last, and returns the
 * last value. Steps are raw awaits, except under `guard`, and `then`,
 * which chains reactions.
 * @param {number} v
 * @param {number} n
 * @returns {Promise<number>}
 */
function steps(v, n) {
    if (FLOOR === 'then') {
        const time = TIME;
        return new Promise((resolve) => {
            const next = (x) => {
                if (time !== TIME) {
                    return;
                }
                if (--n === 0) {
                    resolve(x);
                } else {
                    io(x + 1).then(next);
                }
            };
            io(v + 1).then(next);
        });
    }
    return FLOOR === 'guard' ? guarded(v, n) : raw(v, n);
}

async function raw(v, n) {
    for (let k = 0; k < n; k++) {
        v = await io(v + 1);
    }
    return v;
}

async function guarded(v, n) {
    const time = TIME;
    for (let k = 0; k < n; k++) {
        v = await io(v + 1).then(check(time));
    }
    return v;
}

/**
 * Hands the result of `load` to each of `fns`, or its error to `fail`,
 * the way FLOOR says consumers wait.
 * @param {Promise<number>} load
 * @param {Array<(v: number) => void>} fns
 * @param {(err: *) => void=} fail
 */
function consume(load, fns, fail = noop) {
    const n = fns.length;
    if (FLOOR === 'sync') {
        load.then((v) => {
            for (let k = 0; k < n; k++) {
                fns[k](v);
            }
        }, (err) => {
            for (let k = 0; k < n; k++) {
                fail(err);
            }
        });
        return;
    }
    const time = TIME;
    for (let k = 0; k < n; k++) {
        const fn = fns[k];
        if (FLOOR === 'then') {
            load.then((v) => {
                if (time === TIME) {
                    fn(v);
                }
            }, (err) => {
                if (time === TIME) {
                    fail(err);
                }
            });
        } else if (FLOOR === 'guard') {
            (async () => {
                try {
                    fn(await load.then(check(time)));
                } catch (err) {
                    fail(err);
                }
            })();
        } else {
            (async () => {
                try {
                    fn(await load);
                } catch (err) {
                    fail(err);
                }
            })();
        }
    }
}

function noop() { }

/** A load of one step, as a task that awaits one promise. */
function load(v) {
    return steps(v - 1, 1);
}

/**
 * A setup whose iteration bumps TIME, arms the gate for `target(i)`, and
 * calls `run(i, gate)`.
 */
function shape(target, need, run) {
    return () => {
        const gate = new Gate();
        let i = 0;
        return {
            gate,
            iteration() {
                const id = ++i;
                TIME++;
                const done = gate.wait(target(id), need);
                run(id, gate);
                return done;
            },
        };
    };
}

const hit = (gate) => (v) => gate.hit(v);

/**
 * Ten writes from one run, each seen by a reaction before the run goes
 * on: the write is a plain store and the reaction a plain call. With
 * `request`, each write is followed by a load, waited on the way FLOOR
 * says; without, the run goes on at once.
 * @param {number} x
 * @param {Gate} gate
 * @param {boolean} request
 */
function writeSteps(x, gate, request) {
    let seen = 0;
    let acc = 0;
    const write = (v) => {
        seen = v * 2;
    };
    if (!request) {
        for (let k = 0; k < 10; k++) {
            write(x * 100 + k);
            acc += seen;
        }
        gate.hit(acc);
        return;
    }
    const time = TIME;
    if (FLOOR === 'sync' || FLOOR === 'then') {
        const next = (k) => {
            if (time !== TIME) {
                return;
            }
            if (k > 0) {
                acc += seen;
            }
            if (k === 10) {
                gate.hit(acc);
                return;
            }
            write(x * 100 + k);
            io(k).then(() => next(k + 1));
        };
        next(0);
        return;
    }
    (async () => {
        for (let k = 0; k < 10; k++) {
            write(x * 100 + k);
            await (FLOOR === 'guard' ? io(k).then(check(time)) : io(k));
            acc += seen;
        }
        gate.hit(acc);
    })();
}

await runSuite([
    ['Task: update', shape((i) => i * 2, 1, (i, gate) => {
        consume(load(i * 2), [hit(gate)]);
    })],
    ['Spawn: update', shape((i) => i, 1, (i, gate) => {
        consume(load(i), [hit(gate)]);
    })],
    ['Spawn: 100 awaits in a row', shape((i) => i + 100, 1, (i, gate) => {
        steps(i, 100).then(hit(gate));
    })],
    ['Waterfall: 5 requests in one task', shape((i) => i + 5, 1, (i, gate) => {
        consume(steps(i, 5), [hit(gate)]);
    })],
    ['Fan-out: 1 task, 50 readers', shape((i) => i, 50, (i, gate) => {
        const fns = [];
        for (let k = 0; k < 50; k++) {
            fns.push(hit(gate));
        }
        consume(load(i), fns);
    })],
    ['Dashboard: 20 widgets reload', shape((i) => i, 20, (i, gate) => {
        for (let k = 0; k < 20; k++) {
            consume(load(i + k), [(v) => gate.hit(v - k)]);
        }
    })],
    ['Steps: 10 writes, each seen before a settled wait', shape((i) => i * 2000 + 90, 1, (i, gate) => {
        writeSteps(i, gate, false);
    })],
    ['Steps: 10 writes, each seen before a request', shape((i) => i * 2000 + 90, 1, (i, gate) => {
        writeSteps(i, gate, true);
    })],
    ['Post: guess, request, answer', shape((i) => i * 2, 1, (i, gate) => {
        let shown = i;
        io(i).then((answer) => {
            shown = answer * 2;
            gate.hit(shown);
        });
    })],
    ['Errors: every other load fails', shape((i) => (i % 2 ? -i : i * 2), 1, (i, gate) => {
        const task = load(i).then((v) => {
            if (v % 2) {
                throw new LoadError(v);
            }
            return v * 2;
        });
        consume(task, [hit(gate)], (err) => gate.hit(-err.v));
    })],
]);
