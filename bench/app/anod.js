/**
 * App benchmark for anod. Single-dep computes and DOM writes use the
 * bound API (c.compute(dep, fn), c.subscribe(dep, fn)), as katode emits,
 * and the ROWS-wide count is created STABLE. ANOD_API=unbound builds every
 * node with the unbound API and leaves out STABLE, which the other
 * libraries have no equivalent of. Single-dep DOM writes are actions,
 * c.subscribe(dep, fn); a write that reads more than one value, or any write in
 * the unbound build, is an effect. Each row's root disposes its own.
 */
import { bench, run } from 'mitata';
import { c, Mode } from '../../dist/index.js';
import { ROWS, REMOUNT, BATCH, FILTERS, LABELS_A, LABELS_B, makeEls, makeEl, initialDone, validate, measureAlloc, printAlloc } from './shared.js';
import { saveRun } from '../reactivity/save-run.js';

const BOUND = process.env.ANOD_API !== 'unbound';
const LIB = BOUND ? 'anod' : 'anod-unbound';

let computes = 0;
let effects = 0;
let storage = '';

function createStore(n) {
    const rows = new Array(n);
    for (let i = 0; i < n; i++) {
        rows[i] = { id: i, label: c.signal(LABELS_A[i]), count: c.signal(0), done: c.signal(initialDone(i)) };
    }
    return {
        rows,
        theme: c.signal('light'),
        filter: c.signal('all'),
        selected: c.signal(-1),
    };
}

/**
 * A keyed selector, like Solid 1's createSelector: one signal per id, and
 * one action that flips the previous and the next id's signal. A select
 * then reruns two rows instead of every row. anod has no built-in one;
 * this is the helper an app would write.
 * @returns {function(number): Signal<boolean>}
 */
function createSelector(r, source) {
    const keys = new Map();
    let prev = c.peek(source);
    r.subscribe(source, (id) => {
        const old = keys.get(prev);
        if (old !== void 0) {
            c.set(old, false);
        }
        const next = keys.get(id);
        if (next !== void 0) {
            c.set(next, true);
        }
        prev = id;
    });
    return (id) => {
        let s = keys.get(id);
        if (s === void 0) {
            s = c.signal(id === prev);
            keys.set(id, s);
        }
        return s;
    };
}

/**
 * One row component: its computes and DOM writes, owned by r. With a
 * selector, `selected` is the row's selector signal; without one, a
 * compute per row compares the selected id.
 */
function mountRow(r, store, row, el, isSelected) {
    const text = r.compute((cx) => {
        computes++;
        return cx.get(row.label) + ' (' + cx.get(row.count) + ')';
    });
    const visible = r.compute((cx) => {
        computes++;
        const f = cx.get(store.filter);
        return f === 'all' || (f === 'done') === cx.get(row.done);
    });
    const id = row.id;
    const selected = isSelected !== null
        ? isSelected(id)
        : BOUND
            ? r.compute(store.selected, (sel) => {
                computes++;
                return sel === id;
            })
            : r.compute((cx) => {
                computes++;
                return cx.get(store.selected) === id;
            });
    const cls = r.compute((cx) => {
        computes++;
        return (cx.get(selected) ? 'row selected ' : 'row ') + cx.get(store.theme);
    });
    if (BOUND) {
        r.subscribe(text, (v) => { effects++; el.textContent = v; });
        r.subscribe(visible, (v) => { effects++; el.hidden = !v; });
        r.subscribe(cls, (v) => { effects++; el.className = v; });
        r.subscribe(row.done, (v) => { effects++; el.checked = v; });
    } else {
        r.effect((cx) => { effects++; el.textContent = cx.get(text); });
        r.effect((cx) => { effects++; el.hidden = !cx.get(visible); });
        r.effect((cx) => { effects++; el.className = cx.get(cls); });
        r.effect((cx) => { effects++; el.checked = cx.get(row.done); });
    }
    r.effect((cx) => {
        effects++;
        el.title = cx.get(selected) ? cx.get(text) + ' *' : cx.get(text);
    });
}

