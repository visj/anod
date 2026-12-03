import { describe, test, expect, msg } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Compute, ComputeContext, ComputeReader, Defect, Effect, EffectContext, Signal, Subscribe, Draft } from "#anod";
import type { Reader, Sender } from "#anod-internal";

/**
 * A fuzzer of the sync engine's dependency tracking and deep walks:
 * cursor tracking (cursorRead, leaveCursor, sweepDeps, patchDeps,
 * FLAG_CURSOR and FLAG_SHUFFLE) and the bounded walks past NOTIFY_DEPTH
 * (notifyDown, checkChain, sweepTree).
 *
 * Each compute's fn is a small program picked by the value of the first
 * dep it reads, so its reads reorder, repeat (adjacent and not), skip,
 * grow and shrink between runs. A program mixes c.get(), c.error(x),
 * c.loading(x), c.loading(), c.peek() and a throw. Nodes are dynamic,
 * Mode.Stable or bound, eager or lazy, and use c.equal() three ways
 * (boxes, c.equal(false), none). The steps write, touch, batch, refresh,
 * pull, write computes, and dispose. After each step anod is checked
 * against a plain eager model of the guide: every read gives the value
 * the model has (glitch freedom), a node runs only when a dep it tracks
 * changed (or it was refreshed), at most once a step, every effect that
 * is due runs, and pulled values match. A failure names its seed. Chain
 * graphs are 300-800 computes deep, with runs of single-dep links longer
 * than NOTIFY_DEPTH (checkChain), diamonds, eager and lazy links.
 *
 * A second fuzzer builds the same random graph twice, once with each
 * signal behind 2 identity computes and once behind a chain of 300 (or
 * 240-270, so the switch to the iterative walk falls inside the graph):
 * everything in the deep copy is past NOTIFY_DEPTH (256), so its marks
 * and pulls take notifyDown and checkChain. The order every node of the
 * graph runs in, and every value, must be the same in both. The guide
 * never promises an order of effects; this pins the engine's own intent,
 * that the walks past NOTIFY_DEPTH act as the recursion does.
 *
 * The model leaves out what laziness makes observable, which anod is
 * free to do: c.equal(true) on a value that changed (a lazy reader reads
 * the new value whenever it runs), a written compute whose lazy dep
 * changes and changes back before anyone reads it (no change, so the
 * write stays), a stable node that throws before reading all its frozen
 * deps (a lazy one it skipped runs later, and so does the node), and, in
 * the deep copy, a write and a write back in one batch (a signal
 * notifies both, an identity compute absorbs them).
 *
 * Hunting: GRAPH_SCALE=30 runs 30 times the seeds, from a later start.
 * GRAPH_SEED=kind:seed (kind: "", wide, dispose, chain, deep) runs one,
 * and GRAPH_TRACE=1 logs every run of anod and model.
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

function isDefect(x: unknown): x is Defect {
    return x !== null && typeof x === "object" && "error" in x && "type" in x && "inner" in x;
}

const mod = (v: number, m: number) => ((v % m) + m) % m;

const ERR = { ref: "ERR" };
const DISP = { ref: "DISP" };
const BOOM = { boom: true };

type Box = { v: number };
type Val = number | Box;
type RefVal = Val | typeof ERR | typeof DISP;
type Kind = "dyn" | "stable" | "bound";
/** none: !==; obj: boxes, c.equal(same number); always: c.equal(false); never: c.equal(true). */
type Eq = "none" | "obj" | "always" | "never";
/** g: c.get, e: c.error then the value, l: c.loading(x), L: c.loading(), p: c.peek, T: throw if acc % 3 === 0. */
type OpT = "g" | "e" | "l" | "L" | "p" | "T";
interface ROp { t: OpT; i: number }
interface Spec { kind: Kind; cond: number; progs: ROp[][]; mod: number; bthrow: number }
interface CNode { kind: Kind; eager: boolean; lazy: boolean; eq: Eq; sp: Spec; canErr: boolean }
interface ENode { kind: Kind; sub: boolean; sp: Spec }
interface Opts { chain?: boolean; dispose?: boolean; wide?: boolean }
/** [node, version] pairs. */
type Reads = [number, number][];
type Op =
    | ["set", number, number, "plain" | "upd"]
    | ["touch", number]
    | ["wc", number, number]
    | ["pull", number]
    | ["refresh", number]
    | ["dispose", number];

interface IO {
    get(i: number): number;
    err(i: number): number;
    loading(i: number): void;
    loadingAll(): void;
    peek(i: number): number;
    bound(): number;
}

function num(v: unknown): number {
    return (v !== null && typeof v === "object" ? (v as Box).v : v) as number;
}

/** A node's fn, shared by the model and anod. */
function evalSpec(sp: Spec, io: IO): number {
    if (sp.kind === "bound") {
        const v = io.bound();
        if (sp.bthrow >= 0 && mod(v, 5) === sp.bthrow) {
            throw BOOM;
        }
        return mod(v * 3 + 1, sp.mod);
    }
    const cv = io.get(sp.cond);
    const prog = sp.kind === "stable" ? sp.progs[0] : sp.progs[mod(cv, sp.progs.length)];
    let acc = cv;
    for (let k = 0; k < prog.length; k++) {
        const op = prog[k];
        switch (op.t) {
            case "g": acc += io.get(op.i) * (k + 2); break;
            case "e": acc += io.err(op.i) * (k + 3); break;
            case "l": io.loading(op.i); acc += 1; break;
            case "L": io.loadingAll(); break;
            case "p": acc += io.peek(op.i); break;
            case "T": if (mod(acc, 3) === 0) throw BOOM; break;
        }
    }
    return mod(acc, sp.mod);
}

