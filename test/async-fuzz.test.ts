import { describe, test, expect, deferred } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Signal, Step, Task, TaskReader } from "#anod";
import type { Deferred } from "#test-runner";

/** A task's dep: a signal it reads, or an earlier task it waits on. */
type Dep = { sig: true; n: Signal<number>; idx: number } | { sig: false; n: Task<number, undefined>; idx: number };
type Spec = { node: Task<number, undefined>; deps: Dep[]; id: number };
/** A reader of two tasks, and the last pair it saw. */
type Rec = { a: Spec; b: Spec; last: unknown };
type Run = Step<number> | PromiseLike<number>;

/**
 * Seeded random async graphs: whatever order the writes, refreshes,
 * pulls and resolutions come in, every task ends with the value
 * computed from scratch, and every run ends exactly once.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};
const macro = () => new Promise<void>((r) => setTimeout(r, 0));


/**
 * A seeded random graph of tasks over signals and earlier tasks, read by
 * spawns, effects and callback spawns. Random writes, batches, refreshes,
 * pulls and promise resolutions in random order; once everything has
 * settled, every task must hold the value computed from scratch, and every
 * reader must have seen the final values. Kinds: 0 a chain of steps, one per
 * task dep, 2 sync, 3 an array step after a step, 5 a soft c.shield(), 6 setup
 * form, 7 a chain of steps whose last returns a thenable, 8 a fn that returns
 * a thenable.
 */
