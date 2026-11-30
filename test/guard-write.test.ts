import { describe, test, expect } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import type { Channel, Root, Spawn, Task } from "#anod";

/**
 * c.guard(fn): fn runs once the flush its writer ran in has drained, and
 * the writes it makes land together without running the node that made
 * them again: not through the senders it reads, and not through the
 * computes over them. A change from anywhere else still runs it.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

describe("a guarded write", () => {
	test("does not run its writer again: an effect that clamps what it reads runs once per change", async () => {
		const s = c.signal(5);
		let runs = 0;
		const r = c.root((r) => {
			r.effect((c) => {
				runs++;
				const v = c.get(s);
				if (v > 3) {
					c.guard(() => c.set(s, 3));
				}
			});
		});
		expect(runs).toBe(1);
		await settle();
		expect(c.peek(s)).toBe(3);
		expect(runs).toBe(1);
		c.set(s, 10);
		expect(runs).toBe(2);
		await settle();
		expect(c.peek(s)).toBe(3);
		expect(runs).toBe(2);
		c.dispose(r);
	});

	test("lands before the write that ran its writer returns, and its writes land together", () => {
		const trigger = c.signal(0);
		const a = c.signal(0);
		const b = c.signal(0);
		const seen: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				if (c.get(trigger) > 0) {
					c.guard(() => {
						c.set(a, 1);
						c.set(b, 2);
					});
				}
			});
			r.effect((c) => {
				seen.push(c.get(a) + ":" + c.get(b));
			});
		});
		c.set(trigger, 1);
		expect(c.peek(a)).toBe(1);
		expect(seen).toEqual(["0:0", "1:2"]);
		c.dispose(r);
	});

	test("guards the writer through the computes it reads, too", async () => {
		const s = c.signal(1);
		const doubled = c.compute((c) => c.get(s) * 2);
		let runs = 0;
		const r = c.root((r) => {
			r.effect((c) => {
				runs++;
				if (c.get(doubled) < 10) {
					c.guard(() => c.set(s, 5));
				}
			});
		});
		await settle();
		expect(c.peek(s)).toBe(5);
		expect(c.peek(doubled)).toBe(10);
		expect(runs).toBe(1);
		c.dispose(r);
	});

	test("a compute between them is brought up to date, so a later change through it still reaches the writer", async () => {
		const s = c.signal(1);
		const t = c.signal(0);
		const sum = c.compute((c) => c.get(s) + c.get(t));
		const seen: number[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				seen.push(c.get(sum));
				if (c.get(sum) === 1) {
					c.guard(() => c.set(s, 2));
				}
			});
		});
		await settle();
		expect(seen).toEqual([1]);
		c.set(t, 10);
		expect(seen).toEqual([1, 12]);
		c.dispose(r);
	});

	test("reaches every other reader of what it writes", async () => {
		const s = c.signal(0);
		const seen: number[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				c.get(s);
				c.guard(() => c.set(s, 1));
			});
			r.effect((c) => {
				seen.push(c.get(s));
			});
		});
		await settle();
		expect(seen).toEqual([0, 1]);
		c.dispose(r);
	});

	test("a writer that a change reached before the guard landed runs again, and reads its own write", async () => {
		const a = c.signal(1);
		const b = c.signal(0);
		let runs = 0;
		const w = c.compute((c) => {
			runs++;
			const x = c.get(a);
			const y = c.get(b);
			if (x !== y) {
				const next = x;
				c.guard(() => c.set(b, next));
			}
			return x + ":" + y;
		});
		expect(c.peek(w)).toBe("1:0");
		await settle();
		expect(c.peek(b)).toBe(1);
		expect(c.peek(w)).toBe("1:0");
		expect(runs).toBe(1);
		c.set(a, 5);
		expect(c.peek(w)).toBe("5:1");
		c.set(a, 7);
		await settle();
		expect(c.peek(b)).toBe(5);
		expect(c.peek(w)).toBe("7:5");
		await settle();
		expect(c.peek(b)).toBe(7);
		expect(c.peek(w)).toBe("7:5");
		c.dispose(w);
	});

	test("fn gets the writer's context, and a write through another c joins the guard", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		let runs = 0;
		let given = false;
		const r = c.root((r) => {
			r.effect((c) => {
				runs++;
				c.get(a);
				c.get(b);
				c.guard((g) => {
					given = g === c;
					g.set(a, 1);
					r.set(b, 1);
				});
			});
		});
		await settle();
		expect(given).toBe(true);
		expect(c.peek(a)).toBe(1);
		expect(c.peek(b)).toBe(1);
		expect(runs).toBe(1);
		c.dispose(r);
	});

	test("a writer's guards made one after another land as one", async () => {
		const trigger = c.signal(0);
		const a = c.signal(0);
		const b = c.signal(0);
		const seen: number[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				if (c.get(trigger) > 0) {
					c.guard(() => c.set(a, 1));
					c.guard(() => c.set(b, 1));
				}
			});
			r.effect((c) => {
				seen.push(c.get(a) + c.get(b));
			});
		});
		c.set(trigger, 1);
		await settle();
		expect(seen).toEqual([0, 2]);
		c.dispose(r);
	});

	test("a guard made in a guard fn joins it: both writes land together, guarded", () => {
		const a = c.signal(0);
		const b = c.signal(0);
		let runs = 0;
		const seen: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				runs++;
				c.get(a);
				c.get(b);
				if (runs === 1) {
					c.guard((c) => {
						c.set(a, 1);
						c.guard(() => c.set(b, 1));
					});
				}
			});
			r.effect((c) => {
				seen.push(c.get(a) + ":" + c.get(b));
			});
		});
		expect([c.peek(a), c.peek(b)]).toEqual([1, 1]);
		expect(seen).toEqual(["0:0", "1:1"]);
		expect(runs).toBe(1);
		c.dispose(r);
	});
	test("a writable compute that writes itself in a guard keeps the write and doesn't run again", async () => {
		const s = c.signal(1);
		let runs = 0;
		const seen: number[] = [];
		const w = c.compute((c) => {
			runs++;
			const v = c.get(s) * 2;
			if (v > 2) {
				c.guard((c) => c.set(w, 100));
			}
			return v;
		});
		const r = c.root((r) => r.effect((c) => {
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
		const s = c.signal(0);
		let wruns = 0;
		const w = c.compute((c) => {
			wruns++;
			const v = c.get(s);
			if (v === 0) {
				c.guard((c) => c.set(s, 1));
			}
			return v;
		}, void 0, Mode.Eager);
		const s2 = c.signal(0);
		const b = c.compute((c) => c.get(s2) * 2, void 0, Mode.Eager);
		let eruns = 0;
		const r = c.root((r) => {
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

	test("a cleanup's write, run by a dispose fn makes, is guarded though fn writes nothing", async () => {
		const s = c.signal(0);
		let runs = 0;
		const inner = c.root((ir) => {
			ir.cleanup(() => ir.set(s, 5));
		});
		const r = c.root((r) => {
			r.effect((c) => {
				runs++;
				c.get(s);
				if (runs === 1) {
					c.guard((c) => c.dispose(inner));
				}
			});
		});
		await settle();
		expect(c.peek(s)).toBe(5);
		expect(runs).toBe(1);
		c.dispose(r);
	});

	test("fn that writes and then disposes the writer's owner keeps the write, and other readers see it", () => {
		const s = c.signal(0);
		const go = c.signal(false);
		const seen: number[] = [];
		let r!: Root;
		r = c.root((rr) => {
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
		const r2 = c.root((rr) => rr.effect((c) => {
			seen.push(c.get(s));
		}));
		c.set(go, true);
		expect(c.peek(s)).toBe(1);
		expect(seen).toEqual([0, 1]);
		c.dispose(r2);
	});

	test("c.touch() and a write to a channel in fn are guarded", async () => {
		const s = c.signal({ n: 0 });
		let runs = 0;
		let t!: Channel<number>;
		const r = c.root((r) => {
			t = r.channel(0);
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

	test("a post's first write, made in fn, is guarded; its settle is a change of its own", async () => {
		let runs = 0;
		let t!: Channel<number>;
		let answer!: () => void;
		const r = c.root((r) => {
			t = r.channel(0);
			r.effect((c) => {
				runs++;
				c.get(t);
				if (runs === 1) {
					c.guard((c) => c.post(t, (c) => {
						c.set(t, 5);
						c.suspend(() => new Promise<void>((res) => {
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
});

describe("a guard that can't land", () => {
	test("is dropped when its writer is disposed first", () => {
		const s = c.signal(0);
		const r = c.root((r) => {
			const e = r.effect((c) => {
				c.guard(() => c.set(s, 1));
			});
			r.dispose(e);
		});
		expect(c.peek(s)).toBe(0);
		c.dispose(r);
	});

	test("a sync writer's guard is dropped when the writer runs again before it lands: the new run decides", () => {
		const s = c.signal(5);
		const seen: number[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				const v = c.get(s);
				seen.push(v);
				if (v > 3) {
					c.guard((c) => c.set(s, 3));
				}
			});
			/** Lands in the same flush, after the effect's first run. */
			r.set(s, 1);
		});
		expect(seen).toEqual([5, 1]);
		expect(c.peek(s)).toBe(1);
		c.dispose(r);
	});

	test("is dropped when the run of a spawn that made it has ended", async () => {
		const n = c.signal(0);
		const out = c.signal(-1);
		const writes: number[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				const v = c.get(n);
				c.guard(() => {
					writes.push(v);
					c.set(out, v);
				});
			});
			r.set(n, 1);
		});
		await settle();
		expect(writes).toEqual([1]);
		expect(c.peek(out)).toBe(1);
		c.dispose(r);
	});

	test("a fn that throws keeps the writes made before, and its error goes to the writer's owners", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const errors: string[] = [];
		const r = c.root((r) => {
			r.recover((err) => {
				errors.push((err.error as Error).message);
				return true;
			});
			r.effect((c) => {
				c.guard(() => {
					c.set(a, 1);
					throw new Error("guard threw");
				});
			});
		});
		await settle();
		expect(c.peek(a)).toBe(1);
		expect(c.peek(b)).toBe(0);
		expect(errors).toEqual(["guard threw"]);
		c.dispose(r);
	});
});

