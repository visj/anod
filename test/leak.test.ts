import { describe, describeSrc, test, expect, expectCollected, isFatal, deferred } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import { inspect } from "node:util";
import type { Channel, Compute, Effect, Root, RootContext, Signal, Spawn, Subscribe } from "#anod";
import type { SenderFields } from "#anod-internal";

/**
 * Runs `fn` in a child scope and returns WeakRefs to everything `fn`
 * returns. After this helper returns the only strong references should
 * be whatever the library itself still holds -- the caller can GC and
 * inspect what leaked.
 */
function capture(fn: () => object[]) {
	const nodes = fn();
	return nodes.map((n) => new WeakRef(n));
}

describe("stack retention after disposal", () => {
	test("DSTACK releases setup-time sender references", async () => {
		/**
		 * Setup-mode _read pushes (sender, subslot) onto DSTACK for every
		 * read past the first (the first goes to _dep1). After the compute
		 * finishes setup, DCOUNT is reset but the sender slots are never
		 * cleared -- those senders remain rooted in DSTACK until the same
		 * slot is overwritten by another setup.
		 */
		const refs = capture(() => {
			const s1 = c.signal(1);
			const s2 = c.signal(2);
			const s3 = c.signal(3);
			const s4 = c.signal(4);
			const s5 = c.signal(5);
			let cx!: Compute<number>;
			const r = c.root((_c) => {
				cx = _c.compute(
					(c) => c.get(s1) + c.get(s2) + c.get(s3) + c.get(s4) + c.get(s5)
				);
			});
			// Trigger setup.
			c.peek(cx);
			c.dispose(cx);
			c.dispose(r);
			return [s1, s2, s3, s4, s5, cx];
		});

		await expectCollected(refs);
		// Everything disposed and unreferenced -- nothing should be retained.
		for (const r of refs) {
			expect(r.deref()).toBeUndefined();
		}
	});

	test("VSTACK releases saved-version sender references", async () => {
		/**
		 * VSTACK is written by _read when a sender was already tagged by
		 * another running node in this transaction (`stamp > TRANSACTION`).
		 * This happens when a nested compute re-reads a signal that the
		 * outer compute already read. After the outer _update restores
		 * the saved tags it resets VCOUNT -- but the sender slots still
		 * hold the references.
		 */
		const refs = capture(() => {
			const holders: (Signal<number> | Root)[] = [];
			const root = c.root((r) => {
				const s1 = r.signal(1);
				const s2 = r.signal(2);
				const s3 = r.signal(3);
				holders.push(s1, s2, s3);

				r.effect((r2) => {
					// Outer reads -- tag each signal with outer's RVER.
					r2.get(s1);
					r2.get(s2);
					r2.get(s3);

					// Nested compute re-reads each signal. For every
					// nested read `stamp = sN._version = outer.RVER`
					// and `stamp > TRANSACTION`, so each pushes onto
					// VSTACK. Created via root owner so it is properly
					// disposed when the root is disposed.
					c.peek(r2.compute((c2) => c2.get(s1) + c2.get(s2) + c2.get(s3)));
				});
			});
			holders.push(root);
			c.dispose(root);
			return holders;
		});

		await expectCollected(refs);
		for (const r of refs) {
			expect(r.deref()).toBeUndefined();
		}
	});

	test("CSTACK releases pending-chain compute references", async () => {
		/**
		 * checkRun's fast-descent loop and scan branches push the current
		 * node onto CSTACK before recursing. CTOP is decremented on the
		 * way back up but the slot is never nulled -- so every compute
		 * that participated in a PENDING propagation stays rooted in
		 * CSTACK until another call overwrites the slot.
		 *
		 *      s1 -> c1 -> c2
		 *      s2 -> c3    \
		 *                   -> c4 (multi-dep: not FLAG_SINGLE)
		 *
		 * An outer effect reads c4 so the subsequent read happens while
		 * the transaction loop is running (IDLE=false). After setting s1,
		 * the effect re-runs, reads c4 which is PENDING + non-SINGLE,
		 * which takes the checkRun branch in ComputeProto.val and pushes
		 * c4 onto CSTACK.
		 */
		const holders = capture(() => {
			let s1!: Signal<number>, s2!: Signal<number>, c1!: Compute<number>, c2!: Compute<number>, c3!: Compute<number>, c4!: Compute<number>;
			const r = c.root((r) => {
				s1 = r.signal(1);
				s2 = r.signal(10);
				c1 = r.compute((c) => c.get(s1));
				c2 = r.compute((c) => c.get(c1));
				c3 = r.compute((c) => c.get(s2));
				c4 = r.compute((c) => c.get(c2) + c.get(c3));
				r.effect((c) => c.get(c4));
				r.set(s1, 2); // effect re-runs in transaction, drives checkRun
			});
			c.dispose(r);
			return [s1, s2, c1, c2, c3, c4, r];
		});

		await expectCollected(holders);
		for (const ref of holders) {
			expect(ref.deref()).toBeUndefined();
		}
	});

	test("dynamic re-run sweepDeps doesn't retain old deps via VSTACK", async () => {
		/**
		 * sweepDeps pushes (dep, depver) onto VSTACK for every pre-existing
		 * dep whose `_version > TRANSACTION` (i.e. tagged by a sibling
		 * running in the same transaction). With a nested dynamic compute
		 * and a shared signal we can force this path, then re-run the
		 * outer so the shared signal is dropped from its dep set.
		 */
		const refs = capture(() => {
			let outer!: Compute<void>, sGate!: Signal<boolean>, sShared!: Signal<string>, sOther!: Signal<string>;
			const r = c.root((r) => {
				sGate = r.signal(true);
				sShared = r.signal("shared");
				sOther = r.signal("other");

				outer = r.compute((c) => {
					if (c.get(sGate)) {
						c.get(sShared);
					} else {
						c.get(sOther);
					}
				});
				c.peek(r.compute((c2) => c2.get(sShared)));

				c.peek(outer);
				r.set(sGate, false); // outer re-runs dynamically; sShared dropped
				c.peek(outer);
			});
			c.dispose(r);
			return [outer, sGate, sShared, sOther];
		});
		await expectCollected(refs);
		for (const r of refs) {
			expect(r.deref()).toBeUndefined();
		}
	});
});

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/** How many receivers a sender links to. Reads engine fields. */
function subs(s: Pick<SenderFields, "_sub1" | "_subs">) {
	return (s._sub1 !== null ? 1 : 0) + (s._subs !== null ? s._subs.length / 2 : 0);
}

