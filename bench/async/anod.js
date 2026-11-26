/**
 * anod with callbacks: the same benchmarks as anod-ref.js, written with
 * `c.suspend(x, onResolve, onReject)`. A continuation over a settled task
 * runs in the same tick, with no promise and no microtask. A sequence of
 * requests is a chain of steps, each made in the callback of the one
 * before. A load that has nothing to do after its request returns the
 * promise, which the task adopts.
 *
 * Set ANOD_DIST to a built index.js to measure another build.
 */
import { io, LoadError, Gate, runSuite, sum } from './shared.js';

const { signal, root, c } = await import(process.env.ANOD_DIST || '../../dist/index.js');

/**
 * `n` requests in a row from inside a run: each step is made in the
 * callback of the one before, and the last calls `done` with the result.
 * In a task, what `done` returns settles the run.
 * @param {*} c
 * @param {number} v
 * @param {number} n
 * @param {function(number): *} done
 */
function steps(c, v, n, done) {
    if (n === 0) {
        return done(v);
    }
    return c.suspend(io(v + 1), (w) => steps(c, w, n - 1, done));
}

/** @param {number} v */
function same(v) {
    return v;
}

/* === Raw overhead === */

function setupTaskUpdate() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task((c) => io(c.get(s) * 2));
        r.spawn((c) => {
            c.suspend(t, (v) => {
                gate.hit(v);
            });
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

function setupSettledAwait() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task(() => io(10));
        r.spawn((c) => {
            const x = c.get(s);
            c.suspend(t, (v) => {
                gate.hit(x + v);
            });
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
    const s = signal(0);
    root((r) => {
        r.spawn((c) => {
            c.suspend(io(c.get(s)), (v) => {
                gate.hit(v);
            });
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

function setupSpawnAwaits() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const report = (v) => {
            gate.hit(v);
        };
        r.spawn((c) => steps(c, c.get(s), 100, report));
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
    const s = signal(0);
    root((r) => {
        let prev = r.task((c) => io(c.get(s)));
        for (let k = 1; k < 10; k++) {
            const dep = prev;
            prev = r.task((c) => c.suspend(dep, (v) => io(v + 1)));
        }
        const last = prev;
        r.spawn((c) => {
            c.suspend(last, (v) => {
                gate.hit(v);
            });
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

function setupWaterfall() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task((c) => steps(c, c.get(s), 5, same));
        r.spawn((c) => {
            c.suspend(t, (v) => {
                gate.hit(v);
            });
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

function setupFanIn() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const tasks = [];
        for (let k = 0; k < 10; k++) {
            tasks.push(r.task((c) => io(c.get(s) + k)));
        }
        r.spawn((c) => {
            c.suspend(tasks, (values) => {
                gate.hit(sum(values));
            });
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

function setupFanOut() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task((c) => io(c.get(s)));
        for (let k = 0; k < 50; k++) {
            r.spawn((c) => {
                c.suspend(t, (v) => {
                    gate.hit(v);
                });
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

function setupDiamond() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const a = r.task((c) => io(c.get(s)));
        const b = r.task((c) => c.suspend(a, (v) => io(v + 1)));
        const d2 = r.task((c) => c.suspend(a, (v) => io(v * 2)));
        const d = r.task((c) => c.suspend([b, d2], (values) => values[0] + values[1]));
        r.spawn((c) => {
            c.suspend(d, (v) => {
                gate.hit(v);
            });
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

function setupTypeahead() {
    const gate = new Gate();
    const query = signal(0);
    root((r) => {
        const results = r.task((c) => io(c.get(query) * 2));
        r.spawn((c) => {
            c.suspend(results, (v) => {
                gate.hit(v);
            });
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

function setupDashboard() {
    const gate = new Gate();
    const filter = signal(0);
    root((r) => {
        for (let k = 0; k < 20; k++) {
            const data = r.task((c) => io(c.get(filter) + k));
            r.spawn((c) => {
                c.suspend(data, (v) => {
                    gate.hit(v - k);
                });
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
                    const row = r.task(() => io(id + k));
                    r.spawn((c) => {
                        c.suspend(row, (v) => {
                            gate.hit(v - k);
                        });
                    });
                }
            });
            await done;
            list.dispose();
        },
    };
}

function setupErrors() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task((c) => c.suspend(io(c.get(s)), (v) => {
            if (v % 2) {
                throw new LoadError(v);
            }
            return v * 2;
        }));
        r.spawn((c) => {
            c.suspend(t, (v) => {
                gate.hit(v);
            }, (err) => {
                gate.hit(-err.error.v);
            });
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
