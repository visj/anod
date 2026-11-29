/**
 * anod with callbacks: continuations are `c.suspend(x, onResolve,
 * onReject)`. A continuation over a settled task runs in the same tick,
 * with no promise and no microtask, unless the step before queued writes:
 * then it runs once they have landed. A sequence of
 * requests is a chain of steps, each made in the callback of the one
 * before. A load that has nothing to do after its request returns the
 * promise, which the task adopts.
 *
 * Set ANOD_DIST to a built index.js to measure another build.
 */
import { io, LoadError, Gate, runSuite, sum } from './shared.js';

const { c } = await import(process.env.ANOD_DIST || '../../dist/index.js');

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
    const s = c.signal(0);
    c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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

/* === Steps that write === */

/**
 * A spawn whose steps write a signal that an effect reads, through a
 * compute. Each step checks that the effect has seen the step before's
 * write: a step's writes land, and their effects run, before the next
 * step does. `wait(c, k)` is what each step waits on.
 * @param {function(*, number): *} wait
 */
function stepWrites(wait) {
    const gate = new Gate();
    const s = c.signal(0);
    const out = c.signal(0);
    c.root((r) => {
        const double = r.compute((c) => c.get(out) * 2);
        let seen = 0;
        r.effect((c) => {
            seen = c.get(double);
        });
        const settled = r.task(() => 1);
        r.spawn((c) => {
            const x = c.get(s);
            let acc = 0;
            const next = (k) => {
                if (k > 0) {
                    acc += seen;
                }
                if (k === 10) {
                    gate.hit(acc);
                    return;
                }
                c.set(out, x * 100 + k);
                c.suspend(wait(settled, k), () => next(k + 1));
            };
            next(0);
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
    return stepWrites((settled) => settled);
}

function setupStepWritesRequest() {
    return stepWrites((settled, k) => io(k));
}

function setupPost() {
    const gate = new Gate();
    const likes = c.channel(0);
    c.root((r) => {
        r.effect((c) => {
            const v = c.get(likes);
            if (!c.loading(likes)) {
                gate.hit(v);
            }
        });
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const v = ++i;
            const done = gate.wait(v * 2);
            c.post(likes, (c) => {
                c.set(likes, v);
                c.suspend(io(v), (answer) => {
                    c.set(likes, answer * 2);
                });
            });
            return done;
        },
    };
}

/* === Application patterns === */

function setupTypeahead() {
    const gate = new Gate();
    const query = c.signal(0);
    c.root((r) => {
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
    const filter = c.signal(0);
    c.root((r) => {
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
            const list = c.root((r) => {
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
    const s = c.signal(0);
    c.root((r) => {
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
    ['Steps: 10 writes, each seen before a settled wait', setupStepWritesSettled],
    ['Steps: 10 writes, each seen before a request', setupStepWritesRequest],
    ['Post: guess, request, answer', setupPost],
    ['Typeahead: 10 keystrokes, last wins', setupTypeahead],
    ['Dashboard: 20 widgets reload', setupDashboard],
    ['Mount: 100 rows load, then unmount', setupMount],
    ['Errors: every other load fails', setupErrors],
]);