describeSrc("subscriptions left after disposal", () => {
	test("a disposed 10k-node root leaves its signal with no subscriber", () => {
		const s = c.signal(0);
		const r = c.root((r) => {
			for (let i = 0; i < 10000; i++) {
				if (i % 3 === 0) {
					r.effect((cx) => cx.get(s));
				} else if (i % 3 === 1) {
					r.subscribe(s, () => {});
				} else {
					r.compute((cx) => cx.get(s));
				}
			}
		});
		expect(subs(s)).toBe(10000);
		c.dispose(r);
		expect(subs(s)).toBe(0);
	});

	test("an owner re-run 1000 times that makes a compute, a subscription and an effect each run keeps three subscriptions", () => {
		const s = c.signal(0);
		const t = c.signal(0);
		let owner!: Effect;
		c.root((r) => {
			owner = r.effect((cx) => {
				cx.get(t);
				cx.compute((cx2) => cx2.get(s));
				cx.subscribe(s, () => {});
				cx.effect((cx2) => cx2.get(s));
			});
		});
		for (let i = 1; i <= 1000; i++) {
			c.set(t, i);
		}
		expect(subs(s)).toBe(3);
		expect(s._subs === null || s._subs.length <= 4).toBe(true);
		expect(owner._owned!.length).toBe(3);
	});

	test("an effect, a subscription and a compute on the global c leave no subscription once disposed", () => {
		const s = c.signal(0);
		const e = c.effect((cx) => cx.get(s));
		const a = c.subscribe(s, () => {});
		const k = c.compute((cx) => cx.get(s));
		expect(subs(s)).toBe(3);
		c.dispose(e);
		c.dispose(a);
		c.dispose(k);
		expect(subs(s)).toBe(0);
	});

	test("a subscription that fails on a re-run, and one that disposes itself in its run, leave no subscription", () => {
		const u = c.signal(0);
		const s = c.signal(0);
		const log: unknown[] = [];
		let a!: Subscribe;
		c.root((r) => {
			r.recover(() => {});
			r.subscribe(u, (v) => {
				if (v === 1) {
					throw "x";
				}
			});
			a = r.subscribe(s, (v) => {
				log.push("a" + v);
				if (v === 1) {
					c.dispose(a);
					log.push("after");
				}
			});
		});
		c.set(u, 1);
		c.set(s, 1);
		c.set(s, 2);
		expect(log).toEqual(["a0", "a1", "after"]);
		expect(subs(u)).toBe(0);
		expect(subs(s)).toBe(0);
	});

	test("a held root's nodes are unlinked while it waits, and nothing the continuation reads or creates links after", async () => {
		const s = c.signal(0);
		let release!: () => void;
		const r = c.root((r) => {
			r.effect((cx) => cx.get(s));
			r.subscribe(s, () => {});
			r.spawn((cx) => {
				cx.get(s);
				cx.shield(true);
				cx.suspend(new Promise<void>((res) => (release = res)), () => {
					cx.get(s);
					cx.effect((cx2) => cx2.get(s));
				});
			});
		});
		expect(subs(s)).toBe(3);
		c.dispose(r);
		expect(subs(s)).toBe(0);
		release();
		await settle();
		expect(r.is(Status.Disposed)).toBe(true);
		expect(subs(s)).toBe(0);
	});

	test("disposing a root while its spawn waits on its task leaves no subscription", async () => {
		const id = c.signal(1);
		let release!: (value: number) => void;
		const r = c.root((r) => {
			const t = r.task(id, (v, cx) => { cx.suspend(new Promise<number>((res) => (release = res)), (w) => w); });
			r.spawn((cx) => {
				cx.suspend(t, () => { });
			});
		});
		c.dispose(r);
		expect(subs(id)).toBe(0);
		release(5);
		await settle();
		expect(subs(id)).toBe(0);
	});

	test("a spawn re-run 50 times before its suspend settles keeps one subscription per signal it read", async () => {
		const q = c.signal("");
		const page = c.signal(0);
		let sp;
		c.root((r) => {
			sp = r.spawn((cx) => {
				cx.get(q);
				cx.suspend(new Promise(() => {}), () => {
					cx.get(page);
				});
			});
		});
		for (let i = 0; i < 50; i++) {
			c.set(q, "q" + i);
		}
		await settle();
		expect(subs(q)).toBe(1);
		expect(subs(page)).toBe(0);
		c.dispose(sp);
		expect(subs(q)).toBe(0);
	});

	test("a STABLE spawn re-run before its first activation settles links each dep once", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const log: unknown[] = [];
		const gates: ((value: void | PromiseLike<void>) => void)[] = [];
		const r = c.root((r) => {
			r.spawn((cx) => {
				const va = cx.get(a);
				const gate = new Promise<void>((res) => gates.push(res));
				cx.suspend(gate, () => {
					log.push("run" + va + ":" + cx.get(b));
				});
			}, Mode.Stable);
		});
		c.set(a, 1);
		gates[0]();
		gates[1]();
		await settle();
		expect(log).toEqual(["run1:0"]);
		c.set(b, 1);
		gates[2]();
		await settle();
		expect(log).toEqual(["run1:0", "run1:1"]);
		expect(subs(a)).toBe(1);
		expect(subs(b)).toBe(1);
		c.dispose(r);
	});

	test("disposing 40 of 50 subscribers: only the 10 live ones run, and the list is compacted to them", () => {
		const s = c.signal(0);
		const runs = new Array(50).fill(0);
		const effects: Effect[] = [];
		for (let i = 0; i < 50; i++) {
			effects.push(c.effect((cx) => {
				cx.get(s);
				runs[i]++;
			}));
		}
		for (let i = 0; i < 50; i++) {
			if (i % 5 !== 0) {
				c.dispose(effects[i]);
			}
		}
		c.set(s, 1);
		for (let i = 0; i < 50; i++) {
			expect(runs[i]).toBe(i % 5 === 0 ? 2 : 1);
		}
		expect(subs(s)).toBe(10);
	});

	/** The reject disposes the spawn from inside its own fn, before the run's deps are linked. */
	test("a spawn disposed by a synchronous reject does not stay subscribed to its deps", () => {
		const a = c.signal(0);
		const b = c.signal(0);
		let sp!: Effect;
		try {
			c.root((r) => {
				r.spawn((cx) => {
					/** Taken from the context: the creation throws. */
					sp = cx._node!;
					cx.get(a);
					cx.get(b);
					cx.suspend((res, rej) => rej(new Error("x")));
				});
			});
		} catch (err) {
			/* the reject reaches the creator */
		}
		expect(sp.is(Status.Disposed)).toBe(true);
		expect(subs(a)).toBe(0);
		expect(subs(b)).toBe(0);
		expect(sp._dep1 === null && sp._deps === null).toBe(true);
	});
});

