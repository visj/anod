/**
 * anod with promises: every async step is `await c.suspend(...)` in an
 * async fn, and every consumer is a spawn that awaits. This is the style
 * most users write, and the one the other libraries' APIs match. See
 * anod.js for the same benchmarks with callbacks.
 *
 * Set ANOD_DIST to a built index.js to measure another build.
 */
import { io, LoadError, Gate, runSuite, sum } from './shared.js';

const { signal, root, c } = await import(process.env.ANOD_DIST || '../../dist/index.js');

/* === Raw overhead === */

/** A signal, a task that loads from it, and a spawn that awaits the task. */
function setupTaskUpdate() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => await c.suspend(io(c.get(s) * 2)));
        r.spawn(async (c) => {
            gate.hit(await c.suspend(t));
        });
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

/** A spawn that re-runs on a signal and awaits a task that has settled already. */
function setupSettledAwait() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => await c.suspend(io(10)));
        r.spawn(async (c) => {
            const x = c.get(s);
            gate.hit(x + (await c.suspend(t)));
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

/** An async side effect: a spawn loads from a signal and reports. */
function setupSpawnUpdate() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        r.spawn(async (c) => {
            gate.hit(await c.suspend(io(c.get(s))));
        });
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

/** One activation that awaits 100 times in a row: the cost of each await. */
function setupSpawnAwaits() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        r.spawn(async (c) => {
            let v = c.get(s);
            for (let k = 0; k < 100; k++) {
                v = await c.suspend(io(v + 1));
            }
            gate.hit(v);
        });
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

/** Ten tasks, each awaiting the one before and loading from its value. */
function setupChain() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        let prev = r.task(async (c) => await c.suspend(io(c.get(s))));
        for (let k = 1; k < 10; k++) {
            const dep = prev;
            prev = r.task(async (c) => {
                const v = await c.suspend(dep);
                return await c.suspend(io(v + 1));
            });
        }
        const last = prev;
        r.spawn(async (c) => {
            gate.hit(await c.suspend(last));
        });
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

/** One task making five requests in a row, each from the last one's result. */
function setupWaterfall() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => {
            let v = c.get(s);
            for (let k = 0; k < 5; k++) {
                v = await c.suspend(io(v + 1));
            }
            return v;
        });
        r.spawn(async (c) => {
            gate.hit(await c.suspend(t));
        });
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

/** Ten tasks loading in parallel, and a spawn that awaits all of them. */
function setupFanIn() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const tasks = [];
        for (let k = 0; k < 10; k++) {
            tasks.push(r.task(async (c) => await c.suspend(io(c.get(s) + k))));
        }
        r.spawn(async (c) => {
            gate.hit(sum(await c.suspend(tasks)));
        });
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

/** One task, and fifty spawns that await it. */
function setupFanOut() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => await c.suspend(io(c.get(s))));
        for (let k = 0; k < 50; k++) {
            r.spawn(async (c) => {
                gate.hit(await c.suspend(t));
            });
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

/** A loads; B and C each load from A; D awaits both. */
function setupDiamond() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const a = r.task(async (c) => await c.suspend(io(c.get(s))));
        const b = r.task(async (c) => await c.suspend(io((await c.suspend(a)) + 1)));
        const d2 = r.task(async (c) => await c.suspend(io((await c.suspend(a)) * 2)));
        const d = r.task(async (c) => {
            const [x, y] = await c.suspend([b, d2]);
            return x + y;
        });
        r.spawn(async (c) => {
            gate.hit(await c.suspend(d));
        });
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

/* === Application patterns === */

/** A search box: ten keystrokes in a row, and only the last query's result lands. */
function setupTypeahead() {
    const gate = new Gate();
    const query = signal(0);
    root((r) => {
        const results = r.task(async (c) => await c.suspend(io(c.get(query) * 2)));
        r.spawn(async (c) => {
            gate.hit(await c.suspend(results));
        });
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

/** Twenty widgets, each loading its own data for a shared filter, and rendering it. */
function setupDashboard() {
    const gate = new Gate();
    const filter = signal(0);
    root((r) => {
        for (let k = 0; k < 20; k++) {
            const data = r.task(async (c) => await c.suspend(io(c.get(filter) + k)));
            r.spawn(async (c) => {
                gate.hit((await c.suspend(data)) - k);
            });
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

/** Mount a list of 100 rows that each load their data, wait for all of them, unmount. */
function setupMount() {
    const gate = new Gate();
    let i = 0;
    return {
        gate,
        async iteration() {
            const id = ++i;
            const done = gate.wait(id, 100);
            const list = root((r) => {
                for (let k = 0; k < 100; k++) {
                    const row = r.task(async (c) => await c.suspend(io(id + k)));
                    r.spawn(async (c) => {
                        gate.hit((await c.suspend(row)) - k);
                    });
                }
            });
            await done;
            list.dispose();
        },
    };
}

/** Every other load fails, and the consumer shows a fallback. */
function setupErrors() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => {
            const v = await c.suspend(io(c.get(s)));
            if (v % 2) {
                throw new LoadError(v);
            }
            return v * 2;
        });
        r.spawn(async (c) => {
            try {
                gate.hit(await c.suspend(t));
            } catch (err) {
                gate.hit(-err.error.v);
            }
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
    ['Typeahead: 10 keystrokes, last wins', setupTypeahead],
    ['Dashboard: 20 widgets reload', setupDashboard],
    ['Mount: 100 rows load, then unmount', setupMount],
    ['Errors: every other load fails', setupErrors],
]);
