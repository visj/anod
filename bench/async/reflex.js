/**
 * Reflex with @volynets/reflex-async. An async source is
 * `asyncDerived(job)`: the job captures its inputs synchronously, before
 * its first await, through `execution.read()`, which throws a blocker
 * while an upstream source is pending and re-runs the job once it
 * settles. Reflex has no async effect: a side effect after an await is an
 * asyncDerived and an effect that reads its committed value, which is how
 * the reflex-async docs compose them. The runtime uses the eager effect
 * strategy, as in the sync suite, so writes need no manual flush.
 */
import { createRuntime, signal, effect } from '@volynets/reflex';
import { asyncDerived, currentOrUndefined } from '@volynets/reflex-async';
import { io, LoadError, Gate, runSuite, sum } from './shared.js';

createRuntime({ effectStrategy: 'eager' });

/**
 * An effect that reports a source's committed value.
 * @param {*} source
 * @param {Gate} gate
 * @param {number=} offset - subtracted before reporting
 */
function report(source, gate, offset = 0) {
    return effect(() => {
        const v = currentOrUndefined(source);
        if (v !== undefined) {
            gate.hit(v - offset);
        }
    });
}

/* === Raw overhead === */

function setupTaskUpdate() {
    const gate = new Gate();
    const s = signal(0);
    const t = asyncDerived(async () => {
        const x = s();
        return await io(x * 2);
    });
    report(t, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 2);
            s.set(i);
            return done;
        },
    };
}

function setupSettledAwait() {
    const gate = new Gate();
    const s = signal(0);
    const t = asyncDerived(async () => await io(10));
    const sumOf = asyncDerived(({ read }) => s() + read(t));
    report(sumOf, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 10);
            s.set(i);
            return done;
        },
    };
}

function setupSpawnUpdate() {
    const gate = new Gate();
    const s = signal(0);
    const job = asyncDerived(async () => {
        const x = s();
        return await io(x);
    });
    report(job, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i);
            s.set(i);
            return done;
        },
    };
}

function setupSpawnAwaits() {
    const gate = new Gate();
    const s = signal(0);
    const job = asyncDerived(async () => {
        let v = s();
        for (let k = 0; k < 100; k++) {
            v = await io(v + 1);
        }
        return v;
    });
    report(job, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 100);
            s.set(i);
            return done;
        },
    };
}

/* === Composition === */

function setupChain() {
    const gate = new Gate();
    const s = signal(0);
    let prev = asyncDerived(async () => {
        const x = s();
        return await io(x);
    });
    for (let k = 1; k < 10; k++) {
        const dep = prev;
        prev = asyncDerived(async ({ read }) => {
            const v = read(dep);
            return await io(v + 1);
        });
    }
    report(prev, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 9);
            s.set(i);
            return done;
        },
    };
}

function setupWaterfall() {
    const gate = new Gate();
    const s = signal(0);
    const t = asyncDerived(async () => {
        let v = s();
        for (let k = 0; k < 5; k++) {
            v = await io(v + 1);
        }
        return v;
    });
    report(t, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 5);
            s.set(i);
            return done;
        },
    };
}

function setupFanIn() {
    const gate = new Gate();
    const s = signal(0);
    const tasks = [];
    for (let k = 0; k < 10; k++) {
        tasks.push(asyncDerived(async () => {
            const x = s();
            return await io(x + k);
        }));
    }
    const all = asyncDerived(({ read }) => sum(tasks.map((t) => read(t))));
    report(all, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 10 + 45);
            s.set(i);
            return done;
        },
    };
}

function setupFanOut() {
    const gate = new Gate();
    const s = signal(0);
    const t = asyncDerived(async () => {
        const x = s();
        return await io(x);
    });
    for (let k = 0; k < 50; k++) {
        report(t, gate);
    }
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i, 50);
            s.set(i);
            return done;
        },
    };
}

function setupDiamond() {
    const gate = new Gate();
    const s = signal(0);
    const a = asyncDerived(async () => {
        const x = s();
        return await io(x);
    });
    const b = asyncDerived(async ({ read }) => {
        const v = read(a);
        return await io(v + 1);
    });
    const d2 = asyncDerived(async ({ read }) => {
        const v = read(a);
        return await io(v * 2);
    });
    const d = asyncDerived(({ read }) => read(b) + read(d2));
    report(d, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 3 + 1);
            s.set(i);
            return done;
        },
    };
}

/* === Application patterns === */

function setupTypeahead() {
    const gate = new Gate();
    const query = signal(0);
    const results = asyncDerived(async () => {
        const q = query();
        return await io(q * 2);
    });
    report(results, gate);
    let i = 0;
    return {
        gate,
        iteration() {
            const base = ++i * 10;
            const done = gate.wait((base + 9) * 2);
            for (let k = 0; k < 10; k++) {
                query.set(base + k);
            }
            return done;
        },
    };
}

function setupDashboard() {
    const gate = new Gate();
    const filter = signal(0);
    for (let k = 0; k < 20; k++) {
        const data = asyncDerived(async () => {
            const f = filter();
            return await io(f + k);
        });
        report(data, gate, k);
    }
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i, 20);
            filter.set(i);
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
            const rows = [];
            const effects = [];
            for (let k = 0; k < 100; k++) {
                const row = asyncDerived(async () => await io(id + k));
                rows.push(row);
                effects.push(report(row, gate, k));
            }
            await done;
            for (let k = 0; k < 100; k++) {
                effects[k]();
                rows[k].dispose();
            }
        },
    };
}

function setupErrors() {
    const gate = new Gate();
    const s = signal(0);
    const t = asyncDerived(async () => {
        const x = s();
        const v = await io(x);
        if (v % 2) {
            throw new LoadError(v);
        }
        return v * 2;
    });
    effect(() => {
        const err = t.error();
        if (err !== undefined) {
            gate.hit(-err.v);
            return;
        }
        const v = currentOrUndefined(t);
        if (v !== undefined) {
            gate.hit(v);
        }
    });
    let i = 0;
    return {
        gate,
        iteration() {
            const v = ++i;
            const done = gate.wait(v % 2 ? -v : v * 2);
            s.set(v);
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