/** A bound node created over a disposed compute never runs its fn and leaves no link on it. */
describeSrc("bound nodes over a disposed sender", () => {
	function disposedCompute() {
		let s!: Compute<number>;
		const other = c.root((r) => {
			s = r.compute(() => 1);
		});
		c.peek(s);
		c.dispose(other);
		return s;
	}

	test("a bound effect throws a Defect, as a c.get() of the compute does, and never runs its fn", () => {
		const s = disposedCompute();
		const seen: number[] = [];
		let thrown = null;
		try {
			c.effect(s, (v) => {
				seen.push(v);
			});
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(Defect);
		expect(seen).toEqual([]);
		expect(s._sub1).toBe(null);
	});

	test("a LAZY bound effect throws a Defect, and is not linked", () => {
		const s = disposedCompute();
		let thrown = null;
		try {
			c.effect(s, () => {}, Mode.Lazy);
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(Defect);
		expect(s._sub1).toBe(null);
	});

	test("a bound compute starts errored with a disposed error, and is not linked", () => {
		const s = disposedCompute();
		let calls = 0;
		const b = c.compute(s, (v) => {
			calls++;
			return v;
		});
		expect(b.is(Status.Error)).toBe(true);
		expect((c.peek(b) as Defect<Error>).error.message).toMatch(/disposed/);
		expect(calls).toBe(0);
		expect(s._sub1).toBe(null);
	});
});

/**
 * dispose(true) tears its tree down synchronously, so a node of the tree
 * that calls it is disposed while its fn is still on the stack. The run's
 * deps must not be linked to it afterwards.
 */
describeSrc("a node disposed by dispose(true) in its own run", () => {
	function held(r: RootContext) {
		r.spawn((cx) => {
			cx.shield(true);
			cx.suspend(new Promise(() => {}), () => { });
		});
	}

	test("an effect in its first run stays subscribed to nothing it read", () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const r = c.root((r) => {
			held(r);
			r.effect((cx) => {
				cx.get(a);
				cx.get(b);
				cx.dispose(r, true);
			});
		});
		expect(r.is(Status.Disposed)).toBe(true);
		expect([subs(a), subs(b)]).toEqual([0, 0]);
	});

	test("an effect in a re-run finishes its run, then its cleanups run, and it stays subscribed to nothing it read", () => {
		const s = c.signal(0);
		const a = c.signal(0);
		const log: unknown[] = [];
		let r;
		r = c.root((r) => {
			held(r);
			r.effect((cx) => {
				const v = cx.get(s);
				cx.cleanup(() => log.push("clean" + v));
				if (v === 1) {
					cx.dispose(r, true);
					cx.get(a);
					log.push("after");
					cx.cleanup(() => log.push("late"));
				}
			});
		});
		c.set(s, 1);
		expect(log).toEqual(["clean0", "after", "late", "clean1"]);
		expect(r.is(Status.Disposed)).toBe(true);
		expect([subs(s), subs(a)]).toEqual([0, 0]);
	});

	test("a compute in a re-run: its reader sees the run's value, and it stays subscribed to nothing", () => {
		const s = c.signal(0);
		const a = c.signal(0);
		const log: unknown[] = [];
		let r;
		r = c.root((r) => {
			held(r);
			const k = r.compute((cx) => {
				const v = cx.get(s);
				if (v === 1) {
					cx.dispose(r, true);
					cx.get(a);
				}
				return v;
			});
			r.effect((cx) => log.push("E" + cx.get(k)));
		});
		c.set(s, 1);
		expect(log).toEqual(["E0", "E1"]);
		expect([subs(s), subs(a)]).toEqual([0, 0]);
	});
});

describeSrc("a node that calls c.fatal() in its own run", () => {
	test("an effect that reads a, b, d and calls c.fatal() in its first run leaves no links", () => {
		const a = c.signal(1);
		const b = c.signal(2);
		const d = c.signal(3);
		let caught = null;
		try {
			c.root((r) => {
				r.effect((cx) => {
					cx.get(a);
					cx.get(b);
					cx.get(d);
					cx.fatal("x");
				});
			});
		} catch (e) {
			caught = e;
		}
		expect(isFatal(caught)).toBe(true);
		expect([subs(a), subs(b), subs(d)]).toEqual([0, 0, 0]);
	});

	test("a compute that reads a, b and calls its root's fatal() in its first run leaves no links", () => {
		const a = c.signal(1);
		const b = c.signal(2);
		let caught = null;
		try {
			c.root((r) => {
				r.compute((cx) => {
					cx.get(a);
					cx.get(b);
					r.fatal("z");
				});
			});
		} catch (e) {
			caught = e;
		}
		expect(isFatal(caught)).toBe(true);
		expect([subs(a), subs(b)]).toEqual([0, 0]);
	});

	test("a subscription that catches its root's fatal() in its first run leaves no links", () => {
		const s1 = c.signal(1);
		let caught = null;
		try {
			c.root((r) => {
				r.subscribe(s1, () => {
					try {
						r.fatal("y");
					} catch (e) {}
				});
			});
		} catch (e) {
			caught = e;
		}
		expect(isFatal(caught)).toBe(true);
		expect(subs(s1)).toBe(0);
	});

	/** Regression: a dep the re-run read for the first time was still an
	 *  unconnected placeholder when the sweep unlinked it, which crashed
	 *  the sweep, so the tree was never torn down. */
	test("an effect that calls c.fatal() in a re-run after reading a new dep: the tree is torn down and leaves no links", () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const n = c.signal(0);
		const log: unknown[] = [];
		let caught = null;
		const r = c.root((r) => {
			r.cleanup(() => log.push("root-clean"));
			r.effect((cx) => {
				cx.cleanup(() => log.push("sib-clean"));
				log.push("sib" + cx.get(a));
			});
			r.effect((cx) => {
				cx.get(a);
				if (cx.get(n) === 1) {
					cx.get(b);
					cx.fatal("w");
				}
			});
		});
		try {
			c.set(n, 1);
		} catch (e) {
			caught = e;
		}
		expect(isFatal(caught)).toBe(true);
		expect(r.is(Status.Disposed)).toBe(true);
		expect(log).toEqual(["sib0", "sib-clean", "root-clean"]);
		expect([subs(a), subs(b), subs(n)]).toEqual([0, 0, 0]);
	});

	test("a spawn that calls c.fatal() in a callback step, having read signals before and in it, leaves no links", () => {
		const a = c.signal(1);
		const b = c.signal(2);
		let res!: (value?: unknown) => void;
		let caught = null;
		const r = c.root((r) => {
			const t = r.task((cx) => cx.suspend((resolve) => {
				res = resolve;
			}));
			r.spawn((cx) => {
				cx.get(a);
				return cx.suspend(t, () => {
					cx.get(b);
					cx.fatal("v");
				});
			});
		});
		try {
			res(1);
		} catch (e) {
			caught = e;
		}
		expect(isFatal(caught)).toBe(true);
		expect(r.is(Status.Disposed)).toBe(true);
		expect([subs(a), subs(b)]).toEqual([0, 0]);
	});
});

