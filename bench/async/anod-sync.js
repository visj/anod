/**
 * anod's sync form, written line for line like reflex.js and solid.js.
 * Tasks read their inputs before their first await and then await plain
 * promises, and consumers are sync effects that check c.loading() and
 * return, as the README's first delivery path shows. A task re-run
 * meanwhile still has its stale result dropped, as reflex and Solid drop
 * a stale commit, but a stale continuation runs on, as theirs do.
 *
 * Where reflex's read() blocks on a pending source, and Solid's read
 * throws NotReadyError, a task here returns wait(): it stays loading,
 * and its re-run when the source settles replaces it. A task that
 * returned nothing would settle with undefined instead.
 *
 * Reflex has no async effect, so the spawn benchmarks are a task and an
 * effect here too. Compare with anod.js to see what
 * c.suspend's guarantees cost. Set ANOD_DIST to a built index.js to
 * measure another build.
 */
import { io, LoadError, Gate, runSuite, sum } from './shared.js';

const { c } = await import(process.env.ANOD_DIST || '../../dist/index.js');

/**
 * What a task returns while a source it needs is loading: a promise that
 * never settles. A fresh one each time, so it is collected with the run
 * it belonged to; a shared one would keep a reaction per run for good.
 */
function wait() {
    return new Promise(() => {});
}

/**
 * An effect that reports a task's last value.
 * @param {*} r - the owner
 * @param {*} task
 * @param {Gate} gate
 * @param {number=} offset - subtracted before reporting
 */
function report(r, task, gate, offset = 0) {
    r.effect((c) => {
        if (c.loading(task)) {
            return;
        }
        gate.hit(c.get(task) - offset);
    });
}

/* === Raw overhead === */

function setupTaskUpdate() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const t = r.task(async (c) => {
            const x = c.get(s);
            return await io(x * 2);
        });
        report(r, t, gate);
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 2);
            c.set(s, i);
            return done;
        },
    };
}

function setupSettledAwait() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const t = r.task(async () => await io(10));
        r.effect((c) => {
            const x = c.get(s);
            if (c.loading(t)) {
                return;
            }
            gate.hit(x + c.get(t));
        });
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 10);
            c.set(s, i);
            return done;
        },
    };
}

function setupSpawnUpdate() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const job = r.task(async (c) => {
            const x = c.get(s);
            return await io(x);
        });
        report(r, job, gate);
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i);
            c.set(s, i);
            return done;
        },
    };
}

function setupSpawnAwaits() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const job = r.task(async (c) => {
            let v = c.get(s);
            for (let k = 0; k < 100; k++) {
                v = await io(v + 1);
            }
            return v;
        });
        report(r, job, gate);
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 100);
            c.set(s, i);
            return done;
        },
    };
}

/* === Composition === */

function setupChain() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        let prev = r.task(async (c) => {
            const x = c.get(s);
            return await io(x);
        });
        for (let k = 1; k < 10; k++) {
            const dep = prev;
            prev = r.task(async (c) => {
                const v = c.get(dep);
                if (c.loading(dep)) {
                    return wait();
                }
                return await io(v + 1);
            });
        }
        report(r, prev, gate);
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 9);
            c.set(s, i);
            return done;
        },
    };
}

function setupWaterfall() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const t = r.task(async (c) => {
            let v = c.get(s);
            for (let k = 0; k < 5; k++) {
                v = await io(v + 1);
            }
            return v;
        });
        report(r, t, gate);
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 5);
            c.set(s, i);
            return done;
        },
    };
}

function setupFanIn() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const tasks = [];
        for (let k = 0; k < 10; k++) {
            tasks.push(r.task(async (c) => {
                const x = c.get(s);
                return await io(x + k);
            }));
        }
        const all = r.task((c) => {
            const values = [];
            for (let k = 0; k < 10; k++) {
                values.push(c.get(tasks[k]));
                if (c.loading(tasks[k])) {
                    return wait();
                }
            }
            return sum(values);
        });
        report(r, all, gate);
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 10 + 45);
            c.set(s, i);
            return done;
        },
    };
}

function setupFanOut() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const t = r.task(async (c) => {
            const x = c.get(s);
            return await io(x);
        });
        for (let k = 0; k < 50; k++) {
            report(r, t, gate);
        }
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i, 50);
            c.set(s, i);
            return done;
        },
    };
}