/** A random program over the nodes below `index`, from a small pool, so reads repeat. */
function makeProg(ri: (n: number) => number, rnd: () => number, index: number, len: number, opts: { untracked: boolean; throws: boolean; pool: number[] }): ROp[] {
    const prog: ROp[] = [];
    for (let k = 0; k < len; k++) {
        const r = rnd();
        const i = rnd() < 0.7 ? opts.pool[ri(opts.pool.length)] : ri(index);
        if (r < 0.62) prog.push({ t: "g", i });
        else if (r < 0.72) prog.push({ t: "e", i });
        else if (r < 0.8) prog.push({ t: "l", i });
        else if (r < 0.86) prog.push({ t: "L", i: 0 });
        else if (r < 0.93 && opts.untracked) prog.push({ t: "p", i });
        else if (opts.throws) prog.push({ t: "T", i: 0 });
        else prog.push({ t: "g", i });
    }
    return prog;
}

function buildGraph(seed: number, opts: Opts) {
    const rnd = mulberry32(seed);
    const ri = (n: number) => Math.floor(rnd() * n);
    const chain = opts.chain === true;
    const wide = opts.wide === true;
    const NS = chain ? 2 + ri(3) : 2 + ri(4);
    const NC = chain ? 300 + ri(500) : wide ? 8 + ri(14) : 3 + ri(14);
    const NE = 1 + ri(4);
    const nodes: (CNode | null)[] = [];
    for (let i = 0; i < NS; i++) nodes.push(null);
    /** How often a chain link has one dep: near 1, runs of single-dep links
     *  longer than NOTIFY_DEPTH, which checkChain walks, end at diamonds. */
    const pSingle = rnd() < 0.5 ? 0.65 : 0.995;
    for (let j = 0; j < NC; j++) {
        const index = NS + j;
        const r = rnd();
        let kind: Kind = r < 0.15 ? "stable" : r < 0.33 ? "bound" : "dyn";
        const eager = rnd() < (chain ? 0.04 : 0.2);
        const lazy = !eager && rnd() < (chain ? 0.02 : 0.15);
        const er = rnd();
        const eq: Eq = chain
            ? (er < 0.1 ? "obj" : er < 0.13 ? "always" : "none")
            : (er < 0.16 ? "obj" : er < 0.26 ? "always" : "none");
        let cond = ri(index);
        const progs: ROp[][] = [];
        let m = 3 + ri(7);
        if (chain) {
            /** Mostly a chain: the node before, alone (a single-dep link, so
             *  checkSingle and checkChain), or with a diamond behind it. */
            cond = index - 1;
            m = 1000 + ri(1000);
            const shape = rnd();
            if (shape < pSingle) {
                progs.push([]);
                if (rnd() < 0.05) progs[0].push({ t: "T", i: 0 });
            } else if (shape < pSingle + (1 - pSingle) * 0.7) {
                const back = Math.max(0, index - 2 - ri(8));
                progs.push([{ t: "g", i: back }]);
                progs.push(rnd() < 0.5 ? [] : [{ t: "g", i: ri(NS) }, { t: "g", i: back }]);
                if (rnd() < 0.3) progs.push([{ t: "e", i: back }, { t: "l", i: index - 1 }, { t: "L", i: 0 }]);
            } else {
                kind = rnd() < 0.5 ? "bound" : kind;
                progs.push([{ t: "g", i: ri(index) }]);
            }
        } else {
            const poolSize = 2 + ri(wide ? 20 : 5);
            const pool: number[] = [];
            for (let k = 0; k < poolSize; k++) pool.push(ri(index));
            const np = kind === "stable" ? 1 : 1 + ri(4);
            for (let p = 0; p < np; p++) {
                const len = wide ? ri(30) : ri(7);
                const prog = makeProg(ri, rnd, index, len, { untracked: eager, throws: rnd() < 0.4, pool });
                /** A stable node past setup reads its frozen deps through c.get()
                 *  without tracking: one that throws before it reads them all
                 *  leaves a lazy dep unpulled, which makes laziness observable in
                 *  when it runs next. Its throw comes last. */
                progs.push(kind === "stable" ? prog.filter((o) => o.t !== "T").concat(prog.filter((o) => o.t === "T")) : prog);
            }
        }
        const sp: Spec = { kind, cond, progs, mod: m, bthrow: kind === "bound" && rnd() < 0.2 ? ri(5) : -1 };
        const own = kind === "bound" ? sp.bthrow >= 0 : progs.some((p) => p.some((o) => o.t === "T"));
        const canErr = own || (kind === "bound" && cond >= NS && (nodes[cond] as CNode).canErr);
        nodes.push({ kind, eager, lazy, eq, sp, canErr });
    }
    const N = NS + NC;
    const effects: ENode[] = [];
    for (let e = 0; e < NE; e++) {
        const r = rnd();
        const kind: Kind = r < 0.15 ? "stable" : r < 0.4 ? "bound" : "dyn";
        const pick = () => (chain ? N - 1 - ri(Math.min(N, 30)) : ri(N));
        let cond = pick();
        if (kind === "bound") {
            for (let tries = 0; cond >= NS && (nodes[cond] as CNode).canErr && tries < 50; tries++) cond = pick();
            if (cond >= NS && (nodes[cond] as CNode).canErr) cond = ri(NS);
        }
        const pool: number[] = [];
        for (let k = 0, n = 2 + ri(4); k < n; k++) pool.push(pick());
        const progs: ROp[][] = [];
        for (let p = 0, np = kind === "stable" ? 1 : 1 + ri(3); p < np; p++) {
            progs.push(makeProg(ri, rnd, N, ri(6), { untracked: true, throws: false, pool }));
        }
        effects.push({ kind, sub: kind === "bound" && rnd() < 0.4, sp: { kind, cond, progs, mod: 100000, bthrow: -1 } });
    }
    return { rnd, ri, NS, NC, N, nodes, effects };
}