async function fuzz(seed: number) {
	let x = seed >>> 0 || 1;
	const R = () => {
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		return x / 4294967296;
	};
	const ri = (n: number) => Math.floor(R() * n);
	const pending: (() => void)[] = [];
	const delay = () => new Promise<void>((res) => pending.push(() => res()));
	/** A task read before its first load settles gives undefined: the model reads it the same. */
	const comb = (vals: readonly (number | undefined)[], id: number) => (vals as number[]).reduce((a, b) => (a * 7 + b) % 100003, id);
	const KINDS = [0, 2, 3, 5, 6, 7, 8];
	/** Reads deps in order, a signal with c.get(), a task as a step, then
	 *  ends with last(c, vals). */
	const chain = (c: TaskReader, deps: Dep[], last: (c: TaskReader, vals: number[]) => Run) => {
		const vals: number[] = [];
		const next = (k: number): Run => {
			for (; k < deps.length; k++) {
				const d = deps[k];
				if (!d.sig) {
					return c.suspend(d.n, (v) => {
						vals.push(v);
						return next(k + 1);
					});
				}
				vals.push(c.get(d.n));
			}
			return last(c, vals);
		};
		return next(0);
	};
	const NS = 2 + ri(3);
	const NT = 3 + ri(6);
	const sigs: Signal<number>[] = [];
	for (let i = 0; i < NS; i++) {
		sigs.push(c.signal(ri(5)));
	}
	const specs: Spec[] = [];
	const recs: Rec[] = [];
	const errors: unknown[] = [];
	const r = c.root((rc) => {
		rc.recover((e) => {
			errors.push(e);
		});
		for (let i = 0; i < NT; i++) {
			const deps: Dep[] = [];
			const nd = 1 + ri(3);
			for (let k = 0; k < nd; k++) {
				const j = ri(NS + i);
				if (!deps.some((d) => d.idx === j)) {
					deps.push(j < NS ? { sig: true, n: sigs[j], idx: j } : { sig: false, n: specs[j - NS].node, idx: j });
				}
			}
			const kind = KINDS[ri(KINDS.length)];
			const opt = R() < 0.2 ? Mode.Stable : R() < 0.2 ? Mode.Eager : void 0;
			const id = i + 1;
			let fn!: (c: TaskReader) => Run | number | void;
			if (kind === 0) {
				fn = (c) => chain(c, deps, (c, vals) => c.suspend(delay(), () => comb(vals, id)));
			} else if (kind === 2) {
				fn = (c) => comb(deps.map((d) => c.get(d.n)), id);
			} else if (kind === 3) {
				fn = (c) => c.suspend(delay(), () => c.suspend(deps.map((d) => d.n), (vs) => comb(vs, id)));
			} else if (kind === 5) {
				fn = (c) => {
					const vals = deps.map((d) => (d.sig ? c.get(d.n) : 0));
					c.shield();
					return c.suspend(delay(), () =>
						c.suspend(deps.filter((d) => !d.sig).map((d) => d.n), (tasks) => {
							let k = 0;
							return comb(deps.map((d, i) => (d.sig ? vals[i] : tasks[k++])), id);
						})
					);
				};
			} else if (kind === 6) {
				fn = (c) => {
					const vals = deps.map((d) => c.get(d.n));
					c.suspend<number>((res) => {
						pending.push(() => res(comb(vals, id)));
					});
				};
			} else if (kind === 7) {
				fn = (c) => chain(c, deps, (c, vals) => delay().then(() => comb(vals, id)));
			} else {
				fn = (c) => {
					const vals = deps.map((d) => c.get(d.n));
					return delay().then(() => comb(vals, id));
				};
			}
			specs.push({ node: rc.task<number>(fn, void 0, opt), deps, id });
		}
		const NE = 1 + ri(3);
		for (let e = 0; e < NE; e++) {
			const a = specs[ri(NT)];
			const b = specs[ri(NT)];
			const rec: Rec = { a, b, last: null };
			recs.push(rec);
			const ek = ri(4);
			if (ek === 0) {
				rc.spawn((c) => {
					c.suspend(a.node, (av) => {
						c.suspend(b.node, (bv) => {
							rec.last = [av, bv];
						});
					});
				});
			} else if (ek === 1) {
				rc.effect((c) => {
					rec.last = c.loading([a.node, b.node]) ? "pending" : [c.get(a.node), c.get(b.node)];
				});
			} else if (ek === 2) {
				rc.spawn((c) => {
					c.suspend([a.node, b.node], (v) => {
						rec.last = v;
					});
				});
			} else {
				rc.spawn((c) => {
					c.shield();
					c.suspend(a.node, () => {
						c.suspend(delay(), () => {
							c.suspend(b.node, (bv) => {
								rec.last = [c.get(a.node), bv];
							});
						});
					});
				});
			}
		}
	});
	const steps = 20 + ri(40);
	for (let st = 0; st < steps; st++) {
		const a = ri(10);
		try {
			if (a < 3) {
				c.set(sigs[ri(NS)], ri(5));
			} else if (a < 4) {
				const j = ri(NS);
				const v = ri(5);
				const k = ri(NS);
				const w = ri(5);
				c.batch(() => {
					c.set(sigs[j], v);
					c.set(sigs[k], w);
				});
			} else if (a < 5) {
				c.refresh(specs[ri(NT)].node);
			} else if (a < 6) {
				c.peek(specs[ri(NT)].node);
			} else if (pending.length) {
				pending.splice(ri(pending.length), 1)[0]();
			}
			if (R() < 0.5) {
				await settle(3);
			}
		} catch (e) {
			errors.push(e);
		}
	}
	for (let round = 0; round < 60; round++) {
		await macro();
		try {
			for (const s of specs) {
				c.peek(s.node);
			}
		} catch (e) {
			errors.push(e);
		}
		await macro();
		if (pending.length === 0 && specs.every((s) => !s.node.is(Status.Loading))) {
			break;
		}
		while (pending.length) {
			pending.splice(ri(pending.length), 1)[0]();
			await settle(2);
		}
	}
	const exp: number[] = [];
	for (const s of specs) {
		exp.push(comb(s.deps.map((d) => (d.sig ? c.peek(sigs[d.idx]) : exp[d.idx - NS])), s.id));
	}
	const problems: string[] = [];
	specs.forEach((s, i) => {
		if (s.node.is(Status.Loading) || s.node.is(Status.Error) || c.peek(s.node) !== exp[i]) {
			problems.push(`T${i}`);
		}
	});
	recs.forEach((rec, k) => {
		const want = [exp[specs.indexOf(rec.a)], exp[specs.indexOf(rec.b)]];
		if (JSON.stringify(rec.last) !== JSON.stringify(want)) {
			problems.push(`E${k}`);
		}
	});
	if (errors.length) {
		problems.push("errors");
	}
	c.dispose(r);
	return problems;
}