function setupDiamond() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const a = r.task(async (c) => {
            const x = c.get(s);
            return await io(x);
        });
        const b = r.task(async (c) => {
            const v = c.get(a);
            if (c.loading(a)) {
                return wait();
            }
            return await io(v + 1);
        });
        const d2 = r.task(async (c) => {
            const v = c.get(a);
            if (c.loading(a)) {
                return wait();
            }
            return await io(v * 2);
        });
        const d = r.task((c) => {
            const x = c.get(b);
            if (c.loading(b)) {
                return wait();
            }
            const y = c.get(d2);
            if (c.loading(d2)) {
                return wait();
            }
            return x + y;
        });
        report(r, d, gate);
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 3 + 1);
            c.set(s, i);
            return done;
        },
    };
}

/* === Steps that write === */

/**
 * An async side effect whose writes a compute and an effect read, each
 * seen before it goes on, written like reflex.js: a sync effect starts
 * it, and it writes with the global c. With `request`, each write is
 * followed by a load.
 * @param {boolean} request
 */
function stepWrites(request) {
    const gate = new Gate();
    const s = c.signal(0);
    const out = c.signal(0);
    c.root((r) => {
        const double = r.compute((c) => c.get(out) * 2);
        let seen = 0;
        r.effect((c) => {
            seen = c.get(double);
        });
        r.effect((cx) => {
            const x = cx.get(s);
            if (x === 0) {
                return;
            }
            (async () => {
                let acc = 0;
                /** A write in the effect's own run is not seen until it
                 *  ends: leave the run first. */
                await io(0);
                for (let k = 0; k < 10; k++) {
                    c.set(out, x * 100 + k);
                    if (request) {
                        await io(k);
                    }
                    acc += seen;
                }
                gate.hit(acc);
            })();
        });
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 2000 + 90);
            c.set(s, i);
            return done;
        },
    };
}

function setupStepWritesSettled() {
    return stepWrites(false);
}

function setupStepWritesRequest() {
    return stepWrites(true);
}

/* === Application patterns === */

function setupTypeahead() {
    const gate = new Gate();
    const query = c.signal(0);
    c.root((r) => {
        const results = r.task(async (c) => {
            const q = c.get(query);
            return await io(q * 2);
        });
        report(r, results, gate);
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const base = ++i * 10;
            const done = gate.wait((base + 9) * 2);
            for (let k = 0; k < 10; k++) {
                c.set(query, base + k);
            }
            return done;
        },
    };
}

function setupDashboard() {
    const gate = new Gate();
    const filter = c.signal(0);
    c.root((r) => {
        for (let k = 0; k < 20; k++) {
            const data = r.task(async (c) => {
                const f = c.get(filter);
                return await io(f + k);
            });
            report(r, data, gate, k);
        }
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i, 20);
            c.set(filter, i);
            return done;
        },
    };
}

function setupMount() {
    const gate = new Gate();
    let i = 0;
    return {
        gate,
        async iteration() {
            const id = ++i;
            const done = gate.wait(id, 100);
            const list = c.root((r) => {
                for (let k = 0; k < 100; k++) {
                    const row = r.task(async () => await io(id + k));
                    report(r, row, gate, k);
                }
            });
            await done;
            list.dispose();
        },
    };
}

function setupErrors() {
    const gate = new Gate();
    const s = c.signal(0);
    c.root((r) => {
        const t = r.task(async (c) => {
            const x = c.get(s);
            const v = await io(x);
            if (v % 2) {
                throw new LoadError(v);
            }
            return v * 2;
        });
        r.effect((c) => {
            if (c.loading(t)) {
                return;
            }
            const err = c.error(t);
            if (err) {
                gate.hit(-err.error.v);
                return;
            }
            gate.hit(c.get(t));
        });
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const v = ++i;
            const done = gate.wait(v % 2 ? -v : v * 2);
            c.set(s, v);
            return done;
        },
    };
}

await runSuite([
    ['Task: update', setupTaskUpdate],
    ['Task: await a settled task', setupSettledAwait],
    ['Spawn: update', setupSpawnUpdate],
    ['Spawn: 100 awaits in a row', setupSpawnAwaits],
    ['Chain: 10 dependent tasks', setupChain],
    ['Waterfall: 5 requests in one task', setupWaterfall],
    ['Fan-in: await 10 tasks', setupFanIn],
    ['Fan-out: 1 task, 50 readers', setupFanOut],
    ['Diamond: 2 async branches', setupDiamond],
    ['Steps: 10 writes, each seen before a settled wait', setupStepWritesSettled],
    ['Steps: 10 writes, each seen before a request', setupStepWritesRequest],
    ['Typeahead: 10 keystrokes, last wins', setupTypeahead],
    ['Dashboard: 20 widgets reload', setupDashboard],
    ['Mount: 100 rows load, then unmount', setupMount],
    ['Errors: every other load fails', setupErrors],
]);
