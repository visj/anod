import { describe, test, expect } from "#test-runner";
import { signal, root, c, Mode, Status, Defect } from "#anod";

/**
 * Round 10, the sync/async boundary: steps after an await (a tick of
 * their own: contextSet, isStep, holdTick, endTick) and the sync code
 * around them, settles included.
 */

const settle = async (n = 20) => {
	for (let i = 0; i < n; i++) {
		await Promise.resolve();
	}
};

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("a step's queued writes land early", () => {
	/** VERDICT: BUG. A spawn's step after an await writes `a`, reads a
	 *  stale lazy compute with c.get(), then writes `b`. An effect over
	 *  [a, b] runs with [1, 0], then [1, 1]: it reads half of the step's
	 *  change. Why wrong: basics.md "Writing": "After an `await`, the code
	 *  up to the next `c.suspend()` is one run. Its writes land together
	 *  when it ends", and "Nothing reads half of a change"; async.md: "a
	 *  step is one run: what it writes lands when it ends, in one tick".
	 *  Root cause: the step runs at IDLE with its writes held in SENDERS
	 *  (contextSet + holdTick). c.get() of a stale compute goes
	 *  TaskContext/SpawnContext.get -> node.get -> pull() -> transact(),
	 *  and transact() at IDLE ends with `if (queued()) flush()`: the flush
	 *  drains the step's held writes along with the pull's. ComputeProto.
	 *  _peek does the same for c.peek(). Only contextSet, contextTouch and
	 *  batchOn wrap themselves in inStep(); the other context methods
	 *  don't. Hot path? no (context forwarding of async nodes; a pull from
	 *  a continuation).
	 *  SKEPTIC: CONFIRMED — reproduced ([1, 0] seen); basics.md "Writing" and async.md
	 *  "a step is one run" are explicit, and transact()'s IDLE flush is the cause. */
	test("a step that reads a stale compute between two writes shows readers half of the change", async () => {
		const a = signal(0);
		const b = signal(0);
		const x = signal(0);
		const seen = [];
		const d = deferred();
		root((c) => {
			const lazy = c.compute((c) => c.get(x), 0, Mode.Lazy);
			c.effect((c) => {
				seen.push([c.get(a), c.get(b)]);
			});
			c.spawn(async (c) => {
				await c.suspend(d.promise);
				c.set(a, 1);
				c.get(lazy);
				c.set(b, 1);
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, 0], [1, 1]]);
	});

	/** VERDICT: BUG. Same as above, with the most common form: a step
	 *  that creates a child (here c.effect) between two writes. The guide's
	 *  own socket example creates a child after an async boundary. The
	 *  effect over [a, b] sees [1, 0]. Why wrong: as above (basics.md
	 *  "Writing", async.md "a step is one run"). Root cause:
	 *  SpawnContextProto.effect -> EffectProto.effect -> startEffect ->
	 *  transact(runStart) at IDLE, whose flush lands the step's held
	 *  writes. c.compute, c.task, c.spawn, c.on, c.task(value) and c.post
	 *  do the same (see the table below). A generator step does not
	 *  (pinned below): it runs inside anod's transaction. Hot path? no.
	 *  SKEPTIC: CONFIRMED — same root cause; a sync run creates children without landing
	 *  its writes, and a step is documented as a run, so creation must not flush. */
	test("a step that creates a child between two writes shows readers half of the change", async () => {
		const a = signal(0);
		const b = signal(0);
		const seen = [];
		const d = deferred();
		root((c) => {
			c.effect((c) => {
				seen.push([c.get(a), c.get(b)]);
			});
			c.spawn(async (c) => {
				await c.suspend(d.promise);
				c.set(a, 1);
				c.effect(() => {});
				c.set(b, 1);
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, 0], [1, 1]]);
	});

	/**
	 * VERDICT: BUG (one root cause with the two tests above). Each entry
	 * calls one method of the spawn's own context in a step, right after
	 * c.set(a, 1), and reads `a` back. basics.md: "Until the run ends the
	 * graph holds still, so a read after your own write still gives the
	 * old value." Each listed method lands the write at once, through a
	 * transact()/flush() at IDLE: c.get/c.loading/c.defer of a stale node
	 * (pull), node creation (startEffect, the compute's first run), c.post
	 * (its transaction), c.refresh() (runOrPost -> transact(markStale)).
	 * c.set, c.touch, c.batch, c.cleanup, c.guard and c.set of a stale
	 * compute or task keep it queued (checked: they pass). Fix: wrap the
	 * Task/SpawnContextProto forwarders in inStep(IDLE && isStep(node), ..),
	 * as contextSet/contextTouch/batchOn are. Hot path? no.
	 * SKEPTIC: CONFIRMED — one finding. Checked c.peek (peek pulls; nothing says a read
	 * lands writes), c.refresh (graph.md: "While the engine is busy, the node's own run
	 * included, the refresh is queued"; async.md: a re-run "waits until the step ends"),
	 * c.task(value) (plain child creation) and c.post (posts guide: sent "once every
	 * write of the tick that started it has landed", so it joins the step's tick).
	 */
	const entries = [
		["c.get(a stale compute)", (c, e) => c.get(e.lazy)],
		["c.peek(a stale compute)", (c, e) => c.peek(e.lazy)],
		["c.defer(a stale compute)", (c, e) => c.defer(e.lazy)],
		["c.loading(a lazy task)", (c, e) => c.loading(e.task)],
		["c.compute(fn)", (c, e) => c.compute((c) => c.get(e.x))],
		["c.effect(fn)", (c, e) => c.effect((c) => c.get(e.x))],
		["c.task(fn)", (c, e) => c.task(async (c) => c.get(e.x))],
		["c.spawn(fn)", (c, e) => c.spawn(async (c) => c.get(e.x))],
		["c.on(dep, fn)", (c, e) => c.on(e.x, () => {})],
		["c.task(value)", (c) => c.task(5)],
		["c.post(fn)", (c) => c.post(async () => {})],
		["c.refresh()", (c) => c.refresh()],
	];
	for (const [name, action] of entries) {
		test("a step still reads its own write as the old value after " + name, async () => {
			const a = signal(0);
			const d = deferred();
			const log = [];
			let first = true;
			root((c) => {
				const e = { x: signal(0) };
				e.lazy = c.compute((c) => c.get(e.x), 0, Mode.Lazy);
				e.task = c.task(async (c) => c.get(e.x), 0, Mode.Lazy);
				c.spawn(async (c) => {
					if (!first) {
						return;
					}
					first = false;
					await c.suspend(d.promise);
					c.set(a, 1);
					action(c, e);
					log.push(c.peek(a));
				});
			});
			d.resolve();
			await settle();
			expect(log).toEqual([0]);
			expect(c.peek(a)).toBe(1);
		});
	}

	/** VERDICT: UNCLEAR. A step that calls a node's own method,
	 *  other.dispose() here (other.refresh(), root(fn) and calling another
	 *  node's callback-suspend resolve do the same), lands its queued
	 *  writes at once, and the disposal happens mid-step. basics.md:
	 *  "`dispose()` and `refresh()` follow the same rule: called from a
	 *  run, they take effect when the run ends", and "After an `await`,
	 *  the code up to the next `c.suspend()` is one run". The guide warns
	 *  only that the global `c`'s writes can't see the step. Root cause:
	 *  dispose() (DISPOSES + flush at IDLE), refresh() (runOrPost),
	 *  root() (its own transaction) and settleOrQueue (queueSettle + flush
	 *  at IDLE, which its comment means for a settle between steps) are
	 *  not on the context, so like the global `c` they can't know a step
	 *  is open. Likely a doc fix: extend the global-`c` caveat to node
	 *  methods; c.refresh() through the context is the BUG above.
	 *  Hot path? no.
	 *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION) — node.dispose() is not on the context, and
	 *  the engine has no way to see an open step (it ends invisibly at return/plain await);
	 *  the fix is a doc caveat like the global-`c` one, not engine work. */
	test("a step that disposes another node keeps its writes and the disposal for the step's end", async () => {
		const a = signal(0);
		const d = deferred();
		const log = [];
		root((c) => {
			const other = c.effect((c) => {
				c.cleanup(() => log.push("cleanup"));
			});
			c.spawn(async (c) => {
				await c.suspend(d.promise);
				c.set(a, 1);
				other.dispose();
				log.push("a=" + c.peek(a));
			});
		});
		d.resolve();
		await settle();
		expect(log).toEqual(["a=0", "cleanup"]);
	});
});

describe("steps that end by returning", () => {
	/** VERDICT: UNCLEAR (likely a doc fix). Two spawns resume from one
	 *  promise. Each step reads `s` with c.peek and writes s + 1, then
	 *  returns. The second step runs after the first has ended, yet reads
	 *  0: one increment is lost. async.md: "A step ends at its next
	 *  `c.suspend()`, or when the fn returns or throws", and what it
	 *  writes "lands when it ends". Ending at a c.suspend() works (the
	 *  same test with `await c.suspend(...)` after the write gives 2:
	 *  suspend() calls endTick). Root cause: anod sees an async fn return
	 *  only through its promise's reaction, queued behind the second
	 *  continuation that the same promise already queued; holdTick's
	 *  microtasks land the writes later still. Not fixable in the engine
	 *  as far as I can see; the guide should say a step that ends by
	 *  returning has its writes land from a microtask, after jobs already
	 *  queued (as it says for a plain await). The updater form c.set(s,
	 *  n => n + 1) loses nothing. Hot path? no.
	 *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION) — the second continuation is queued before
	 *  the first returns and anod runs no code between them, so it is unfixable; async.md
	 *  already says a plain-await end lands "from a microtask" and should say the same of
	 *  a return. Doc fix. */
	test("a second continuation of the same promise sees the writes of a first that returned", async () => {
		const s = signal(0);
		const d = deferred();
		root((c) => {
			for (let i = 0; i < 2; i++) {
				c.spawn(async (c) => {
					await c.suspend(d.promise);
					c.set(s, c.peek(s) + 1);
				});
			}
		});
		d.resolve();
		await settle();
		expect(c.peek(s)).toBe(2);
	});
});

describe("pinned (passing)", () => {
	test("a step's writes have landed when its next c.suspend() returns, before it parks", async () => {
		const a = signal(0);
		const d = deferred();
		const log = [];
		root((c) => {
			c.spawn(async (c) => {
				await c.suspend(d.promise);
				c.set(a, 1);
				const p = c.suspend(new Promise(() => {}));
				log.push(c.peek(a));
				await p;
			});
		});
		d.resolve();
		await settle();
		expect(log).toEqual([1]);
	});

	test("two continuations of one promise that each end at a c.suspend() see each other's writes", async () => {
		const s = signal(0);
		const d = deferred();
		root((c) => {
			for (let i = 0; i < 2; i++) {
				c.spawn(async (c) => {
					await c.suspend(d.promise);
					c.set(s, c.peek(s) + 1);
					await c.suspend(new Promise(() => {}));
				});
			}
		});
		d.resolve();
		await settle();
		expect(c.peek(s)).toBe(2);
	});

	test("a task step that writes and returns lands the write and the settle in one tick", async () => {
		/** holdTick waits two microtasks so the settle takes the writes. */
		const s = signal(0);
		const d = deferred();
		const seen = [];
		root((c) => {
			const t = c.task(async (c) => {
				await c.suspend(d.promise);
				c.set(s, 1);
				return "done";
			});
			c.effect((c) => {
				seen.push([c.get(s), c.get(t)]);
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, void 0], [1, "done"]]);
	});

	test("a task step that writes and throws lands the write and the error in one tick", async () => {
		const s = signal(0);
		const d = deferred();
		const seen = [];
		root((c) => {
			const t = c.task(async (c) => {
				await c.suspend(d.promise);
				c.set(s, 1);
				throw new Error("x");
			});
			c.recover(() => {});
			c.effect((c) => {
				seen.push([c.get(s), t.is(Status.Error)]);
				c.get(t);
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, false], [1, true]]);
	});

	test("a compute over a task and the signal its step writes is never torn", async () => {
		const s = signal(0);
		const d = deferred();
		const seen = [];
		root((c) => {
			const t = c.task(async (c) => {
				const v = await c.suspend(d.promise);
				c.set(s, v);
				return v;
			}, 0);
			const both = c.compute((c) => c.get(s) + "," + c.get(t));
			c.effect((c) => {
				seen.push(c.get(both));
			});
		});
		d.resolve(5);
		await settle();
		expect(seen).toEqual(["0,0", "5,5"]);
	});

	test("a generator step that creates a child between two writes lands them together", async () => {
		/** The contrast to the BUG above: a generator step runs inside
		 *  anod's transaction, so nothing in it can flush early. */
		const a = signal(0);
		const b = signal(0);
		const d = deferred();
		const seen = [];
		root((c) => {
			c.effect((c) => {
				seen.push([c.get(a), c.get(b)]);
			});
			c.spawn(function* (c) {
				yield d.promise;
				c.set(a, 1);
				c.effect(() => {});
				c.set(b, 1);
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([[0, 0], [1, 1]]);
	});

	test("a task that writes itself in its step: the write takes the place of the result", async () => {
		const d = deferred();
		const seen = [];
		let t;
		root((c) => {
			t = c.task(async (c) => {
				await c.suspend(d.promise);
				c.set(t, 9);
				return 5;
			}, 0);
			c.effect((c) => {
				seen.push(c.get(t));
			});
		});
		d.resolve();
		await settle();
		expect(seen).toEqual([0, 9]);
		expect(t.is(Status.Loading)).toBe(false);
	});

	test("an effect that writes back into a task on its settle runs once per value", async () => {
		const d = deferred();
		const seen = [];
		let t;
		root((c) => {
			t = c.task(async (c) => await c.suspend(d.promise), 0);
			c.effect((c) => {
				const v = c.get(t);
				seen.push([v, t.is(Status.Loading)]);
				if (v === 1) {
					c.set(t, 2);
				}
			});
		});
		d.resolve(1);
		await settle();
		expect(seen).toEqual([[0, true], [1, false], [2, false]]);
	});

	test("an effect that reacts to a settle by creating a task and spawns over the settled task", async () => {
		const d = deferred();
		const out = [];
		root((c) => {
			const t = c.task(async (c) => await c.suspend(d.promise), 0);
			c.effect((c) => {
				if (c.get(t) === 1) {
					const t2 = c.task(async (c) => (await c.suspend(t)) * 10);
					c.spawn(async (c) => {
						out.push(await c.suspend(t2));
					});
					c.spawn(async (c) => {
						out.push("t" + (await c.suspend(t)));
					});
				}
			});
		});
		d.resolve(1);
		await settle();
		expect(out.slice().sort()).toEqual([10, "t1"].sort());
	});

	test("a waiter's callback write and the settle reach an effect in one tick", async () => {
		const d = deferred();
		const s = signal(0);
		const seen = [];
		root((c) => {
			const t = c.task(async (c) => await c.suspend(d.promise), 0);
			c.spawn((c) => {
				c.suspend(t, (v) => {
					c.set(s, v);
				});
			});
			c.effect((c) => {
				seen.push([c.get(t), c.get(s)]);
			});
		});
		d.resolve(1);
		await settle();
		expect(seen).toEqual([[0, 0], [1, 1]]);
	});
});