describe("seeded random async graphs", () => {
	test("tasks, spawns and readers end consistent after random writes, refreshes and resolutions (seeds 1-120)", async () => {
		const bad: string[] = [];
		for (let seed = 1; seed <= 120; seed++) {
			const p = await fuzz(seed);
			if (p.length) {
				bad.push(seed + ": " + p.join(","));
			}
		}
		expect(bad).toEqual([]);
	}, 30000);

	// CALLBACK BUG: found by running the ported fuzz past seed 120 (seeds
	// 1-1500 fail only here). T1 (kind 3, Stable) waits on [s0, T0] in a
	// step; T3 (kind 6, setup form, Eager) reads T0 and T1. When T0 settles,
	// T3 runs (activation A, reads T1 still loading: 129), then T1's array
	// step delivers (113) and T3 runs again (B). B's resolve settles T3 with
	// 365, then A's stale resolve lands and settles it with 381: expected
	// T3 365 (and readers E0, E1 seeing it), actual 381. With kind 3 as the
	// async fn (or with its array suspend as a promise), the seed passes.
	test("seed 1415: a stale setup-form resolve does not settle a re-run task", async () => {
		expect(await fuzz(1415)).toEqual([]);
	});
});


describe("randomized: every activation ends exactly once", () => {
	function rng(seed: number) {
		let x = seed >>> 0 || 1;
		return () => {
			x ^= x << 13;
			x ^= x >>> 17;
			x ^= x << 5;
			return (x >>> 0) / 4294967296;
		};
	}

	for (const form of ["promise", "chain", "callback", "setup", "array"]) {
		test(`spawn waiting through the ${form} form: each run finalizes once, and only the newest run completes`, async () => {
			for (let seed = 1; seed <= 25; seed++) {
				const rand = rng(seed * 7919);
				const s = c.signal(0);
				const finals = new Map<number, number>();
				const completed: (string | number)[] = [];
				const pending: { n: number; d: Deferred<number>; kind: string }[] = [];
				let latest = -1;
				const r = c.root((r) => {
					/** One gated task per run, so the task form re-runs too. */
					const src = r.task((cx) => {
						const n = cx.get(s);
						const d = deferred<number>();
						pending.push({ n, d, kind: "task" });
						return cx.suspend(d.promise, (v) => v);
					});
					r.spawn((cx) => {
						const n = cx.get(s);
						latest = n;
						cx.defer(() => finals.set(n, (finals.get(n) || 0) + 1));
						if (form === "promise") {
							const d = deferred<number>();
							pending.push({ n, d, kind: "own" });
							cx.suspend(d.promise, (v) => {
								completed.push(n === latest ? n : "STALE" + n);
							});
							return;
						}
						if (form === "chain") {
							/** A task step, then a promise step. */
							cx.suspend(src, () => {
								const d = deferred<number>();
								pending.push({ n, d, kind: "own" });
								cx.suspend(d.promise, () => {
									completed.push(n === latest ? n : "STALE" + n);
								});
							});
							return;
						}
						if (form === "callback") {
							cx.suspend(src, () => {
								completed.push(n === latest ? n : "STALE" + n);
							});
							return;
						}
						if (form === "array") {
							const d = deferred<number>();
							pending.push({ n, d, kind: "own" });
							cx.suspend([src, d.promise], () => {
								completed.push(n === latest ? n : "STALE" + n);
							});
							return;
						}
						cx.suspend<void>((res) => {
							const d = deferred<number>();
							pending.push({ n, d, kind: "own" });
							d.promise.then(() => {
								res();
							});
						});
						completed.push("sync" + n);
					});
				});
				for (let step = 0; step < 12; step++) {
					const roll = rand();
					if (roll < 0.35) {
						c.set(s, c.peek(s) + 1);
					} else if (pending.length > 0) {
						const i = Math.floor(rand() * pending.length);
						const p = pending.splice(i, 1)[0];
						p.d.resolve(p.n);
					}
					/** Each subscription at quiescence. */
					await settle();
				}
				while (pending.length > 0) {
					pending.shift()!.d.resolve(-1);
					await settle();
				}
				await settle();
				c.dispose(r);
				for (const [n, count] of finals) {
					expect(`seed ${seed} run ${n}: ${count}`).toBe(`seed ${seed} run ${n}: 1`);
				}
				/** A run completes only while it is the newest, and at most once. */
				const stale = completed.filter((x) => typeof x === "string" && x.startsWith("STALE"));
				expect(`seed ${seed}: ${stale}`).toBe(`seed ${seed}: `);
				const done = completed.filter((x) => typeof x === "number");
				expect(`seed ${seed}: ${done.length}`).toBe(`seed ${seed}: ${new Set(done).size}`);
			}
		});
	}
});