describe("a guard in an async run", () => {
	test("lands after the writes its step queued before it", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const seen: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				seen.push(c.get(a) + ":" + c.get(b));
			});
			r.spawn((c) => {
				c.suspend(Promise.resolve(), () => {
					c.set(a, 1);
					c.guard(() => c.set(b, 1));
				});
			});
		});
		await settle();
		expect(c.peek(a)).toBe(1);
		expect(c.peek(b)).toBe(1);
		expect(seen).toEqual(["0:0", "1:0", "1:1"]);
		c.dispose(r);
	});

	test("does not run a task that writes what it reads again, nor abort its load", async () => {
		const saved = c.signal(0);
		let runs = 0;
		let aborted = 0;
		const r = c.root((r) => {
			const t = r.task((c) => {
				runs++;
				const v = c.get(saved);
				c.controller().signal.addEventListener("abort", () => aborted++);
				return c.suspend(Promise.resolve(), () => {
					c.guard((c) => c.set(saved, v + 1));
					return c.suspend(Promise.resolve(), () => v);
				});
			});
			r.effect((c) => {
				c.get(t);
			});
		});
		await settle();
		expect(c.peek(saved)).toBe(1);
		expect(runs).toBe(1);
		expect(aborted).toBe(0);
		c.dispose(r);
	});

	test("works from a spawn's step, over what its fn read", async () => {
		const s = c.signal(0);
		let runs = 0;
		const r = c.root((r) => {
			r.spawn((c) => {
				runs++;
				const v = c.get(s);
				c.suspend(Promise.resolve(), () => {
					c.guard((c) => c.set(s, v + 1));
				});
			});
		});
		await settle();
		expect(c.peek(s)).toBe(1);
		expect(runs).toBe(1);
		c.dispose(r);
	});
	test("a read in fn through a parked spawn's context throws, as on a sync context, and tracks nothing", async () => {
		const o = c.signal(0);
		let runs = 0;
		let caught = null as Error | null;
		const r = c.root((r) => {
			r.spawn((c) => {
				runs++;
				c.guard((c) => {
					try {
						c.get(o);
					} catch (e) {
						caught = e as Error;
					}
				});
				c.suspend(new Promise(() => {}), () => {});
			});
		});
		await settle();
		expect(caught && caught.message).toBe("Cannot use a context outside its run");
		c.set(o, 1);
		await settle();
		expect(runs).toBe(1);
		c.dispose(r);
	});
});

