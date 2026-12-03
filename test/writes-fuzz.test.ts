import { describe, test, expect } from "#test-runner";
import { c, Mode, Defect } from "#anod";
import type { Compute, ReadonlySignal, Signal, Draft } from "#anod";
import type { Toucher } from "#anod-internal";

/* Fuzz: one tick of mixed writes, updaters and touches.                 */
/* -------------------------------------------------------------------- */

/**
 * Each graph has signals that hold boxes, a "fail" signal per compute,
 * and writable computes over a few signals and their fail signal (a
 * compute throws while its fail signal is true). One effect reads every
 * watched compute. A step is one tick: from idle as a single call, in a
 * c.batch(), from an effect's run, or from the run of a compute pulled
 * from outside. It mixes, on signals and computes, several per node:
 * plain values, updaters, c.touch(x, fn) and c.touch(x), and writes to
 * the fail signals.
 *
 * The model is what basics.md promises:
 * - each write lands on its own, in the order made; an updater and a
 *   touch fn run on the value the writes queued before them left;
 * - an updater or a touch fn on a failed compute gets the value it had
 *   before it failed, and replaces the error; a touch without fn leaves it;
 * - a compute is brought up to date before it is written, and a dep that
 *   changes in the same tick runs its fn again, with the written value as
 *   prev (the fn here ignores prev);
 * - the effect runs once per tick at most, and sees the whole tick.
 *
 * Checked: what every updater and touch fn was given, every value after
 * the tick, what the effect saw, and that it ran at most once. Tasks are
 * left out: test/write-order.test.ts pins their touches among their
 * writes.
 */

/** What reads: the global c, or a run's context. */
type Reads = { get<T>(sender: ReadonlySignal<T>): T };

