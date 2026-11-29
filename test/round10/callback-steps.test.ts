import { describe, test, expect, deferred } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import type { Step, Task } from "#anod";

/**
 * Round 10, callback steps: runStep, hold, and the edges where a step
 * meets a foreign thenable, a teardown, or a misuse that the types let
 * through. The round found these on generator runs; generators and
 * c.wait() are gone since, and these tests pin the same engine
 * behaviour with callback steps, c.suspend(x, onResolve, onReject).
 */

const settle = async (n = 20) => {
	for (let i = 0; i < n; i++) {
		await Promise.resolve();
	}
};


/** A thenable that keeps its callbacks, for the test to call by hand. */
function manual() {
	const calls: [(value: string) => void, (error: unknown) => void][] = [];
	return {
		calls,
		/** Not A+: it keeps the callbacks and returns nothing. */
		thenable: {
			then(res: (value: string) => void, rej: (error: unknown) => void) {
				calls.push([res, rej]);
			}
		} as unknown as PromiseLike<string>
	};
}

/**
 * A socket whose reads are thenables that call back synchronously, as a
 * hand-rolled event thenable does: close() answers the pending read.
 */
function syncSocket() {
	let pending = null as ((value: string) => void) | null;
	return {
		next(): PromiseLike<string> {
			/** Not A+: it keeps the callback and returns nothing. */
			return {
				then(res: (value: string) => void) {
					pending = res;
				}
			} as unknown as PromiseLike<string>;
		},
		close() {
			const res = pending;
			pending = null;
			if (res !== null) {
				res("closed");
			}
		}
	};
}

describe("foreign thenables", () => {
	/** Was a bug: a thenable that called back a second time (or
	 *  resolved and then rejected) answered the run's NEXT step, which
	 *  was of the same activation and waited again. Promises/A+ 2.3.3.3.3
	 *  takes the first call only, and c.suspend()'s callback works like
	 *  .then(onResolve, onReject). A wait now takes one answer (listen). */
	test("a thenable that calls back twice does not answer the next step", async () => {
		const { calls, thenable } = manual();
		const d = deferred();
		const seen: string[] = [];
		const t = c.task((c) => c.suspend(thenable, (a) => {
			seen.push("a=" + a);
			return c.suspend(d.promise, (b) => {
				seen.push("b=" + b);
				return a + "," + b;
			});
		}));
		calls[0][0]("first");
		calls[0][0]("second");
		expect(seen).toEqual(["a=first"]);
		expect(t.is(Status.Loading)).toBe(true);
		d.resolve("real");
		await settle();
		expect(seen).toEqual(["a=first", "b=real"]);
		expect(c.peek(t)).toBe("first,real");
		c.dispose(t);
	});

	/** Was a bug, with the same cause as the test above. */
	test("a thenable that resolves and then rejects does not reject the next step", async () => {
		const { calls, thenable } = manual();
		const d = deferred();
		const seen: string[] = [];
		const t = c.task((c) => c.suspend(thenable, () => c.suspend(d.promise, (b) => {
			seen.push("b=" + b);
			return seen.length;
		}, (err) => {
			seen.push("caught " + err.error);
			return seen.length;
		})));
		calls[0][0]("first");
		calls[0][1]("late");
		expect(seen).toEqual([]);
		d.resolve("real");
		await settle();
		expect(seen).toEqual(["b=real"]);
		c.dispose(t);
	});
});