/**
 * Once the guard has landed, the writer has seen its writes, through the
 * computes it reads too: a later notice through them that changes nothing
 * doesn't run it. Its activation is unchanged: a continuation in flight
 * still resumes, and c.version() stays the same.
 */
describe("after a guard, the writer has seen its writes", () => {
	function deferred<T = void>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((res) => (resolve = res));
		return { promise, resolve };
	}

	/** b changes with s, never with t. */
	function graph() {
		const s = c.signal(0);
		const t = c.signal(0);
		const b = c.compute((c) => c.get(s) + c.get(t) * 0);
		return { s, t, b };
	}

	test("an effect: a no-op notice through a compute doesn't run it", async () => {
		const { s, t, b } = graph();
		let runs = 0;
		const r = c.root((r) => {
			r.effect((c) => {
				runs++;
				c.get(b);
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
			});
		});
		await settle();
		expect(c.peek(b)).toBe(1);
		c.set(t, 1);
		expect(runs).toBe(1);
		/** A change from elsewhere still runs it. */
		c.set(s, 2);
		expect(runs).toBe(2);
		c.dispose(r);
	});

	test("a spawn that waits: the notice doesn't run it, and its continuation resumes in the same activation", async () => {
		const { s, t, b } = graph();
		const d = deferred<string>();
		const log: unknown[] = [];
		let runs = 0;
		let sp!: Spawn;
		const r = c.root((r) => {
			sp = r.spawn((c) => {
				runs++;
				c.get(b);
				const version = c.version();
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
				c.suspend(d.promise, (got) => {
					log.push(got, c.version() === version, c.peek(b));
				});
			});
		});
		await settle();
		c.set(t, 1);
		expect(runs).toBe(1);
		d.resolve("done");
		await settle();
		expect(log).toEqual(["done", true, 1]);
		expect(sp.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	test("a task that waits: the notice doesn't run it, and it settles with what its continuation returns", async () => {
		const { s, t, b } = graph();
		const d = deferred<string>();
		let runs = 0;
		const tk = c.task((c) => {
			runs++;
			c.get(b);
			const version = c.version();
			if (c.peek(s) === 0) {
				c.guard((c) => c.set(s, 1));
			}
			return c.suspend(d.promise, (got) => got + (c.version() === version ? " in the same activation" : " in another"));
		});
		c.peek(tk);
		await settle();
		c.set(t, 1);
		c.peek(tk);
		expect(runs).toBe(1);
		d.resolve("done");
		await settle();
		expect(c.peek(tk)).toBe("done in the same activation");
		expect(tk.is(Status.Loading)).toBe(false);
		c.dispose(tk);
	});

	test("a task waiting on a callback: the callback still settles it", async () => {
		const { s, t, b } = graph();
		let resolve!: (value?: unknown) => void;
		let runs = 0;
		const tk = c.task((c) => {
			runs++;
			c.get(b);
			if (c.peek(s) === 0) {
				c.guard((c) => c.set(s, 1));
			}
			c.suspend((res) => (resolve = res));
		});
		c.peek(tk);
		await settle();
		c.set(t, 1);
		resolve(42);
		expect(c.peek(tk)).toBe(42);
		expect(runs).toBe(1);
		c.dispose(tk);
	});

	test("a spawn that a change from elsewhere runs again after the guard: the old continuation is dropped", async () => {
		const { s, b } = graph();
		const u = c.signal(0);
		const first = deferred<string>();
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				const run = c.get(u);
				c.get(b);
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
				c.suspend(run === 0 ? first.promise : Promise.resolve("second"), (got) => {
					log.push(run + ":" + got);
				});
			});
		});
		await settle();
		c.set(u, 1);
		first.resolve("first");
		await settle();
		expect(log).toEqual(["1:second"]);
		c.dispose(r);
	});

	test("a spawn that waits again once the guard has landed resumes each time", async () => {
		const { s, t, b } = graph();
		const d = [deferred<number>(), deferred<number>(), deferred<number>()];
		const log: unknown[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				c.get(b);
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
				c.suspend(d[0].promise, (x) => {
					log.push(x);
					c.suspend(d[1].promise, (y) => {
						log.push(y);
						c.suspend(d[2].promise, (z) => {
							log.push(z);
						});
					});
				});
			});
		});
		await settle();
		c.set(t, 1);
		for (let i = 0; i < 3; i++) {
			d[i].resolve(i);
			await settle();
		}
		expect(log).toEqual([0, 1, 2]);
		c.dispose(r);
	});

	test("a task whose callback steps wait again once the guard has landed settles with the last step", async () => {
		const { s, t, b } = graph();
		const d = [deferred<string>(), deferred<string>()];
		let resolve!: (value?: unknown) => void;
		const tk = c.task((c) => {
			c.get(b);
			if (c.peek(s) === 0) {
				c.guard((c) => c.set(s, 1));
			}
			return c.suspend(d[0].promise, (x) =>
				c.suspend(d[1].promise, (y) => c.suspend((res) => (resolve = (z: unknown) => res(x + y + z))))
			);
		});
		c.peek(tk);
		await settle();
		c.set(t, 1);
		d[0].resolve("a");
		await settle();
		d[1].resolve("b");
		await settle();
		resolve("c");
		await settle();
		expect(c.peek(tk)).toBe("abc");
		c.dispose(tk);
	});

	test("a spawn that waits on tasks once the guard has landed gets their values", async () => {
		const { s, t, b } = graph();
		const d = [deferred(), deferred<number>(), deferred<number>()] as const;
		const log: unknown[] = [];
		const r = c.root((r) => {
			const t1 = r.task(() => d[1].promise);
			const t2 = r.task(() => d[2].promise);
			r.spawn((c) => {
				c.get(b);
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
				c.suspend(d[0].promise, () => {
					c.suspend(t1, (x) => {
						log.push(x);
						c.suspend([t1, t2], (xs) => {
							log.push(xs);
						});
					});
				});
			});
		});
		await settle();
		c.set(t, 1);
		d[0].resolve();
		await settle();
		d[1].resolve(1);
		await settle();
		d[2].resolve(2);
		await settle();
		expect(log).toEqual([1, [1, 2]]);
		c.dispose(r);
	});

	test("a spawn that waits on a task disposed once the guard has landed takes its rejection", async () => {
		const { s, t, b } = graph();
		const d = deferred();
		const log: boolean[] = [];
		let tk!: Task<unknown>;
		const r = c.root((r) => {
			tk = r.task(() => new Promise(() => {}));
			r.spawn((c) => {
				c.get(b);
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
				c.suspend(d.promise, () => {
					c.suspend(
						tk,
						() => {},
						(e) => {
							log.push(e.type === Defect.Panic);
						}
					);
				});
			});
		});
		await settle();
		c.set(t, 1);
		d.resolve();
		await settle();
		c.dispose(tk);
		await settle();
		expect(log).toEqual([true]);
		c.dispose(r);
	});

	test("a step that runs once the guard has landed, then the owner's re-run follows with a new run", async () => {
		const { s, t, b } = graph();
		const route = c.signal(0);
		const d = deferred();
		const log: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				const n = c.get(route);
				log.push("owner " + n);
				c.spawn((c) => {
					c.get(b);
					if (n === 0 && c.peek(s) === 0) {
						c.guard((c) => c.set(s, 1));
					}
					c.suspend(d.promise, () => {
						log.push("step " + n);
					});
				});
			});
		});
		await settle();
		c.set(t, 1);
		d.resolve();
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		expect(log).toEqual(["owner 0", "step 0", "owner 1", "step 1"]);
		c.dispose(r);
	});

	test("a step that writes and waits again once the guard has landed resumes", async () => {
		const { s, t, b } = graph();
		const out = c.signal(0);
		const d = [deferred<number>(), deferred<number>()];
		const log: unknown[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				c.get(b);
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
				c.suspend(d[0].promise, (x) => {
					c.set(out, x);
					c.suspend(d[1].promise, (y) => {
						log.push(y);
					});
				});
			});
		});
		await settle();
		c.set(t, 1);
		d[0].resolve(1);
		await settle();
		expect(c.peek(out)).toBe(1);
		d[1].resolve(2);
		await settle();
		expect(log).toEqual([2]);
		c.dispose(r);
	});

	test("a task whose callback step returns once the guard has landed settles with it", async () => {
		const { s, t, b } = graph();
		const d = deferred<string>();
		const tk = c.task((c) => {
			c.get(b);
			if (c.peek(s) === 0) {
				c.guard((c) => c.set(s, 1));
			}
			return c.suspend(d.promise, (x) => x + "!");
		});
		c.peek(tk);
		await settle();
		c.set(t, 1);
		d.resolve("a");
		await settle();
		expect(c.peek(tk)).toBe("a!");
		expect(tk.is(Status.Loading)).toBe(false);
		c.dispose(tk);
	});

	test("a spawn that waits on tasks and a promise once the guard has landed gets them all", async () => {
		const { s, t, b } = graph();
		const d = [deferred(), deferred<number>(), deferred<number>()] as const;
		const log: unknown[] = [];
		const r = c.root((r) => {
			const t1 = r.task(() => d[1].promise);
			r.spawn((c) => {
				c.get(b);
				if (c.peek(s) === 0) {
					c.guard((c) => c.set(s, 1));
				}
				c.suspend(d[0].promise, () => {
					c.suspend([t1, d[2].promise], (xs) => {
						log.push(xs);
					});
				});
			});
		});
		await settle();
		c.set(t, 1);
		d[0].resolve();
		await settle();
		d[1].resolve(1);
		await settle();
		d[2].resolve(2);
		await settle();
		expect(log).toEqual([[1, 2]]);
		c.dispose(r);
	});

	test("a soft-shielded task whose dep changed while it waited, once the guard has landed, runs again", async () => {
		const { s, t, b } = graph();
		const u = c.signal("u0");
		const d = deferred();
		let runs = 0;
		const tk = c.task((c) => {
			runs++;
			c.get(b);
			if (c.peek(s) === 0) {
				c.guard((c) => c.set(s, 1));
			}
			const v = c.get(u);
			c.shield();
			if (runs === 1) {
				return c.suspend(d.promise, () => v);
			}
			return v;
		});
		const seen = [];
		const r = c.root((r) => {
			r.effect((c) => {
				if (!c.loading(tk)) {
					seen.push(c.get(tk));
				}
			});
		});
		await settle();
		c.set(t, 1);
		c.set(u, "u1");
		d.resolve();
		await settle();
		expect(runs).toBe(2);
		expect(c.peek(tk)).toBe("u1");
		c.dispose(r);
		c.dispose(tk);
	});

	test("a task with steps that is written, once the guard has landed: the next step is dropped", async () => {
		const { s, b } = graph();
		const gate: ((value: string) => void)[] = [];
		const next = () => new Promise<string>((res) => gate.push(res));
		const tk = c.task((c) => {
			c.get(b);
			if (c.peek(s) === 0) {
				c.guard((c) => c.set(s, 1));
			}
			return c.suspend(next(), () => c.suspend(next(), (y) => y));
		});
		c.peek(tk);
		await settle();
		gate[0]("a");
		await settle();
		c.set(tk, "w");
		gate[1]("b");
		await settle();
		expect(c.peek(tk)).toBe("w");
		c.dispose(tk);
	});

});

