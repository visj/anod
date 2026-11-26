import { describe, test, expect } from "#test-runner";
import { signal, root, batch, c, LAZY, EAGER, STABLE } from "#anod";

/* Fuzz: writes to computes, mixed with writes to their deps.           */
/* -------------------------------------------------------------------- */

/**
 * Each graph has signals and computes over them and over earlier
 * computes: dynamic, STABLE or bound; plain, EAGER or LAZY. Every value
 * is a string that no other write or run can produce again: a write
 * gives a fresh one, and a compute's fn joins the values it read. So a
 * change of a dep always changes the compute, and no change is hidden by
 * a value changing back.
 *
 * The truth is then simple. A compute holds what was last written to it
 * until one of its deps changes, in a later tick or in the same one;
 * otherwise it holds its fn over its deps.
 *
 * Steps write signals and computes, alone or in a batch (each node once
 * per batch), with plain values or updaters, read computes from outside,
 * and add and remove effects that watch computes, so computes are
 * sometimes watched and sometimes left stale.
 *
 * Checked after every step: every compute reads as the truth says, an
 * effect's last run saw the truth, no effect ran twice for one step,
 * and no compute ever ran with nothing it reads changed.
 */
function mulberry32(a) {
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function runGraph(seed, steps) {
    const rnd = mulberry32(seed);
    const ri = (n) => Math.floor(rnd() * n);
    let fresh = 0;
    const next = (tag) => tag + "#" + (fresh++);

    const NS = 2 + ri(3);
    const NC = 3 + ri(6);
    /** @type {{ deps: number[], kind: string, opt: number }[]} */
    const specs = [];
    for (let j = 0; j < NC; j++) {
        const lim = NS + j;
        const kind = ["dynamic", "stable", "bound"][ri(3)];
        const deps = [];
        const count = kind === "bound" ? 1 : Math.min(lim, 1 + ri(3));
        while (deps.length < count) {
            const d = ri(lim);
            if (!deps.includes(d)) {
                deps.push(d);
            }
        }
        specs.push({ deps, kind, opt: [0, 0, EAGER, LAZY][ri(4)] });
    }

    /** The truth: signal values, each compute's written value, and how
     *  to evaluate a node. */
    const sigVal = [];
    const written = new Array(NC).fill(void 0);
    const NONE = void 0;
    const truth = (i) => {
        if (i < NS) {
            return sigVal[i];
        }
        const j = i - NS;
        if (written[j] !== NONE) {
            return written[j];
        }
        return "c" + j + "(" + specs[j].deps.map(truth).join(",") + ")";
    };
    const snapshot = () => {
        const out = [];
        for (let i = 0; i < NS + NC; i++) {
            out.push(truth(i));
        }
        return out;
    };
    /** After a tick: a compute whose dep changed in it loses what was
     *  written to it, whether before the tick or in it. In order, so
     *  that its own change counts for the computes below it. */
    const settle = (before) => {
        for (let j = 0; j < NC; j++) {
            if (written[j] === NONE) {
                continue;
            }
            const deps = specs[j].deps;
            for (let k = 0; k < deps.length; k++) {
                if (truth(deps[k]) !== before[deps[k]]) {
                    written[j] = NONE;
                    break;
                }
            }
        }
    };

    const nodes = [];
    const runs = new Array(NC).fill(0);
    for (let i = 0; i < NS; i++) {
        sigVal.push(next("s" + i));
        nodes.push(signal(sigVal[i]));
    }
    const failures = [];
    const lastDerived = new Array(NC).fill(null);
    const r = root((cx) => {
        for (let j = 0; j < NC; j++) {
            const sp = specs[j];
            const deps = sp.deps.map((d) => nodes[d]);
            /** A run that derives what the last run derived read the same
             *  values: nothing it read had changed. */
            const derived = (value) => {
                runs[j]++;
                if (value === lastDerived[j]) {
                    failures.push(`seed ${seed}: compute ${j} ran with nothing changed: ${value}`);
                }
                lastDerived[j] = value;
                return value;
            };
            if (sp.kind === "bound") {
                nodes.push(cx.compute(deps[0], (v) => derived("c" + j + "(" + v + ")"), void 0, sp.opt));
            } else {
                nodes.push(cx.compute((c) => {
                    const parts = [];
                    for (let k = 0; k < deps.length; k++) {
                        parts.push(c.get(deps[k]));
                    }
                    return derived("c" + j + "(" + parts.join(",") + ")");
                }, void 0, sp.opt | (sp.kind === "stable" ? STABLE : 0)));
            }
        }
    });

    /** Effects that watch one or two computes each. */
    const watchers = [];
    const addWatcher = () => {
        const a = NS + ri(NC);
        const b = rnd() < 0.5 ? NS + ri(NC) : a;
        const w = { a, b, last: null, count: 0, node: null };
        w.node = c.effect((c) => {
            w.count++;
            w.last = [c.get(nodes[a]), c.get(nodes[b])];
        });
        watchers.push(w);
    };

    /** One tick's writes, in the order they were made. */
    const applyWrites = (list) => {
        const before = snapshot();
        for (let k = 0; k < list.length; k++) {
            const i = list[k][0];
            if (i < NS) {
                sigVal[i] = list[k][1];
            } else {
                written[i - NS] = list[k][1];
            }
        }
        settle(before);
    };
    const freshFor = (i) => next(i < NS ? "s" + i : "w" + (i - NS));

    for (let step = 0; step < steps; step++) {
        for (let w = 0; w < watchers.length; w++) {
            watchers[w].count = 0;
        }
        const op = ri(10);
        if (op < 5) {
            const i = ri(NS + NC);
            if (i >= NS && rnd() < 0.4) {
                const tag = "+" + next("u");
                applyWrites([[i, truth(i) + tag]]);
                c.set(nodes[i], (v) => v + tag);
            } else {
                const v = freshFor(i);
                applyWrites([[i, v]]);
                c.set(nodes[i], v);
            }
        } else if (op < 8) {
            const count = 2 + ri(3);
            const picked = [];
            while (picked.length < count) {
                const i = ri(NS + NC);
                if (!picked.includes(i)) {
                    picked.push(i);
                }
            }
            const values = picked.map((i) => freshFor(i));
            applyWrites(picked.map((i, k) => [i, values[k]]));
            batch(() => {
                for (let k = 0; k < picked.length; k++) {
                    c.set(nodes[picked[k]], values[k]);
                }
            });
        } else if (op === 8) {
            if (watchers.length < 4 && rnd() < 0.7) {
                addWatcher();
            } else if (watchers.length > 0) {
                const w = watchers.splice(ri(watchers.length), 1)[0];
                w.node.dispose();
            }
        } else {
            c.peek(nodes[NS + ri(NC)]);
        }

        for (let w = 0; w < watchers.length; w++) {
            const watcher = watchers[w];
            if (watcher.count > 1) {
                failures.push(`seed ${seed} step ${step}: a watcher ran ${watcher.count} times`);
            }
            const want = [truth(watcher.a), truth(watcher.b)];
            if (watcher.last[0] !== want[0] || watcher.last[1] !== want[1]) {
                failures.push(`seed ${seed} step ${step}: a watcher saw ${watcher.last}, want ${want}`);
            }
        }
        /** Read a few computes, not all: the rest stay stale for the next step. */
        for (let k = 0; k < 2; k++) {
            const i = NS + ri(NC);
            const got = c.peek(nodes[i]);
            if (got !== truth(i)) {
                failures.push(`seed ${seed} step ${step}: compute ${i - NS} is ${got}, want ${truth(i)}`);
            }
        }
        if (failures.length > 0) {
            break;
        }
    }
    if (failures.length === 0) {
        for (let i = NS; i < NS + NC; i++) {
            const got = c.peek(nodes[i]);
            if (got !== truth(i)) {
                failures.push(`seed ${seed} end: compute ${i - NS} is ${got}, want ${truth(i)}`);
            }
        }
    }
    for (let w = 0; w < watchers.length; w++) {
        watchers[w].node.dispose();
    }
    r.dispose();
    return failures;
}

describe("writable compute fuzz", () => {
    test("computes hold a write until a dep changes, over 400 random graphs", () => {
        const failures = [];
        for (let seed = 1; seed <= 400 && failures.length === 0; seed++) {
            failures.push(...runGraph(seed, 80));
        }
        expect(failures).toEqual([]);
    });
});
