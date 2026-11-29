/**
 * Solid 2.0 (@solidjs/signals). An async memo is a memo whose fn returns a
 * promise. Reading a memo that is still pending throws NotReadyError,
 * which suspends the reader until the memo settles, so composing memos
 * needs no await. An effect's side effect runs only with settled values.
 * Writes become visible at the next flush(), so each write is followed by
 * one, as in the sync suite.
 */
import { createSignal, createMemo, createRoot, createEffect, flush } from '@solidjs/signals';
import { io, LoadError, Gate, runSuite, sum } from './shared.js';

/* === Raw overhead === */

function setupTaskUpdate() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        const t = createMemo(async () => await io(s() * 2));
        createEffect(() => t(), (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 2);
            set(i);
            flush();
            return done;
        },
    };
}

function setupSettledAwait() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        const t = createMemo(async () => await io(10));
        createEffect(() => s() + t(), (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 10);
            set(i);
            flush();
            return done;
        },
    };
}

function setupSpawnUpdate() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        createEffect(async () => await io(s()), (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i);
            set(i);
            flush();
            return done;
        },
    };
}

function setupSpawnAwaits() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        createEffect(async () => {
            let v = s();
            for (let k = 0; k < 100; k++) {
                v = await io(v + 1);
            }
            return v;
        }, (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 100);
            set(i);
            flush();
            return done;
        },
    };
}

/* === Composition === */

function setupChain() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        let prev = createMemo(async () => await io(s()));
        for (let k = 1; k < 10; k++) {
            const dep = prev;
            prev = createMemo(async () => await io(dep() + 1));
        }
        const last = prev;
        createEffect(() => last(), (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 9);
            set(i);
            flush();
            return done;
        },
    };
}

function setupWaterfall() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        const t = createMemo(async () => {
            let v = s();
            for (let k = 0; k < 5; k++) {
                v = await io(v + 1);
            }
            return v;
        });
        createEffect(() => t(), (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i + 5);
            set(i);
            flush();
            return done;
        },
    };
}

function setupFanIn() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        const tasks = [];
        for (let k = 0; k < 10; k++) {
            tasks.push(createMemo(async () => await io(s() + k)));
        }
        createEffect(() => sum(tasks.map((t) => t())), (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 10 + 45);
            set(i);
            flush();
            return done;
        },
    };
}

function setupFanOut() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        const t = createMemo(async () => await io(s()));
        for (let k = 0; k < 50; k++) {
            createEffect(() => t(), (v) => {
                gate.hit(v);
            });
        }
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i, 50);
            set(i);
            flush();
            return done;
        },
    };
}

function setupDiamond() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        const a = createMemo(async () => await io(s()));
        const b = createMemo(async () => await io(a() + 1));
        const d2 = createMemo(async () => await io(a() * 2));
        const d = createMemo(() => b() + d2());
        createEffect(() => d(), (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 3 + 1);
            set(i);
            flush();
            return done;
        },
    };
}

/* === Steps that write === */

/**
 * An async side effect whose writes a memo and an effect read, each seen
 * before it goes on: each write is followed by a flush(). With `request`,
 * each write is followed by a load.
 * @param {boolean} request
 */
function stepWrites(request) {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        const [out, setOut] = createSignal(0);
        set = setS;
        const double = createMemo(() => out() * 2);
        let seen = 0;
        createEffect(() => double(), (v) => {
            seen = v;
        });
        createEffect(() => s(), (x) => {
            if (x === 0) {
                return;
            }
            (async () => {
                let acc = 0;
                /** A write in the effect's own run is not seen until it
                 *  ends: leave the run first. */
                await io(0);
                for (let k = 0; k < 10; k++) {
                    setOut(x * 100 + k);
                    flush();
                    if (request) {
                        await io(k);
                    }
                    acc += seen;
                }
                gate.hit(acc);
            })();
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i * 2000 + 90);
            set(i);
            flush();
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
    let set;
    createRoot(() => {
        const [query, setQuery] = createSignal(0);
        set = setQuery;
        const results = createMemo(async () => await io(query() * 2));
        createEffect(() => results(), (v) => {
            gate.hit(v);
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const base = ++i * 10;
            const done = gate.wait((base + 9) * 2);
            for (let k = 0; k < 10; k++) {
                set(base + k);
                flush();
            }
            return done;
        },
    };
}

function setupDashboard() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [filter, setFilter] = createSignal(0);
        set = setFilter;
        for (let k = 0; k < 20; k++) {
            const data = createMemo(async () => await io(filter() + k));
            createEffect(() => data(), (v) => {
                gate.hit(v - k);
            });
        }
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const done = gate.wait(++i, 20);
            set(i);
            flush();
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
            const dispose = createRoot((dispose) => {
                for (let k = 0; k < 100; k++) {
                    const row = createMemo(async () => await io(id + k));
                    createEffect(() => row(), (v) => {
                        gate.hit(v - k);
                    });
                }
                return dispose;
            });
            flush();
            await done;
            dispose();
        },
    };
}

function setupErrors() {
    const gate = new Gate();
    let set;
    createRoot(() => {
        const [s, setS] = createSignal(0);
        set = setS;
        const t = createMemo(async () => {
            const v = await io(s());
            if (v % 2) {
                throw new LoadError(v);
            }
            return v * 2;
        });
        createEffect(() => t(), {
            effect(v) {
                gate.hit(v);
            },
            /** Solid 2.0.4 passes the thrown error; earlier builds wrapped it in a StatusError, with the original as its cause. */
            error(err) {
                gate.hit(-(err instanceof LoadError ? err : err.cause).v);
            },
        });
    });
    flush();
    let i = 0;
    return {
        gate,
        iteration() {
            const v = ++i;
            const done = gate.wait(v % 2 ? -v : v * 2);
            set(v);
            flush();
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