function mulberry32(a: number) {
	return function () {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

type Box = { v: number };
type Op =
	| { k: "sval"; i: number; v: number }
	| { k: "supd"; i: number; d: number }
	| { k: "stouch"; i: number; d: number }
	| { k: "spoke"; i: number }
	| { k: "mval"; j: number; v: number }
	| { k: "mupd"; j: number; d: number }
	| { k: "mtouch"; j: number; d: number }
	| { k: "mpoke"; j: number }
	| { k: "fail"; j: number; on: boolean };

/** A compute in the model: the value it last computed or was written,
 *  whether that run failed (val is then the value before), and whether a
 *  dep changed since, so the next read runs it. */
interface MState { val: number; failed: boolean; stale: boolean }

function runFuzz(seed: number, steps: number): string[] {
	const rnd = mulberry32(seed);
	const ri = (n: number) => Math.floor(rnd() * n);
	const failures: string[] = [];
	const NS = 2 + ri(3);
	const NM = 1 + ri(3);
	const mdeps: number[][] = [];
	for (let j = 0; j < NM; j++) {
		const d: number[] = [];
		const n = 1 + ri(Math.min(2, NS));
		while (d.length < n) {
			const x = ri(NS);
			if (!d.includes(x)) {
				d.push(x);
			}
		}
		mdeps.push(d);
	}
	/* The model. */
	const sv: number[] = [];
	for (let i = 0; i < NS; i++) {
		sv.push(i * 100);
	}
	const fv: boolean[] = new Array(NM).fill(false);
	const derive = (j: number) => mdeps[j].reduce((a, i) => a + sv[i], 1000 * (j + 1));
	const ms: MState[] = [];
	for (let j = 0; j < NM; j++) {
		ms.push({ val: derive(j), failed: false, stale: false });
	}
	/** A read, or a write, brings a compute up to date: a run that fails
	 *  keeps the value it had. */
	const resolve = (j: number) => {
		const m = ms[j];
		if (m.stale) {
			m.stale = false;
			if (fv[j]) {
				m.failed = true;
			} else {
				m.val = derive(j);
				m.failed = false;
			}
		}
	};
	/* The graph. */
	const S: Signal<Box>[] = sv.map((v) => c.signal({ v }));
	const F: Signal<boolean>[] = fv.map((v) => c.signal(v));
	const M: Draft<Box>[] = [];
	for (let j = 0; j < NM; j++) {
		const jj = j;
		M.push(c.draft((cx) => {
			const fail = cx.get(F[jj]);
			let sum = 1000 * (jj + 1);
			for (const i of mdeps[jj]) {
				sum += cx.get(S[i]).v;
			}
			if (fail) {
				throw new Error("fail" + jj);
			}
			return { v: sum };
		}));
	}
	const go = c.signal(0);
	let effRuns = 0;
	let seen: string[] = [];
	const watched: boolean[] = [];
	for (let j = 0; j < NM; j++) {
		watched.push(rnd() < 0.6);
	}
	const snap = (cx: Reads, all = true, read: boolean[] | null = null) => {
		const out: string[] = [];
		for (let i = 0; i < NS; i++) {
			out.push("s" + i + "=" + cx.get(S[i]).v);
		}
		for (let j = 0; j < NM; j++) {
			if (read !== null && !read[j]) {
				out.push("skip");
				continue;
			}
			if (!all && !watched[j]) {
				out.push("m" + j + "=unread");
				continue;
			}
			try {
				const m: unknown = cx.get(M[j]);
				out.push("m" + j + "=" + (m instanceof Defect ? "err" : (m as Box).v));
			} catch (e) {
				out.push("m" + j + "=err");
			}
		}
		return out;
	};
	let pending: Op[] = [];
	let given: string[] = [];
	const apply = (cx: Toucher, op: Op) => {
		switch (op.k) {
			case "sval": cx.set(S[op.i], { v: op.v }); break;
			case "supd": cx.set(S[op.i], (p: Box) => { given.push("supd s" + op.i + ":" + p.v); return { v: p.v + op.d }; }); break;
			case "stouch": cx.touch(S[op.i], (p: Box) => { given.push("stouch s" + op.i + ":" + p.v); p.v += op.d; }); break;
			case "spoke": cx.touch(S[op.i]); break;
			case "mval": cx.set(M[op.j], { v: op.v }); break;
			case "mupd": cx.set(M[op.j], (p: Box) => { given.push("mupd m" + op.j + ":" + p.v); return { v: p.v + op.d }; }); break;
			case "mtouch": cx.touch(M[op.j], (p: Box) => { given.push("mtouch m" + op.j + ":" + p.v); p.v += op.d; }); break;
			case "mpoke": cx.touch(M[op.j]); break;
			case "fail": cx.set(F[op.j], op.on); break;
		}
	};
	const r = c.root((rc) => {
		rc.effect((cx) => {
			effRuns++;
			seen = snap(cx, false);
		});
		rc.effect(go, (_v, cx) => {
			const ops = pending;
			pending = [];
			for (const op of ops) {
				apply(cx, op);
			}
		}, Mode.Lazy /* waits for the first change */);
	});
	/** A compute that writes in its run, pulled from outside. */
	const go2 = c.signal(0);
	const writer = c.compute(go2, (_v, cx) => {
		const ops = pending;
		pending = [];
		for (const op of ops) {
			apply(cx, op);
		}
		return _v;
	}, void 0, Mode.Lazy);
	/* The model of one tick. */
	const modelTick = (ops: Op[]) => {
		const exp: string[] = [];
		const depChanged: boolean[] = new Array(NM).fill(false);
		const markS = (i: number) => {
			for (let j = 0; j < NM; j++) {
				if (mdeps[j].includes(i)) {
					depChanged[j] = true;
				}
			}
		};
		/** The first write of a compute in the tick brings it up to date,
		 *  on the graph before the tick: nothing has landed yet. */
		for (const op of ops) {
			if (op.k === "mval" || op.k === "mupd" || op.k === "mtouch") {
				resolve(op.j);
			}
		}
		for (const op of ops) {
			switch (op.k) {
				case "sval": sv[op.i] = op.v; markS(op.i); break;
				case "supd": exp.push("supd s" + op.i + ":" + sv[op.i]); sv[op.i] += op.d; markS(op.i); break;
				case "stouch": exp.push("stouch s" + op.i + ":" + sv[op.i]); sv[op.i] += op.d; markS(op.i); break;
				case "spoke": markS(op.i); break;
				case "mval": ms[op.j].val = op.v; ms[op.j].failed = false; break;
				case "mupd": exp.push("mupd m" + op.j + ":" + ms[op.j].val); ms[op.j].val += op.d; ms[op.j].failed = false; break;
				case "mtouch": exp.push("mtouch m" + op.j + ":" + ms[op.j].val); ms[op.j].val += op.d; ms[op.j].failed = false; break;
				case "mpoke": break;
				case "fail": if (fv[op.j] !== op.on) { fv[op.j] = op.on; depChanged[op.j] = true; } break;
			}
		}
		for (let j = 0; j < NM; j++) {
			if (depChanged[j]) {
				ms[j].stale = true;
			}
			/** The effect reads it. */
			if (watched[j]) {
				resolve(j);
			}
		}
		return exp;
	};
	const randomOp = (): Op => {
		const k = ri(9);
		const i = ri(NS);
		const j = ri(NM);
		const d = 1 + ri(9);
		switch (k) {
			case 0: return { k: "sval", i, v: 10000 + ri(1000) };
			case 1: return { k: "supd", i, d };
			case 2: return { k: "stouch", i, d };
			case 3: return { k: "spoke", i };
			case 4: return { k: "mval", j, v: 50000 + ri(1000) };
			case 5: return { k: "mupd", j, d };
			case 6: return { k: "mtouch", j, d };
			case 7: return { k: "mpoke", j };
			default: return { k: "fail", j, on: rnd() < 0.4 };
		}
	};
	try {
		for (let step = 0; step < steps; step++) {
			const mode = ri(4);
			const ops: Op[] = [];
			const n = mode === 0 ? 1 : 1 + ri(6);
			for (let q = 0; q < n; q++) {
				ops.push(randomOp());
			}
			given = [];
			const before = effRuns;
			const exp = modelTick(ops);
			if (mode === 0) {
				apply(c, ops[0]);
			} else if (mode === 1) {
				c.batch((cx) => {
					for (const op of ops) {
						apply(cx, op);
					}
				});
			} else if (mode === 2) {
				pending = ops;
				c.set(go, step + 1);
			} else {
				pending = ops;
				c.set(go2, step + 1);
				c.peek(writer);
			}
			const where = `seed ${seed} step ${step} mode ${mode} ops ${JSON.stringify(ops)}`;
			if (given.join("|") !== exp.join("|")) {
				failures.push(`${where}: fns were given ${given.join(",")}, expected ${exp.join(",")}`);
			}
			const peeked: boolean[] = [];
			for (let j = 0; j < NM; j++) {
				peeked.push(watched[j] || rnd() < 0.5);
				if (peeked[j]) {
					resolve(j);
				}
			}
			const truth: string[] = [];
			for (let i = 0; i < NS; i++) {
				truth.push("s" + i + "=" + sv[i]);
			}
			for (let j = 0; j < NM; j++) {
				truth.push("m" + j + "=" + (ms[j].failed ? "err" : ms[j].val));
			}
			/** An unread compute is read from outside only now and then,
			 *  so the next tick finds it stale. */
			const now = snap(c, true, peeked);
			const peekTruth = truth.map((t, x) => (x >= NS && !peeked[x - NS] ? "skip" : t));
			if (now.join(",") !== peekTruth.join(",")) {
				failures.push(`${where}: values ${now.join(",")}, expected ${peekTruth.join(",")}`);
			}
			const seenTruth = truth.map((t, x) => (x >= NS && !watched[x - NS] ? "m" + (x - NS) + "=unread" : t));
			if (seen.join(",") !== seenTruth.join(",")) {
				failures.push(`${where}: the effect saw ${seen.join(",")}, expected ${truth.join(",")}`);
			}
			if (effRuns - before > 1) {
				failures.push(`${where}: the effect ran ${effRuns - before} times`);
			}
			if (failures.length > 0) {
				break;
			}
		}
	} catch (err) {
		failures.push(`seed ${seed}: threw ${String(err)}`);
	}
	c.dispose(r);
	return failures;
}

describe("fuzz: mixed writes, updaters and touches in one tick", () => {
	test("every fn gets what the writes before it left, and the tick lands whole", () => {
		const failures: string[] = [];
		for (let seed = 1; seed <= 3000 && failures.length === 0; seed++) {
			failures.push(...runFuzz(seed, 40));
		}
		expect(failures.slice(0, 3)).toEqual([]);
	});
});
