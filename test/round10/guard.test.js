import { describe, test, expect } from "#test-runner";
import { signal, root, c, Mode, Status } from "#anod";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Round 10, guarded writes: c.guard(fn). Where guard(), landGuards(),
 * landGuard(), runGuards() and unguard() meet the rest of the engine:
 * the _ctime bookkeeping, the async machinery that reads FLAG_STALE as
 * "this run is dead", and what else can land in the guarded pass.
 */

const settle = async (n = 20) => {
	for (let i = 0; i < n; i++) {
		await Promise.resolve();
	}
};

describe("guarded writes", () => {
	/** VERDICT: BUG. After a guard lands, a later notice through a
	 *  compute that ends in no change runs the writer again. The guard
	 *  wrote s; unguard() refreshed `b` (the compute over s the writer
	 *  reads), which stamped b._ctime with the guard's flush time, later
	 *  than the writer's _time. Next, a write to t marks b stale and the
	 *  writer pending; b re-runs to the same value, so its _ctime stays,
	 *  but checkSingle()/needsUpdate() compare b._ctime > writer._time,
	 *  which is still true from the guard, and the writer runs. The guide
	 *  (posts-and-guards, "It guards the writer through computes too")
	 *  says only "a later change to it from anywhere else still reaches
	 *  the spawn"; t changed nothing the writer reads. With a spawn this
	 *  is the documented save case re-saving on a no-op (checked: a spawn
	 *  reading `doc = compute(draft + ...)` saves twice). A signal dep
	 *  doesn't show it: signals keep SignalProto._ctime = 0. Root cause:
	 *  unguard() leaves the writer's _time behind its refreshed deps'
	 *  _ctime (bumping _time itself is not free: it is a task's activation
	 *  number and version()). Hot path? no (unguard is cold; the fix
	 *  belongs there, not in needsUpdate).
	 *  SKEPTIC: CONFIRMED — reproduced: b._ctime 5 > writer _time 3 after the guard, and the no-op t write runs the effect again; the same graph with a plain write instead of the guard doesn't. */
	test("a no-op notice through a compute after the guard doesn't run the writer", async () => {
		const s = signal(0);
		const t = signal(0);
		const b = c.compute((c) => c.get(s) + (c.get(t) > 100 ? 1 : 0));
		let runs = 0;
		const r = root((r) => {
			r.effect((c) => {
				runs++;
				c.get(b);
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
			});
		});
		await settle();
		expect(c.peek(s)).toBe(1);
		expect(runs).toBe(1);
		c.set(t, 5);
		expect(c.peek(b)).toBe(1);
		expect(runs).toBe(1);
		c.dispose(r);
	});

	/** VERDICT: BUG. Another run's write that the guarded commit wakes
	 *  is swallowed by the guard. The guard sets task `tk`; a spawn
	 *  waiting on tk through c.suspend(tk, onResolve) resumes
	 *  synchronously in that settle (guide async §4: "the callback runs
	 *  synchronously, in the same tick") and writes x, which the writer
	 *  reads. That write is queued into the same sender pass as the
	 *  guard's (flush's do/while drains writes queued during the drain),
	 *  while the writer is still marked FLAG_STALE by runGuards(), so
	 *  notify() skips it, and unguard() then clears the mark. The writer
	 *  never runs: it keeps showing x = 0 while x is 7. The guide: "A
	 *  change from anywhere else runs the writer" and "Writes made outside
	 *  fn are plain writes". The same happens with a generator spawn
	 *  (`yield tk`) and a generator task; an async spawn
	 *  (`await c.suspend(tk)`) is fine, since it resumes on a microtask,
	 *  after unguard() (pinned below). Root cause: settleTask() ->
	 *  settleNotify() -> resumeWaiters() -> relay()/runStep() runs user
	 *  steps inside landGuard()'s first sender pass, before unguard().
	 *  Hot path? no (guard and callback-settle paths are cold).
	 *  SKEPTIC: CONFIRMED — the guide says "Async derivations aren't covered ... its settle later reaches the spawn as a change of its own"; an effect relaying tk to x does run the writer ([0, 7]), so the result depends only on how the resumed step is scheduled. */
	test("a callback step that the guarded write resumes writes as from elsewhere: the writer runs", async () => {
		const x = signal(0);
		const seen = [];
		const r = root((r) => {
			const tk = r.task((c) => c.suspend(() => {}));
			r.spawn((c) => {
				c.suspend(tk, (v) => {
					c.set(x, v);
				});
			});
			r.effect((c) => {
				seen.push(c.get(x));
				if (seen.length === 1) {
					c.guard((c) => c.set(tk, 7));
				}
			});
		});
		await settle();
		expect(c.peek(x)).toBe(7);
		expect(seen).toEqual([0, 7]);
		c.dispose(r);
	});

	/** VERDICT: BUG. A writer that waits, through a callback suspend, on
	 *  the task its own guard writes never resumes, and stays loading for
	 *  good. runGuards() marks the writer FLAG_STALE before the commit;
	 *  commitTask() -> settleTask() -> settleNotify() delivers to the
	 *  writer's step, and relay() asks isCurrent(), which reads the guard's
	 *  STALE mark as "the run went stale, its re-run takes over" and drops
	 *  the step. unguard() then clears the mark, so no re-run ever comes:
	 *  a hang. The guide promises the guard only keeps the writes from
	 *  running the writer again, not that it kills the writer's own run.
	 *  Reproduces with a generator spawn (`yield tk`) and a task waiting
	 *  through a callback too; `await c.suspend(tk)` resumes (microtask,
	 *  after unguard). Root cause: the guard borrows FLAG_STALE, which
	 *  isCurrent() (and settleNotify's pass 2 with `rerun`) treat as a dead
	 *  run. Hot path? no.
	 *  SKEPTIC: CONFIRMED — relay() -> isCurrent() returns false on (STALE & ~DISPOSING) === STALE, unhold()s the step, and unguard() clears the mark without anything queuing a re-run: the spawn stays loading for good. */
	test("a writer waiting through a callback on the task its guard writes resumes", async () => {
		const got = [];
		let sp;
		const r = root((r) => {
			const tk = r.task((c) => c.suspend(() => {}));
			sp = r.spawn((c) => {
				c.guard((c) => c.set(tk, 5));
				c.suspend(tk, (v) => {
					got.push(v);
				});
			});
		});
		await settle();
		expect(got).toEqual([5]);
		expect(sp.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	/** VERDICT: BUG. A guard is dropped when the writes its step queued
	 *  before it fail. landGuard() lands the step's queued writes first
	 *  (`if (queued()) flush();`), outside its try; an effect that throws
	 *  on that write (no handler) makes the flush throw, landGuards()
	 *  catches it as an unhandled rejection, which is right (endTick's
	 *  rule), but skips the transact(runGuards, ...) for that writer, so
	 *  fn never runs: b stays 0. The guide says the guard lands "after the
	 *  writes the run queued before it", and is dropped only when its run
	 *  has ended; the spawn is live and not disposed. If the spawn is
	 *  still parked at a suspend, the suspend lands the writes first and
	 *  the guard does land (checked), so the outcome depends on timing.
	 *  Root cause: landGuard()'s pre-flush throws past the guard. Hot
	 *  path? no. The scenario runs in a child process, since the error
	 *  is an expected unhandled rejection, which bun's runner reports as
	 *  a failure of whatever test is running.
	 *  SKEPTIC: CONFIRMED — landGuard()'s `if (queued()) flush();` sits outside the try; wrapping it in try/catch that rethrows from RESOLVED.then (as landGuards does) makes this pass with no other test changing (tried on a copy of the full suite). */
	test("a guard still lands when the writes its step queued before it fail", () => {
		const url = pathToFileURL(fileURLToPath(new URL("../../src/index.js", import.meta.url))).href;
		const script = `
			const errors = [];
			process.on("unhandledRejection", (e) => { errors.push(String(e && e.error ? e.error.message : e)); });
			import(${JSON.stringify(url)}).then(async ({ signal, root, c }) => {
				const a = signal(0);
				const b = signal(0);
				root((r) => { r.effect((c) => { if (c.get(a) === 1) throw new Error("boom"); }); });
				root((r) => {
					r.spawn(async (c) => {
						await c.suspend(Promise.resolve());
						c.set(a, 1);
						c.guard((c) => c.set(b, 1));
					});
				});
				await new Promise((res) => setTimeout(res, 5));
				console.log(JSON.stringify({ a: c.peek(a), b: c.peek(b), errors }));
			});
		`;
		const out = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
		const result = JSON.parse(out.stdout.trim().split("\n").pop());
		expect(result.a).toBe(1);
		expect(result.errors).toEqual(["boom"]);
		expect(result.b).toBe(1);
	});

	/** VERDICT: DESIGN-QUESTION. A sync effect's guard from an older run
	 *  lands after the effect ran again, overwrites the newer write, and
	 *  leaves the effect's view stale for good. Run 1 sees 5 and queues a
	 *  clamp to 3; before the microtask, c.set(s, 1) runs it again (run 2
	 *  queues nothing). The guard lands anyway: runGuards() drops a guard
	 *  only if `ctx === node || ctx._node === node` fails, and a sync
	 *  node's ctx is the node. It then marks the writer, so the 3 never
	 *  reaches it: s is 3, the effect last saw 1, and the user's 1 was
	 *  replaced by a clamp of a value that no longer exists. The guide
	 *  states the rule ("A sync compute's or effect's `c` is the node
	 *  itself, which only ends when it is disposed"), so this is the
	 *  documented design, but it is the exact race the spawn rule exists
	 *  to stop ("so that save's copy never overwrites the edit"). Option:
	 *  record node._time in guard() for a sync node and drop the guard in
	 *  runGuards() when it moved (a cold-path compare). The same race lets
	 *  writer B's old guard land right after writer A's guard re-ran B in
	 *  the same landGuards() batch. Hot path? no.
	 *  SKEPTIC: NOT A BUG — posts-and-guards.md says outright that a sync node's `c` "only ends when it is disposed", so its guard lands; the design question (drop it by comparing _time) stays open for the user. */
	test("a sync effect's guard from a run that has run again is dropped", async () => {
		const s = signal(5);
		const seen = [];
		const r = root((r) => {
			r.effect((c) => {
				const v = c.get(s);
				seen.push(v);
				if (v > 3) {
					c.guard((c) => c.set(s, 3));
				}
			});
		});
		c.set(s, 1);
		await settle();
		expect(seen).toEqual([5, 1]);
		expect(c.peek(s)).toBe(1);
		c.dispose(r);
	});

	/** VERDICT: UNCLEAR. A lazy compute writer that is only pending when
	 *  its guard lands runs again because of its own guard. w reads
	 *  `par` (t % 2) and s. c.set(t, 2) marks w pending (par didn't
	 *  change, but nothing pulled w yet: it is lazy). The guard lands;
	 *  runGuards() skips the mark for a STALE or PENDING writer ("A writer
	 *  that is stale or pending already runs again"), so the guarded write
	 *  to s reaches w, and the next read runs it: runs = 2. Without the
	 *  guard's write, the read would find par unchanged and not run it.
	 *  PENDING is a maybe, not a change (needsUpdate decides). Marking it
	 *  anyway is not a fix either: unguard() clears PENDING, which would
	 *  lose a real change behind it. A fix would resolve the pending first
	 *  (transact(needsUpdate, node)) before choosing. Hot path? no.
	 *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION) — landGuard()'s comment ("A writer that is stale or pending already runs again ... it is not marked") and guide line "If the writer has been marked by another change ... it runs again as usual" choose this on purpose. Only a lazy compute with no readers can be pending when a guard lands, and the extra run gives the right, fresher value. */
	test("a pending lazy writer whose deps didn't change isn't run by its own guard", async () => {
		const s = signal(0);
		const t = signal(0);
		const par = c.compute((c) => c.get(t) % 2);
		let runs = 0;
		const w = c.compute((c) => {
			runs++;
			c.get(par);
			const v = c.get(s);
			if (v === 0) {
				c.guard((c) => c.set(s, 1));
			}
			return v;
		});
		c.peek(w);
		c.set(t, 2);
		await settle();
		expect(c.peek(s)).toBe(1);
		expect(c.peek(w)).toBe(0);
		expect(runs).toBe(1);
		c.dispose(w);
	});

	/** VERDICT: UNCLEAR. Whether a cleanup's write, caused by a dispose
	 *  that fn makes, is guarded depends on whether fn also wrote
	 *  something. runGuards() marks the writer only `if (SENDER_COUNT > 0)`
	 *  after fn returns; a dispose made in the transaction is queued in
	 *  DISPOSES, and its cleanup's write is queued only when the flush
	 *  runs it. fn that only disposes: not marked, the cleanup's write to
	 *  s runs the writer (runs = 2). Same fn plus any write: marked, and
	 *  the same cleanup write is guarded (runs = 1, checked). The guide:
	 *  "Every write fn makes is guarded, through whichever c" — either
	 *  reading is defensible, but it should not hinge on an unrelated
	 *  write. Fix: test DISPOSER_COUNT too. Hot path? no.
	 *  SKEPTIC: CONFIRMED — the inconsistency is real (runGuards() tests only SENDER_COUNT, and a dispose made in fn is still sitting in DISPOSES). `SENDER_COUNT > 0 || DISPOSER_COUNT > 0` passes this, and no other test changes in the full suite (tried on a copy). */
	test("a cleanup write caused by fn's dispose is guarded whether or not fn wrote anything", async () => {
		const s = signal(0);
		let runs = 0;
		const inner = root((ir) => {
			ir.cleanup(() => c.set(s, 5));
		});
		const r = root((r) => {
			r.effect((c) => {
				runs++;
				c.get(s);
				if (runs === 1) {
					c.guard(() => c.dispose(inner));
				}
			});
		});
		await settle();
		expect(c.peek(s)).toBe(5);
		expect(runs).toBe(1);
		c.dispose(r);
	});

	/** VERDICT: UNCLEAR. A c.get() in fn on a spawn's context, while the
	 *  spawn is parked at a suspend, is tracked: a later write to what fn
	 *  read runs the spawn again. The guide: "fn gets the writer's
	 *  context. Its reads aren't tracked: the run is over. Read with
	 *  c.peek(x)." On an effect's or compute's context, c.get() in fn
	 *  throws "Cannot use a context outside its run" (consistent with
	 *  "use peek"); on a parked spawn, val() sees an active activation and
	 *  reads through _readAsync(), as a read after an await. The run is
	 *  not over, so the guide's premise fails; either fn's reads should
	 *  not track (or throw, as on sync contexts), or the guide should say
	 *  a parked run's c.get() tracks. Hot path? no.
	 *  SKEPTIC: DOWNGRADE (to DESIGN-QUESTION) — this matches how a listener's read on a parked run behaves everywhere else (async.md: reads track as after an await), so the engine is consistent. What's wrong is guide line "Its reads aren't tracked: the run is over", which doesn't hold for a parked task or spawn. Either fix the doc or make fn's reads untracked. */
	/** Decided (D10): the engine is consistent, the guide changed. fn on
	 *  a waiting spawn reads through its c as after an await: it tracks. */
	test("a read in fn on a parked spawn's context tracks, as a read after an await does", async () => {
		const o = signal(0);
		let runs = 0;
		const r = root((r) => {
			r.spawn(async (c) => {
				runs++;
				c.guard((c) => {
					try {
						c.get(o);
					} catch (e) {
						/* throwing like a sync context would be fine too */
					}
				});
				await c.suspend(new Promise(() => {}));
			});
		});
		await settle();
		c.set(o, 1);
		await settle();
		expect(runs).toBe(2);
		c.dispose(r);
	});
});

describe("pinned (passing)", () => {
	test("an awaited task that the guarded write settles resumes after the guard: its write reaches the writer", async () => {
		const x = signal(0);
		const seen = [];
		const r = root((r) => {
			const tk = r.task((c) => c.suspend(() => {}));
			r.spawn(async (c) => {
				const v = await c.suspend(tk);
				c.set(x, v);
			});
			r.effect((c) => {
				seen.push(c.get(x));
				if (seen.length === 1) {
					c.guard((c) => c.set(tk, 7));
				}
			});
		});
		await settle();
		expect(seen).toEqual([0, 7]);
		c.dispose(r);
	});

	test("a writable compute that writes itself in a guard keeps the write and doesn't run again", async () => {
		const s = signal(1);
		let runs = 0;
		const seen = [];
		const w = c.compute((c) => {
			runs++;
			const v = c.get(s) * 2;
			if (v > 2) {
				c.guard((c) => c.set(w, 100));
			}
			return v;
		});
		const r = root((r) => r.effect((c) => {
			seen.push(c.get(w));
		}));
		c.set(s, 2);
		expect(c.peek(w)).toBe(100);
		expect(seen).toEqual([2, 4, 100]);
		expect(runs).toBe(2);
		await settle();
		expect(runs).toBe(2);
		c.dispose(r);
	});

	test("an eager compute writer, and an eager compute between writer and write, are guarded", async () => {
		const s = signal(0);
		let wruns = 0;
		const w = c.compute((c) => {
			wruns++;
			const v = c.get(s);
			if (v === 0) {
				c.guard((c) => c.set(s, 1));
			}
			return v;
		}, void 0, Mode.Eager);
		const s2 = signal(0);
		const b = c.compute((c) => c.get(s2) * 2, void 0, Mode.Eager);
		let eruns = 0;
		const r = root((r) => {
			r.effect((c) => {
				eruns++;
				c.get(b);
				if (eruns === 1) {
					c.guard((c) => c.set(s2, 1));
				}
			});
		});
		await settle();
		expect(c.peek(s)).toBe(1);
		expect(wruns).toBe(1);
		expect(c.peek(w)).toBe(0);
		expect(c.peek(b)).toBe(2);
		expect(eruns).toBe(1);
		c.dispose(r);
		c.dispose(w);
	});

	test("a post's first write, made in fn, is guarded; its settle is a change of its own", async () => {
		let runs = 0;
		let t;
		let answer;
		const r = root((r) => {
			t = r.task(0);
			r.effect((c) => {
				runs++;
				c.get(t);
				if (runs === 1) {
					c.guard((c) => c.post((c) => {
						c.set(t, 5);
						c.suspend(() => new Promise((res) => {
							answer = res;
						}));
					}));
				}
			});
		});
		await settle();
		expect(c.peek(t)).toBe(5);
		expect(t.is(Status.Loading)).toBe(true);
		expect(runs).toBe(1);
		answer();
		await settle();
		expect(t.is(Status.Loading)).toBe(false);
		expect(runs).toBe(2);
		c.dispose(r);
	});

	test("c.touch() and a write to a value task in fn are guarded", async () => {
		const s = signal({ n: 0 });
		let runs = 0;
		let t;
		const r = root((r) => {
			t = r.task(0);
			r.effect((c) => {
				runs++;
				c.get(s);
				c.get(t);
				if (runs === 1) {
					c.guard((c) => {
						c.touch(s, (o) => {
							o.n = 1;
						});
						c.set(t, 3);
					});
				}
			});
		});
		await settle();
		expect(c.peek(s).n).toBe(1);
		expect(c.peek(t)).toBe(3);
		expect(runs).toBe(1);
		c.dispose(r);
	});

	test("fn that writes and then disposes the writer's owner keeps the write, and other readers see it", async () => {
		const s = signal(0);
		const go = signal(false);
		const seen = [];
		let r;
		r = root((rr) => {
			rr.effect((c) => {
				c.get(s);
				if (c.get(go)) {
					c.guard((c) => {
						c.set(s, 1);
						c.dispose(r);
					});
				}
			});
		});
		const r2 = root((rr) => rr.effect((c) => {
			seen.push(c.get(s));
		}));
		c.set(go, true);
		expect(c.peek(s)).toBe(1);
		expect(seen).toEqual([0, 1]);
		c.dispose(r2);
	});

	test("a lazy compute writer with no readers isn't run again by its guard", async () => {
		const s = signal(0);
		let runs = 0;
		const w = c.compute((c) => {
			runs++;
			const v = c.get(s);
			if (v === 0) {
				c.guard((c) => c.set(s, 1));
			}
			return v;
		});
		expect(c.peek(w)).toBe(0);
		await settle();
		expect(c.peek(s)).toBe(1);
		expect(c.peek(w)).toBe(0);
		expect(runs).toBe(1);
		c.dispose(w);
	});
});