describe("a node that calls c.fatal() in a re-run after reading a new dep", () => {
	/** Regression: the sweep treated the unconnected new dep as a real link
	 *  and unlinked the last subscriber of an unrelated tree instead. */
	test("other trees keep their subscriptions to that dep", () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const n = c.signal(0);
		const log: unknown[] = [];
		c.root((r) => {
			r.effect((cx) => log.push("Y" + cx.get(b)));
			r.effect((cx) => log.push("Z" + cx.get(b)));
		});
		c.root((r) => {
			r.effect((cx) => {
				cx.get(a);
				if (cx.get(n) === 1) {
					cx.get(b);
					cx.fatal("w");
				}
			});
		});
		expect(() => c.set(n, 1)).toThrow();
		c.set(b, 1);
		expect(log).toEqual(["Y0", "Z0", "Y1", "Z1"]);
	});

	test("a compute calling its root's fatal(): the tree is torn down", () => {
		const b = c.signal(0);
		const n = c.signal(0);
		const log: unknown[] = [];
		let k!: Compute<number>;
		const r = c.root((r) => {
			r.cleanup(() => log.push("root-clean"));
			k = r.compute((cx) => {
				if (cx.get(n) === 1) {
					cx.get(b);
					r.fatal("u");
				}
				return cx.get(n);
			});
		});
		let caught = null;
		try {
			c.set(n, 1);
			c.peek(k);
		} catch (e) {
			caught = e;
		}
		expect(isFatal(caught)).toBe(true);
		expect(r.is(Status.Disposed)).toBe(true);
		expect(log).toEqual(["root-clean"]);
	});
});