type Graph = ReturnType<typeof buildGraph>;

/** The model: evaluates every node eagerly, in index order, as the guide describes. */
function makeModel(g: Graph, initial: number[]) {
    const { N, NS, nodes, effects } = g;
    const val: RefVal[] = [];
    const ver: number[] = [];
    const tracked: Reads[] = [];
    const setup: boolean[] = [];
    const forced = new Set<number>();
    const disposed = new Set<number>();
    const seen: number[] = [];
    for (let i = 0; i < NS; i++) {
        val[i] = initial[i];
        ver[i] = 0;
    }
    function run(k: number, sp: Spec, eq: Eq, prev: RefVal | undefined): { value: RefVal; changed: boolean } {
        const reads: Reads = [];
        const note = (i: number) => {
            if (!reads.some((r) => r[0] === i)) reads.push([i, ver[i]]);
        };
        const live = (i: number) => (val[i] === ERR || val[i] === DISP ? -1 : num(val[i]));
        const io: IO = {
            get: (i) => {
                if (val[i] === DISP) return -1;
                note(i);
                return live(i);
            },
            err: (i) => {
                if (val[i] === DISP) return -1;
                note(i);
                return live(i);
            },
            loading: (i) => {
                if (val[i] !== DISP) note(i);
            },
            loadingAll: () => { },
            peek: (i) => live(i),
            bound: () => num(val[sp.cond])
        };
        let value: RefVal;
        let changed: boolean;
        let threw = false;
        if (sp.kind === "bound" && (val[sp.cond] === ERR || val[sp.cond] === DISP)) {
            reads.push([sp.cond, ver[sp.cond]]);
            value = ERR;
            changed = true;
            threw = true;
        } else {
            let out = 0;
            try {
                out = evalSpec(sp, io);
            } catch (e) {
                if (e !== BOOM) throw e;
                threw = true;
            }
            if (sp.kind === "bound") reads.push([sp.cond, ver[sp.cond]]);
            if (threw) {
                value = ERR;
                changed = true;
            } else if (eq === "obj") {
                value = { v: out };
                changed = !(prev !== null && typeof prev === "object" && "v" in prev && prev.v === out);
            } else if (eq === "always") {
                value = out;
                changed = true;
            } else if (eq === "never") {
                value = out;
                changed = false;
            } else {
                value = out;
                changed = prev !== out;
            }
            if (prev === ERR) changed = true;
        }
        if (TRACE) console.log(`  model ${k} reads ${JSON.stringify(reads)} -> ${JSON.stringify(value)}${changed ? " changed" : ""}`);
        if (sp.kind === "bound" || sp.kind === "dyn" || setup[k] !== false) {
            tracked[k] = sp.kind === "bound" ? [[sp.cond, ver[sp.cond]]] : reads;
            if (sp.kind === "stable" && !threw) setup[k] = false;
        } else {
            tracked[k] = tracked[k].map(([i]): [number, number] => [i, ver[i]]);
        }
        return { value, changed };
    }
    function due(k: number) {
        if (disposed.has(k)) return false;
        return forced.has(k) || tracked[k].some(([i, v]) => ver[i] !== v);
    }
    for (let k = NS; k < N; k++) {
        const n = nodes[k] as CNode;
        val[k] = run(k, n.sp, n.eq, void 0).value;
        ver[k] = 0;
    }
    for (let e = 0; e < effects.length; e++) {
        seen[e] = num(run(N + e, effects[e].sp, "none", void 0).value);
    }
    const ranEffects = new Set<number>();
    function propagate() {
        ranEffects.clear();
        const ran = new Set<number>();
        for (let k = NS; k < N; k++) {
            if (due(k)) {
                forced.delete(k);
                const n = nodes[k] as CNode;
                const res = run(k, n.sp, n.eq, val[k]);
                ran.add(k);
                val[k] = res.value;
                if (res.changed) ver[k]++;
            }
        }
        for (let e = 0; e < effects.length; e++) {
            const k = N + e;
            if (due(k)) {
                forced.delete(k);
                seen[e] = num(run(k, effects[e].sp, "none", void 0).value);
                ranEffects.add(e);
            }
        }
        return ran;
    }
    function write(k: number, v: number) {
        const prev = val[k];
        val[k] = v;
        if (prev === ERR || prev !== v) ver[k]++;
    }
    function dispose(k: number) {
        disposed.add(k);
        forced.delete(k);
        if (k < N) val[k] = DISP;
    }
    return { val, ver, forced, disposed, seen, ranEffects, propagate, write, dispose };
}

