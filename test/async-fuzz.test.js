import { describe, test, expect } from "#test-runner";
import { signal, root, c, Mode, Status } from "#anod";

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
const macro = () => new Promise((r) => setTimeout(r, 0));

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * A seeded random graph of tasks over signals and earlier tasks, read by
 * spawns, effects and callback spawns. Random writes, batches, refreshes,
 * pulls and promise resolutions in random order; once everything has
 * settled, every task must hold the value computed from scratch, and every
 * reader must have seen the final values. Kinds: 0 awaits in a loop, 2 sync,
 * 3 array await after an await, 5 a soft c.shield(), 6 setup form, 7 async
 * generator.
 */
async function fuzz(seed) {
	let x = seed >>> 0 || 1;
	const R = () => {
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		return x / 4294967296;
	};
	const ri = (n) => Math.floor(R() * n);
	const pending = [];
	const delay = () => new Promise((res) => pending.push(res));
	const comb = (vals, id) => vals.reduce((a, b) => (a * 7 + b) % 100003, id);
	const KINDS = [0, 2, 3, 5, 6, 7];
	const NS = 2 + ri(3);
	const NT = 3 + ri(6);
	const sigs = [];
	for (let i = 0; i < NS; i++) {
		sigs.push(signal(ri(5)));
	}
	const specs = [];
	const recs = [];
	const errors = [];
	const r = root((rc) => {
		rc.recover((e) => {
			errors.push(e);
		});
		for (let i = 0; i < NT; i++) {
			const deps = [];
			const nd = 1 + ri(3);
			for (let k = 0; k < nd; k++) {
				const j = ri(NS + i);
				if (!deps.some((d) => d.idx === j)) {
					deps.push(j < NS ? { sig: true, n: sigs[j], idx: j } : { sig: false, n: specs[j - NS].node, idx: j });
				}
			}
			const kind = KINDS[ri(KINDS.length)];
			const opt = R() < 0.2 ? Mode.Stable : R() < 0.2 ? Mode.Eager : 0;
			const id = i + 1;
			let fn;
			if (kind === 0) {
				fn = async (c) => {
					const vals = [];
					for (const d of deps) {
						vals.push(d.sig ? c.get(d.n) : await c.suspend(d.n));
					}
					await c.suspend(delay());
					return comb(vals, id);
				};
			} else if (kind === 2) {
				fn = (c) => comb(deps.map((d) => c.get(d.n)), id);
			} else if (kind === 3) {
				fn = async (c) => {
					await c.suspend(delay());
					return comb(await c.suspend(deps.map((d) => d.n)), id);
				};
			} else if (kind === 5) {
				fn = async (c) => {
					const vals = deps.map((d) => (d.sig ? c.get(d.n) : 0));
					c.shield();
					await c.suspend(delay());
					const tasks = await c.suspend(deps.filter((d) => !d.sig).map((d) => d.n));
					let k = 0;
					return comb(deps.map((d, i) => (d.sig ? vals[i] : tasks[k++])), id);
				};
			} else if (kind === 6) {
				fn = (c) => {
					const vals = deps.map((d) => c.get(d.n));
					c.suspend((res) => {
						pending.push(() => res(comb(vals, id)));
					});
				};
			} else {
				fn = async function* (c) {
					const vals = [];
					for (const d of deps) {
						vals.push(d.sig ? c.get(d.n) : await c.suspend(d.n));
					}
					yield -1;
					await c.suspend(delay());
					yield comb(vals, id);
				};
			}
			specs.push({ node: rc.task(fn, void 0, opt), deps, id });
		}
		const NE = 1 + ri(3);
		for (let e = 0; e < NE; e++) {
			const a = specs[ri(NT)];
			const b = specs[ri(NT)];
			const rec = { a, b, last: null };
			recs.push(rec);
			const ek = ri(4);
			if (ek === 0) {
				rc.spawn(async (c) => {
					rec.last = await c.suspend([a.node, b.node]);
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
				rc.spawn(async (c) => {
					c.shield(true);
					await c.suspend(a.node);
					await c.suspend(delay());
					const bv = await c.suspend(b.node);
					rec.last = [c.get(a.node), bv];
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
	const exp = [];
	for (const s of specs) {
		exp.push(comb(s.deps.map((d) => (d.sig ? c.peek(sigs[d.idx]) : exp[d.idx - NS])), s.id));
	}
	const problems = [];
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
		const bad = [];
		for (let seed = 1; seed <= 120; seed++) {
			const p = await fuzz(seed);
			if (p.length) {
				bad.push(seed + ": " + p.join(","));
			}
		}
		expect(bad).toEqual([]);
	}, 30000);
});


describe("randomized: every activation ends exactly once", () => {
	function rng(seed) {
		let x = seed >>> 0 || 1;
		return () => {
			x ^= x << 13;
			x ^= x >>> 17;
			x ^= x << 5;
			return (x >>> 0) / 4294967296;
		};
	}

	for (const form of ["promise", "task", "callback", "setup", "array"]) {
		test(`spawn awaiting through the ${form} form: each run finalizes once, and only the newest run completes`, async () => {
			for (let seed = 1; seed <= 25; seed++) {
				const rand = rng(seed * 7919);
				const s = signal(0);
				const finals = new Map();
				const completed = [];
				const pending = [];
				let latest = -1;
				const r = root((r) => {
					/** One gated task per run, so the task form re-runs too. */
					const src = r.task(async (cx) => {
						const n = cx.get(s);
						const d = deferred();
						pending.push({ n, d, kind: "task" });
						return await cx.suspend(d.promise);
					});
					r.spawn((cx) => {
						const n = cx.get(s);
						latest = n;
						cx.finalize(() => finals.set(n, (finals.get(n) || 0) + 1));
						if (form === "promise") {
							const d = deferred();
							pending.push({ n, d, kind: "own" });
							return cx.suspend(d.promise).then((v) => {
								completed.push(n === latest ? n : "STALE" + n);
							});
						}
						if (form === "task") {
							return cx.suspend(src).then(() => {
								completed.push(n === latest ? n : "STALE" + n);
							});
						}
						if (form === "callback") {
							cx.suspend(src, () => {
								completed.push(n === latest ? n : "STALE" + n);
							});
							return;
						}
						if (form === "array") {
							const d = deferred();
							pending.push({ n, d, kind: "own" });
							cx.suspend([src, d.promise], () => {
								completed.push(n === latest ? n : "STALE" + n);
							});
							return;
						}
						cx.suspend((res) => {
							const d = deferred();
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
					/** Each action at quiescence: a write in the microtask between a
					 *  guard's check and its continuation is the window tested
					 *  in async-guard.test.js. */
					await settle();
				}
				while (pending.length > 0) {
					pending.shift().d.resolve(-1);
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