/**
 * A guard keeps only its own writes from its writer. A change from
 * anywhere else reaches it, whenever it lands: before the guard, after
 * it, or while the guard's writes commit, from a callback step they
 * resume. Through a compute too, which the guard brings up to date.
 */
describe("a change from elsewhere around a guard", () => {
	test("an effect: a change in the flush before the guard lands runs it, and so does one after", async () => {
		const a = c.signal(1);
		const b = c.signal(0);
		const seen: number[][] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				seen.push([c.get(a), c.get(b)]);
				if (c.peek(b) === 0) {
					c.guard((c) => c.set(b, 2));
				}
			});
			r.set(a, 2);
		});
		await settle();
		expect(c.peek(b)).toBe(2);
		c.set(a, 3);
		expect(seen).toEqual([[1, 0], [2, 0], [3, 2]]);
		c.dispose(r);
	});

	test("an effect through a compute: a change in the flush before the guard lands runs it, and so does one after", async () => {
		const a = c.signal(1);
		const b = c.signal(0);
		const k = c.compute((c) => c.get(a) * 10 + c.get(b));
		const seen: number[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				seen.push(c.get(k));
				if (c.peek(b) === 0) {
					c.guard((c) => c.set(b, 2));
				}
			});
			r.set(a, 2);
		});
		await settle();
		expect(c.peek(k)).toBe(22);
		expect(seen).toEqual([10, 20]);
		c.set(a, 3);
		expect(seen).toEqual([10, 20, 32]);
		c.dispose(r);
	});

	test("a change in a microtask that races the guard's runs the writer, which reads both", async () => {
		const a = c.signal(1);
		const b = c.signal(0);
		const k = c.compute((c) => c.get(a) * 10 + c.get(b));
		const seen: number[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				seen.push(c.get(k));
				if (c.peek(b) === 0) {
					c.guard((c) => c.set(b, 2));
				}
			});
		});
		await tick().then(() => c.set(a, 2));
		await settle();
		expect(c.peek(b)).toBe(2);
		expect(seen).toEqual([10, 22]);
		c.dispose(r);
	});

	test("two writers whose guards land together each run for the other's write, never for their own", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const one: number[][] = [];
		const two: number[][] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				one.push([c.get(a), c.get(b)]);
				if (c.peek(b) === 0) {
					c.guard((c) => c.set(b, 1));
				}
			});
			r.effect((c) => {
				two.push([c.get(a), c.get(b)]);
				if (c.peek(a) === 0) {
					c.guard((c) => c.set(a, 1));
				}
			});
		});
		await settle();
		expect([c.peek(a), c.peek(b)]).toEqual([1, 1]);
		expect(one).toEqual([[0, 0], [1, 1]]);
		expect(two).toEqual([[0, 0], [0, 1]]);
		c.dispose(r);
	});

	test("a spawn: a change while its guarded save is in flight runs it", async () => {
		const a = c.signal(1);
		const b = c.signal(0);
		const seen: number[][] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				seen.push([c.get(a), c.get(b)]);
				if (c.peek(b) === 0) {
					c.guard((c) => c.set(b, 2));
				}
				c.suspend(new Promise(() => {}), () => {});
			});
		});
		await settle();
		c.set(a, 2);
		await settle();
		expect(seen).toEqual([[1, 0], [2, 2]]);
		c.dispose(r);
	});

	test("a callback step the guard's write resumes writes what the writer reads: it runs, and the other readers see it once", async () => {
		const x = c.signal(0);
		const seen: number[] = [];
		const other: number[] = [];
		const r = c.root((r) => {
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
			r.effect((c) => {
				other.push(c.get(x));
			});
		});
		await settle();
		expect(seen).toEqual([0, 7]);
		expect(other).toEqual([0, 7]);
		c.dispose(r);
	});

	test("a callback step the guard's write resumes changes a compute the writer reads: it runs, with the compute's new value", async () => {
		const a = c.signal(1);
		const b = c.signal(0);
		const k = c.compute((c) => c.get(a) * 10 + c.get(b));
		const seen: number[] = [];
		const r = c.root((r) => {
			const tk = r.task((c) => c.suspend(() => {}));
			r.spawn((c) => {
				c.suspend(tk, (v) => {
					c.set(a, v);
				});
			});
			r.effect((c) => {
				seen.push(c.get(k));
				if (c.peek(b) === 0) {
					c.guard((c) => {
						c.set(b, 2);
						c.set(tk, 5);
					});
				}
			});
		});
		await settle();
		expect(seen).toEqual([10, 52]);
		/** Seen: a later notice that changes nothing doesn't run it. */
		c.set(a, 5);
		expect(seen).toEqual([10, 52]);
		c.dispose(r);
	});

	test("a callback step the guard's write resumes, whose node reads what the guard wrote, is dropped for its re-run", async () => {
		const b = c.signal(0);
		const log: string[] = [];
		const r = c.root((r) => {
			const tk = r.task((c) => c.suspend(() => {}));
			r.spawn((c) => {
				const v = c.get(b);
				c.suspend(tk, (t) => {
					log.push("step " + v + " " + t);
				});
			});
			r.effect((c) => {
				c.get(b);
				if (c.peek(b) === 0) {
					c.guard((c) => {
						c.set(b, 1);
						c.set(tk, 5);
					});
				}
			});
		});
		await settle();
		expect(log).toEqual(["step 1 5"]);
		c.dispose(r);
	});

	test("the writer's own callback step, resumed by its guard, writes what it reads: it runs again, as after an await", async () => {
		const tk = c.task((c) => c.suspend(() => {}));
		const x = c.signal(0);
		const log: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				const v = c.get(x);
				log.push("run " + v);
				if (v === 0) {
					c.guard((c) => c.set(tk, 5));
					c.suspend(tk, (t) => {
						c.set(x, t);
					});
				}
			});
		});
		await settle();
		expect(log).toEqual(["run 0", "run 5"]);
		c.dispose(r);
		c.dispose(tk);
	});

	test("the writer's own callback steps keep going after the guard: a chain of them settles its task", async () => {
		const src = c.task((c) => c.suspend(() => {}));
		let resolve!: (value: string) => void;
		const d = new Promise<string>((res) => (resolve = res));
		const tk = c.task((c) => {
			c.guard((c) => c.set(src, "a"));
			return c.suspend(src, (x) => c.suspend(d, (y) => x + y));
		});
		c.peek(tk);
		await settle();
		expect(tk.is(Status.Loading)).toBe(true);
		resolve("b");
		await settle();
		expect(c.peek(tk)).toBe("ab");
		expect(tk.is(Status.Loading)).toBe(false);
		c.dispose(tk);
		c.dispose(src);
	});
	/** A dep that ends unchanged leaves the lazy writer pending, not
	 *  stale: the guard's write is guarded all the same. */
	test("a pending lazy writer whose deps didn't change isn't run by its own guard", async () => {
		const s = c.signal(0);
		const t = c.signal(0);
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
});

