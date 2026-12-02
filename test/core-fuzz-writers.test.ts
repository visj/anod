import { describe, test, expect, msg } from "#test-runner";
import { c, Mode } from "#anod";
import type { Compute, ComputeContext, ComputeReader, Context, EffectContext, EffectReader, Signal } from "#anod";
import type { Reader, Sender } from "#anod-internal";

/** What an "obj" compute holds: its number, boxed. */
type Box = { v: number };
/** A node's value: a number, or a box. */
type Val = number | Box;
type Kind = "stable" | "bound" | "dynamic";
type Eq = "obj" | "always" | "none";
/** What a node's fn reads, and what it adds. */
interface Spec { kind: Kind; cond: number; a: number[]; b: number[]; add: number; mod: number }
interface SrcNode { type: "src"; sp?: undefined; writer?: undefined; eager?: undefined; defer?: undefined; eq?: undefined }
interface CmpNode { type: "cmp"; sp: Spec; eager: boolean; defer: boolean; eq: Eq; writer?: undefined }
interface SinkNode { type: "sink"; writer: number; sp?: undefined; eager?: undefined; defer?: undefined; eq?: undefined }
/** A node that writes a sink: an effect, a subscription or a compute. */
interface Writer { kind: "action" | "compute" | "effect"; mode: "cset" | "plain" | "cupd" | "pupd"; sp: Spec; twice: boolean; batched: boolean; eager: boolean; sink: number }
interface Observer { sp: Spec; action: boolean }
interface FuzzOpts { layers?: number; wide?: boolean; noProbe?: boolean; rewrite?: boolean; mul?: number }
type Op = ["probe", number[]] | ["refresh", number] | ["cnotify", number] | ["notify", number] | ["upd", number, number] | ["set", number, number];
/** A writer's or observer's context: a subscription has none. */
type RunCtx = ComputeReader | EffectReader | ComputeContext | EffectContext | null;

/* Fuzz: layered graphs whose effects write signals the layers above   */
/* read, with updaters that pull computes mid-drain.                   */
/* ------------------------------------------------------------------ */

/**
 * Each graph has sources, computes (dynamic, STABLE or bound; EAGER, LAZY;
 * plain, c.equal() on an object, or c.equal(false)), and writers (effects,
 * subscriptions or computes, some EAGER) that read the layer below them and write
 * a sink signal with c.set(), set() or an updater, sometimes twice or inside
 * a batch() of their run. The layers above read the sinks. Steps write the
 * sources (batched or not), notify() sources and computes, refresh()
 * computes, pull computes from "event handlers", and, inside batches, run
 * updaters that pull computes between the writes.
 * A subscription is bound and has no context: an "action" writer that is
 * unbound, or writes with c.set(), is an effect, and so is an unbound
 * "action" observer.
 *
 * Checked: every read of a compute, in any run or updater, equals its fn
 * over the current values of its inputs (no glitch, no stale read); a node
 * never runs unless an input changed (by anod's rules, counting a change
 * and change back) or it was refreshed; a node runs at most once per pass;
 * after each step, every node and every observer's last run match the
 * fixed point of the graph.
 */