describe("teardown", () => {
	/** Was a bug: a plain write that takes the place of a task's load
	 *  ran the task's cleanups while the old activation still waited. A
	 *  cleanup that closes the socket answers the pending read at once,
	 *  and the step after it ran inside the teardown ("stale step"), and
	 *  its c.set(last, ...) landed. A re-run or a disposal never resumes
	 *  it. The guide says a step only runs while its run is current, and
	 *  that a plain write takes the place of the task's own load. Fixed:
	 *  supersede() clears FLAG_SUSPEND and FLAG_CALLBACK before the
	 *  cleanups run, as _update does. The first cleanup stands for what
	 *  was the generator's finally. */
	test("a write that takes the place of the load never runs the next step from a cleanup", async () => {
		const last = c.signal("none");
		const log: string[] = [];
		let task!: Task<string>;
		const r = c.root((r) => {
			task = r.task((c) => {
				const socket = syncSocket();
				/** Cleanups run last-in first-out: this one stands for the finally. */
				c.cleanup(() => {
					log.push("finally");
				});
				c.cleanup(() => {
					log.push("cleanup");
					socket.close();
				});
				const read = (): Step<string> => c.suspend(socket.next(), (v) => {
					log.push("stale step " + v);
					c.set(last, v);
					return read();
				});
				return read();
			});
			r.spawn((c) => {
				c.get(task);
			});
		});
		await settle();
		c.set(task, "written");
		await settle();
		expect(log).toEqual(["cleanup", "finally"]);
		expect(c.peek(last)).toBe("none");
		expect(c.peek(task)).toBe("written");
		c.dispose(r);
	});

	/** Was unclear, then a bug: a c.cleanup(fn) made in a cleanup while a
	 *  re-run tears the activation down joined the NEW run's hooks, and
	 *  ran at the next re-run, after that run's own cleanups, while on a
	 *  disposal it ran at once. The old run's c has not ended during its
	 *  teardown (it ends once its cleanups have run), so the hook reached
	 *  the node. Now a hook added in the teardown runs at once, on a
	 *  re-run as on a disposal. */
	test("a cleanup made in a spawn's cleanup during a re-run belongs to the run that ended", async () => {
		const s = c.signal(0);
		const log: string[] = [];
		const sp = c.spawn((c) => {
			const n = c.get(s);
			c.cleanup(() => {
				log.push("finally " + n);
				c.cleanup(() => log.push("late cleanup " + n));
			});
			c.suspend(new Promise(() => {}), () => {});
		});
		await settle();
		c.set(s, 1);
		expect(log).toEqual(["finally 0", "late cleanup 0"]);
		c.dispose(sp);
	});
});

