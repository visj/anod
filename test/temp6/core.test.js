import { describe, test, expect } from "#test-runner";
import {
    signal,
    root,
    batch,
    flush,
    c,
    DEFER,
    STABLE,
    TRACKING,
    EAGER,
    DISPOSED,
    LOADING,
    ERROR,
    PANIC,
    REFUSE
} from "#anod";

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/** Whether x looks like a Defect: a value anod hands out for an error. */
function isDefect(x) {
    return x !== null && typeof x === "object" && "error" in x && "type" in x && "inner" in x;
}

/* ------------------------------------------------------------------ */
/* Seeded random graphs against a naive reference evaluator.            */
/* ------------------------------------------------------------------ */

function mulberry32(a) {
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** The reference's error value. */
const ERR = { ref: "ERR" };
/** The reference's value for a disposed node: reading it is an illegal read. */
const DISP = { ref: "DISP" };
/** What a node's fn throws to fail its run. */
const BOOM = { boom: true };

/** The number a node's value stands for: an "obj" compute wraps it. */
function num(v) {
    return v !== null && typeof v === "object" ? v.v : v;
}

/**
 * A node's fn, shared by the reference and anod. read(i) is a tracked
 * read, readU(i) an untracked one; both give a number, -1 for a node
 * in the error state.
 */
function evalSpec(sp, read, readU) {
    if (sp.kind === "bound") {
        const v = read(sp.cond);
        if (sp.throwAt >= 0 && ((v % 5) + 5) % 5 === sp.throwAt) {
            throw BOOM;
        }
        return (((v * 3 + 1) % sp.mod) + sp.mod) % sp.mod;
    }
    const cv = read(sp.cond);
    if (sp.throwAt >= 0 && ((cv % 5) + 5) % 5 === sp.throwAt) {
        throw BOOM;
    }
    let acc = cv;
    const list = sp.kind === "stable" ? sp.a.concat(sp.b) : cv & 1 ? sp.b : sp.a;
    for (let k = 0; k < list.length; k++) {
        acc += read(list[k]) * (k + 2);
        if (sp.twice) {
            acc += read(list[k]);
        }
    }
    for (let k = 0; k < sp.untracked.length; k++) {
        acc += readU(sp.untracked[k]);
    }
    return ((acc % sp.mod) + sp.mod) % sp.mod;
}

function buildGraph(seed, opts) {
    const rnd = mulberry32(seed);
    const ri = (n) => Math.floor(rnd() * n);
    const wide = opts.wide === true;
    const chain = opts.chain === true;
    const NS = 2 + ri(5);
    const NC = chain ? 20 + ri(40) : wide ? 10 + ri(25) : 2 + ri(12);
    const NE = 1 + ri(5);
    const nodes = [];
    for (let i = 0; i < NS; i++) {
        nodes.push({ type: "signal", mutable: rnd() < 0.2 });
    }
    for (let j = 0; j < NC; j++) {
        const index = NS + j;
        const r = rnd();
        const kind = r < 0.15 ? "stable" : r < 0.35 ? "bound" : "dynamic";
        const eager = rnd() < 0.2;
        const defer = !eager && rnd() < 0.15;
        const er = rnd();
        const eq = er < 0.15 ? "obj" : er < 0.25 ? "always" : "none";
        const sp = {
            kind,
            /** A chain reads the node before it first: long dep1 descents. */
            cond: chain && rnd() < 0.8 ? index - 1 : ri(index),
            a: [],
            b: [],
            twice: rnd() < 0.25,
            /** A stable node must read the same deps every run. */
            throwAt: kind !== "stable" && rnd() < 0.25 ? ri(5) : -1,
            /** Untracked reads make laziness observable: only in eager nodes. */
            untracked: [],
            mod: 3 + ri(6)
        };
        const na = wide ? 1 + ri(25) : 1 + ri(3);
        const nb = wide ? ri(25) : ri(4);
        for (let k = 0; k < na; k++) sp.a.push(ri(index));
        for (let k = 0; k < nb; k++) sp.b.push(ri(index));
        if (eager && kind !== "bound" && rnd() < 0.4) {
            sp.untracked.push(ri(index));
        }
        const canErr = sp.throwAt >= 0 || (kind === "bound" && nodes[sp.cond].canErr === true);
        nodes.push({ type: "compute", kind, eager, defer, eq, sp, canErr });
    }
    const effects = [];
    const total = NS + NC;
    for (let k = 0; k < NE; k++) {
        const r = rnd();
        const kind = r < 0.15 ? "stable" : r < 0.35 ? "bound" : "dynamic";
        /** A bound effect over an errored dep fails: keep it on safe deps. */
        let cond = ri(total);
        if (kind === "bound") {
            while (nodes[cond].canErr === true) cond = ri(total);
        }
        const sp = {
            kind,
            cond,
            a: [],
            b: [],
            twice: rnd() < 0.2,
            throwAt: -1,
            untracked: [],
            mod: 1000
        };
        for (let k2 = 0, n = 1 + ri(3); k2 < n; k2++) sp.a.push(ri(total));
        for (let k2 = 0, n = ri(3); k2 < n; k2++) sp.b.push(ri(total));
        if (kind !== "bound" && rnd() < 0.4) {
            sp.untracked.push(ri(total));
        }
        const action = rnd() < 0.35;
        const defer = kind === "bound" && rnd() < 0.3;
        /** An action (c.on) is bound and takes no options. */
        effects.push({ kind, action: action && kind === "bound" && !defer, defer, sp });
    }
    return { rnd, ri, NS, NC, NE, nodes, effects };
}

/** The reference: evaluates every node eagerly, in index order. */
function makeReference(g, initial) {
    const N = g.nodes.length;
    const val = [];
    const ver = [];
    const tracked = [];
    const forced = new Set();
    for (let i = 0; i < g.NS; i++) {
        val[i] = initial[i];
        ver[i] = 0;
    }
    function evaluate(sp, prev, eq) {
        const reads = [];
        /** A read of a disposed node throws before it links. */
        const read = (i) => {
            if (val[i] === DISP) return -1;
            if (!reads.some((r) => r[0] === i)) reads.push([i, ver[i]]);
            return val[i] === ERR ? -1 : num(val[i]);
        };
        const readU = (i) => (val[i] === ERR || val[i] === DISP ? -1 : num(val[i]));
        let out;
        try {
            out = evalSpec(sp, read, readU);
        } catch (e) {
            if (e !== BOOM) throw e;
            return { value: ERR, reads, changed: true };
        }
        if (sp.kind === "bound" && val[sp.cond] === ERR) {
            return { value: ERR, reads, changed: true };
        }
        let value = out;
        let changed;
        if (eq === "obj") {
            value = { v: out };
            changed = !(prev !== null && typeof prev === "object" && prev !== ERR && prev.v === out);
        } else if (eq === "always") {
            changed = true;
        } else {
            changed = prev === ERR || prev !== out;
        }
        if (prev === ERR) changed = true;
        return { value, reads, changed };
    }
    /** A bound node over an errored dep fails before its fn runs. */
    function run(k, sp, eq, first) {
        let res;
        if (sp.kind === "bound" && (val[sp.cond] === ERR || val[sp.cond] === DISP)) {
            res = { value: ERR, reads: [[sp.cond, ver[sp.cond]]], changed: true };
        } else {
            res = evaluate(sp, first ? void 0 : val[k], eq);
        }
        if (first || sp.kind === "dynamic") {
            tracked[k] = res.reads;
        } else {
            tracked[k] = tracked[k].map(([i]) => [i, ver[i]]);
        }
        return res;
    }
    const disposed = new Set();
    function due(k) {
        if (disposed.has(k)) return false;
        return forced.has(k) || tracked[k].some(([i, v]) => ver[i] !== v);
    }
    const seen = [];
    const ranEffects = new Set();
    for (let k = g.NS; k < N; k++) {
        const n = g.nodes[k];
        const res = run(k, n.sp, n.eq, true);
        val[k] = res.value;
        ver[k] = 0;
    }
    for (let e = 0; e < g.effects.length; e++) {
        const k = N + e;
        const ef = g.effects[e];
        if (ef.defer) {
            tracked[k] = [[ef.sp.cond, ver[ef.sp.cond]]];
            continue;
        }
        seen[e] = run(k, ef.sp, "none", true).value;
    }
    function propagate() {
        ranEffects.clear();
        const ranComputes = new Set();
        for (let k = g.NS; k < N; k++) {
            if (due(k)) {
                forced.delete(k);
                const n = g.nodes[k];
                const res = run(k, n.sp, n.eq, false);
                ranComputes.add(k);
                val[k] = res.value;
                if (res.changed) ver[k]++;
            }
        }
        for (let e = 0; e < g.effects.length; e++) {
            const k = N + e;
            if (due(k)) {
                forced.delete(k);
                seen[e] = run(k, g.effects[e].sp, "none", false).value;
                ranEffects.add(e);
            }
        }
        return ranComputes;
    }
    function dispose(k) {
        disposed.add(k);
        forced.delete(k);
        if (k < N) val[k] = DISP;
    }
    return { val, ver, tracked, forced, seen, ranEffects, propagate, dispose, disposed };
}

function fuzzOne(seed, steps, opts = {}) {
    const g = buildGraph(seed, opts);
    const { rnd, ri, NS, nodes, effects } = g;
    const N = nodes.length;
    const initial = [];
    for (let i = 0; i < NS; i++) initial[i] = ri(5);
    const ref = makeReference(g, initial);
    let failure = null;
    const fail = (msg) => {
        if (failure === null) failure = new Error(`seed ${seed}: ${msg}`);
        throw failure;
    };
    const A = [];
    const H = [];
    const runs = [];
    const snaps = [];
    const pendingForce = new Set();
    const seen = [];
    let step = -1;
    const stepRuns = [];

    /** Checks a run against the reference, and returns its read fns. */
    function begin(k, label, mode) {
        if (stepRuns[k] === step && step >= 0) fail(`${label} ran twice in step ${step}`);
        stepRuns[k] = step;
        runs[k] = (runs[k] || 0) + 1;
        const prev = snaps[k];
        const wasForced = pendingForce.delete(k);
        if (prev !== void 0 && !wasForced && !prev.some(([i, v]) => ref.ver[i] !== v)) {
            fail(`${label} re-ran in step ${step} with no tracked dep changed`);
        }
        const reads = [];
        const check = (i, got, err) => {
            const want = ref.val[i] === DISP ? ERR : ref.val[i];
            if (err ? want !== ERR : want === ERR || num(got) !== num(want)) {
                fail(`${label} read node ${i} = ${err ? "ERR" : num(got)}, expected ${want === ERR ? "ERR" : num(want)} in step ${step} (glitch)`);
            }
        };
        return {
            read: (i, c) => {
                let v;
                try {
                    v = c.val(A[i]);
                } catch (e) {
                    if (!isDefect(e)) {
                        if (ref.val[i] === DISP && e instanceof Error && /disposed/.test(e.message)) return -1;
                        fail(`${label} read of ${i} threw ${e && e.message}`);
                    }
                    check(i, null, true);
                    if (!reads.some((r) => r[0] === i)) reads.push([i, ref.ver[i]]);
                    return -1;
                }
                check(i, v, false);
                if (!reads.some((r) => r[0] === i)) reads.push([i, ref.ver[i]]);
                return num(v);
            },
            readU: (i) => {
                let v;
                try {
                    v = A[i].get();
                } catch (e) {
                    if (ref.val[i] === DISP) return -1;
                    fail(`${label} get() of ${i} threw ${e && e.message}`);
                }
                if (isDefect(v)) {
                    check(i, null, true);
                    return -1;
                }
                check(i, v, false);
                return num(v);
            },
            bound: (i, v) => {
                check(i, v, false);
                reads.push([i, ref.ver[i]]);
                return num(v);
            },
            done: () => {
                if (prev === void 0 || mode === "dynamic") snaps[k] = reads;
                else snaps[k] = prev.map(([i]) => [i, ref.ver[i]]);
            }
        };
    }

    function body(k, n, label, eq) {
        const sp = n.sp;
        if (sp.kind === "bound") {
            return (v, c, prev) => {
                const w = begin(k, label, "bound");
                try {
                    const out = evalSpec(sp, () => w.bound(sp.cond, v), w.readU);
                    return finish(out, c, prev, eq);
                } finally {
                    w.done();
                }
            };
        }
        return (c, prev) => {
            const w = begin(k, label, sp.kind);
            try {
                const out = evalSpec(sp, (i) => w.read(i, c), w.readU);
                return finish(out, c, prev, eq);
            } finally {
                w.done();
            }
        };
    }

    function finish(out, c, prev, eq) {
        if (eq === "obj") {
            c.equal(prev !== null && typeof prev === "object" && !isDefect(prev) && prev.v === out);
            return { v: out };
        }
        if (eq === "always") {
            c.equal(false);
        }
        return out;
    }

    const r = root((rc) => {
        for (let i = 0; i < NS; i++) {
            A[i] = nodes[i].mutable ? signal(initial[i], false) : signal(initial[i]);
        }
        for (let k = NS; k < N; k++) {
            const n = nodes[k];
            const label = `compute ${k} (${n.kind}${n.eager ? " eager" : ""}${n.defer ? " defer" : ""} ${n.eq})`;
            const opts = (n.kind === "stable" ? STABLE : 0) | (n.eager ? EAGER : 0) | (n.defer ? DEFER : 0);
            const fn = body(k, n, label, n.eq);
            const wrapped = n.kind === "bound"
                ? (v, c, prev) => { try { return fn(v, c, prev); } catch (e) { if (e === BOOM) throw e; throw e; } }
                : fn;
            A[k] = n.kind === "bound"
                ? rc.compute(A[n.sp.cond], wrapped, void 0, opts)
                : rc.compute(wrapped, void 0, opts);
        }
        for (let e = 0; e < effects.length; e++) {
            const ef = effects[e];
            const k = N + e;
            const label = `effect ${e} (${ef.kind}${ef.action ? " action" : ""}${ef.defer ? " defer" : ""})`;
            const fn = body(k, ef, label, "none");
            const factory = ef.action ? rc.on : rc.effect;
            if (ef.kind === "bound") {
                H[e] = factory.call(rc, A[ef.sp.cond], (v, c) => {
                    try {
                        seen[e] = fn(v, c, void 0);
                    } catch (err) {
                        if (err !== BOOM) throw err;
                    }
                }, ef.defer ? DEFER : 0);
                if (ef.defer) snaps[k] = [[ef.sp.cond, ref.ver[ef.sp.cond]]];
            } else {
                H[e] = factory.call(rc, (c) => {
                    seen[e] = fn(c, void 0);
                }, ef.kind === "stable" ? STABLE : 0);
            }
        }
    });
    if (failure) throw failure;
    for (let e = 0; e < effects.length; e++) {
        if (!effects[e].defer && seen[e] !== ref.seen[e]) {
            fail(`initial effect ${e} saw ${seen[e]}, expected ${ref.seen[e]}`);
        }
    }

    /** A bound effect fails over an errored dep, and a bound compute over a
     *  disposed one is errored: keep the bound chains under bound effects. */
    const keep = new Set();
    for (const ef of effects) {
        if (ef.kind !== "bound") continue;
        let k = ef.sp.cond;
        keep.add(k);
        while (k >= NS && nodes[k].kind === "bound") {
            k = nodes[k].sp.cond;
            keep.add(k);
        }
    }
    for (step = 0; step < steps; step++) {
        const ops = [];
        const doBatch = rnd() < 0.45;
        const count = doBatch ? 1 + ri(4) : 1;
        const used = new Set();
        for (let w = 0; w < count; w++) {
            const roll = rnd();
            if (opts.dispose === true && roll < 0.04) {
                const k = NS + ri(N + effects.length - NS);
                /** A bound effect over a disposed dep fails: keep its dep. */
                if (used.has(k) || ref.disposed.has(k) || keep.has(k)) continue;
                used.add(k);
                ops.push(["dispose", k]);
            } else if (roll < 0.08) {
                const i = ri(N);
                if (used.has(i) || ref.disposed.has(i)) continue;
                used.add(i);
                ops.push(["notify", i]);
            } else if (roll < 0.16) {
                const k = NS + ri(N + effects.length - NS);
                if (used.has(k) || ref.disposed.has(k)) continue;
                used.add(k);
                ops.push(["refresh", k]);
            } else {
                const i = ri(NS);
                if (used.has(i)) continue;
                used.add(i);
                const mode = rnd();
                ops.push(["set", i, ri(5), mode < 0.25 ? "upd" : mode < 0.35 && nodes[i].mutable ? "void" : "plain"]);
            }
        }
        /** A lazy compute that runs after a disposal reads the disposed node
         *  as an illegal read, where the eager reference read it live: bring
         *  every compute up to date first, so laziness is not observable. */
        if (ops.some((op) => op[0] === "dispose")) {
            step -= 0.5;
            for (let k = NS; k < N; k++) {
                if (!ref.disposed.has(k)) A[k].get();
            }
            step += 0.5;
            if (failure) throw failure;
        }
        /** The reference first, so anod's runs check against final values. */
        for (const op of ops) {
            if (op[0] === "set") {
                const [, i, v, mode] = op;
                if (mode === "void") {
                    ref.ver[i]++;
                } else if (nodes[i].mutable || ref.val[i] !== v) {
                    ref.val[i] = v;
                    ref.ver[i]++;
                }
            } else if (op[0] === "notify") {
                ref.ver[op[1]]++;
            } else if (op[0] === "dispose") {
                ref.dispose(op[1]);
            } else {
                ref.forced.add(op[1]);
                pendingForce.add(op[1]);
            }
        }
        const ranComputes = ref.propagate();
        const before = runs.slice();
        const apply = () => {
            for (const op of ops) {
                if (op[0] === "set") {
                    const [, i, v, mode] = op;
                    if (mode === "upd") c.set(A[i], () => v);
                    else if (mode === "void") c.set(A[i], () => {});
                    else c.set(A[i], v);
                } else if (op[0] === "notify") {
                    A[op[1]].notify();
                } else if (op[0] === "dispose") {
                    const k = op[1];
                    (k < N ? A[k] : H[k - N]).dispose();
                } else {
                    const k = op[1];
                    (k < N ? A[k] : H[k - N]).refresh();
                }
            }
        };
        try {
            if (doBatch) batch(apply);
            else apply();
        } catch (e) {
            if (failure) throw failure;
            fail(`step ${step} threw ${e && (e.message || (e.error && (e.error.message || JSON.stringify(e.error))))}`);
        }
        if (failure) throw failure;
        for (let e = 0; e < effects.length; e++) {
            const k = N + e;
            const ran = (runs[k] || 0) - (before[k] || 0);
            const want = ref.ranEffects.has(e) ? 1 : 0;
            if (ran !== want) fail(`effect ${e} ran ${ran} times in step ${step}, expected ${want} (ops ${JSON.stringify(ops)})`);
            if (want && seen[e] !== ref.seen[e]) fail(`effect ${e} saw ${seen[e]}, expected ${ref.seen[e]} in step ${step}`);
        }
        for (let k = NS; k < N; k++) {
            if (!nodes[k].eager) continue;
            const ran = (runs[k] || 0) - (before[k] || 0);
            /** A bound node over an errored dep fails without calling its fn. */
            if (ref.disposed.has(k)) continue;
            const skipped = nodes[k].kind === "bound" && (ref.val[nodes[k].sp.cond] === ERR || ref.val[nodes[k].sp.cond] === DISP);
            const want = ranComputes.has(k) && !skipped ? 1 : 0;
            if (ran !== want) fail(`eager compute ${k} ran ${ran} times in step ${step}, expected ${want} (ops ${JSON.stringify(ops)})`);
        }
        /** After a disposal, values depend on when a lazy node runs (a
         *  disposed dep tells nobody): pull everything every step, which
         *  makes anod as eager as the reference. */
        if (rnd() < 0.3 || ref.disposed.size > 0) {
            for (let k = NS; k < N; k++) {
                if (ref.disposed.has(k)) {
                    if (!A[k].is(DISPOSED)) fail(`compute ${k} is not DISPOSED after dispose()`);
                    continue;
                }
                const v = A[k].get();
                const want = ref.val[k];
                if (isDefect(v) ? want !== ERR : want === ERR || num(v) !== num(want)) {
                    fail(`compute ${k}.get() = ${isDefect(v) ? "ERR" : num(v)}, expected ${want === ERR ? "ERR" : num(want)} after step ${step}`);
                }
            }
            if (failure) throw failure;
        }
    }
    r.dispose();
    for (let k = NS; k < N; k++) {
        if (!A[k].is(DISPOSED)) fail(`compute ${k} not disposed with its root`);
    }
}

describe("fuzz: random sync graphs against a naive reference", () => {
    test("400 seeded graphs, 50 steps each: values, run counts, glitch freedom", () => {
        let failures = [];
        for (let seed = 1; seed <= 400; seed++) {
            try {
                fuzzOne(seed, 50);
            } catch (e) {
                failures.push(e.message);
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });

    test("with disposals of computes and effects mid-graph, 300 graphs", () => {
        let failures = [];
        for (let seed = 1; seed <= 300; seed++) {
            try {
                fuzzOne(seed * 31337, 50, { dispose: true });
            } catch (e) {
                failures.push(e.message);
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });

    test("wide fan-in: 25-dep nodes that grow and shrink, 150 graphs", () => {
        let failures = [];
        for (let seed = 1; seed <= 150; seed++) {
            try {
                fuzzOne(seed * 7919, 40, { wide: true });
            } catch (e) {
                failures.push(e.message);
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });

    test("long chains: deep pending descents, 150 graphs", () => {
        let failures = [];
        for (let seed = 1; seed <= 150; seed++) {
            try {
                fuzzOne(seed * 104729, 40, { chain: true });
            } catch (e) {
                failures.push(e.message);
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });
});

/* ------------------------------------------------------------------ */
/* Signals                                                              */
/* ------------------------------------------------------------------ */

describe("signals", () => {
    /** README Signal: a write notifies when the new value is not === the current one. */
    test("+0 and -0 are === equal: a write of -0 over 0 does not notify", () => {
        const s = signal(0);
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        c.set(s, -0);
        expect(runs).toBe(1);
    });

    /** README Signal: equality is ===, and NaN !== NaN, so every NaN write notifies. */
    test("NaN is never === NaN: each NaN write notifies", () => {
        const s = signal(NaN);
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        c.set(s, NaN);
        c.set(s, NaN);
        expect(runs).toBe(3);
    });

    /** README Batching: set() takes an updater; a function value is always an updater. */
    test("a function passed to set() is called as an updater, so a function value must be wrapped", () => {
        const f = () => 42;
        const s = signal(f);
        expect(s.get()).toBe(f);
        const g = () => 7;
        c.set(s, () => g);
        expect(s.get()).toBe(g);
        c.set(s, (prev) => prev);
        expect(s.get()).toBe(g);
    });

    /** README Signal: an immutable signal compares; an updater that mutates and returns the same object does not notify. */
    test("an immutable signal's updater that returns the same object does not notify", () => {
        const obj = { n: 1 };
        const s = signal(obj);
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        c.set(s, (o) => { o.n = 2; return o; });
        expect(runs).toBe(1);
        expect(s.get().n).toBe(2);
    });

    /** README Signal: a mutable signal notifies on every write, the same object included. */
    test("a mutable signal's updater returning the same object notifies", () => {
        const s = signal({ n: 1 }, false);
        const seen = [];
        c.effect((c) => { seen.push(c.val(s).n); });
        c.set(s, (o) => { o.n = 2; return o; });
        c.set(s, (o) => { o.n = 3; });
        expect(seen).toEqual([1, 2, 3]);
    });

    /** README Batching: inside a batch, writes are queued; get() keeps the old value until the flush. */
    test("get() inside a batch reads the value before the batch's writes", () => {
        const s = signal(1);
        let inside;
        batch(() => {
            c.set(s, 2);
            inside = s.get();
        });
        expect(inside).toBe(1);
        expect(s.get()).toBe(2);
    });

    /** README Batching: updaters in a batch see the writes queued before them, the last write wins. */
    test("updaters chained in a batch see each other, readers run once with the result", () => {
        const s = signal(1);
        const seen = [];
        c.effect((c) => { seen.push(c.val(s)); });
        batch(() => {
            c.set(s, (v) => v + 1);
            c.set(s, (v) => v * 10);
            c.set(s, (v) => v + 3);
        });
        expect(seen).toEqual([1, 23]);
    });

    /** src set(): writes queued by an updater while the queue drains, drain in the same pass. */
    test("an updater that writes another signal: both land in one flush, readers run once", () => {
        const a = signal(1), b = signal(10);
        const seen = [];
        c.effect((c) => { seen.push([c.val(a), c.val(b)]); });
        batch(() => {
            c.set(a, (v) => { c.set(b, 20); return v + 1; });
        });
        expect(seen).toEqual([[1, 10], [2, 20]]);
    });

    test("a write inside a root fn lands when the fn returns", () => {
        /** Changed 2026-11-23 (snapshot): a root fn is a run: its writes land when it returns. */
        const s = signal(1);
        const seen = [];
        root((c) => {
            c.effect(s, (v) => { seen.push(v); });
            c.set(s, 2);
            seen.push("after");
        });
        expect(seen).toEqual([1, "after", 2]);
    });

    /** README Signal: a signal with no readers still stores the value; readers made later see it. */
    test("a reader created after writes sees the latest value", () => {
        const s = signal(1);
        c.set(s, 2);
        c.set(s, 3);
        let v;
        c.effect((c) => { v = c.val(s); });
        expect(v).toBe(3);
    });

    /** README c.refresh(): notify() on a signal runs everything that reads it. */
    test("notify() twice in a batch runs readers once", () => {
        const s = signal({ n: 1 });
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        batch(() => {
            s.get().n = 2;
            s.notify();
            s.notify();
        });
        expect(runs).toBe(2);
    });

    /** README Signal: signals have no owner, so disposing a root never touches them. */
    test("a signal outlives the root that created it and still drives other readers", () => {
        let s;
        const r = root(() => { s = signal(1); });
        r.dispose();
        const seen = [];
        c.effect((c) => { seen.push(c.val(s)); });
        c.set(s, 2);
        expect(seen).toEqual([1, 2]);
    });
});

/* ------------------------------------------------------------------ */
/* Computes: laziness, equality, dynamic deps                           */
/* ------------------------------------------------------------------ */

describe("computes", () => {
    /** README Eager creation, lazy pull: a compute with no subscribers does no work until read. */
    test("a chain of computes with no reader does no work on writes, then runs each once on read", () => {
        const s = signal(1);
        let runs = 0;
        const a = c.compute((c) => { runs++; return c.val(s) + 1; });
        const b = c.compute((c) => { runs++; return c.val(a) + 1; });
        const d = c.compute((c) => { runs++; return c.val(b) + 1; });
        runs = 0;
        c.set(s, 2);
        c.set(s, 3);
        expect(runs).toBe(0);
        expect(d.get()).toBe(6);
        expect(runs).toBe(3);
        expect(d.get()).toBe(6);
        expect(runs).toBe(3);
    });

    /** README Eager creation, lazy pull + glitch freedom: a diamond pulled by get() runs each node once. */
    test("a diamond pulled with get() runs each node once and never mixes old and new", () => {
        const s = signal(1);
        const runs = { l: 0, r: 0, j: 0 };
        const l = c.compute((c) => { runs.l++; return c.val(s) * 2; });
        const r = c.compute((c) => { runs.r++; return c.val(s) * 3; });
        const seen = [];
        const j = c.compute((c) => { runs.j++; const v = [c.val(l), c.val(r)]; seen.push(v); return v[0] + v[1]; });
        c.set(s, 2);
        expect(j.get()).toBe(10);
        expect(runs).toEqual({ l: 2, r: 2, j: 2 });
        expect(seen).toEqual([[2, 3], [4, 6]]);
    });

    /** README c.equal(): a compute whose value did not change does not notify; its readers do not re-run. */
    test("a cut-off in the middle of a chain stops every reader below it", () => {
        const s = signal(1);
        let below = 0;
        const parity = c.compute((c) => c.val(s) % 2);
        const x = c.compute((c) => { below++; return c.val(parity) + 1; });
        const y = c.compute((c) => c.val(x) * 2);
        let eff = 0;
        c.effect((c) => { c.val(y); eff++; });
        c.set(s, 3);
        c.set(s, 5);
        expect(below).toBe(1);
        expect(eff).toBe(1);
        c.set(s, 4);
        expect(below).toBe(2);
        expect(eff).toBe(2);
    });

    /** README c.equal(): the last call in a run decides. */
    test("c.equal() called twice in one run: the last call wins", () => {
        const s = signal(1);
        let runs = 0;
        const d = c.compute((c) => { c.equal(false); c.equal(true); return c.val(s); });
        c.effect((c) => { c.val(d); runs++; });
        c.set(s, 2);
        expect(runs).toBe(1);
        expect(d.get()).toBe(2);
        const e = c.compute((c) => { c.equal(true); c.equal(false); return c.val(s) > 0; });
        let runs2 = 0;
        c.effect((c) => { c.val(e); runs2++; });
        c.set(s, 3);
        expect(runs2).toBe(2);
    });

    /** README c.equal(): c.equal() with no argument is c.equal(true). */
    test("c.equal() with no argument cuts readers off", () => {
        const s = signal(1);
        let runs = 0;
        const d = c.compute((c) => { const v = c.val(s); c.equal(); return v; });
        c.effect((c) => { c.val(d); runs++; });
        c.set(s, 2);
        expect(runs).toBe(1);
    });

    /** README c.equal(): c.equal() is per run; a run that does not call it compares with !== again. */
    test("c.equal(true) in one run does not carry over to the next", () => {
        const s = signal(1);
        const seen = [];
        const d = c.compute((c) => { const v = c.val(s); if (v === 2) c.equal(true); return v; });
        c.effect((c) => { seen.push(c.val(d)); });
        c.set(s, 2);
        c.set(s, 3);
        expect(seen).toEqual([1, 3]);
    });

    /** README c.equal(): the deepEqual pattern, comparing with prev. */
    test("comparing with prev in c.equal() keeps the readers off for an equal new object", () => {
        const s = signal(1);
        let runs = 0;
        const d = c.compute((c, prev) => {
            const next = { half: Math.floor(c.val(s) / 2) };
            c.equal(prev !== void 0 && prev.half === next.half);
            return next;
        });
        c.effect((c) => { c.val(d); runs++; });
        c.set(s, 0);
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(runs).toBe(2);
        expect(d.get().half).toBe(1);
    });

    /** README Dependency tracking: new deps are added, stale deps removed, reused deps kept. */
    test("reading deps in a different order each run keeps every one subscribed", () => {
        const a = signal(1), b = signal(2), f = signal(true);
        const seen = [];
        const d = c.compute((c) => (c.val(f) ? c.val(a) * 10 + c.val(b) : c.val(b) * 10 + c.val(a)));
        c.effect((c) => { seen.push(c.val(d)); });
        c.set(f, false);
        c.set(a, 5);
        c.set(b, 6);
        c.set(f, true);
        c.set(a, 7);
        expect(seen).toEqual([12, 21, 25, 65, 56, 76]);
    });

    /** README Dependency tracking: a dep dropped on a re-run is unsubscribed. */
    test("30 deps shrinking to 1: the 29 dropped no longer run it, the kept one does, regrowth works", () => {
        const sigs = [];
        for (let i = 0; i < 30; i++) sigs.push(signal(i));
        const n = signal(30);
        let runs = 0;
        const d = c.compute((c) => {
            runs++;
            let t = 0;
            const k = c.val(n);
            for (let i = 0; i < k; i++) t += c.val(sigs[i]);
            return t;
        });
        c.effect((c) => { c.val(d); });
        c.set(n, 1);
        const before = runs;
        for (let i = 1; i < 30; i++) c.set(sigs[i], 100 + i);
        expect(runs).toBe(before);
        c.set(sigs[0], 50);
        expect(runs).toBe(before + 1);
        expect(d.get()).toBe(50);
        c.set(n, 30);
        c.set(sigs[29], 0);
        let want = 50;
        for (let i = 1; i < 29; i++) want += 100 + i;
        expect(d.get()).toBe(want);
    });

    /** README Dependency tracking: the first dep can be dropped while later ones stay. */
    test("dropping the first dep and keeping the second, then the reverse", () => {
        const a = signal(1), b = signal(2), mode = signal(0);
        let runs = 0;
        const d = c.compute((c) => {
            runs++;
            const m = c.val(mode);
            if (m === 0) return c.val(a) + c.val(b);
            if (m === 1) return c.val(b);
            return c.val(a);
        });
        c.effect((c) => { c.val(d); });
        c.set(mode, 1);
        let r = runs;
        c.set(a, 10);
        expect(runs).toBe(r);
        c.set(b, 20);
        expect(runs).toBe(r + 1);
        c.set(mode, 2);
        r = runs;
        c.set(b, 30);
        expect(runs).toBe(r);
        c.set(a, 40);
        expect(runs).toBe(r + 1);
        expect(d.get()).toBe(40);
    });

    /** README Dependency tracking: a compute that reads nothing on a run has no deps left. */
    test("a compute that stops reading everything is no longer run by its old deps", () => {
        const s = signal(1), on = signal(true);
        let runs = 0;
        const d = c.compute((c) => { runs++; return c.val(on) ? c.val(s) : -1; });
        c.effect((c) => { c.val(d); });
        c.set(on, false);
        const r = runs;
        c.set(s, 5);
        expect(runs).toBe(r);
        expect(d.get()).toBe(-1);
    });

    /** README Compute: computes run at creation; DEFER skips the first run. */
    test("a DEFER compute never read never runs, however its deps change", () => {
        const s = signal(1);
        let runs = 0;
        const d = c.compute((c) => { runs++; return c.val(s); }, void 0, DEFER);
        c.set(s, 2);
        c.set(s, 3);
        expect(runs).toBe(0);
        expect(d.get()).toBe(3);
        expect(runs).toBe(1);
    });

    /** README Compute: a bound compute over a DEFER compute reads it at creation, so it runs then. */
    test("a bound compute created over a DEFER compute pulls it", () => {
        const s = signal(2);
        let runs = 0;
        const d = c.compute((c) => { runs++; return c.val(s); }, void 0, DEFER);
        const b = c.compute(d, (v) => v * 10);
        expect(runs).toBe(1);
        expect(b.get()).toBe(20);
    });

    /** README Evaluation helpers: options combine with | in JS; EAGER|DEFER waits for its first read, then is eager. */
    test("EAGER | DEFER: no run at creation, eager after its first read", () => {
        const s = signal(1);
        let runs = 0;
        const d = c.compute((c) => { runs++; return c.val(s); }, void 0, EAGER | DEFER);
        expect(d.is(EAGER)).toBe(true);
        c.set(s, 2);
        expect(runs).toBe(0);
        expect(d.get()).toBe(2);
        expect(runs).toBe(1);
        c.set(s, 3);
        expect(runs).toBe(2);
    });

    /** README EAGER: an eager compute re-evaluates when notified, with or without readers. */
    test("an EAGER compute with no readers runs on every change, once per batch", () => {
        const a = signal(1), b = signal(2);
        let runs = 0;
        c.compute((c) => { runs++; return c.val(a) + c.val(b); }, void 0, EAGER);
        c.set(a, 2);
        expect(runs).toBe(2);
        batch(() => { c.set(a, 3); c.set(b, 4); });
        expect(runs).toBe(3);
    });

    /** README EAGER + glitch freedom: an effect reading an eager compute and its source sees one consistent pair. */
    test("an effect over an EAGER compute and its source sees them in step", () => {
        const s = signal(1);
        const d = c.compute((c) => c.val(s) * 2, void 0, EAGER);
        const seen = [];
        c.effect((c) => { seen.push([c.val(s), c.val(d)]); });
        c.set(s, 2);
        c.set(s, 3);
        expect(seen).toEqual([[1, 2], [2, 4], [3, 6]]);
    });

    /** README EAGER: a chain of eager computes, each runs once per write. */
    test("a chain of EAGER computes runs each link once per write", () => {
        const s = signal(0);
        const runs = [0, 0, 0];
        const a = c.compute((c) => { runs[0]++; return c.val(s) + 1; }, void 0, EAGER);
        const b = c.compute((c) => { runs[1]++; return c.val(a) + 1; }, void 0, EAGER);
        const d = c.compute((c) => { runs[2]++; return c.val(b) + c.val(a); }, void 0, EAGER);
        c.set(s, 1);
        c.set(s, 2);
        expect(runs).toEqual([3, 3, 3]);
        expect(d.get()).toBe(7);
    });

    /** README c.cleanup(): a compute's cleanups run before its next run, last registered first, and on dispose. */
    test("a compute's cleanups run in reverse before the next run and on dispose", () => {
        const s = signal(1);
        const log = [];
        let d;
        const r = root((c) => {
            d = c.compute((c) => {
                const v = c.val(s);
                c.cleanup(() => log.push("a" + v));
                c.cleanup(() => log.push("b" + v));
                return v;
            });
            c.effect((c) => { c.val(d); });
        });
        c.set(s, 2);
        expect(log).toEqual(["b1", "a1"]);
        r.dispose();
        expect(log).toEqual(["b1", "a1", "b2", "a2"]);
    });

    /** README Compute: get() pulls the current value; a compute made in a batch sees the values before it. */
    test("a compute created inside a batch runs with the values before the batch, then catches up", () => {
        const s = signal(1);
        let d;
        batch(() => {
            c.set(s, 2);
            d = c.compute((c) => c.val(s) * 10);
            expect(d.get()).toBe(10);
        });
        expect(d.get()).toBe(20);
    });

    /** README Contextual writes: a compute's c.set() is queued and lands once the pull that ran it ends. */
    test("a lazy compute's c.set() lands when get() pulls it, not before", () => {
        const s = signal(1), out = signal(0);
        const d = c.compute((c) => { c.set(out, c.val(s) * 2); return 1; });
        expect(out.get()).toBe(2);
        c.set(s, 5);
        expect(out.get()).toBe(2);
        d.get();
        expect(out.get()).toBe(10);
    });

    /** README Dependency tracking: a dep read twice is subscribed once; one write runs the node once. */
    test("a dep read through c.val, c.pending and c.rejected in one run is one link", () => {
        const s = signal(1);
        let runs = 0;
        const d = c.compute((c) => { runs++; c.pending(s); c.rejected(s); return c.val(s) + c.val(s); });
        c.effect((c) => { c.val(d); });
        c.set(s, 2);
        expect(runs).toBe(2);
        expect(d.get()).toBe(4);
    });

    /** README Compute: c.compute(dep, fn) passes (val, c, prev, args); seed and args are passed through. */
    test("bound and unbound fns get prev (the seed first) and args", () => {
        const s = signal(1);
        const got = [];
        c.compute((c, prev, args) => { got.push(["u", prev, args]); return "x"; }, "seed", 0, "A1");
        c.compute(s, (v, c, prev, args) => { got.push(["b", v, prev, args]); return "y"; }, "seed2", 0, "A2");
        expect(got).toEqual([["u", "seed", "A1"], ["b", 1, "seed2", "A2"]]);
    });

    /** README Dependency tracking: the bound form skips tracking; c.val there reads without subscribing. */
    test("c.val() inside a bound compute does not subscribe", () => {
        const s = signal(1), t = signal(10);
        let runs = 0;
        const d = c.compute(s, (v, c) => { runs++; return v + c.val(t); });
        c.effect((c) => { c.val(d); });
        c.set(t, 20);
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(d.get()).toBe(22);
    });

    /** README Signal: get() is an untracked read, inside a compute too. */
    test("get() of another compute inside a run brings it up to date without subscribing", () => {
        const s = signal(1), t = signal(1);
        const inner = c.compute((c) => c.val(t) * 100);
        let runs = 0;
        const d = c.compute((c) => { runs++; return c.val(s) + inner.get(); });
        c.effect((c) => { c.val(d); });
        c.set(t, 2);
        expect(runs).toBe(1);
        c.set(s, 2);
        expect(runs).toBe(2);
        expect(d.get()).toBe(202);
    });
});

/* ------------------------------------------------------------------ */
/* Effects and actions                                                  */
/* ------------------------------------------------------------------ */

describe("effects and actions", () => {
    /** README Effect: effects run again whenever what they read changes. */
    test("an effect that switches deps stops listening to the old one", () => {
        const f = signal(true), a = signal(1), b = signal(2);
        const seen = [];
        c.effect((c) => { seen.push(c.val(f) ? c.val(a) : c.val(b)); });
        c.set(f, false);
        c.set(a, 10);
        c.set(b, 20);
        expect(seen).toEqual([1, 2, 20]);
    });

    /** README Effect: c.cleanup() runs before the next run and on disposal. */
    test("an effect's cleanups run in reverse before its next run and when its owner is disposed", () => {
        const s = signal(1);
        const log = [];
        const r = root((c) => {
            c.effect((c) => {
                const v = c.val(s);
                c.cleanup(() => log.push("x" + v));
                c.cleanup(() => log.push("y" + v));
            });
        });
        c.set(s, 2);
        expect(log).toEqual(["y1", "x1"]);
        r.dispose();
        expect(log).toEqual(["y1", "x1", "y2", "x2"]);
    });

    /** README Action: c.on(dep, fn, args) calls fn(value, args). */
    test("effects and actions get their args, bound ones the dep's value first", () => {
        const s = signal(1);
        const got = [];
        c.effect((c, args) => { got.push(["ue", args]); }, 0, "A3");
        c.effect(s, (v, c, args) => { got.push(["be", v, args]); }, 0, "A5");
        c.on(s, (v, args) => { got.push(["ba", v, args]); }, "A6");
        expect(got).toEqual([["ue", "A3"], ["be", 1, "A5"], ["ba", 1, "A6"]]);
    });

    /** README c.refresh(): called during the run, it runs again once the run is done. */
    test("an effect that refreshes itself during its run runs once more each time", () => {
        let n = 0;
        c.effect((c) => { n++; if (n < 3) c.refresh(); });
        expect(n).toBe(3);
    });

    /** types StableOption: DEFER on an unbound effect is masked: it runs at once and does not read as DEFER. */
    test("DEFER on an unbound effect is masked and reads back as not DEFER", () => {
        let runs = 0;
        const e = c.effect(() => { runs++; }, DEFER);
        expect(runs).toBe(1);
        expect(e.is(DEFER)).toBe(false);
    });

    /** README is(): DEFER only applies at creation, so is() doesn't read it back. */
    test("a bound DEFER effect doesn't read back as DEFER, before or after it has run", () => {
        const s = signal(1);
        let runs = 0;
        const a = c.effect(s, () => { runs++; }, DEFER);
        expect(a.is(DEFER)).toBe(false);
        expect(runs).toBe(0);
        c.set(s, 2);
        expect(runs).toBe(1);
        expect(a.is(DEFER)).toBe(false);
    });

    /** README Effect: a bound effect runs on a change of its one dep; an equal write is no change. */
    test("a bound effect is not run by an equal write to its dep", () => {
        const s = signal(1);
        let runs = 0;
        c.effect(s, () => { runs++; });
        c.set(s, 1);
        expect(runs).toBe(1);
    });

    /** README Effect: a bound effect over a compute runs only when the compute's value changes. */
    test("a bound effect over a compute runs only when the compute changes", () => {
        const s = signal(1);
        const parity = c.compute((c) => c.val(s) % 2);
        const seen = [];
        c.effect(parity, (v) => { seen.push(v); });
        c.set(s, 3);
        c.set(s, 4);
        c.set(s, 6);
        expect(seen).toEqual([1, 0]);
    });

    /** README Effect: an effect disposed from its own run never runs again. */
    test("an effect that disposes itself in its run does not run again", () => {
        const s = signal(1);
        let runs = 0;
        let e;
        e = c.effect((c) => { c.val(s); runs++; if (runs === 2) e.dispose(); });
        c.set(s, 2);
        c.set(s, 3);
        expect(runs).toBe(2);
        expect(e.is(DISPOSED)).toBe(true);
    });

    /** README Root: disposing a root disposes what it owns; writes no longer run them. */
    test("after a root is disposed, writes to what its effects read run nothing", () => {
        const s = signal(1);
        let runs = 0;
        const r = root((c) => {
            c.effect((c) => { c.val(s); runs++; });
            c.on(s, () => { runs++; });
        });
        r.dispose();
        c.set(s, 2);
        expect(runs).toBe(2);
    });

    /** README Contextual writes: c.set() with updaters queue in order, each sees the last. */
    test("two c.set() updaters to one signal in one run both apply", () => {
        const s = signal(0);
        const go = signal(0);
        const seen = [];
        c.effect((c) => { seen.push(c.val(s)); });
        c.effect((c) => {
            if (c.val(go) > 0) {
                c.set(s, (v) => v + 1);
                c.set(s, (v) => v * 10);
            }
        });
        c.set(go, 1);
        expect(seen).toEqual([0, 10]);
    });

    /** README Contextual writes: an equal c.set() is no change to the other readers. */
    test("a c.set() of the current value runs nobody", () => {
        const s = signal(5);
        const go = signal(0);
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        c.effect((c) => { if (c.val(go)) c.set(s, 5); });
        c.set(go, 1);
        expect(runs).toBe(1);
    });

    /** README Effect: nested effects; a write a child's run makes reaches readers in the next pass, once. */
    test("an effect's c.set() reaches an effect that read before it, once, with the final value", () => {
        const s = signal(1), out = signal(0);
        const seen = [];
        c.effect((c) => { seen.push(["reader", c.val(out), c.val(s)]); });
        c.effect((c) => { c.set(out, c.val(s) * 2); });
        c.set(s, 2);
        expect(seen).toEqual([["reader", 0, 1], ["reader", 2, 1], ["reader", 2, 2], ["reader", 4, 2]]);
    });

    /** README Effect: effects created during a run run at once, inside it. */
    test("an effect created by the global c inside a compute's run runs at once and tracks its own deps", () => {
        const s = signal(1), t = signal(1);
        const seen = [];
        let made = false;
        let druns = 0;
        const d = c.compute((cx) => {
            druns++;
            const v = cx.val(s);
            if (!made) {
                made = true;
                c.effect((ce) => { seen.push(ce.val(s) + ce.val(t)); });
            }
            return v + cx.val(t);
        });
        c.effect((ce) => { ce.val(d); });
        c.set(s, 2);
        c.set(t, 2);
        expect(seen).toEqual([2, 3, 4]);
        expect(druns).toBe(3);
        expect(d.get()).toBe(4);
    });

    /** README Effect (nested) + Dependency tracking: a child created in the run reads the same signal as its parent. */
    test("a parent and the child it creates both read one signal: each runs once per write", () => {
        const s = signal(1);
        let parent = 0, child = 0;
        root((c) => {
            c.effect((c) => {
                parent++;
                c.val(s);
                c.effect((c) => { child++; c.val(s); });
                c.val(s);
            });
        });
        c.set(s, 2);
        c.set(s, 3);
        expect(parent).toBe(3);
        expect(child).toBe(3);
    });

    /** README Effect: effects nest; ordering goes by depth, any depth. */
    test("effects nested six deep each run once, outermost first, on a shared write", () => {
        const s = signal(0);
        const order = [];
        root((c) => {
            const make = (c, depth) => {
                c.effect((c) => {
                    c.val(s);
                    order.push(depth);
                    if (depth < 6) make(c, depth + 1);
                });
            };
            make(c, 1);
        });
        order.length = 0;
        c.set(s, 1);
        expect(order).toEqual([1, 2, 3, 4, 5, 6]);
    });

    /** README Effect: a child that only the child reads is re-run alone, at its depth. */
    test("a deep child re-runs alone when only its dep changes", () => {
        const a = signal(0), b = signal(0);
        const order = [];
        root((c) => {
            c.effect((c) => {
                c.val(a);
                order.push("p");
                c.effect((c) => {
                    order.push("m");
                    c.effect((c) => {
                        c.effect((c) => {
                            c.effect((c) => { c.val(b); order.push("leaf"); });
                        });
                    });
                });
            });
        });
        order.length = 0;
        c.set(b, 1);
        expect(order).toEqual(["leaf"]);
        c.set(a, 1);
        expect(order).toEqual(["leaf", "p", "m", "leaf"]);
    });
});

/* ------------------------------------------------------------------ */
/* batch and flush                                                      */
/* ------------------------------------------------------------------ */

describe("batch and flush", () => {
    /** src flush(): called inside a batch, it drains now and leaves the batch open. */
    test("flush() inside a batch drains what was queued, and the batch goes on", () => {
        const s = signal(0);
        const seen = [];
        c.effect((c) => { seen.push(c.val(s)); });
        batch(() => {
            c.set(s, 1);
            flush();
            seen.push("mid");
            c.set(s, 2);
            expect(seen).toEqual([0, 1, "mid"]);
        });
        expect(seen).toEqual([0, 1, "mid", 2]);
    });

    /** README Batching: batch inside a run just runs its fn; writes stay queued like the run's own. */
    test("batch() inside an effect's run queues its writes like the run's", () => {
        const s = signal(0), out = signal(0);
        const seen = [];
        c.effect((c) => { seen.push(c.val(out)); });
        c.effect((c) => {
            const v = c.val(s);
            batch(() => { c.set(out, v * 2); c.set(out, v * 3); });
        });
        c.set(s, 1);
        expect(seen).toEqual([0, 3]);
    });

    /** README Batching: one flush for many writes; a diamond of computes and an effect run once. */
    test("a batch writing every input of a diamond runs each node once", () => {
        const a = signal(1), b = signal(1);
        const runs = { x: 0, y: 0, z: 0, e: 0 };
        const x = c.compute((c) => { runs.x++; return c.val(a) + c.val(b); });
        const y = c.compute((c) => { runs.y++; return c.val(a) * c.val(b); });
        const z = c.compute((c) => { runs.z++; return c.val(x) + c.val(y); });
        c.effect((c) => { runs.e++; c.val(z); c.val(a); });
        batch(() => { c.set(a, 2); c.set(b, 3); });
        expect(runs).toEqual({ x: 2, y: 2, z: 2, e: 2 });
        expect(z.get()).toBe(11);
    });

    /** README Batching: a refresh() and a notify() in one batch with writes: each node once. */
    test("a write, a notify() and a refresh() of one effect's deps in one batch run it once", () => {
        const s = signal(1), m = signal({ n: 1 }, false);
        const d = c.compute((c) => c.val(s) + 1);
        let runs = 0;
        const e = c.effect((c) => { c.val(d); c.val(m); runs++; });
        batch(() => { c.set(s, 2); m.notify(); e.refresh(); d.refresh(); });
        expect(runs).toBe(2);
    });

    /** README Batching: a batch with no writes flushes nothing. */
    test("an empty batch runs nothing", () => {
        const s = signal(1);
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        batch(() => {});
        batch(() => { c.set(s, 1); });
        expect(runs).toBe(1);
    });
});

describe("more batch, bound and DEFER", () => {
    /** README Compute: a DEFER compute's first run gets the seed as prev, bound ones too. */
    test("a bound DEFER compute runs on its first read with the seed as prev", () => {
        const s = signal(1);
        let prev = "unset";
        let runs = 0;
        const d = c.compute(s, (v, c, p) => { runs++; prev = p; return v * 2; }, "S", DEFER);
        c.set(s, 2);
        expect(runs).toBe(0);
        expect(d.get()).toBe(4);
        expect(prev).toBe("S");
    });

    /** README Batching + Effect: an effect made in a batch runs at once with the old value, then once with the batch's. */
    test("bound effects made in a batch: a plain one runs twice, a DEFER one once, after the batch", () => {
        const s = signal(1);
        const seen = [];
        batch(() => {
            c.set(s, 2);
            c.effect(s, (v) => { seen.push(v); });
            c.effect(s, (v) => { seen.push("defer " + v); }, DEFER);
        });
        expect(seen).toEqual([1, 2, "defer 2"]);
    });

    /** README Root + Batching: a root made inside a batch sees the old value, then the batch's write. */
    test("a root made inside a batch runs its effects with the old value, then the new one", () => {
        const s = signal(1);
        const seen = [];
        batch(() => {
            c.set(s, 2);
            root((c) => { c.effect(s, (v) => { seen.push(v); }); });
        });
        expect(seen).toEqual([1, 2]);
    });

    /** README EAGER: a disposed eager compute no longer runs. */
    test("a disposed EAGER compute does not run on later writes", () => {
        const s = signal(1);
        let runs = 0;
        const d = c.compute((c) => { runs++; return c.val(s); }, void 0, EAGER);
        d.dispose();
        c.set(s, 2);
        expect(runs).toBe(1);
    });

    /** README Signal: a mutable signal written twice in a batch notifies its readers once. */
    test("two void updates of a mutable signal in a batch run readers once", () => {
        const s = signal({ n: 0 }, false);
        let runs = 0;
        c.effect((c) => { c.val(s); runs++; });
        batch(() => {
            c.set(s, (o) => { o.n++; });
            c.set(s, (o) => { o.n++; });
        });
        expect(runs).toBe(2);
        expect(s.get().n).toBe(2);
    });

    /** README Batching: a compute read in a batch after a write runs with the old values, and again after. */
    test("a compute pulled inside a batch is pulled again after it, readers see only the final value", () => {
        const s = signal(1);
        let runs = 0;
        const d = c.compute((c) => { runs++; return c.val(s) * 2; });
        const seen = [];
        c.effect((c) => { seen.push(c.val(d)); });
        batch(() => {
            c.set(s, 5);
            expect(d.get()).toBe(2);
        });
        expect(seen).toEqual([2, 10]);
        expect(runs).toBe(2);
    });

    /** README c.refresh(): refresh() of a bound compute re-runs it with its dep's current value. */
    test("refresh() of a bound compute runs its fn once, readers only see a change", () => {
        const s = signal(1);
        let runs = 0, ext = 0;
        const d = c.compute(s, (v) => { runs++; return v + ext; });
        const seen = [];
        c.effect(d, (v) => { seen.push(v); });
        d.refresh();
        expect(runs).toBe(2);
        ext = 10;
        d.refresh();
        expect(seen).toEqual([1, 11]);
    });

    /** README Effect: an effect that reads nothing runs once, and only refresh() runs it again. */
    test("an effect that reads nothing runs once, then only on refresh()", () => {
        const s = signal(1);
        let runs = 0;
        const e = c.effect(() => { runs++; s.get(); });
        c.set(s, 2);
        expect(runs).toBe(1);
        e.refresh();
        expect(runs).toBe(2);
    });

    /** README STABLE: a STABLE effect reads the latest values in later runs, untracked. */
    test("a STABLE effect's later runs read current values of deps it does not track", () => {
        const a = signal(1), b = signal(10), first = signal(true);
        const seen = [];
        c.effect((c) => { seen.push(c.val(a) + (c.val(first) ? 0 : c.val(b))); }, STABLE);
        c.set(first, false);
        c.set(b, 20);
        c.set(a, 2);
        expect(seen).toEqual([1, 11, 22]);
    });
});

/* ------------------------------------------------------------------ */
/* STABLE, TRACKING and is()                                            */
/* ------------------------------------------------------------------ */

describe("STABLE, TRACKING and is()", () => {
    /** README STABLE: later runs read without subscribing; the first run's deps stay. */
    test("a STABLE compute keeps the deps of its first run, even ones it stops reading", () => {
        const a = signal(1), b = signal(10), f = signal(true);
        let runs = 0;
        const d = c.compute((c) => { runs++; return c.val(f) ? c.val(a) + c.val(b) : c.val(a); }, void 0, STABLE);
        c.effect((c) => { c.val(d); });
        c.set(f, false);
        c.set(b, 20);
        expect(runs).toBe(3);
        expect(d.get()).toBe(1);
    });

    /** README STABLE: a stable node whose first run read nothing never re-runs on its own. */
    test("a STABLE compute whose first run reads nothing only runs again on refresh()", () => {
        const s = signal(1);
        let on = false;
        let runs = 0;
        const d = c.compute((c) => { runs++; return on ? c.val(s) : 0; }, void 0, STABLE);
        expect(runs).toBe(1);
        on = true;
        c.set(s, 2);
        expect(d.get()).toBe(0);
        expect(runs).toBe(1);
        d.refresh();
        expect(d.get()).toBe(2);
        c.set(s, 3);
        expect(d.get()).toBe(2);
    });

    /** README is(): c.is() inside the callback answers for the node. */
    test("c.is(TRACKING) inside bound, stable and dynamic computes", () => {
        const s = signal(1);
        const got = [];
        c.compute((c) => { got.push(c.is(TRACKING)); return c.val(s); });
        c.compute((c) => { got.push(c.is(TRACKING)); return c.val(s); }, void 0, STABLE);
        c.compute(s, (v, c) => { got.push(c.is(TRACKING)); return v; });
        c.effect(s, (v, c) => { got.push(c.is(TRACKING)); });
        expect(got).toEqual([true, false, false, false]);
    });

    /** README is(): states read on every node; LOADING is false for sync nodes. */
    test("sync nodes never read as LOADING; c.pending() with no arg is false", () => {
        const s = signal(1);
        const d = c.compute((c) => c.val(s));
        let p;
        const e = c.effect((c) => { c.val(d); p = c.pending(); });
        expect([s.is(LOADING), d.is(LOADING), e.is(LOADING), p]).toEqual([false, false, false, false]);
    });

    /** README c.pending(): it subscribes to the sender. */
    test("c.pending(signal) subscribes: the effect runs when it changes", () => {
        const s = signal(1);
        let runs = 0;
        c.effect((c) => { c.pending(s); runs++; });
        c.set(s, 2);
        expect(runs).toBe(2);
    });

    /** README c.rejected(): it subscribes, and returns null for a node that has not failed. */
    test("c.rejected(signal) subscribes and returns null", () => {
        const s = signal(1);
        const seen = [];
        c.effect((c) => { seen.push(c.rejected(s)); });
        c.set(s, 2);
        expect(seen).toEqual([null, null]);
    });

    /** README is(): ERROR follows a compute in and out of the error state. */
    test("is(ERROR) follows a compute that fails and recovers", () => {
        const s = signal(1);
        const d = c.compute((c) => { if (c.val(s) < 0) throw new Error("neg"); return c.val(s); });
        c.effect((c) => { c.rejected(d); });
        expect(d.is(ERROR)).toBe(false);
        c.set(s, -1);
        expect(d.is(ERROR)).toBe(true);
        c.set(s, 2);
        expect(d.is(ERROR)).toBe(false);
        expect(d.get()).toBe(2);
    });

    /** README is(): DISPOSED after dispose; types: a disposed node is not TRACKING. */
    test("a disposed compute reads DISPOSED, and not ERROR or TRACKING", () => {
        const s = signal(1);
        const d = c.compute((c) => { throw c.val(s); });
        expect(d.is(ERROR)).toBe(true);
        d.dispose();
        expect(d.is(DISPOSED)).toBe(true);
        expect(d.is(ERROR)).toBe(false);
        expect(d.is(TRACKING)).toBe(false);
    });

    /** README is(): any flag that is not an option or a state reads as false; PANIC/REFUSE are types, not flags. */
    test("is() of a Defect type, or of 0, reads false", () => {
        const d = c.compute(() => 1, void 0, EAGER | DEFER);
        d.get();
        expect(d.is(0)).toBe(false);
        expect(d.is(REFUSE)).toBe(false);
        expect(d.is(PANIC)).toBe(false);
    });
});

/* ------------------------------------------------------------------ */
/* Reading disposed nodes                                               */
/* ------------------------------------------------------------------ */

describe("reading disposed nodes", () => {
    /** 1.0-api "Read semantics": a disposed sender throws ILLEGAL_READ; README Compute. */
    test("get() of a disposed compute throws", () => {
        const d = c.compute(() => 1);
        d.dispose();
        expect(thrown(() => d.get())).not.toBe(null);
    });

    /** 1.0-api: reading a disposed sender throws; in an effect it is a PANIC for its owner. */
    test("c.val() of a disposed compute in an effect goes to the owner's recover as a PANIC", () => {
        let d;
        const r1 = root((c) => { d = c.compute(() => 1); });
        const s = signal(0);
        let caught = null;
        root((c) => {
            c.recover((e) => { caught = e; });
            c.effect((c) => { if (c.val(s)) c.val(d); });
        });
        r1.dispose();
        c.set(s, 1);
        expect(caught && caught.type).toBe(PANIC);
    });

    /** README c.rejected(): it reads like c.val() without throwing for an error; a disposed node is not an error but an illegal read. */
    test("c.rejected() of a disposed compute throws", () => {
        const d = c.compute(() => 1);
        d.dispose();
        let err = null;
        c.effect((c) => { err = thrown(() => c.rejected(d)); });
        expect(err).not.toBe(null);
    });

    /** README Compute: a compute that reads a disposed compute fails with a Defect instead of throwing to the caller. */
    test("a compute reading a disposed compute stores a Defect and reads as ERROR", () => {
        const d = c.compute(() => 1);
        d.dispose();
        const x = c.compute((c) => c.val(d) + 1);
        expect(x.is(ERROR)).toBe(true);
        expect(isDefect(x.get())).toBe(true);
    });

    /** README c.refresh() + notify: on a disposed node they throw (src ILLEGAL_READ). */
    test("notify() of a disposed compute throws", () => {
        const d = c.compute(() => 1);
        d.dispose();
        expect(thrown(() => d.notify())).not.toBe(null);
    });

    /** README Dependency tracking: a bound compute over a dep disposed before it was made fails with ILLEGAL_READ. */
    test("a bound compute made over a disposed compute is in the error state", () => {
        const d = c.compute(() => 1);
        d.dispose();
        let runs = 0;
        const b = c.compute(d, (v) => { runs++; return v; });
        expect(runs).toBe(0);
        expect(b.is(ERROR)).toBe(true);
    });

    /** README c.cleanup(): a disposed compute runs its cleanups once, a second dispose does nothing. */
    test("disposing a compute twice runs its cleanups once", () => {
        let n = 0;
        const d = c.compute((c) => { c.cleanup(() => n++); return 1; });
        d.dispose();
        d.dispose();
        expect(n).toBe(1);
    });

    /** 1.0-api section 2: reads through a context outside its activation throw. */
    test("c.val() through a compute's context kept past its run throws", () => {
        const s = signal(1);
        let kept;
        const d = c.compute((c) => { kept = c; return c.val(s); });
        d.get();
        expect(thrown(() => kept.val(s))).not.toBe(null);
    });

    /** 1.0-api section 2: a cleanup is outside the run; reads there throw. */
    test("c.val() from a compute's cleanup throws, and does not corrupt its deps", () => {
        const s = signal(1), t = signal(1);
        let err = "none";
        const d = c.compute((c) => {
            c.cleanup(() => { err = thrown(() => c.val(t)); });
            return c.val(s);
        });
        const seen = [];
        c.effect((c) => { seen.push(c.val(d)); });
        c.set(s, 2);
        expect(err).not.toBe(null);
        c.set(t, 2);
        c.set(s, 3);
        expect(seen).toEqual([1, 2, 3]);
    });
});

/* ------------------------------------------------------------------ */
/* Cycles                                                               */
/* ------------------------------------------------------------------ */

describe("cycles", () => {
    /**
     * FIXED 2026-11-22, was BUG: a cycle closed by a dynamic read while the running compute is PENDING (it was reached through a compute dep, not a
     * signal) is never detected: the reader gets the cycle's old value and the graph is left inconsistent (Y = X + 1 reads 1
     * while X is 2), with no error. Root cause: src/internal.js:5083 checkSingle takes the FLAG_PENDING branch before its FLAG_RUNNING check at 5088
     * (the same order in needsUpdate 5027/5034 and 5050/5057, checkRun's fast descent 5117/5127 and its scans 5152/5160 and
     * 5193/5203), and ComputeProto._update (3135-3149) does not clear FLAG_PENDING when the run starts, so a running node that is
     * still PENDING is walked as an ordinary pending dep (its flags cleared mid-run) instead of throwing "Cycle detected".
     * Docs: README "Error recovery in depth" lists "Cycle detected" as an engine error; temp5 "a cycle between two computes,
     * closed by a write, is reported" passes for the same cycle reached through a signal.
     */
    test("a cycle closed while the running compute is pending is reported, not read stale", () => {
        const flip = signal(false);
        const F = c.compute((c) => c.val(flip));
        let Y;
        const X = c.compute((c) => (c.val(F) ? c.val(Y) + 1 : 0));
        Y = c.compute((c) => c.val(X) + 1);
        c.effect((c) => { try { c.val(X); c.val(Y); } catch (e) { /* the cycle */ } });
        c.set(flip, true);
        const x = X.get(), y = Y.get();
        expect(isDefect(x) || isDefect(y)).toBe(true);
    });

    /** Same cycle, reached through a signal (FLAG_STALE path): detected. Control for the test above. */
    test("the same cycle closed while the running compute is stale is reported", () => {
        const flip = signal(false);
        let Y;
        const X = c.compute((c) => (c.val(flip) ? c.val(Y) + 1 : 0));
        Y = c.compute((c) => c.val(X) + 1);
        c.effect((c) => { try { c.val(X); c.val(Y); } catch (e) { /* the cycle */ } });
        c.set(flip, true);
        expect(X.is(ERROR)).toBe(true);
        const e = X.get();
        expect(e.type).toBe(PANIC);
        expect(e.error.message).toBe("Cycle detected");
    });

    /**
     * FIXED 2026-11-22, was BUG: when checkRun meets a running node (a cycle) deep in a nested walk, it throws "Cycle detected" without popping what it
     * pushed on CSTACK; the outer walk's ascend then pops those leftovers as its own parents and clears the flags of a pending
     * node whose dep changed. Y (= P + s2, where P now holds the cycle's error) is left clean with its old value 1 and never
     * re-runs. Root cause: src/internal.js:5161 and 5204 (also 5121/5155/5197 via checkCycle only restores on its own throw at
     * 5296) throw out of checkRun with CTOP above its `base`; nothing restores CTOP = base, so the enclosing checkRun's ascend
     * (5225-5260) walks the leaked frames. Docs: README "Eager creation, lazy pull": a compute re-evaluates when read after a
     * dependency changed; P changed (to its error), so reading Y must re-run it.
     */
    test("after a cycle is detected in a nested walk, a compute over the failed node is not left stale", () => {
        const flip = signal(false), s2 = signal(0), s3 = signal(0);
        let Y;
        const X = c.compute((c) => (c.val(flip) ? c.val(Y) : 0));
        const P = c.compute((c) => c.val(X) + 1);
        Y = c.compute((c) => c.val(P) + c.val(s2));
        const Q = c.compute((c) => { c.rejected(X); return 7; });
        const Z = c.compute((c) => c.val(Q) + c.val(s3));
        c.effect((c) => { c.val(Z); });
        expect(Y.get()).toBe(1);
        c.set(flip, true);
        expect(X.is(ERROR)).toBe(true);
        expect(isDefect(P.get())).toBe(true);
        expect(isDefect(Y.get())).toBe(true);
    });

    /** 1.0-api section 7 (cycle recovery): a node failed by a cycle recovers once the cycle is broken. */
    test("a compute failed by a cycle recovers when the cycle is broken", () => {
        const flip = signal(false), s = signal(1);
        let b;
        const a = c.compute((c) => (c.val(flip) ? c.val(b) + 1 : c.val(s)));
        b = c.compute((c) => c.val(a) + 1);
        const seen = [];
        c.effect((c) => { try { seen.push([c.val(a), c.val(b)]); } catch (e) { seen.push("cycle"); } });
        c.set(flip, true);
        expect(a.is(ERROR)).toBe(true);
        c.set(flip, false);
        c.set(s, 5);
        expect(seen).toEqual([[1, 2], "cycle", [1, 2], [5, 6]]);
        expect(a.is(ERROR)).toBe(false);
    });

    /** README Error recovery: a cycle between EAGER computes is an error, not a hang. */
    test("a cycle between two EAGER computes fails them with Cycle detected", () => {
        const on = signal(false);
        let b;
        const a = c.compute((c) => (c.val(on) ? c.val(b) + 1 : 0), void 0, EAGER);
        b = c.compute((c) => c.val(a) + 1, void 0, EAGER);
        c.set(on, true);
        expect(a.is(ERROR) || b.is(ERROR)).toBe(true);
    });

    /** 1.0-api section 1: a plain s.set() in a node is unguarded and can re-run its writer; it converges when the writer stops. */
    test("an effect that bumps what it reads with a plain set() re-runs until it stops writing", () => {
        const s = signal(0);
        let runs = 0;
        c.effect((c) => { runs++; const v = c.val(s); if (v < 5) c.set(s, v + 1); });
        expect(s.get()).toBe(5);
        expect(runs).toBe(6);
    });

    /**
     * FIXED 2026-11-22, was BUG: c.rejected() (and c.pending(), which reads through it) of a compute that is running, from an effect its run created,
     * neither throws "Cycle detected" as c.val() does, nor sees the run's result: it subscribes, returns the old state (null,
     * the seed), and is never told that the compute then got its value 10, so the effect keeps a stale observation. Root cause:
     * src/internal.js:2601 rejected() checks DISPOSED and self, but not FLAG_RUNNING as val() does at 818; the subscription is
     * made mid-run, after the notification that started the run, so the run's change never reaches it. Docs: README
     * "c.rejected(sender) subscribes to a sender"; README Effect: "It runs again whenever what it reads changes".
     */
    test("c.rejected() of a compute that is running throws like c.val(), or sees its result", () => {
        let X;
        let made = false;
        const log = [];
        X = c.compute((cx) => {
            if (!made) {
                made = true;
                c.effect((ce) => {
                    try {
                        ce.rejected(X);
                        log.push(X.get());
                    } catch (e) {
                        log.push("threw");
                    }
                });
            }
            return 10;
        }, void 0, DEFER);
        X.get();
        const last = log[log.length - 1];
        expect(last === "threw" || last === 10).toBe(true);
    });

    /** README Error recovery: reading yourself is an engine error stored as the node's Defect. */
    test("a compute reading itself through c.rejected() fails with ILLEGAL_READ, not a hang", () => {
        let d;
        d = c.compute((c) => { if (d !== void 0) c.rejected(d); return 1; }, void 0, DEFER);
        d.get();
        d.refresh();
        expect(d.is(ERROR)).toBe(true);
    });
});

/* ------------------------------------------------------------------ */
/* Fuzz: graphs with gated back edges (cycles that open and close).     */
/* ------------------------------------------------------------------ */

/**
 * Cycles are unsupported, but must never leave the graph silently
 * inconsistent: after a pull, every compute either holds its fn's value
 * over its deps' current values, or a Defect (its own throw, or "Cycle
 * detected" for a node a cycle reached).
 */
function cycleFuzz(seed, steps) {
    const rnd = mulberry32(seed);
    const ri = (n) => Math.floor(rnd() * n);
    const NS = 2 + ri(3);
    const NC = 3 + ri(8);
    const N = NS + NC;
    const gate = NS; // the gate signal is the last signal
    const specs = [];
    for (let j = 0; j < NC; j++) {
        const index = NS + 1 + j;
        const bound = rnd() < 0.2;
        specs.push({
            bound,
            cond: ri(index),
            a: [ri(index), ri(index)],
            b: [ri(index)],
            /** A back edge, read only while the gate is open: any compute, itself excluded. */
            back: NS + 1 + ri(NC),
            open: 1 + ri(3),
            eager: rnd() < 0.2,
            mod: 3 + ri(5)
        });
    }
    const A = [];
    const evalC = (j, read) => {
        const sp = specs[j];
        if (sp.bound) return ((read(sp.cond) * 3 + 1) % sp.mod + sp.mod) % sp.mod;
        let acc = read(sp.cond);
        if (read(gate) === sp.open && sp.back !== NS + 1 + j) acc += read(sp.back) * 7;
        for (const d of acc & 1 ? sp.a : sp.b) acc += read(d) * 2;
        return ((acc % sp.mod) + sp.mod) % sp.mod;
    };
    let failure = null;
    const fail = (m) => {
        if (failure === null) failure = new Error(`cycle seed ${seed}: ${m}`);
        throw failure;
    };
    /** A dep in the error state reads -1; an engine error, such as a
     *  cycle met in this read, is not caught: it fails the node. */
    const safeRead = (c, i) => {
        try {
            return c.val(A[i]);
        } catch (e) {
            if (!isDefect(e)) throw e;
            return -1;
        }
    };
    const r = root((rc) => {
        for (let i = 0; i <= NS; i++) A[i] = signal(i === gate ? 0 : ri(4));
        for (let j = 0; j < NC; j++) {
            const sp = specs[j];
            const k = NS + 1 + j;
            if (sp.bound) {
                /** Bound to a lower node: no edge back. */
                A[k] = rc.compute(A[sp.cond], (v) => evalC(j, () => (isDefect(v) ? -1 : v)), void 0, sp.eager ? EAGER : 0);
            } else {
                A[k] = rc.compute((c) => evalC(j, (i) => {
                    /** A back edge to a node not made yet reads -1. */
                    if (A[i] === void 0) return -1;
                    return safeRead(c, i);
                }), void 0, sp.eager ? EAGER : 0);
            }
        }
        for (let e = 0, n = 1 + ri(3); e < n; e++) {
            const picks = [NS + 1 + ri(NC), NS + 1 + ri(NC)];
            rc.effect((c) => { for (const p of picks) { try { safeRead(c, p); } catch (e) { /* a cycle */ } } });
        }
    });
    /** A pull that meets a cycle of pending nodes throws "Cycle detected" (bug 05): no value to check against. */
    const NOVALUE = {};
    const pullValue = (i) => {
        try {
            return A[i].get();
        } catch (e) {
            if (e instanceof Error && e.message === "Cycle detected") return NOVALUE;
            throw e;
        }
    };
    const current = (i) => {
        const v = pullValue(i);
        if (v === NOVALUE) throw NOVALUE;
        return isDefect(v) ? -1 : v;
    };
    for (let step = 0; step < steps; step++) {
        const writes = [];
        const n = rnd() < 0.4 ? 1 + ri(3) : 1;
        for (let w = 0; w < n; w++) {
            const i = rnd() < 0.3 ? gate : ri(NS);
            if (!writes.some((x) => x[0] === i)) writes.push([i, i === gate ? ri(4) : ri(4)]);
        }
        try {
            if (writes.length > 1) batch(() => { for (const [i, v] of writes) c.set(A[i], v); });
            else c.set(A[writes[0][0]], writes[0][1]);
        } catch (e) {
            /** A cycle met by an eager compute's pre-run check reaches the writer. */
            if (!(isDefect(e) && e.error instanceof Error && e.error.message === "Cycle detected")) {
                fail(`step ${step} threw ${e && (e.message || (e.error && e.error.message))}`);
            }
        }
        for (let k = NS + 1; k < N; k++) {
            pullValue(k);
        }
        for (let j = 0; j < NC; j++) {
            const k = NS + 1 + j;
            const v = pullValue(k);
            if (v === NOVALUE || isDefect(v)) continue;
            let want;
            try {
                want = evalC(j, (i) => (A[i] === void 0 ? -1 : current(i)));
            } catch (e) {
                if (e === NOVALUE) continue;
                throw e;
            }
            if (want !== v) {
                fail(`step ${step} (${JSON.stringify(writes)}): compute ${k} holds ${v}, but its fn over its deps' values gives ${want}`);
            }
        }
    }
    r.dispose();
}

describe("fuzz: gated cycles", () => {
    /**
     * FIXED 2026-11-22, was BUG (no new root cause: the two cycle bugs above): random graphs whose back edges open and close leave a compute
     * silently holding a value its deps no longer give, with no Defect. With FLAG_RUNNING tested before FLAG_PENDING alone
     * (scratch copy of src), 3000 seeds leave one failure (seed 2067, the CSTACK leak); with both fixes, 10000 seeds pass.
     * A side effect of the first bug: the cycle gets linked, and a later get() throws a raw Error("Cycle detected") from
     * checkCycle instead of returning the node's Defect.
     */
    test("300 graphs with back edges: every compute is consistent or a Defect", () => {
        let failures = [];
        for (let seed = 1; seed <= 300; seed++) {
            try {
                cycleFuzz(seed, 40);
            } catch (e) {
                failures.push(e.message);
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });
});