const TRACE = typeof process !== "undefined" && process.env.GRAPH_TRACE !== void 0;

function fuzzGraph(seed: number, steps: number, opts: Opts = {}) {
    const g = buildGraph(seed, opts);
    if (TRACE) {
        g.nodes.forEach((n, k) => n && console.log(k, JSON.stringify(n)));
        g.effects.forEach((n, k) => console.log("e" + k, JSON.stringify(n)));
    }
    const { rnd, ri, NS, N, nodes, effects } = g;
    const initial: number[] = [];
    for (let i = 0; i < NS; i++) initial[i] = ri(7);
    const ref = makeModel(g, initial);
    let failure: Error | null = null;
    const fail = (m: string): never => {
        if (failure === null) failure = new Error(`seed ${seed}${opts.chain ? " chain" : ""}${opts.dispose ? " dispose" : ""}${opts.wide ? " wide" : ""}: ${m}`);
        throw failure;
    };
    const A: Sender<Val>[] = [];
    const H: (Effect | Subscribe)[] = [];
    const runs: number[] = [];
    const snaps: (Reads | undefined)[] = [];
    const setupDone: boolean[] = [];
    const pendingForce = new Set<number>();
    const seen: number[] = [];
    const stepRuns: number[] = [];
    let step = -1;

    function begin(k: number, label: string, sp: Spec) {
        if (step >= 0 && stepRuns[k] === step) fail(`${label} ran twice in step ${step}`);
        stepRuns[k] = step;
        runs[k] = (runs[k] || 0) + 1;
        const prev = snaps[k];
        const wasForced = pendingForce.delete(k);
        if (prev !== void 0 && !wasForced && !prev.some(([i, v]) => ref.ver[i] !== v)) {
            fail(`${label} re-ran in step ${step} with no tracked dep changed (last reads ${JSON.stringify(prev)})`);
        }
        const reads: Reads = [];
        const note = (i: number) => {
            if (!reads.some((r) => r[0] === i)) reads.push([i, ref.ver[i]]);
        };
        const check = (i: number, got: unknown, err: boolean, how: string) => {
            const want = ref.val[i] === DISP ? ERR : ref.val[i];
            if (err ? want !== ERR : want === ERR || num(got) !== num(want)) {
                fail(`${label} ${how} node ${i} = ${err ? "ERR" : num(got)}, expected ${want === ERR ? "ERR" : num(want)} in step ${step}`);
            }
        };
        let ctx: Reader & { error(x: Sender<Val>): Defect | null; loading(x?: Sender<Val>): boolean } = null as never;
        const disposedRead = (i: number, e: unknown) => ref.val[i] === DISP && e instanceof Error && /disposed/.test(e.message);
        const io: IO = {
            get: (i) => {
                let v;
                try {
                    v = ctx.get(A[i]);
                } catch (e) {
                    if (disposedRead(i, e)) return -1;
                    if (!isDefect(e)) fail(`${label} c.get(${i}) threw ${e && e.message}`);
                    check(i, null, true, "c.get");
                    note(i);
                    return -1;
                }
                check(i, v, false, "c.get");
                note(i);
                return num(v);
            },
            err: (i) => {
                let d;
                try {
                    d = ctx.error(A[i]);
                } catch (e) {
                    if (disposedRead(i, e)) return -1;
                    fail(`${label} c.error(${i}) threw ${e && e.message}`);
                }
                note(i);
                if (d !== null) {
                    check(i, null, true, "c.error");
                    return -1;
                }
                const v = c.peek(A[i]);
                check(i, v, false, "c.error");
                return num(v);
            },
            loading: (i) => {
                let l;
                try {
                    l = ctx.loading(A[i]);
                } catch (e) {
                    if (disposedRead(i, e)) return;
                    fail(`${label} c.loading(${i}) threw ${e && e.message}`);
                }
                if (l !== false) fail(`${label} c.loading(${i}) = ${l} in a sync graph`);
                note(i);
            },
            loadingAll: () => {
                const l = ctx.loading();
                if (l !== false) fail(`${label} c.loading() = ${l} in a sync graph`);
            },
            peek: (i) => {
                let v;
                try {
                    v = c.peek(A[i]);
                } catch (e) {
                    if (ref.val[i] === DISP) return -1;
                    fail(`${label} c.peek(${i}) threw ${e && e.message}`);
                }
                if (isDefect(v)) {
                    check(i, null, true, "c.peek");
                    return -1;
                }
                check(i, v, false, "c.peek");
                return num(v);
            },
            bound: () => 0
        };
        return {
            io,
            setCtx(x: unknown) {
                ctx = x as typeof ctx;
            },
            bound(v: Val) {
                check(sp.cond, v, false, "bound");
                return num(v);
            },
            done(threw: boolean) {
                if (TRACE) console.log(`  anod ${label} reads ${JSON.stringify(reads)}${threw ? " threw" : ""}`);
                if (sp.kind === "bound") {
                    snaps[k] = [[sp.cond, ref.ver[sp.cond]]];
                } else if (sp.kind === "dyn" || !setupDone[k]) {
                    snaps[k] = reads;
                    if (sp.kind === "stable" && !threw) setupDone[k] = true;
                } else {
                    snaps[k] = (prev as Reads).map(([i]): [number, number] => [i, ref.ver[i]]);
                }
            }
        };
    }

    function finish(out: number, cx: ComputeContext | null, prev: Val | undefined, eq: Eq): Val {
        if (eq === "obj") {
            (cx as ComputeContext).equal(prev !== null && typeof prev === "object" && !isDefect(prev) && prev.v === out);
            return { v: out };
        }
        if (eq === "always") (cx as ComputeContext).equal(false);
        if (eq === "never") (cx as ComputeContext).equal(true);
        return out;
    }

    function body(k: number, sp: Spec, label: string, eq: Eq) {
        return (cx: unknown, prev: Val | undefined, v?: Val): Val => {
            const w = begin(k, label, sp);
            w.setCtx(cx);
            let threw = true;
            try {
                if (sp.kind === "bound") {
                    w.io.bound = () => w.bound(v as Val);
                }
                const out = evalSpec(sp, w.io);
                threw = false;
                return finish(out, cx as ComputeContext | null, prev, eq);
            } finally {
                w.done(threw);
            }
        };
    }

    const r = c.root((rc) => {
        for (let i = 0; i < NS; i++) A[i] = rc.signal(initial[i]) as Sender<Val>;
        for (let k = NS; k < N; k++) {
            const n = nodes[k] as CNode;
            const label = `compute ${k} (${n.kind}${n.eager ? " eager" : ""}${n.lazy ? " lazy" : ""} ${n.eq})`;
            const o = (n.kind === "stable" ? Mode.Stable : 0) | (n.eager ? Mode.Eager : 0) | (n.lazy ? Mode.Lazy : 0);
            const fn = body(k, n.sp, label, n.eq);
            if (n.kind === "bound") {
                A[k] = rc.draft(A[n.sp.cond] as Compute<Val>, (v: Val, cx: ComputeContext, prev: Val | undefined) => fn(cx, prev, v), void 0 as unknown as Val, o) as Sender<Val>;
            } else {
                A[k] = rc.draft((cx: ComputeContext, prev: Val | undefined) => fn(cx, prev), void 0 as unknown as Val, o) as Sender<Val>;
            }
        }
        for (let e = 0; e < effects.length; e++) {
            const ef = effects[e];
            const k = N + e;
            const label = `effect ${e} (${ef.kind}${ef.sub ? " subscribe" : ""})`;
            const fn = body(k, ef.sp, label, "none");
            if (ef.kind === "bound") {
                if (ef.sub) {
                    H[e] = rc.subscribe(A[ef.sp.cond] as Compute<Val>, (v: Val) => { seen[e] = num(fn(null, void 0, v)); });
                } else {
                    H[e] = rc.effect(A[ef.sp.cond] as Compute<Val>, (v: Val, cx: EffectContext) => { seen[e] = num(fn(cx, void 0, v)); });
                }
            } else {
                H[e] = rc.effect((cx: EffectContext) => { seen[e] = num(fn(cx, void 0)); }, ef.kind === "stable" ? Mode.Stable : void 0);
            }
        }
    });
    if (failure) throw failure;
    for (let e = 0; e < effects.length; e++) {
        if (seen[e] !== ref.seen[e]) fail(`initial effect ${e} saw ${seen[e]}, expected ${ref.seen[e]}`);
    }

    /** Bound effects and subscriptions fail over an errored or disposed dep: keep their bound chains. */
    const keep = new Set<number>();
    for (const ef of effects) {
        if (ef.kind !== "bound") continue;
        let k = ef.sp.cond;
        keep.add(k);
        while (k >= NS && (nodes[k] as CNode).kind === "bound") {
            k = (nodes[k] as CNode).sp.cond;
            keep.add(k);
        }
    }
    const NT = N + effects.length;
    let written = false;
    for (step = 0; step < steps; step++) {
        const ops: Op[] = [];
        const roll0 = rnd();
        let doBatch = false;
        if (roll0 < 0.06) {
            /** A write to a compute: alone, from outside any run. */
            const k = NS + ri(N - NS);
            if (!ref.disposed.has(k)) ops.push(["wc", k, ri(9)]);
        } else if (roll0 < 0.12) {
            const k = NS + ri(N - NS);
            if (!ref.disposed.has(k)) ops.push(["pull", k]);
        } else {
            doBatch = rnd() < 0.45;
            const count = doBatch ? 1 + ri(4) : 1;
            const used = new Set<number>();
            for (let w = 0; w < count; w++) {
                const roll = rnd();
                if (opts.dispose === true && roll < 0.05) {
                    const k = NS + ri(NT - NS);
                    if (used.has(k) || ref.disposed.has(k) || keep.has(k)) continue;
                    used.add(k);
                    ops.push(["dispose", k]);
                } else if (roll < 0.1) {
                    const i = ri(NS);
                    if (used.has(i)) continue;
                    used.add(i);
                    ops.push(["touch", i]);
                } else if (roll < 0.2) {
                    const k = NS + ri(NT - NS);
                    if (used.has(k) || ref.disposed.has(k)) continue;
                    used.add(k);
                    ops.push(["refresh", k]);
                } else {
                    const i = ri(NS);
                    if (used.has(i)) continue;
                    used.add(i);
                    ops.push(["set", i, ri(7), rnd() < 0.3 ? "upd" : "plain"]);
                }
            }
        }
        if (ops.length === 0) continue;
        if (TRACE) console.log(`step ${step} ${doBatch ? "batch " : ""}${JSON.stringify(ops)}`);
        /** A disposed dep tells nobody: bring everything up to date first, so
         *  that laziness is not observable through a disposal. */
        if (ops.some((op) => op[0] === "dispose")) {
            step -= 0.5;
            for (let k = NS; k < N; k++) {
                if (!ref.disposed.has(k)) c.peek(A[k]);
            }
            step += 0.5;
            if (failure) throw failure;
        }
        for (const op of ops) {
            if (op[0] === "set") {
                const [, i, v] = op;
                if (ref.val[i] !== v) {
                    ref.val[i] = v;
                    ref.ver[i]++;
                }
            } else if (op[0] === "touch") {
                ref.ver[op[1]]++;
            } else if (op[0] === "wc") {
                ref.write(op[1], op[2]);
            } else if (op[0] === "dispose") {
                ref.dispose(op[1]);
            } else if (op[0] === "refresh") {
                ref.forced.add(op[1]);
                pendingForce.add(op[1]);
            }
        }
        const ranComputes = ref.propagate();
        const before = runs.slice();
        let pulled: unknown = null;
        const apply = () => {
            for (const op of ops) {
                if (op[0] === "set") {
                    const [, i, v, how] = op;
                    if (how === "upd") c.set(A[i] as Signal<Val>, () => v);
                    else c.set(A[i] as Signal<Val>, v);
                } else if (op[0] === "touch") {
                    c.touch(A[op[1]] as Signal<Val>);
                } else if (op[0] === "wc") {
                    if (TRACE) console.log(`  wc: flag of ${op[1]} before: ${(A[op[1]] as unknown as { _flag: number })._flag.toString(2)}`);
                    c.set(A[op[1]] as Draft<Val>, op[2]);
                    if (TRACE) console.log(`  wc: flag of ${op[1]} after: ${(A[op[1]] as unknown as { _flag: number })._flag.toString(2)}`);
                } else if (op[0] === "pull") {
                    pulled = c.peek(A[op[1]]);
                } else if (op[0] === "dispose") {
                    const k = op[1];
                    c.dispose(k < N ? (A[k] as Compute<Val>) : H[k - N]);
                } else {
                    const k = op[1];
                    c.refresh(k < N ? (A[k] as Compute<Val>) : H[k - N]);
                }
            }
        };
        try {
            if (doBatch) c.batch(apply);
            else apply();
        } catch (e) {
            if (failure) throw failure;
            fail(`step ${step} (${JSON.stringify(ops)}) threw ${e && (e.message || (e.error && (e.error.message || JSON.stringify(e.error))))}`);
        }
        if (failure) throw failure;
        if (ops[0][0] === "pull") {
            const k = ops[0][1];
            const want = ref.val[k];
            if (isDefect(pulled) ? want !== ERR : want === ERR || num(pulled) !== num(want)) {
                fail(`pull of ${k} gave ${isDefect(pulled) ? "ERR" : num(pulled)}, expected ${want === ERR ? "ERR" : num(want)} in step ${step}`);
            }
        }
        for (let e = 0; e < effects.length; e++) {
            const k = N + e;
            const ran = (runs[k] || 0) - (before[k] || 0);
            const want = ref.ranEffects.has(e) ? 1 : 0;
            if (ran !== want) fail(`effect ${e} ran ${ran} times in step ${step}, expected ${want} (ops ${JSON.stringify(ops)})`);
            if (want && seen[e] !== ref.seen[e]) fail(`effect ${e} saw ${seen[e]}, expected ${ref.seen[e]} in step ${step}`);
        }
        for (let k = NS; k < N; k++) {
            const n = nodes[k] as CNode;
            if (!n.eager || ref.disposed.has(k)) continue;
            const ran = (runs[k] || 0) - (before[k] || 0);
            const skipped = n.kind === "bound" && (ref.val[n.sp.cond] === ERR || ref.val[n.sp.cond] === DISP);
            const want = ranComputes.has(k) && !skipped ? 1 : 0;
            if (ran !== want) fail(`eager compute ${k} ran ${ran} times in step ${step}, expected ${want} (ops ${JSON.stringify(ops)})`);
        }
        /** A written compute keeps the write until a dep changes, and a lazy
         *  dep that changes and changes back before anyone reads it never
         *  changed: after a write, pull everything every step, as for a
         *  disposal, so that laziness is not observable. */
        if (ops[0][0] === "wc") written = true;
        const all = rnd() < 0.25 || ref.disposed.size > 0 || written;
        const some = all ? 0 : ri(3);
        const check = (k: number) => {
            if (ref.disposed.has(k)) {
                if (!A[k].is(Status.Disposed)) fail(`compute ${k} is not disposed after dispose()`);
                return;
            }
            if (TRACE) {
                const n = A[k] as unknown as { _flag: number; _dep1: unknown; _sub1: unknown; _subs: unknown[] | null; _time: number; _ctime: number };
                const idx = (x: unknown) => A.indexOf(x as Sender<Val>);
                console.log(`  before peek ${k}: flag ${n._flag.toString(2)} dep1 ${idx(n._dep1)} time ${n._time} ctime ${n._ctime}`);
                const d = A[(nodes[k] as CNode).sp.cond] as unknown as typeof n;
                console.log(`  its cond ${(nodes[k] as CNode).sp.cond}: flag ${d._flag.toString(2)} sub1 ${idx(d._sub1)} subs ${d._subs && d._subs.map((x, j) => j % 2 ? x : idx(x))} ctime ${d._ctime}`);
            }
            const v = c.peek(A[k]);
            const want = ref.val[k];
            if (isDefect(v) ? want !== ERR : want === ERR || num(v) !== num(want)) {
                fail(`compute ${k} peeks ${isDefect(v) ? "ERR" : num(v)}, expected ${want === ERR ? "ERR" : num(want)} after step ${step}`);
            }
        };
        if (all) {
            for (let k = NS; k < N; k++) check(k);
        } else {
            for (let s = 0; s < some; s++) check(NS + ri(N - NS));
        }
        if (failure) throw failure;
    }
    c.dispose(r);
    for (let k = NS; k < N; k++) {
        if (!A[k].is(Status.Disposed)) fail(`compute ${k} not disposed with its root`);
    }
}