describeSrc("owner lists are compacted", () => {
	test("effects and subscriptions disposed one by one do not pile up in their root's list", () => {
		const s = c.signal(0);
		const list: (Subscribe | Effect)[] = [];
		const r = c.root((r) => {
			for (let i = 0; i < 50; i++) {
				list.push(r.subscribe(s, () => {}), r.effect((cx) => cx.get(s)));
			}
		});
		for (const n of list) {
			c.dispose(n);
		}
		expect(r._owned!.length).toBe(0);
		expect(subs(s)).toBe(0);
	});

	test("rows that dispose themselves are purged from the root and leave no subscription", () => {
		const s = c.signal(0);
		const r = c.root((r) => {
			for (let i = 0; i < 10; i++) {
				r.effect((cx) => {
					if (cx.get(s) >= i) {
						cx.dispose();
					}
				});
			}
		});
		for (let i = 1; i <= 10; i++) {
			c.set(s, i);
		}
		expect(subs(s)).toBe(0);
		expect(r._owned!.length).toBe(0);
	});

	test("a keyed list whose rows the root owns, changed 200 times: the root's list holds only the live rows", () => {
		const keys = c.signal([] as number[]);
		const sel = c.signal(0);
		const r = c.root((r) => {
			const rows = new Map();
			r.effect((cx) => {
				const next = cx.get(keys);
				for (const [k, row] of rows) {
					if (!next.includes(k)) {
						cx.dispose(row);
						rows.delete(k);
					}
				}
				for (const k of next) {
					if (!rows.has(k)) {
						rows.set(k, r.effect((cx2) => {
							cx2.get(sel);
						}));
					}
				}
			});
		});
		for (let i = 0; i < 200; i++) {
			c.set(keys, [i, i + 1, i + 2]);
		}
		expect(subs(sel)).toBe(3);
		expect(r._owned!.length).toBe(4);
		c.dispose(r);
		expect(subs(sel)).toBe(0);
		expect(subs(keys)).toBe(0);
	});

	test("a child disposed in the same flush its owner re-runs in is disposed once, and the owner's list stays right", () => {
		const s = c.signal(0);
		const log: string[] = [];
		let kid!: Effect;
		let A!: Effect;
		const r = c.root((r) => {
			/** Owns a child, so it sits at level 1 and is subscribed first: it runs before A. */
			r.effect((cx) => {
				cx.effect(() => {});
				if (cx.get(s) === 1) {
					cx.dispose(kid);
				}
			});
			A = r.effect((cx) => {
				const v = cx.get(s);
				kid = cx.effect((cx2) => cx2.cleanup(() => log.push("kid" + v)));
			});
		});
		c.set(s, 1);
		expect(log).toEqual(["kid0"]);
		c.set(s, 2);
		expect(log).toEqual(["kid0", "kid1"]);
		expect(A._owned!.length).toBe(1);
		c.dispose(r);
		expect(log).toEqual(["kid0", "kid1", "kid2"]);
	});
	test("a shielded spawn disposed on its own leaves its owner's list once its shield releases", async () => {
		const d = deferred();
		let spawn!: Spawn;
		const r1 = c.root((r) => {
			r.effect(() => {});
			spawn = r.spawn((sc) => {
				sc.shield(true);
				sc.suspend(d.promise, () => { });
			});
		});
		c.dispose(spawn);
		expect(r1._owned!.includes(spawn)).toBe(true);
		d.resolve();
		await settle();
		expect(spawn.is(Status.Disposed)).toBe(true);
		expect(r1._owned!.includes(spawn)).toBe(false);
		c.dispose(r1);
	});
});

