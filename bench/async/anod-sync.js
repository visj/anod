/**
 * anod's sync form, written line for line like reflex.js and solid.js.
 * Tasks read their inputs before their first await and then await plain
 * promises, and consumers are sync effects that check c.pending() and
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
 * effect here too. Compare with anod-ref.js and anod.js to see what
 * c.suspend's guarantees cost. Set ANOD_DIST to a built index.js to
 * measure another build.
 */
import { io, LoadError, Gate, runSuite, sum } from './shared.js';

const { signal, root, c } = await import(process.env.ANOD_DIST || '../../dist/index.js');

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
        if (c.pending(task)) {
            return;
        }
        gate.hit(c.val(task) - offset);
    });
}

/* === Raw overhead === */

function setupTaskUpdate() {
    const gate = new Gate();
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => {
            const x = c.val(s);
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
    const s = signal(0);
    root((r) => {
        const t = r.task(async () => await io(10));
        r.effect((c) => {
            const x = c.val(s);
            if (c.pending(t)) {
                return;
            }
            gate.hit(x + c.val(t));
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
        const job = r.task(async (c) => {
            const x = c.val(s);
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
    const s = signal(0);
    root((r) => {
        const job = r.task(async (c) => {
            let v = c.val(s);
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
    const s = signal(0);
    root((r) => {
        let prev = r.task(async (c) => {
            const x = c.val(s);
            return await io(x);
        });
        for (let k = 1; k < 10; k++) {
            const dep = prev;
            prev = r.task(async (c) => {
                const v = c.val(dep);
                if (c.pending(dep)) {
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
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => {
            let v = c.val(s);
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
    const s = signal(0);
    root((r) => {
        const tasks = [];
        for (let k = 0; k < 10; k++) {
            tasks.push(r.task(async (c) => {
                const x = c.val(s);
                return await io(x + k);
            }));
        }
        const all = r.task((c) => {
            const values = [];
            for (let k = 0; k < 10; k++) {
                values.push(c.val(tasks[k]));
                if (c.pending(tasks[k])) {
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
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => {
            const x = c.val(s);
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
    const s = signal(0);
    root((r) => {
        const a = r.task(async (c) => {
            const x = c.val(s);
            return await io(x);
        });
        const b = r.task(async (c) => {
            const v = c.val(a);
            if (c.pending(a)) {
                return wait();
            }
            return await io(v + 1);
        });
        const d2 = r.task(async (c) => {
            const v = c.val(a);
            if (c.pending(a)) {
                return wait();
            }
            return await io(v * 2);
        });
        const d = r.task((c) => {
            const x = c.val(b);
            if (c.pending(b)) {
                return wait();
            }
            const y = c.val(d2);
            if (c.pending(d2)) {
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

/* === Application patterns === */

function setupTypeahead() {
    const gate = new Gate();
    const query = signal(0);
    root((r) => {
        const results = r.task(async (c) => {
            const q = c.val(query);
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
    const filter = signal(0);
    root((r) => {
        for (let k = 0; k < 20; k++) {
            const data = r.task(async (c) => {
                const f = c.val(filter);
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
            const list = root((r) => {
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
    const s = signal(0);
    root((r) => {
        const t = r.task(async (c) => {
            const x = c.val(s);
            const v = await io(x);
            if (v % 2) {
                throw new LoadError(v);
            }
            return v * 2;
        });
        r.effect((c) => {
            if (c.pending(t)) {
                return;
            }
            const err = c.rejected(t);
            if (err) {
                gate.hit(-err.error.v);
                return;
            }
            gate.hit(c.val(t));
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