/** App-level nodes: a ROWS-wide aggregate, its DOM write, and a side effect. */
function mountApp(r, store, footer) {
    const rows = store.rows;
    /** Bound: always the same ROWS signals, so skip dep reconciliation. */
    const doneCount = r.compute((cx) => {
        computes++;
        let n = 0;
        for (let i = 0; i < rows.length; i++) {
            if (cx.get(rows[i].done)) {
                n++;
            }
        }
        return n;
    }, void 0, BOUND ? Mode.Stable : 0);
    if (BOUND) {
        r.subscribe(doneCount, (v) => { effects++; footer.textContent = v + ' done'; });
        r.subscribe(store.filter, (v) => { effects++; storage = v; });
    } else {
        r.effect((cx) => { effects++; footer.textContent = cx.get(doneCount) + ' done'; });
        r.effect((cx) => { effects++; storage = cx.get(store.filter); });
    }
}

/**
 * Builds store, app nodes and row components (one owner each). The app
 * owns the selector, so it is built before the rows that read it.
 * `naive` builds the rows without a selector.
 */
function createApp(n, naive = false) {
    const store = createStore(n);
    const els = makeEls(n);
    const views = new Array(n);
    let isSelected = null;
    const app = c.root((r) => {
        if (!naive) {
            isSelected = createSelector(r, store.selected);
        }
        mountApp(r, store, makeEl());
    });
    for (let i = 0; i < n; i++) {
        views[i] = c.root((r) => mountRow(r, store, store.rows[i], els[i], isSelected));
    }
    return {
        store,
        els,
        views,
        isSelected,
        dispose() {
            for (let i = 0; i < n; i++) {
                c.dispose(views[i]);
            }
            c.dispose(app);
        },
    };
}

const scenarios = {
    'Mount + unmount 1k rows': () => {
        c.dispose(createApp(ROWS));
    },
    'Edit one row': (() => {
        const { store } = createApp(ROWS);
        let iter = 0;
        return () => {
            const i = iter++ % ROWS;
            const row = store.rows[i];
            c.set(row.label, c.peek(row.label) === LABELS_A[i] ? LABELS_B[i] : LABELS_A[i]);
        };
    })(),
    'Toggle one row': (() => {
        const { store } = createApp(ROWS);
        let iter = 0;
        return () => {
            const row = store.rows[(iter++ * 7) % ROWS];
            c.set(row.done, !c.peek(row.done));
        };
    })(),
    'Select a row': (() => {
        const { store } = createApp(ROWS);
        let iter = 0;
        return () => {
            c.set(store.selected, (iter++ * 13) % ROWS);
        };
    })(),
    'Select a row, no selector': (() => {
        const { store } = createApp(ROWS, true);
        let iter = 0;
        return () => {
            c.set(store.selected, (iter++ * 13) % ROWS);
        };
    })(),
    'Edit 10 rows in a batch': (() => {
        const { store } = createApp(ROWS);
        let iter = 0;
        return () => {
            const base = (iter++ * BATCH) % ROWS;
            c.batch(() => {
                for (let k = 0; k < BATCH; k++) {
                    const count = store.rows[base + k].count;
                    c.set(count, c.peek(count) + 1);
                }
            });
        };
    })(),
    'Change filter': (() => {
        const { store } = createApp(ROWS);
        let iter = 0;
        return () => {
            c.set(store.filter, FILTERS[++iter % FILTERS.length]);
        };
    })(),
    'Change theme': (() => {
        const { store } = createApp(ROWS);
        return () => {
            c.set(store.theme, c.peek(store.theme) === 'light' ? 'dark' : 'light');
        };
    })(),
    'Remount 100 rows': (() => {
        const { store, els, views, isSelected } = createApp(ROWS);
        let iter = 0;
        return () => {
            const base = (iter++ * REMOUNT) % ROWS;
            for (let k = base; k < base + REMOUNT; k++) {
                c.dispose(views[k]);
                views[k] = c.root((r) => mountRow(r, store, store.rows[k], els[k], isSelected));
            }
        };
    })(),
};

validate(LIB, scenarios, () => {
    const got = { computes, effects };
    computes = effects = 0;
    return got;
});

for (const name in scenarios) {
    bench(name, scenarios[name]);
}

const results = await run();
const alloc = await measureAlloc(scenarios);
printAlloc(LIB, alloc);
saveRun('app-' + LIB, results, alloc);
if (storage === null) {
    console.log(storage);
}
