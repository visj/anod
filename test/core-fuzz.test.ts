import { describe, test, expect, msg } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Compute, ComputeContext, ComputeReader, Defect, Effect, EffectContext, EffectReader, RootContext, Signal, Subscribe } from "#anod";
import type { Reader, Sender } from "#anod-internal";

/**
 * Seeded random graphs, checked against a model of what anod promises:
 * values, run counts (a node runs only when a dep it tracks changed, at
 * most once per flush) and glitch freedom (no run reads a mix of old
 * and new). A failure names its seed, so it can be replayed alone.
 */

/** Whether x looks like a Defect: a value anod hands out for an error. */
function isDefect(x: unknown): x is Defect {
    return x !== null && typeof x === "object" && "error" in x && "type" in x && "inner" in x;
}

function mulberry32(a: number) {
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

/** What an "obj" compute holds: its number, boxed. */
type Box = { v: number };
/** A compute's value: a number, or a box. */
type Val = number | Box;
/** A value in the reference: a node's value, ERR or DISP. */
type RefVal = Val | typeof ERR | typeof DISP;
type Kind = "stable" | "bound" | "dynamic";
type Eq = "obj" | "always" | "none";
/** What a node's fn reads, and how. */
interface Spec {
    kind: Kind;
    cond: number;
    a: number[];
    b: number[];
    twice: boolean;
    throwAt: number;
    untracked: number[];
    mod: number;
}
interface SignalNode { type: "signal"; touched: boolean; kind?: undefined; eager?: undefined; sp?: undefined; canErr?: undefined }
interface ComputeNode { type: "compute"; kind: Kind; eager: boolean; defer: boolean; eq: Eq; sp: Spec; canErr: boolean; touched?: undefined }
interface EffectNode { kind: Kind; action: boolean; defer: boolean; sp: Spec }
interface Opts { wide?: boolean; chain?: boolean; dispose?: boolean }
type Read = (i: number) => number;
/** A run's reads: [node, version] pairs. */
type Reads = [number, number][];
type Op = ["set", number, number, "upd" | "touch" | "plain"] | ["notify" | "dispose" | "refresh", number];

/** The number a node's value stands for: an "obj" compute wraps it. */
function num(v: unknown): number {
    return (v !== null && typeof v === "object" ? (v as Box).v : v) as number;
}

/**
 * A node's fn, shared by the reference and anod. read(i) is a tracked
 * read, readU(i) an untracked one; both give a number, -1 for a node
 * in the error state.
 */
function evalSpec(sp: Spec, read: Read, readU: Read): number {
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

function buildGraph(seed: number, opts: Opts) {
    const rnd = mulberry32(seed);
    const ri = (n: number) => Math.floor(rnd() * n);
    const wide = opts.wide === true;
    const chain = opts.chain === true;
    const NS = 2 + ri(5);
    const NC = chain ? 20 + ri(40) : wide ? 10 + ri(25) : 2 + ri(12);
    const NE = 1 + ri(5);
    const nodes: (SignalNode | ComputeNode)[] = [];
    for (let i = 0; i < NS; i++) {
        nodes.push({ type: "signal", touched: rnd() < 0.2 });
    }
    for (let j = 0; j < NC; j++) {
        const index = NS + j;
        const r = rnd();
        const kind: Kind = r < 0.15 ? "stable" : r < 0.35 ? "bound" : "dynamic";
        const eager = rnd() < 0.2;
        const defer = !eager && rnd() < 0.15;
        const er = rnd();
        const eq: Eq = er < 0.15 ? "obj" : er < 0.25 ? "always" : "none";
        const sp: Spec = {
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
        const canErr: boolean = sp.throwAt >= 0 || (kind === "bound" && nodes[sp.cond].canErr === true);
        nodes.push({ type: "compute", kind, eager, defer, eq, sp, canErr });
    }
    const effects: EffectNode[] = [];
    const total = NS + NC;
    for (let k = 0; k < NE; k++) {
        const r = rnd();
        const kind: Kind = r < 0.15 ? "stable" : r < 0.35 ? "bound" : "dynamic";
        /** A bound effect over an errored dep fails: keep it on safe deps. */
        let cond = ri(total);
        if (kind === "bound") {
            while (nodes[cond].canErr === true) cond = ri(total);
        }
        const sp: Spec = {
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
        /** A subscription (c.subscribe) is bound and takes no options. */
        effects.push({ kind, action: action && kind === "bound" && !defer, defer, sp });
    }
    return { rnd, ri, NS, NC, NE, nodes, effects };
}

/** The reference: evaluates every node eagerly, in index order. */
function makeReference(g: ReturnType<typeof buildGraph>, initial: number[]) {
    const N = g.nodes.length;
    const val: RefVal[] = [];
    const ver: number[] = [];
    const tracked: Reads[] = [];
    const forced = new Set<number>();
    for (let i = 0; i < g.NS; i++) {
        val[i] = initial[i];
        ver[i] = 0;
    }
    function evaluate(sp: Spec, prev: RefVal | undefined, eq: Eq): { value: RefVal; reads: Reads; changed: boolean } {
        const reads: Reads = [];
        /** A read of a disposed node throws before it links. */
        const read = (i: number) => {
            if (val[i] === DISP) return -1;
            if (!reads.some((r) => r[0] === i)) reads.push([i, ver[i]]);
            return val[i] === ERR ? -1 : num(val[i]);
        };
        const readU = (i: number) => (val[i] === ERR || val[i] === DISP ? -1 : num(val[i]));
        let out: number;
        try {
            out = evalSpec(sp, read, readU);
        } catch (e) {
            if (e !== BOOM) throw e;
            return { value: ERR, reads, changed: true };
        }
        if (sp.kind === "bound" && val[sp.cond] === ERR) {
            return { value: ERR, reads, changed: true };
        }
        let value: RefVal = out;
        let changed;
        if (eq === "obj") {
            value = { v: out };
            changed = !(prev !== null && typeof prev === "object" && "v" in prev && prev.v === out);
        } else if (eq === "always") {
            changed = true;
        } else {
            changed = prev === ERR || prev !== out;
        }
        if (prev === ERR) changed = true;
        return { value, reads, changed };
    }
    /** A bound node over an errored dep fails before its fn runs. */
    function run(k: number, sp: Spec, eq: Eq, first: boolean) {
        let res: { value: RefVal; reads: Reads; changed: boolean };
        if (sp.kind === "bound" && (val[sp.cond] === ERR || val[sp.cond] === DISP)) {
            res = { value: ERR, reads: [[sp.cond, ver[sp.cond]]], changed: true };
        } else {
            res = evaluate(sp, first ? void 0 : val[k], eq);
        }
        if (first || sp.kind === "dynamic") {
            tracked[k] = res.reads;
        } else {
            tracked[k] = tracked[k].map(([i]): [number, number] => [i, ver[i]]);
        }
        return res;
    }
    const disposed = new Set<number>();
    function due(k: number) {
        if (disposed.has(k)) return false;
        return forced.has(k) || tracked[k].some(([i, v]) => ver[i] !== v);
    }
    const seen: RefVal[] = [];
    const ranEffects = new Set<number>();
    for (let k = g.NS; k < N; k++) {
        const n = g.nodes[k] as ComputeNode;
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
        const ranComputes = new Set<number>();
        for (let k = g.NS; k < N; k++) {
            if (due(k)) {
                forced.delete(k);
                const n = g.nodes[k] as ComputeNode;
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
    function dispose(k: number) {
        disposed.add(k);
        forced.delete(k);
        if (k < N) val[k] = DISP;
    }
    return { val, ver, tracked, forced, seen, ranEffects, propagate, dispose, disposed };
}

function fuzzOne(seed: number, steps: number, opts: Opts = {}) {
    const g = buildGraph(seed, opts);
    const { rnd, ri, NS, nodes, effects } = g;
    const N = nodes.length;
    const initial: number[] = [];
    for (let i = 0; i < NS; i++) initial[i] = ri(5);
    const ref = makeReference(g, initial);
    let failure: Error | null = null;
    const fail = (msg: string): never => {
        if (failure === null) failure = new Error(`seed ${seed}: ${msg}`);
        throw failure;
    };
    const A: Sender<Val>[] = [];
    const H: (Effect | Subscribe)[] = [];
    const runs: number[] = [];
    const snaps: Reads[] = [];
    const pendingForce = new Set<number>();
    const seen: Val[] = [];
    let step = -1;
    const stepRuns: number[] = [];

    /** Checks a run against the reference, and returns its read fns. */
    function begin(k: number, label: string, mode: Kind) {
        if (stepRuns[k] === step && step >= 0) fail(`${label} ran twice in step ${step}`);
        stepRuns[k] = step;
        runs[k] = (runs[k] || 0) + 1;
        const prev = snaps[k];
        const wasForced = pendingForce.delete(k);
        if (prev !== void 0 && !wasForced && !prev.some(([i, v]) => ref.ver[i] !== v)) {
            fail(`${label} re-ran in step ${step} with no tracked dep changed`);
        }
        const reads: Reads = [];
        const check = (i: number, got: unknown, err: boolean) => {
            const want = ref.val[i] === DISP ? ERR : ref.val[i];
            if (err ? want !== ERR : want === ERR || num(got) !== num(want)) {
                fail(`${label} read node ${i} = ${err ? "ERR" : num(got)}, expected ${want === ERR ? "ERR" : num(want)} in step ${step} (glitch)`);
            }
        };
        return {
            read: (i: number, c: Reader) => {
                let v;
                try {
                    v = c.get(A[i]);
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
            readU: (i: number) => {
                let v;
                try {
                    v = c.peek(A[i]);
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
            bound: (i: number, v: Val) => {
                check(i, v, false);
                reads.push([i, ref.ver[i]]);
                return num(v);
            },
            done: () => {
                if (prev === void 0 || mode === "dynamic") snaps[k] = reads;
                else snaps[k] = prev.map(([i]): [number, number] => [i, ref.ver[i]]);
            }
        };
    }

    /** A subscribe's fn gets no context: c is undefined there. */
    type Ctx = ComputeContext | EffectContext | undefined;

    /** The fn of a bound node, over its dep's value v. */
    function boundBody(k: number, sp: Spec, label: string, eq: Eq) {
        return (v: Val, c: Ctx, prev?: Val): Val => {
            const w = begin(k, label, "bound");
            try {
                const out = evalSpec(sp, () => w.bound(sp.cond, v), w.readU);
                return finish(out, c, prev, eq);
            } finally {
                w.done();
            }
        };
    }

    /** The fn of a node that reads its deps itself. */
    function trackedBody(k: number, sp: Spec, label: string, eq: Eq) {
        return (c: ComputeReader | EffectReader, prev: Val | undefined): Val => {
            const w = begin(k, label, sp.kind);
            try {
                const out = evalSpec(sp, (i) => w.read(i, c), w.readU);
                return finish(out, c, prev, eq);
            } finally {
                w.done();
            }
        };
    }

    /** Only a compute has an eq other than "none", so only it calls c.equal(). */
    function finish(out: number, c: Ctx, prev: Val | undefined, eq: Eq): Val {
        if (eq === "obj") {
            (c as ComputeContext).equal(prev !== null && typeof prev === "object" && !isDefect(prev) && prev.v === out);
            return { v: out };
        }
        if (eq === "always") {
            (c as ComputeContext).equal(false);
        }
        return out;
    }

    const r = c.root((rc) => {
        for (let i = 0; i < NS; i++) {
            A[i] = rc.signal(initial[i]);
        }
        for (let k = NS; k < N; k++) {
            /** Past the signals, every node is a compute. */
            const n = nodes[k] as ComputeNode;
            const label = `compute ${k} (${n.kind}${n.eager ? " eager" : ""}${n.defer ? " defer" : ""} ${n.eq})`;
            const opts = (n.kind === "stable" ? Mode.Stable : 0) | (n.eager ? Mode.Eager : 0) | (n.defer ? Mode.Lazy : 0);
            if (n.kind === "bound") {
                const fn = boundBody(k, n.sp, label, n.eq);
                const wrapped = (v: Val, c: ComputeContext, prev: Val | undefined) => { try { return fn(v, c, prev); } catch (e) { if (e === BOOM) throw e; throw e; } };
                A[k] = rc.compute(A[n.sp.cond], wrapped, void 0, opts);
            } else {
                A[k] = rc.compute(trackedBody(k, n.sp, label, n.eq), void 0, opts);
            }
        }
        for (let e = 0; e < effects.length; e++) {
            const ef = effects[e];
            const k = N + e;
            const label = `effect ${e} (${ef.kind}${ef.action ? " action" : ""}${ef.defer ? " defer" : ""})`;
            if (ef.kind === "bound") {
                const fn = boundBody(k, ef.sp, label, "none");
                const run = (v: Val, c: Ctx) => {
                    try {
                        seen[e] = fn(v, c, void 0);
                    } catch (err) {
                        if (err !== BOOM) throw err;
                    }
                };
                /** An action is never deferred: a subscribe takes no options. */
                H[e] = ef.action
                    ? rc.subscribe(A[ef.sp.cond], (v) => run(v, void 0))
                    : rc.effect(A[ef.sp.cond], (v, c) => run(v, c), ef.defer ? Mode.Lazy : void 0);
                if (ef.defer) snaps[k] = [[ef.sp.cond, ref.ver[ef.sp.cond]]];
            } else {
                /** Only a bound effect is an action. */
                const fn = trackedBody(k, ef.sp, label, "none");
                H[e] = rc.effect((c) => {
                    seen[e] = fn(c, void 0);
                }, ef.kind === "stable" ? Mode.Stable : void 0);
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
    const keep = new Set<number>();
    for (const ef of effects) {
        if (ef.kind !== "bound") continue;
        let k = ef.sp.cond;
        keep.add(k);
        while (k >= NS && nodes[k].kind === "bound") {
            k = nodes[k].sp!.cond;
            keep.add(k);
        }
    }
    for (step = 0; step < steps; step++) {
        const ops: Op[] = [];
        const doBatch = rnd() < 0.45;
        const count = doBatch ? 1 + ri(4) : 1;
        const used = new Set<number>();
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
                ops.push(["set", i, ri(5), mode < 0.25 ? "upd" : mode < 0.35 && nodes[i].touched ? "touch" : "plain"]);
            }
        }
        /** A lazy compute that runs after a disposal reads the disposed node
         *  as an illegal read, where the eager reference read it live: bring
         *  every compute up to date first, so laziness is not observable. */
        if (ops.some((op) => op[0] === "dispose")) {
            step -= 0.5;
            for (let k = NS; k < N; k++) {
                if (!ref.disposed.has(k)) c.peek(A[k]);
            }
            step += 0.5;
            if (failure) throw failure;
        }
        /** The reference first, so anod's runs check against final values. */
        for (const op of ops) {
            if (op[0] === "set") {
                const [, i, v, mode] = op;
                if (mode === "touch") {
                    ref.ver[i]++;
                } else if (ref.val[i] !== v) {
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
                    if (mode === "upd") c.set(A[i] as Signal<Val>, () => v);
                    else if (mode === "touch") c.touch(A[i] as Signal<Val>, () => {});
                    else c.set(A[i] as Signal<Val>, v);
                } else if (op[0] === "notify") {
                    c.touch(A[op[1]]);
                } else if (op[0] === "dispose") {
                    const k = op[1];
                    c.dispose(k < N ? A[k] as Compute<Val> : H[k - N]);
                } else {
                    const k = op[1];
                    c.refresh(k < N ? A[k] as Compute<Val> : H[k - N]);
                }
            }
        };
        try {
            if (doBatch) c.batch(apply);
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
            const skipped = nodes[k].kind === "bound" && (ref.val[nodes[k].sp!.cond] === ERR || ref.val[nodes[k].sp!.cond] === DISP);
            const want = ranComputes.has(k) && !skipped ? 1 : 0;
            if (ran !== want) fail(`eager compute ${k} ran ${ran} times in step ${step}, expected ${want} (ops ${JSON.stringify(ops)})`);
        }
        /** After a disposal, values depend on when a lazy node runs (a
         *  disposed dep tells nobody): pull everything every step, which
         *  makes anod as eager as the reference. */
        if (rnd() < 0.3 || ref.disposed.size > 0) {
            for (let k = NS; k < N; k++) {
                if (ref.disposed.has(k)) {
                    if (!A[k].is(Status.Disposed)) fail(`compute ${k} is not DISPOSED after dispose()`);
                    continue;
                }
                const v = c.peek(A[k]);
                const want = ref.val[k];
                if (isDefect(v) ? want !== ERR : want === ERR || num(v) !== num(want)) {
                    fail(`compute ${k}.get() = ${isDefect(v) ? "ERR" : num(v)}, expected ${want === ERR ? "ERR" : num(want)} after step ${step}`);
                }
            }
            if (failure) throw failure;
        }
    }
    c.dispose(r);
    for (let k = NS; k < N; k++) {
        if (!A[k].is(Status.Disposed)) fail(`compute ${k} not disposed with its root`);
    }
}

describe("fuzz: random sync graphs against a naive reference", () => {
    test("400 seeded graphs, 50 steps each: values, run counts, glitch freedom", () => {
        let failures: string[] = [];
        for (let seed = 1; seed <= 400; seed++) {
            try {
                fuzzOne(seed, 50);
            } catch (e) {
                failures.push(String(msg(e)));
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });

    test("with disposals of computes and effects mid-graph, 300 graphs", () => {
        let failures: string[] = [];
        for (let seed = 1; seed <= 300; seed++) {
            try {
                fuzzOne(seed * 31337, 50, { dispose: true });
            } catch (e) {
                failures.push(String(msg(e)));
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });

    test("wide fan-in: 25-dep nodes that grow and shrink, 150 graphs", () => {
        let failures: string[] = [];
        for (let seed = 1; seed <= 150; seed++) {
            try {
                fuzzOne(seed * 7919, 40, { wide: true });
            } catch (e) {
                failures.push(String(msg(e)));
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });

    test("long chains: deep pending descents, 150 graphs", () => {
        let failures: string[] = [];
        for (let seed = 1; seed <= 150; seed++) {
            try {
                fuzzOne(seed * 104729, 40, { chain: true });
            } catch (e) {
                failures.push(String(msg(e)));
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });
});

/* ------------------------------------------------------------------ */
/* Nested effects: no reference model, only the truth.                  */
/* ------------------------------------------------------------------ */

/**
 * Truth is recomputed from the signals: every compute is a pure fn of
 * what it reads. Each run checks (a) every read equals the truth, (b)
 * a re-run has a dep whose value changed since its last run. After each
 * step, (c) every live node's last reads still equal the truth.
 */
/** A tracked run's record: its last reads, as [node, value] pairs. */
interface Rec { label: string; last: [number, number][] | null; runs: number; lazy?: boolean; disposed?: boolean; stable?: boolean; node?: Effect }
/** An effect to make, with the children it makes in each run. */
interface Tpl { cond: number; a: number[]; b: number[]; kids: Tpl[]; leaf: boolean; stable: boolean; id: number }

function nestedFuzz(seed: number, steps: number) {
    const rnd = mulberry32(seed);
    const ri = (n: number) => Math.floor(rnd() * n);
    const NS = 3 + ri(4);
    const sigs: Signal<number>[] = [];
    const vals: number[] = [];
    for (let i = 0; i < NS; i++) {
        vals[i] = ri(4);
        sigs[i] = c.signal(vals[i]);
    }
    // shared computes over signals
    const shared: Compute<number>[] = [];
    const sharedSpec: ((read: Read) => number)[] = [];
    const NC = 2 + ri(5);
    for (let j = 0; j < NC; j++) {
        const cond = ri(NS + j);
        const a = [ri(NS + j), ri(NS + j)];
        const b = [ri(NS + j)];
        const mod = 2 + ri(3);
        sharedSpec.push((read) => {
            const cv = read(cond);
            let acc = cv;
            for (const d of cv % 2 ? a : b) acc += read(d);
            return acc % mod;
        });
    }
    const truth = (i: number): number => (i < NS ? vals[i] : sharedSpec[i - NS](truth));
    let failure: Error | null = null;
    const fail = (m: string): never => {
        if (failure === null) failure = new Error(`nested seed ${seed}: ${m}`);
        throw failure;
    };
    const live = new Set<Rec>();
    /** A tracked run: checks reads, and that a re-run had a changed dep. */
    function tracked(rec: Rec, reader: Read): Read {
        if (!rec.lazy && rec.last !== null && !rec.last.some(([d, v]) => truth(d) !== v)) {
            fail(`${rec.label} re-ran with nothing changed ${JSON.stringify(rec.last)}`);
        }
        const reads: [number, number][] = [];
        rec.runs++;
        return (d) => {
            const v = reader(d);
            if (v !== truth(d)) fail(`${rec.label} read ${d} = ${v}, truth ${truth(d)}`);
            if (!reads.some((r) => r[0] === d)) reads.push([d, v]);
            rec.last = reads;
            return v;
        };
    }
    function nodeOf(d: number): Sender<number> {
        return d < NS ? sigs[d] : shared[d - NS];
    }
    // templates: effect with children
    function makeTemplate(depth: number): Tpl {
        const cond = ri(NS + NC);
        const a = [ri(NS + NC), ri(NS + NC)];
        const b = [ri(NS + NC)];
        const kids: Tpl[] = [];
        if (depth < 3) {
            const nk = ri(3);
            for (let k = 0; k < nk; k++) kids.push(makeTemplate(depth + 1));
        }
        return { cond, a, b, kids, leaf: rnd() < 0.25 && depth > 0, stable: rnd() < 0.1, id: Math.floor(rnd() * 1e9) };
    }
    const tops: Tpl[] = [];
    for (let k = 0; k < 2 + ri(3); k++) tops.push(makeTemplate(0));
    function spawnEffect(owner: RootContext, tpl: Tpl, label: string) {
        const rec: Rec = { label, last: null, runs: 0, disposed: false, stable: tpl.stable };
        const body = (c: EffectReader) => {
            const read = tracked(rec, (d) => c.get(nodeOf(d)));
            const cv = read(tpl.cond);
            if (tpl.stable) {
                for (const d of tpl.a) read(d);
                for (const d of tpl.b) read(d);
            } else {
                for (const d of cv % 2 ? tpl.a : tpl.b) read(d);
            }
            if (!tpl.leaf) {
                tpl.kids.forEach((kid, i) => spawnEffect(c, kid, `${label}.${i}`));
                c.cleanup(() => {});
            }
        };
        const node = owner.effect(body, tpl.stable ? Mode.Stable : void 0);
        rec.node = node;
        live.add(rec);
        return rec;
    }
    const r = c.root((c) => {
        for (let j = 0; j < NC; j++) {
            /** Lazy: a dep may change and change back between its runs. */
            const rec: Rec = { label: `C${j}`, last: null, runs: 0, lazy: true };
            shared[j] = c.compute((c) => {
                const read = tracked(rec, (d) => c.get(nodeOf(d)));
                return sharedSpec[j](read);
            });
        }
        tops.forEach((t, i) => spawnEffect(c, t, `E${i}`));
    });
    if (failure) throw failure;
    for (let step = 0; step < steps; step++) {
        const writes: [number, number][] = [];
        const n = rnd() < 0.4 ? 1 + ri(3) : 1;
        const used = new Set<number>();
        for (let w = 0; w < n; w++) {
            const i = ri(NS);
            if (used.has(i)) continue;
            used.add(i);
            writes.push([i, ri(4)]);
        }
        for (const [i, v] of writes) vals[i] = v;
        try {
            if (writes.length > 1) c.batch(() => writes.forEach(([i, v]) => c.set(sigs[i], v)));
            else c.set(sigs[writes[0][0]], writes[0][1]);
        } catch (err) {
            throw failure ?? err;
        }
        if (failure) throw failure;
        for (const rec of live) {
            if (rec.node!.is(Status.Disposed)) {
                live.delete(rec);
                continue;
            }
            if (rec.stable) continue;
            for (const [d, v] of rec.last ?? []) {
                if (truth(d) !== v) fail(`step ${step} ${JSON.stringify(writes)}: ${rec.label} last read ${d} = ${v}, truth ${truth(d)} (missed update)`);
            }
        }
    }
    c.dispose(r);
}

describe("fuzz: nested effects against the truth", () => {
    test("400 seeds", () => {
        for (let seed = 1; seed <= 400; seed++) nestedFuzz(seed, 50);
    });
});

/* ------------------------------------------------------------------ */
/* Gated back edges: cycles that open and close.                        */
/* ------------------------------------------------------------------ */

/**
 * Cycles are unsupported, but must never leave the graph silently
 * inconsistent: after a pull, every compute either holds its fn's value
 * over its deps' current values, or a Defect (its own throw, or "Cycle
 * detected" for a node a cycle reached).
 */
/** A compute of the cycle fuzz, with its back edge. */
interface CycleSpec { bound: boolean; cond: number; a: number[]; b: number[]; back: number; open: number; eager: boolean; mod: number }

function cycleFuzz(seed: number, steps: number) {
    const rnd = mulberry32(seed);
    const ri = (n: number) => Math.floor(rnd() * n);
    const NS = 2 + ri(3);
    const NC = 3 + ri(8);
    const N = NS + NC;
    const gate = NS; // the gate signal is the last signal
    const specs: CycleSpec[] = [];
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
    const A: Sender<number>[] = [];
    const evalC = (j: number, read: Read) => {
        const sp = specs[j];
        if (sp.bound) return ((read(sp.cond) * 3 + 1) % sp.mod + sp.mod) % sp.mod;
        let acc = read(sp.cond);
        if (read(gate) === sp.open && sp.back !== NS + 1 + j) acc += read(sp.back) * 7;
        for (const d of acc & 1 ? sp.a : sp.b) acc += read(d) * 2;
        return ((acc % sp.mod) + sp.mod) % sp.mod;
    };
    let failure: Error | null = null;
    const fail = (m: string): never => {
        if (failure === null) failure = new Error(`cycle seed ${seed}: ${m}`);
        throw failure;
    };
    /** A dep in the error state reads -1; an engine error, such as a
     *  cycle met in this read, is not caught: it fails the node. */
    const safeRead = (c: Reader, i: number) => {
        try {
            return c.get(A[i]);
        } catch (e) {
            if (!isDefect(e)) throw e;
            return -1;
        }
    };
    const r = c.root((rc) => {
        for (let i = 0; i <= NS; i++) A[i] = rc.signal(i === gate ? 0 : ri(4));
        for (let j = 0; j < NC; j++) {
            const sp = specs[j];
            const k = NS + 1 + j;
            if (sp.bound) {
                /** Bound to a lower node: no edge back. */
                A[k] = rc.compute(A[sp.cond], (v) => evalC(j, () => (isDefect(v) ? -1 : v)), void 0, sp.eager ? Mode.Eager : void 0);
            } else {
                A[k] = rc.compute((c) => evalC(j, (i) => {
                    /** A back edge to a node not made yet reads -1. */
                    if (A[i] === void 0) return -1;
                    return safeRead(c, i);
                }), void 0, sp.eager ? Mode.Eager : void 0);
            }
        }
        for (let e = 0, n = 1 + ri(3); e < n; e++) {
            const picks = [NS + 1 + ri(NC), NS + 1 + ri(NC)];
            rc.effect((c) => { for (const p of picks) { try { safeRead(c, p); } catch (e) { /* a cycle */ } } });
        }
    });
    /** A pull that meets a cycle of pending nodes throws "Cycle detected": no value to check against. */
    const NOVALUE = Symbol("no value");
    const pullValue = (i: number) => {
        try {
            return c.peek(A[i]);
        } catch (e) {
            if (e instanceof Error && e.message === "Cycle detected") return NOVALUE;
            throw e;
        }
    };
    const current = (i: number) => {
        const v = pullValue(i);
        if (v === NOVALUE) throw NOVALUE;
        return isDefect(v) ? -1 : v;
    };
    for (let step = 0; step < steps; step++) {
        const writes: [number, number][] = [];
        const n = rnd() < 0.4 ? 1 + ri(3) : 1;
        for (let w = 0; w < n; w++) {
            const i = rnd() < 0.3 ? gate : ri(NS);
            if (!writes.some((x) => x[0] === i)) writes.push([i, i === gate ? ri(4) : ri(4)]);
        }
        try {
            if (writes.length > 1) c.batch(() => { for (const [i, v] of writes) c.set(A[i] as Signal<number>, v); });
            else c.set(A[writes[0][0]] as Signal<number>, writes[0][1]);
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
    c.dispose(r);
}

describe("fuzz: gated cycles", () => {
    test("300 graphs with back edges: every compute is consistent or a Defect", () => {
        let failures: string[] = [];
        for (let seed = 1; seed <= 300; seed++) {
            try {
                cycleFuzz(seed, 40);
            } catch (e) {
                failures.push(String(msg(e)));
                if (failures.length > 5) break;
            }
        }
        expect(failures).toEqual([]);
    });
});