/* ------------------------------------------------------------------ */
/* Deep vs shallow: the iterative walks must act as recursion does.    */
/* ------------------------------------------------------------------ */

interface DNode { cond: number; progs: number[][]; eager: boolean; lazy: boolean; eq: "none" | "never" | "always"; m: number }
interface DEff { cond: number; progs: number[][]; sub: boolean }

/**
 * Builds one random graph twice: shallow, where node i < NS is a signal,
 * and deep, where it is the end of a chain of `depth` identity computes
 * over that signal. Runs the same steps on both, and compares the order
 * in which the graph's computes and effects run, and their values.
 */
function deepVsShallow(seed: number, steps: number, depth: number) {
    const rnd = mulberry32(seed);
    const ri = (n: number) => Math.floor(rnd() * n);
    const NS = 2 + ri(3);
    const NC = 4 + ri(20);
    const N = NS + NC;
    const dn: DNode[] = [];
    for (let j = 0; j < NC; j++) {
        const index = NS + j;
        const np = 1 + ri(3);
        const progs: number[][] = [];
        for (let p = 0; p < np; p++) {
            const prog: number[] = [];
            for (let k = 0, n = ri(5); k < n; k++) prog.push(ri(index));
            progs.push(prog);
        }
        const er = rnd();
        dn.push({ cond: ri(index), progs, eager: rnd() < 0.25, lazy: rnd() < 0.1, eq: er < 0.1 ? "never" : er < 0.2 ? "always" : "none", m: 3 + ri(8) });
    }
    const de: DEff[] = [];
    for (let e = 0, ne = 1 + ri(5); e < ne; e++) {
        const progs: number[][] = [];
        for (let p = 0, np = 1 + ri(2); p < np; p++) {
            const prog: number[] = [];
            for (let k = 0, n = ri(4); k < n; k++) prog.push(ri(N));
            progs.push(prog);
        }
        de.push({ cond: ri(N), progs, sub: rnd() < 0.3 });
    }
    const initial: number[] = [];
    for (let i = 0; i < NS; i++) initial[i] = ri(5);
    if (TRACE) {
        console.log("NS", NS, "initial", initial);
        dn.forEach((n, j) => console.log("c" + (NS + j), JSON.stringify(n)));
        de.forEach((n, e) => console.log("e" + e, JSON.stringify(n)));
    }
    type Step = { batch: boolean; ops: (["set", number, number] | ["refresh", number] | ["pull", number])[] };
    const plan: Step[] = [];
    for (let s = 0; s < steps; s++) {
        const batch = rnd() < 0.4;
        const ops: Step["ops"] = [];
        for (let w = 0, n = batch ? 1 + ri(3) : 1; w < n; w++) {
            const r = rnd();
            if (r < 0.12) ops.push(["refresh", NS + ri(NC + de.length)]);
            else if (r < 0.2 && !batch) ops.push(["pull", NS + ri(NC)]);
            else {
                /** One write per signal a tick: a change and a change back both
                 *  notify, where the identity chain of the deep copy absorbs it. */
                const i = ri(NS);
                if (!ops.some((o) => o[0] === "set" && o[1] === i)) ops.push(["set", i, ri(5)]);
            }
        }
        plan.push({ batch, ops });
    }

    function build(deepen: boolean) {
        const log: string[] = [];
        const sig: Signal<number>[] = [];
        const A: Compute<number>[] = [];
        const H: (Effect | Subscribe)[] = [];
        const root = c.root((rc) => {
            const src: Sender<number>[] = [];
            for (let i = 0; i < NS; i++) {
                sig[i] = rc.signal(initial[i]);
                let end: Sender<number> = sig[i];
                /** Both copies read each signal through identity computes, so a
                 *  write reaches the graph as a pending mark in both: a node a
                 *  signal marks stale skips the dep check that pulls lazy deps. */
                {
                    for (let d = 0, n = deepen ? depth : 2; d < n; d++) {
                        end = rc.compute(end as Compute<number>, (v: number) => v);
                    }
                }
                src[i] = end;
            }
            const at = (i: number): Sender<number> => (i < NS ? src[i] : A[i - NS]);
            for (let j = 0; j < NC; j++) {
                const n = dn[j];
                const k = NS + j;
                A[j] = rc.compute((cx: ComputeReader) => {
                    const cv = cx.get(at(n.cond));
                    let acc = cv;
                    const prog = n.progs[mod(cv, n.progs.length)];
                    for (let q = 0; q < prog.length; q++) acc += cx.get(at(prog[q])) * (q + 2);
                    const out = mod(acc, n.m);
                    log.push(`c${k}=${out}`);
                    if (n.eq === "never") cx.equal(true);
                    if (n.eq === "always") cx.equal(false);
                    return out;
                }, 0, (n.eager ? Mode.Eager : 0) | (n.lazy ? Mode.Lazy : 0));
            }
            for (let e = 0; e < de.length; e++) {
                const ef = de[e];
                if (ef.sub) {
                    H[e] = rc.subscribe(at(ef.cond) as Compute<number>, (v: number) => { log.push(`s${e}=${v}`); });
                } else {
                    H[e] = rc.effect((cx: EffectContext) => {
                        const cv = cx.get(at(ef.cond));
                        let acc = cv;
                        const prog = ef.progs[mod(cv, ef.progs.length)];
                        for (let q = 0; q < prog.length; q++) acc += cx.get(at(prog[q]));
                        log.push(`e${e}=${acc}`);
                    });
                }
            }
        });
        return { log, sig, A, H, root };
    }
    const sh = build(false);
    const dp = build(true);
    const fail = (m: string): never => {
        throw new Error(`deep seed ${seed}: ${m}`);
    };
    const same = (label: string) => {
        if (TRACE) console.log(label, "|", sh.log.join(" "), "|", dp.log.join(" "));
        if (sh.log.join() !== dp.log.join()) {
            fail(`${label}: shallow ran [${sh.log.join(" ")}], deep ran [${dp.log.join(" ")}]`);
        }
        sh.log.length = dp.log.length = 0;
    };
    same("creation");
    for (let s = 0; s < plan.length; s++) {
        const st = plan[s];
        for (const x of [sh, dp]) {
            const apply = () => {
                for (const op of st.ops) {
                    if (op[0] === "set") c.set(x.sig[op[1]], op[2]);
                    else if (op[0] === "pull") x.log.push(`pull${op[1]}=${c.peek(x.A[op[1] - NS])}`);
                    else {
                        const k = op[1];
                        c.refresh(k < N ? x.A[k - NS] : x.H[k - N]);
                    }
                }
            };
            if (st.batch) c.batch(apply);
            else apply();
        }
        same(`step ${s} ${JSON.stringify(st)}`);
        if (s % 5 === 4) {
            for (let j = 0; j < NC; j++) {
                const a = c.peek(sh.A[j]), b = c.peek(dp.A[j]);
                if (a !== b) fail(`compute ${NS + j} is ${a} shallow, ${b} deep after step ${s}`);
            }
            same(`pulls after step ${s}`);
        }
    }
    c.dispose(sh.root);
    c.dispose(dp.root);
}