function mulberry32(a: number) {
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function num(v: unknown): number {
    return (v !== null && typeof v === "object" ? (v as Box).v : v) as number;
}

/** A node's fn over read(i): shared by the truth and by anod. */
function evalSpec(sp: Spec, read: (i: number) => number): number {
    if (sp.kind === "bound") {
        const v = read(sp.cond);
        return (((v * 3 + sp.add) % sp.mod) + sp.mod) % sp.mod;
    }
    const cv = read(sp.cond);
    let acc = cv + sp.add;
    const list = sp.kind === "stable" ? sp.a.concat(sp.b) : ((cv % 2) + 2) % 2 ? sp.b : sp.a;
    for (let k = 0; k < list.length; k++) acc += read(list[k]) * (k + 2);
    return ((acc % sp.mod) + sp.mod) % sp.mod;
}

/**
 * A layered graph: sources, computes, and writers that read the layer
 * below them and write a sink signal that the layers above read.
 */
function buildWriterGraph(seed: number, o: FuzzOpts) {
    const rnd = mulberry32(seed);
    const ri = (n: number) => Math.floor(rnd() * n);
    const nodes: (SrcNode | CmpNode | SinkNode)[] = [];
    const writers: Writer[] = [];
    const NS = 2 + ri(4);
    for (let i = 0; i < NS; i++) nodes.push({ type: "src" });
    const layers = 1 + ri(o.layers || 3);
    const mkSpec = (lim: number, kind: Kind) => {
        const sp: Spec = { kind, cond: ri(lim), a: [], b: [], add: ri(7), mod: 3 + ri(6) };
        for (let k = 0, n = 1 + ri(3); k < n; k++) sp.a.push(ri(lim));
        for (let k = 0, n = ri(3); k < n; k++) sp.b.push(ri(lim));
        return sp;
    };
    for (let L = 0; L < layers; L++) {
        const NC = 1 + ri(o.wide ? 8 : 4);
        for (let j = 0; j < NC; j++) {
            const lim: number = nodes.length;
            const r = rnd();
            const kind: Kind = r < 0.15 ? "stable" : r < 0.35 ? "bound" : "dynamic";
            const eager = rnd() < 0.2;
            const defer = !eager && rnd() < 0.12;
            const er = rnd();
            const eq: Eq = er < 0.15 ? "obj" : er < 0.22 ? "always" : "none";
            nodes.push({ type: "cmp", sp: mkSpec(lim, kind), eager, defer, eq });
        }
        const NW = 1 + ri(2);
        for (let w = 0; w < NW; w++) {
            const lim: number = nodes.length;
            const r = rnd();
            const kind: Writer["kind"] = r < 0.25 ? "action" : r < 0.45 ? "compute" : "effect";
            const m = rnd();
            const mode: Writer["mode"] = m < 0.45 ? "cset" : m < 0.7 ? "plain" : m < 0.85 ? "cupd" : "pupd";
            const sk = rnd();
            const skind: Kind = sk < 0.2 ? "stable" : sk < 0.4 ? "bound" : "dynamic";
            writers.push({ kind, mode, sp: mkSpec(lim, skind), twice: rnd() < 0.2, batched: rnd() < 0.25, eager: kind === "compute" && rnd() < 0.4, sink: nodes.length });
            nodes.push({ type: "sink", writer: writers.length - 1 });
        }
    }
    /** A last layer of computes over everything. */
    for (let j = 0, n = 1 + ri(4); j < n; j++) {
        const lim: number = nodes.length;
        const r = rnd();
        const kind: Kind = r < 0.15 ? "stable" : r < 0.35 ? "bound" : "dynamic";
        const eager = rnd() < 0.2;
        nodes.push({ type: "cmp", sp: mkSpec(lim, kind), eager, defer: !eager && rnd() < 0.12, eq: rnd() < 0.15 ? "obj" : "none" });
    }
    const observers: Observer[] = [];
    for (let k = 0, n = 1 + ri(4); k < n; k++) {
        const r = rnd();
        const kind: Kind = r < 0.2 ? "stable" : r < 0.4 ? "bound" : "dynamic";
        observers.push({ sp: mkSpec(nodes.length, kind), action: rnd() < 0.3 });
    }
    return { rnd, ri, NS, nodes, writers, observers, layers };
}

function writerFuzz(seed: number, steps: number, o: FuzzOpts = {}) {
    const g = buildWriterGraph(seed, o);
    const { rnd, ri, NS, nodes, writers, observers, layers } = g;
    const N = nodes.length;
    const A: Sender<Val>[] = [];
    const runs: Record<string, number> = {};
    const notifies: number[] = [];
    const refreshed = new Set<string | number>();
    let failure: Error | null = null;
    let where = "create";
    const fail = (m: string): never => {
        if (failure === null) failure = new Error(`writer seed ${seed} (${where}): ${m}`);
        throw failure;
    };
    /** The value node i should hold given the current values of the sources and sinks. */
    const cur = (i: number, memo: Map<number, number>): number => {
        if (memo.has(i)) return memo.get(i)!;
        const n = nodes[i];
        let v;
        /** Sources and sinks hold numbers. */
        if (n.type !== "cmp") v = num(c.peek(A[i]));
        else v = evalSpec(n.sp, (d) => cur(d, memo));
        memo.set(i, v);
        return v;
    };
    /** The fixed point: sinks hold their writer's value over the truth below them. */
    const truth = (i: number, memo: Map<number, number>): number => {
        if (memo.has(i)) return memo.get(i)!;
        const n = nodes[i];
        let v;
        if (n.type === "src") v = num(c.peek(A[i]));
        else if (n.type === "sink") v = evalSpec(writers[n.writer].sp, (d) => truth(d, memo));
        else v = evalSpec(n.sp, (d) => truth(d, memo));
        memo.set(i, v);
        return v;
    };
    /** Each sink's values in the order its writer wrote them, consecutive ones distinct. */
    const sinkVals: number[][] = [];
    /** Each source's values in the order they were applied, consecutive ones distinct. */
    const srcVals: number[][] = [];
    /** How many times each compute's value changed, by anod's rule (an "always" compute changes each run). */
    const kver: number[] = [];
    /** What a reader saw of node i, to tell whether it changed since. A sink's last write may be queued still. */
    /** Changed 2026-11-23 (snapshot): inside a batch fn, a source written in it still reads the value before the batch. */
    const batchBase = new Map<number, number>();
    let inBatch = false;
    /** While a probe's updater runs in the drain: each source's write index as the probe was queued. A queued
     *  updater runs on what the writes queued before it left, so that is what the sources hold then. */
    let drainAt: number[] | null = null;
    const mark = (i: number): string => {
        const n = nodes[i];
        if (n.type === "src") {
            const vals = srcVals[i];
            const k = drainAt !== null ? drainAt[i] : inBatch && batchBase.has(i) ? batchBase.get(i)! : vals.length - 1;
            if (vals[k] !== c.peek(A[i])) fail(`source ${i} holds ${c.peek(A[i])}, not its last write ${vals[k]}`);
            return "v" + k + "/" + (notifies[i] || 0);
        }
        if (n.type === "sink") {
            const vals = sinkVals[i];
            const v = c.peek(A[i]);
            if (v === vals[vals.length - 1]) return "w" + (vals.length - 1);
            if (vals.length > 1 && v === vals[vals.length - 2]) return "w" + (vals.length - 2);
            return fail(`sink ${i} holds ${v}, which its writer did not write last (${JSON.stringify(vals.slice(-3))})`);
        }
        return "k" + (kver[i] || 0);
    };
    const changed = (i: number, out: number, prev: Val | undefined) => {
        const n = nodes[i];
        const was = num(prev);
        const ch = n.eq === "always" || prev === void 0 || was !== out;
        if (ch) kver[i] = (kver[i] || 0) + 1;
    };
    /** A run's reads, with what each read node was then: null until the run ends. */
    type Marks = [number, string | null][];
    const last = new Map<string | number, Marks>();
    /** Starts a run of node key: checks it was due, and returns a read fn that checks for glitches. */
    function begin(key: string | number, label: string) {
        const prev = last.get(key);
        if (prev !== void 0 && !refreshed.delete(key)) {
            if (!prev.some(([i, m]) => mark(i) !== m)) {
                fail(`${label} re-ran with no input changed ${JSON.stringify(prev)}`);
            }
        }
        refreshed.delete(key);
        const reads: Marks = [];
        const memo = new Map<number, number>();
        return {
            read: (i: number, v: Val | undefined) => {
                const want = cur(i, memo);
                if (num(v) !== want) fail(`${label} read node ${i} = ${num(v)}, but its inputs give ${want} (glitch)`);
                if (!reads.some((r) => r[0] === i)) reads.push([i, null]);
                return num(v);
            },
            done: (keepPrev: boolean) => {
                /** A stable or bound node keeps the deps of its first run. */
                const list = keepPrev && prev !== void 0 ? prev : reads;
                last.set(key, list.map(([i]): [number, string] => [i, mark(i)]));
            }
        };
    }
    const seenObs: number[] = [];
    const r = c.root((rc) => {
        for (let i = 0; i < N; i++) {
            const n = nodes[i];
            if (n.type === "src") {
                const src = rc.signal(ri(5));
                A[i] = src;
                srcVals[i] = [c.peek(src)];
            } else if (n.type === "sink") {
                A[i] = rc.signal(-1);
                sinkVals[i] = [-1];
                const w = writers[n.writer];
                const label = `writer ${n.writer} (${w.kind} ${w.mode}${w.twice ? " twice" : ""}${w.batched ? " batched" : ""} ${w.sp.kind})`;
                const key = "w" + n.writer;
                const sink = A[i] as Signal<Val>;
                /** Only a subscription has no context. A plain write goes
                 *  through the root's c: it writes as from outside, as the
                 *  global c does outside anod, and the global c throws in
                 *  what anod runs (a subscription's first run is in the
                 *  root's fn). */
                const write = (cx: Context | null, v: number) => {
                    const one = () => {
                        if (w.mode === "cset") cx!.set(sink, v);
                        else if (w.mode === "plain") rc.set(sink, v);
                        else if (w.mode === "cupd") cx!.set(sink, () => v);
                        else rc.set(sink, () => v);
                    };
                    const all = () => { one(); if (w.twice) one(); };
                    if (w.batched) rc.batch(all);
                    else all();
                };
                /** Only an unbound fn reads its deps, and it has a reader. */
                const body = (c: RunCtx, boundVal?: Val) => {
                    runs[key] = (runs[key] || 0) + 1;
                    const h = begin(key, label);
                    let v;
                    try {
                        v = evalSpec(w.sp, (d) => (w.sp.kind === "bound" ? h.read(d, boundVal) : h.read(d, (c as Reader).get(A[d]))));
                    } finally {
                        h.done(w.sp.kind !== "dynamic");
                    }
                    const vals = sinkVals[i];
                    if (vals[vals.length - 1] !== v) vals.push(v);
                    write(c, v);
                    return v;
                };
                if (w.kind === "compute") {
                    const k = w.sp.kind === "bound"
                        ? rc.compute(A[w.sp.cond], (v, c) => body(c, v), void 0, w.eager ? Mode.Eager : void 0)
                        : rc.compute((c) => body(c), void 0, (w.sp.kind === "stable" ? Mode.Stable : 0) | (w.eager ? Mode.Eager : 0));
                    rc.effect(k, () => {});
                } else {
                    if (w.sp.kind === "bound") {
                        if (w.kind === "action" && (w.mode === "plain" || w.mode === "pupd")) rc.subscribe(A[w.sp.cond], (v) => { body(null, v); });
                        else rc.effect(A[w.sp.cond], (v, c) => { body(c, v); });
                    } else rc.effect((c) => { body(c); }, w.sp.kind === "stable" ? Mode.Stable : void 0);
                }
            } else {
                const label = `compute ${i} (${n.sp!.kind}${n.eager ? " eager" : ""}${n.defer ? " defer" : ""} ${n.eq})`;
                const sp = n.sp;
                const finish = (out: number, c: ComputeContext, prev: Val | undefined): Val => {
                    changed(i, out, prev);
                    if (n.eq === "obj") {
                        c.equal(prev !== null && typeof prev === "object" && prev.v === out);
                        return { v: out };
                    }
                    if (n.eq === "always") c.equal(false);
                    return out;
                };
                const opts = (sp!.kind === "stable" ? Mode.Stable : 0) | (n.eager ? Mode.Eager : 0) | (n.defer ? Mode.Lazy : 0);
                if (sp!.kind === "bound") {
                    A[i] = rc.compute(A[sp!.cond], (v, c, prev) => {
                        runs[i] = (runs[i] || 0) + 1;
                        const h = begin(i, label);
                        try {
                            return finish(evalSpec(sp, (d) => h.read(d, v)), c, prev);
                        } finally {
                            h.done(true);
                        }
                    }, void 0, opts);
                } else {
                    A[i] = rc.compute((c, prev) => {
                        runs[i] = (runs[i] || 0) + 1;
                        const h = begin(i, label);
                        try {
                            return finish(evalSpec(sp, (d) => h.read(d, c.get(A[d]))), c, prev);
                        } finally {
                            h.done(sp!.kind === "stable");
                        }
                    }, void 0, opts);
                }
            }
        }
        observers.forEach((ob, e) => {
            const label = `observer ${e} (${ob.action ? "action " : ""}${ob.sp.kind})`;
            const key = "o" + e;
            const body = (c: RunCtx, boundVal?: Val) => {
                runs[key] = (runs[key] || 0) + 1;
                const h = begin(key, label);
                try {
                    seenObs[e] = evalSpec(ob.sp, (d) => (ob.sp.kind === "bound" ? h.read(d, boundVal) : h.read(d, (c as Reader).get(A[d]))));
                } finally {
                    h.done(ob.sp.kind !== "dynamic");
                }
            };
            /** A subscription is bound: an unbound "action" observer is an effect. */
            if (ob.sp.kind === "bound") {
                if (ob.action) rc.subscribe(A[ob.sp.cond], (v) => body(null, v));
                else rc.effect(A[ob.sp.cond], (v, c) => body(c, v));
            } else rc.effect((c) => body(c), ob.sp.kind === "stable" ? Mode.Stable : void 0);
        });
    });
    if (failure) throw failure;
    const dummy = c.signal(0);
    const verify = () => {
        const memo = new Map<number, number>();
        for (let i = NS; i < N; i++) {
            const want = truth(i, memo);
            const got = num(c.peek(A[i]));
            if (got !== want) fail(`node ${i} (${nodes[i].type}) holds ${got}, truth ${want}`);
        }
        observers.forEach((ob, e) => {
            const want = evalSpec(ob.sp, (d) => truth(d, memo));
            if (seenObs[e] !== want) fail(`observer ${e} last saw ${seenObs[e]}, truth ${want}`);
        });
    };
    const computeIdx: number[] = [];
    const drainSig = c.signal(0);
    for (let i = NS; i < N; i++) if (nodes[i].type === "cmp") computeIdx.push(i);
    for (let step = 0; step < steps; step++) {
        const doBatch = rnd() < 0.5;
        const count = doBatch ? 1 + ri(5) : 1;
        const ops: Op[] = [];
        const used = new Set<number>();
        for (let w = 0; w < count; w++) {
            const roll = rnd();
            if (o.noProbe !== true && roll < (doBatch ? 0.25 : 0.08) && computeIdx.length > 0) {
                const picks: number[] = [];
                for (let k = 0, n = 1 + ri(3); k < n; k++) picks.push(computeIdx[ri(computeIdx.length)]);
                ops.push(["probe", picks]);
            } else if (roll < 0.33 && computeIdx.length > 0) {
                ops.push(["refresh", computeIdx[ri(computeIdx.length)]]);
            } else if (roll < 0.36 && computeIdx.length > 0) {
                ops.push(["cnotify", computeIdx[ri(computeIdx.length)]]);
            } else if (roll < 0.41) {
                const i = ri(NS);
                if (used.has(i)) continue;
                used.add(i);
                ops.push(["notify", i]);
            } else {
                const i = ri(NS);
                /** Writing one source twice in a batch only when the test asks for it. */
                if (used.has(i) && !(o.rewrite === true && doBatch)) continue;
                used.add(i);
                ops.push([rnd() < 0.3 ? "upd" : "set", i, ri(5)]);
            }
        }
        where = `step ${step} ${doBatch ? "batch " : ""}${JSON.stringify(ops)}`;
        /** A queued updater runs when the drain reaches it, in queue order (changed 2026-11-30: before, it ran at the
         *  c.set call, and this went through a post's write to a channel). */
        const atDrain = (fn: () => void) => {
            c.set(drainSig, (v) => { fn(); return v + 1; });
        };
        const before = Object.assign({}, runs);
        const apply = () => {
            for (const op of ops) {
                if (op[0] === "set" || op[0] === "upd") {
                    const i = op[1], v = op[2];
                    const vals = srcVals[i];
                    if (inBatch && !batchBase.has(i)) batchBase.set(i, vals.length - 1);
                    /** At idle the value lands before any reader runs; in a batch, the last write wins when it lands. */
                    if (vals[vals.length - 1] !== v) vals.push(v);
                    if (op[0] === "set") c.set(A[i] as Signal<Val>, v);
                    else c.set(A[i] as Signal<Val>, () => v);
                }
                /** The marks go in when the drain reaches the op, as a queued updater, not when it is queued. */
                else if (op[0] === "notify") { atDrain(() => { notifies[op[1]] = (notifies[op[1]] || 0) + 1; }); c.touch(A[op[1]]); }
                else if (op[0] === "refresh") { atDrain(() => refreshed.add(op[1])); c.refresh(A[op[1]] as Compute<Val>); }
                /** notify() of a compute tells its readers it changed: a change for the no-change rule. */
                else if (op[0] === "cnotify") { atDrain(() => { kver[op[1]] = (kver[op[1]] || 0) + 1; }); c.touch(A[op[1]]); }
                else {
                    const at = inBatch ? srcVals.map((vals) => vals.length - 1) : null;
                    c.set(dummy, (v) => {
                        const memo = new Map<number, number>();
                        drainAt = at;
                        try {
                            for (const k of op[1]) {
                                const got = num(c.peek(A[k]));
                                const want = cur(k, memo);
                                if (got !== want) fail(`an updater's get() of compute ${k} = ${got}, but its inputs give ${want}`);
                            }
                        } finally {
                            drainAt = null;
                        }
                        return v + 1;
                    });
                }
            }
        };
        try {
            if (doBatch) {
                c.batch(() => {
                    inBatch = true;
                    batchBase.clear();
                    try {
                        apply();
                    } finally {
                        inBatch = false;
                    }
                });
            } else apply();
        } catch (e) {
            if (failure) throw failure;
            fail(`threw ${e && (e.message || (e.error && e.error.message) || e)}`);
        }
        if (failure) throw failure;
        verify();
        /** A node runs at most once per pass, and a step has at most a pass per writer layer, plus the ones its ops start. */
        const limit = layers + 2 + ops.length;
        for (const key of Object.keys(runs)) {
            if (runs[key] - (before[key] || 0) > limit) fail(`node ${key} ran ${runs[key] - (before[key] || 0)} times, more than ${limit}`);
        }
        /** Handler-time pulls of a few lazy computes. */
        if (rnd() < 0.3) {
            for (let k = 0, n = ri(3); k < n && computeIdx.length > 0; k++) c.peek(A[computeIdx[ri(computeIdx.length)]]);
        }
        if (failure) throw failure;
    }
    c.dispose(r);
}

/** Runs `count` seeded graphs and returns the first few failures. */
function fuzzMany(count: number, steps: number, o: FuzzOpts) {
    const failures: string[] = [];
    for (let seed = 1; seed <= count; seed++) {
        try {
            writerFuzz(seed * (o.mul || 1), steps, o);
        } catch (e) {
            failures.push(String(msg(e)));
            if (failures.length >= 3) break;
        }
    }
    return failures;
}


describe("fuzz: writer graphs against their fixed point", () => {
    /** Writers converge, and readers see consistent values. */
    test("600 graphs, 40 steps each, with sources rewritten inside batches", () => {
        expect(fuzzMany(600, 40, { noProbe: true, rewrite: true })).toEqual([]);
    });

    test("300 wide graphs with up to five writer layers", () => {
        expect(fuzzMany(300, 30, { noProbe: true, rewrite: true, wide: true, layers: 5, mul: 7919 })).toEqual([]);
    });

    /** Updaters that pull computes between a batch's writes must never leave a compute on a value its inputs no longer give. */
    test("400 graphs whose batches run updaters that pull computes between writes", () => {
        expect(fuzzMany(400, 40, { rewrite: true, mul: 104729 })).toEqual([]);
    });
});