/**
 * A guard lands on the flush its writer ran in: once that flush has
 * drained, before the write that started it returns. Made at idle, it
 * lands at once; made in a step, when the step's tick ends.
 */
describe("when a guard lands", () => {
	test("made through a sync node's c at idle, outside its run: at once", () => {
		/** Changed 2026-11-29: a context is for the code in its fn: the
		 *  guard is made through a listener the effect's fn defines. */
		const s = c.signal(0);
		let listener!: () => void;
		let runs = 0;
		const r = c.root((r) => {
			r.effect((c) => {
				runs++;
				listener = () => c.guard((c) => c.set(s, 1));
				c.get(s);
			});
		});
		listener();
		expect(c.peek(s)).toBe(1);
		expect(runs).toBe(1);
		c.dispose(r);
	});

	test("made in a callback step: when the step ends, with its writes", async () => {
		const s = c.signal(0);
		const x = c.signal(0);
		const log: string[] = [];
		let runs = 0;
		const r = c.root((r) => {
			r.spawn((c) => {
				runs++;
				c.get(s);
				c.suspend(Promise.resolve(), () => {
					c.set(x, 1);
					c.guard((c) => c.set(s, 1));
					log.push(c.peek(x) + ":" + c.peek(s));
				});
			});
		});
		await settle();
		expect(log).toEqual(["0:0"]);
		expect([c.peek(x), c.peek(s)]).toEqual([1, 1]);
		expect(runs).toBe(1);
		c.dispose(r);
	});

	test("guards that run each other's writers without end stop at the flush's cycle limit, and the flush throws", () => {
		const a = c.signal(0);
		const b = c.signal(0);
		let err = null;
		try {
			c.root((r) => {
				r.effect((c) => {
					c.get(a);
					c.guard((c) => c.set(b, c.peek(b) + 1));
				});
				r.effect((c) => {
					c.get(b);
					c.guard((c) => c.set(a, c.peek(a) + 1));
				});
			});
		} catch (e) {
			err = e;
		}
		expect(err).not.toBe(null);
		expect(String(err.error && err.error.message || err.message)).toMatch(/cycle/i);
		/** The engine goes on: a later write lands. */
		const z = c.signal(0);
		const seen: number[] = [];
		const r = c.root((r) => r.effect((c) => seen.push(c.get(z))));
		c.set(z, 1);
		expect(seen).toEqual([0, 1]);
		c.dispose(r);
	});

	test("a fn that throws with no handler: the write that started the flush throws it, and the writes before it land", () => {
		const s = c.signal(0);
		const t = c.signal(0);
		const go = c.signal(false);
		const r = c.root((r) => {
			r.effect((c) => {
				if (c.get(go)) {
					c.guard((c) => {
						c.set(t, 1);
						throw "guard failed";
					});
				}
			});
		});
		let err = null;
		try {
			c.set(go, true);
		} catch (e) {
			err = e;
		}
		expect(err !== null && err.error).toBe("guard failed");
		expect(c.peek(t)).toBe(1);
		expect(c.peek(s)).toBe(0);
		c.dispose(r);
	});
});