/** GRAPH_SCALE=k runs k times as many seeds, from a later start: for long hunts. */
const SCALE = typeof process !== "undefined" && process.env.GRAPH_SCALE !== void 0 ? +process.env.GRAPH_SCALE : 1;

function many(n: number, f: (i: number) => void) {
    const failures: string[] = [];
    const start = SCALE === 1 ? 1 : n + 1;
    for (let i = start; i < start + n * SCALE; i++) {
        try {
            f(i);
        } catch (e) {
            failures.push(String(msg(e)));
            if (failures.length > 4) break;
        }
    }
    return failures;
}

const ONE = typeof process !== "undefined" ? process.env.GRAPH_SEED : void 0;
if (ONE !== void 0) {
    test("one seed", () => {
        const [kind, seed] = ONE.split(":");
        const o: Opts = kind === "chain" ? { chain: true } : kind === "dispose" ? { dispose: true } : kind === "wide" ? { wide: true } : {};
        if (kind === "deep") deepVsShallow(+seed, 30, 300);
        else fuzzGraph(+seed, 50, o);
    });
}

describe("graph fuzz: dynamic reads against an eager model", () => {
    test("1000 graphs whose reads reorder, repeat, skip, grow and shrink, 50 steps", () => {
        expect(many(1000, (i) => fuzzGraph(i * 7717, 50))).toEqual([]);
    });
    test("wide programs, past LINK_SCAN, 300 graphs", () => {
        expect(many(300, (i) => fuzzGraph(i * 1301 + 5, 40, { wide: true }))).toEqual([]);
    });
    test("with disposals of computes and effects, 600 graphs", () => {
        expect(many(600, (i) => fuzzGraph(i * 9973 + 1, 50, { dispose: true }))).toEqual([]);
    });
    test("chains of 300-800 computes with diamonds, eager and lazy links, 60 graphs", () => {
        expect(many(60, (i) => fuzzGraph(i * 104729 + 3, 30, { chain: true }))).toEqual([]);
    });
    test("chains of 300-800 computes, with disposals, 40 graphs", () => {
        expect(many(40, (i) => fuzzGraph(i * 15485863 + 9, 25, { chain: true, dispose: true }))).toEqual([]);
    });
});

describe("graph fuzz: past NOTIFY_DEPTH the walks act as recursion does", () => {
    test("300 graphs, each built behind 2-deep and 300-deep chains: same run order", () => {
        expect(many(300, (i) => deepVsShallow(i * 31 + 7, 30, 300))).toEqual([]);
    });
    test("200 graphs behind chains of 240-270: the switch to the iterative walk falls inside the graph", () => {
        expect(many(200, (i) => deepVsShallow(i * 131 + 11, 30, 240 + (i % 31)))).toEqual([]);
    });
});