describe("what a disposed node's handle keeps alive", () => {
	test("a disposed effect does not keep its owner alive: a root dropped without disposal is collected", async () => {
		let held!: Effect;
		const refs = capture(() => {
			const data = new Array(1000).fill(1);
			const r = c.root((c) => {
				held = c.effect(() => {});
				c.effect(() => data.length);
			});
			c.dispose(held);
			return [r, data];
		});
		await expectCollected(refs);
		expect(refs.map((r) => r.deref())).toEqual([void 0, void 0]);
		expect(held.is(Status.Disposed)).toBe(true);
	});

	/** Changed 2026-11-28 (channels): a post has no owner, so the test of
	 *  the owners a post took when it started is gone. What is left to hold
	 *  is its steps and what they close over. */
	test("a settled post lets go of its steps: holding its c and its failed channel keeps neither the root that posted nor what a step closed over", async () => {
		let pc;
		let ch!: Channel<number>;
		let fail!: (error: unknown) => void;
		const refs = capture(() => {
			const data = new Array(1000).fill(1);
			ch = c.channel(1);
			let eff;
			const r = c.root((c) => {
				eff = c.effect((c) => {
					c.post(ch, (c) => {
						// oxlint-disable-next-line anod/no-context-escape -- pins that a held post context keeps nothing alive
						pc = c;
						c.set(ch, 2);
						c.suspend((resolve, reject) => { fail = reject; }, () => data.length);
					});
				});
			});
			c.dispose(eff);
			fail(new Error("offline"));
			return [r, data];
		});
		await expectCollected(refs);
		expect(refs.map((r) => r.deref())).toEqual([void 0, void 0]);
		/** The post's context and its channel are still held. */
		expect(pc === void 0).toBe(false);
		expect([ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([true, false]);
	});
});