describe("pinned (passing)", () => {
	test("an errored task and a disposed one reach onReject as a Defect, and the run goes on", async () => {
		const bad = c.task(() => {
			throw new Error("bad");
		});
		const loading = c.task((c) => c.suspend(new Promise(() => {}), () => {}));
		const seen: string[] = [];
		const t = c.task((c) => c.suspend(bad, () => { }, (err) => {
			seen.push(err instanceof Defect ? (err.error as Error).message : "raw");
			return c.suspend(loading, () => { }, (err) => {
				seen.push(err instanceof Defect && err.type === Defect.Panic ? "panic" : "other");
				return c.suspend(Promise.resolve(7), (v) => v + 1);
			});
		}));
		c.peek(t);
		c.dispose(loading);
		await settle();
		expect(seen).toEqual(["bad", "panic"]);
		expect(c.peek(t)).toBe(8);
		c.dispose(t);
		c.dispose(bad);
	});

	test("a thenable whose then() throws reaches onReject", () => {
		const t = c.task((c) => c.suspend({
			then() {
				throw new Error("then threw");
			}
		}, () => "no", (err) => err instanceof Defect ? (err.error as Error).message : "raw"));
		expect(c.peek(t)).toBe("then threw");
		c.dispose(t);
	});

	test("a cleanup on a re-run of a spawn waiting in a step sees the controller aborted and may still write through c", async () => {
		const s = c.signal(0);
		const out = c.signal("none");
		const seen: string[] = [];
		const sp = c.spawn((c) => {
			const n = c.get(s);
			const ctrl = c.controller();
			c.cleanup(() => {
				seen.push(n + ":" + ctrl.signal.aborted);
				c.set(out, "finally " + n);
			});
			c.suspend(new Promise(() => {}), () => {});
		});
		await settle();
		c.set(s, 1);
		expect(seen).toEqual(["0:true"]);
		expect(c.peek(out)).toBe("finally 0");
		c.dispose(sp);
	});

	test("a write that takes the place of the load runs the cleanups once and drops its late value", async () => {
		const d = deferred();
		const log: string[] = [];
		const t = c.task((c) => {
			c.cleanup(() => {
				log.push("finally");
			});
			return c.suspend(d.promise, (v) => {
				log.push("late " + v);
				return v;
			});
		});
		const w = c.task((c) => c.suspend(t, (v) => "w:" + v));
		c.peek(w);
		c.set(t, "written");
		d.resolve("server");
		await settle();
		expect(log).toEqual(["finally"]);
		expect(c.peek(t)).toBe("written");
		expect(c.peek(w)).toBe("w:written");
		c.dispose(w);
		c.dispose(t);
	});

	test("an eager task waiting in a step tears its old run down at once on a dep change", () => {
		const s = c.signal(0);
		const log: string[] = [];
		const t = c.task(
			(c) => {
				const n = c.get(s);
				c.cleanup(() => {
					log.push("finally " + n);
				});
				return c.suspend(new Promise(() => {}), () => {});
			},
			void 0,
			Mode.Eager
		);
		c.set(s, 1);
		expect(log).toEqual(["finally 0"]);
		c.dispose(t);
		expect(log).toEqual(["finally 0", "finally 1"]);
	});

	test("a stable task tracks a dep it reads in its step", async () => {
		const a = c.signal(1);
		const b = c.signal(10);
		const t = c.task(
			(c) => {
				const x = c.get(a);
				return c.suspend(Promise.resolve(), () => x + c.get(b));
			},
			void 0,
			Mode.Stable
		);
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(11);
		c.set(b, 20);
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(21);
		c.dispose(t);
	});

	test("a dep read in the fn in one run and in the step in the next stays tracked", async () => {
		const flag = c.signal(true);
		const x = c.signal(0);
		let runs = 0;
		const t = c.task(
			(c) => {
				runs++;
				const f = c.get(flag);
				if (f) {
					c.get(x);
				}
				return c.suspend(Promise.resolve(), () => {
					if (!f) {
						c.get(x);
					}
					return runs;
				});
			},
			void 0,
			Mode.Eager
		);
		await settle();
		c.set(flag, false);
		await settle();
		expect(runs).toBe(2);
		c.set(x, 1);
		await settle();
		expect(runs).toBe(3);
		c.dispose(t);
	});

	test("a shielded spawn waiting in a step: dispose() lets it finish, dispose(true) tears it down at once", async () => {
		const d1 = deferred();
		const d2 = deferred();
		const log: string[] = [];
		const a = c.spawn((c) => {
			c.shield(true);
			c.cleanup(() => {
				log.push("a finally");
			});
			c.suspend(d1.promise, (v) => {
				log.push("a got " + v);
			});
		});
		const b = c.spawn((c) => {
			c.shield(true);
			c.cleanup(() => {
				log.push("b finally");
			});
			c.suspend(d2.promise, (v) => {
				log.push("b got " + v);
			});
		});
		c.dispose(a);
		c.dispose(b, true);
		expect(log).toEqual(["b finally"]);
		expect(a.is(Status.Disposed)).toBe(false);
		d1.resolve(1);
		d2.resolve(2);
		await settle();
		expect(log).toEqual(["b finally", "a got 1", "a finally"]);
		expect(a.is(Status.Disposed)).toBe(true);
	});

	test("a long run of settled task and array steps runs in constant stack", () => {
		const done = c.task(() => 1);
		const s = c.signal(1);
		c.peek(done);
		const t = c.task((c) => {
			const loop = (i: number, n: number): number | Step<number> => {
				if (i === 20000) {
					return n;
				}
				return c.suspend(done, (x) => c.suspend([done, s], (xs) => loop(i + 1, n + x + xs[1])));
			};
			return loop(0, 0);
		});
		expect(c.peek(t)).toBe(40000);
		c.dispose(t);
		c.dispose(done);
	});

	test("a suspend whose argument runs another task's steps synchronously keeps both values apart", async () => {
		const s = c.signal(1);
		const inner = c.task((c) => c.suspend(c.get(s) * 10, (v) => c.suspend(v + 1, (w) => w)));
		const outer = c.task((c) =>
			/** Pulling inner (stale) runs its steps, and their suspends,
			 *  while this suspend's argument is evaluated. */
			c.suspend(c.get(inner), (a) => c.suspend([inner, Promise.resolve("p")], (b) => a + ":" + b.join(",")))
		);
		c.peek(outer);
		await settle();
		expect(c.peek(outer)).toBe("11:11,p");
		c.set(s, 2);
		c.peek(outer);
		await settle();
		expect(c.peek(outer)).toBe("21:21,p");
		c.dispose(outer);
		c.dispose(inner);
	});
});
