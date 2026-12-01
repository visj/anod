import { describe, describeDev, test, expect, expectCollected } from "#test-runner";
import { c, Mode, Status } from "#anod";
import type { Defect, EffectReader, SpawnContext, SpawnReader, TaskContext, TaskReader } from "#anod";

/**
 * In the development build, the context of a task or a spawn belongs to
 * one activation. It ends when the node runs again, when a write takes
 * the place of its load, or when the node is disposed: once its teardown
 * is done. An ended context throws ENDED from every method but peek()
 * and version(), which gives -1. In production, and for a sync compute
 * or effect in both builds, `c` is the node itself. Either way, code
 * that outlives its run captures c.version() and compares it later to
 * know it is stale.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

function deferred<T = void>() {
	let resolve!: (value: T) => void, reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const ENDED = /run that has ended/;
const INACTIVE = /outside its run/;

describeDev("a context belongs to one activation", () => {
	test("a spawn's context ends when it runs again, and the new run gets a new one", () => {
		const s = c.signal(0);
		const ctxs: SpawnReader[] = [];
		const sp = c.spawn((c) => {
			c.get(s);
			// oxlint-disable-next-line anod/no-context-escape -- pins when a kept context ends
			ctxs.push(c);
		});
		expect(ctxs[0]).not.toBe(sp);
		expect(ctxs[0].version()).not.toBe(-1);
		c.set(s, 1);
		expect(ctxs.length).toBe(2);
		expect(ctxs[1]).not.toBe(ctxs[0]);
		expect(ctxs[0].version()).toBe(-1);
		expect(ctxs[1].version()).not.toBe(-1);
		c.dispose(sp);
		expect(ctxs[1].version()).toBe(-1);
	});

	test("a task's context ends when a write takes the place of its load", () => {
		const d = deferred();
		let ctx!: TaskReader;
		const t = c.task((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- pins when a kept context ends
			ctx = c;
			return c.suspend(d.promise);
		}, 0);
		c.peek(t);
		expect(ctx.version()).not.toBe(-1);
		c.set(t, 5);
		expect(c.peek(t)).toBe(5);
		expect(ctx.version()).toBe(-1);
	});

	test("a write that takes the place of a load ends the context after its cleanups ran with it, and the step never runs", async () => {
		const d = deferred<number>();
		const log: string[] = [];
		let ctx!: TaskReader;
		const t = c.task((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- pins when a kept context ends
			ctx = c;
			c.cleanup(() => log.push("cleanup ended=" + (c.version() === -1)));
			return c.suspend(d.promise, (v) => {
				log.push("resumed");
				return v;
			});
		}, 0);
		c.peek(t);
		c.set(t, 9);
		expect(ctx.version()).toBe(-1);
		expect(() => ctx.set(c.signal(0), 1)).toThrow(ENDED);
		d.resolve(1);
		await settle();
		expect(log).toEqual(["cleanup ended=false"]);
		expect(c.peek(t)).toBe(9);
		c.dispose(t);
	});

	test("a bound task's and a bound spawn's context end too", () => {
		const s = c.signal(0);
		const ctxs: (TaskContext | SpawnContext)[] = [];
		const t = c.task(s, (val, c) => {
			// oxlint-disable-next-line anod/no-context-escape -- pins when a kept context ends
			ctxs.push(c);
			return val;
		}, 0, Mode.Eager);
		const sp = c.spawn(s, (val, c) => {
			// oxlint-disable-next-line anod/no-context-escape -- pins when a kept context ends
			ctxs.push(c);
		});
		expect(ctxs.length).toBe(2);
		c.set(s, 1);
		expect(ctxs.length).toBe(4);
		expect(ctxs.map((x) => x.version() === -1)).toEqual([true, true, false, false]);
		c.dispose(t);
		c.dispose(sp);
		expect(ctxs.map((x) => x.version() === -1)).toEqual([true, true, true, true]);
	});
});

describe("a context in every build", () => {

	test("a sync compute and a sync effect get the node itself", () => {
		let fromCompute, fromEffect;
		const cm = c.compute((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- c.compute() runs fn before it returns the node to compare with
			fromCompute = c;
			return 1;
		});
		c.peek(cm);
		const ef = c.effect((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- c.effect() runs fn before it returns the node to compare with
			fromEffect = c;
		});
		expect(fromCompute).toBe(cm);
		expect(fromEffect).toBe(ef);
		c.dispose(ef);
	});

	test("a spawn's cleanup writes through the context during the teardown, at a re-run and at disposal", () => {
		const s = c.signal(0);
		const open = c.signal(false);
		const sp = c.spawn((c) => {
			c.get(s);
			c.set(open, true);
			c.cleanup(() => {
				c.set(open, false);
			});
		});
		expect(c.peek(open)).toBe(true);
		c.set(s, 1);
		expect(c.peek(open)).toBe(true);
		c.dispose(sp);
		expect(c.peek(open)).toBe(false);
	});

});

describe("which contexts can post", () => {
	test("post() is on the global c, a root's, an effect's, a spawn's and a post's context, not a compute's or a task's", () => {
		const kinds: Record<string, object> = { global: c };
		const r = c.root((r) => {
			// oxlint-disable-next-line anod/no-context-escape -- only which methods it has is read
			kinds.root = r;
			r.compute((c) => {
				// oxlint-disable-next-line anod/no-context-escape -- only which methods it has is read
				kinds.compute = c;
				return 1;
			});
			r.task((c) => {
				// oxlint-disable-next-line anod/no-context-escape -- only which methods it has is read
				kinds.task = c;
				return 1;
			});
			r.effect((c) => {
				// oxlint-disable-next-line anod/no-context-escape -- only which methods it has is read
				kinds.effect = c;
			});
			r.spawn((c) => {
				// oxlint-disable-next-line anod/no-context-escape -- only which methods it has is read
				kinds.spawn = c;
			});
		});
		c.post(c.channel(0), (p) => {
			// oxlint-disable-next-line anod/no-context-escape -- only which methods it has is read
			kinds.post = p;
		});
		const has = (m: string) =>
			Object.keys(kinds).filter((k) => typeof (kinds[k] as Record<string, unknown>)[m] === "function");
		expect(has("post")).toEqual(["global", "root", "effect", "spawn", "post"]);
		c.dispose(r);
	});
});

describeDev("an ended context", () => {
	/** A spawn's and a task's context, both ended by a re-run. */
	function ended() {
		const s = c.signal(0);
		let spawnCtx = null as SpawnReader | null;
		let taskCtx = null as TaskReader | null;
		const sp = c.spawn((c) => {
			if (c.get(s) === 0) {
				// oxlint-disable-next-line anod/no-context-escape -- what an ended context does
				spawnCtx = c;
			}
		});
		const t = c.task((c) => {
			if (c.get(s) === 0) {
				// oxlint-disable-next-line anod/no-context-escape -- what an ended context does
				taskCtx = c;
			}
			return 1;
		}, 0, Mode.Eager);
		c.set(s, 1);
		return { s, sp, t, spawnCtx, taskCtx };
	}

	test("version() is -1", () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		expect(spawnCtx!.version()).toBe(-1);
		expect(taskCtx!.version()).toBe(-1);
		c.dispose(sp);
		c.dispose(t);
	});

	test("reads, writes, checks and refresh() throw", () => {
		const { s, sp, t, spawnCtx, taskCtx } = ended();
		for (const ctx of [spawnCtx, taskCtx]) {
			expect(() => ctx!.get(s)).toThrow(ENDED);
			expect(() => ctx!.set(s, 5)).toThrow(ENDED);
			expect(() => ctx!.loading(s)).toThrow(ENDED);
			expect(() => ctx!.error(s)).toThrow(ENDED);
			expect(() => ctx!.shield()).toThrow(ENDED);
			// @ts-expect-error: is() takes a Status; this pins what other values read
			expect(() => ctx!.is(1)).toThrow(ENDED);
			expect(() => ctx!.refresh()).toThrow(ENDED);
			expect(() => ctx!.touch(s)).toThrow(ENDED);
			expect(() => ctx!.touch(s, () => {})).toThrow(ENDED);
			expect(() => ctx!.batch(() => 1)).toThrow(ENDED);
			expect(ctx!.peek(s)).toBe(1);
		}
		expect(c.peek(s)).toBe(1);
		expect(() => taskCtx!.equal()).toThrow(ENDED);
		expect(() => taskCtx!.refuse("x")).toThrow(ENDED);
		c.dispose(sp);
		c.dispose(t);
	});

	test("a spawn's factories, post, recover and shield throw", () => {
		const { s, sp, t, spawnCtx } = ended();
		expect(() => spawnCtx!.compute(() => 1)).toThrow(ENDED);
		expect(() => spawnCtx!.task(() => 1)).toThrow(ENDED);
		expect(() => spawnCtx!.effect(() => {})).toThrow(ENDED);
		expect(() => spawnCtx!.spawn(() => {})).toThrow(ENDED);
		expect(() => spawnCtx!.subscribe(s, () => {})).toThrow(ENDED);
		const ch = c.channel(0);
		let posted = false;
		expect(() => spawnCtx!.post(ch, () => { posted = true; })).toThrow(ENDED);
		expect([posted, ch.is(Status.Loading)]).toEqual([false, false]);
		expect(() => spawnCtx!.recover(() => {})).toThrow(ENDED);
		expect(() => spawnCtx!.shield()).toThrow(ENDED);
		c.dispose(sp);
		c.dispose(t);
	});

	test("suspend() throws, and never runs its step", async () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		let resumed = 0;
		expect(() => spawnCtx!.suspend(Promise.resolve(1), () => resumed++, () => resumed++)).toThrow(ENDED);
		expect(() => taskCtx!.suspend(Promise.resolve(1), () => resumed++, () => resumed++)).toThrow(ENDED);
		await settle();
		expect(resumed).toBe(0);
		c.dispose(sp);
		c.dispose(t);
	});

	test("revoke(), cleanup() and defer() throw, and their fn never runs", async () => {
		const { sp, t, spawnCtx, taskCtx } = ended();
		const log: string[] = [];
		for (const ctx of [spawnCtx!, taskCtx!]) {
			expect(() => ctx.revoke(() => log.push("revoke"))).toThrow(ENDED);
			expect(() => ctx.cleanup(() => log.push("cleanup"))).toThrow(ENDED);
			expect(() => ctx.defer(() => log.push("defer"))).toThrow(ENDED);
		}
		c.dispose(sp);
		c.dispose(t);
		await settle();
		expect(log).toEqual([]);
	});

	test("a listener's context does not keep a disposed spawn alive", async () => {
		const listeners: (() => number)[] = [];
		const ref = (() => {
			const sp = c.spawn((c) => {
				listeners.push(() => c.version());
			});
			c.dispose(sp);
			return new WeakRef(sp);
		})();
		await expectCollected([ref]);
		expect(ref.deref()).toBeUndefined();
		expect(listeners[0]()).toBe(-1);
	});
});

describe("version() in a teardown", () => {
	test("a task's cleanup during a re-run sees its own run's version", async () => {
		const s = c.signal(0);
		const runs: number[] = [];
		const cleanups: number[] = [];
		const r = c.root((r) => {
			const t = r.task(s, (v, c) => {
				runs.push(c.version());
				c.cleanup(() => cleanups.push(c.version()));
				return Promise.resolve(v);
			});
			r.effect((c) => { c.get(t); });
		});
		await settle();
		c.set(s, 1);
		await settle();
		expect(cleanups[0]).toBe(runs[0]);
		c.dispose(r);
	});

	test("a sync effect's and a sync compute's cleanups see their own run's version", () => {
		const s = c.signal(0);
		const log: string[] = [];
		const r = c.root((r) => {
			r.effect((c) => {
				const v = c.get(s) + ":" + c.version();
				c.cleanup(() => log.push("effect " + v + " " + c.version()));
			});
			const n = r.compute((c) => {
				const v = c.get(s) + ":" + c.version();
				c.cleanup(() => log.push("compute " + v + " " + c.version()));
				return v;
			});
			r.effect((c) => { c.get(n); });
		});
		c.set(s, 1);
		expect(log.length).toBe(2);
		for (const line of log) {
			const [, v, seen] = line.split(" ");
			expect(seen).toBe(v.split(":")[1]);
		}
		c.dispose(r);
	});

	test("a spawn's cleanup sees its run's version on disposal, and the context gives -1 after", () => {
		const s = c.signal(0);
		const log: boolean[] = [];
		let kept!: SpawnReader;
		const r = c.root((r) => {
			r.spawn((c) => {
				c.get(s);
				// oxlint-disable-next-line anod/no-context-escape -- what an ended context does
				kept = c;
				const v = c.version();
				c.cleanup(() => log.push(c.version() === v));
			});
		});
		c.dispose(r);
		expect(log).toEqual([true]);
		expect(kept.version()).toBe(-1);
	});
});

describe("code that outlives its activation", () => {
	test("c.version(), captured in the run and compared in a plain callback, tells stale code to stop", async () => {
		const s = c.signal(0);
		const ds = [deferred(), deferred()];
		const log: string[] = [];
		const sp = c.spawn((c) => {
			const n = c.get(s);
			const v = c.version();
			ds[n].promise.then(() => {
				log.push(n + (c.version() === v ? ":alive" : ":stale"));
			});
		});
		c.set(s, 1);
		ds[0].resolve();
		ds[1].resolve();
		await settle();
		expect(log).toEqual(["0:stale", "1:alive"]);
		c.dispose(sp);
	});
});

describe("a write through the context of a run that waits", () => {
	test("while the spawn waits at c.suspend(), a listener's write lands at once", async () => {
		const x = c.signal(0);
		const d = deferred();
		let listener!: (value: number) => number;
		const sp = c.spawn((c) => {
			listener = (value: number) => {
				c.set(x, value);
				return c.peek(x);
			};
			c.suspend(d.promise, () => {});
		});
		await settle();
		expect(listener(1)).toBe(1);
		d.resolve();
		await settle();
		c.dispose(sp);
	});

	test("a step's writes land together, when it returns", async () => {
		const a = c.signal(0);
		const b = c.signal(0);
		const seen: string[] = [];
		c.effect((c) => {
			seen.push(c.get(a) + ":" + c.get(b));
		});
		let read;
		const sp = c.spawn((c) => {
			c.suspend(tick(), () => {
				c.set(a, 1);
				c.set(b, 1);
				read = c.peek(a);
			});
		});
		await settle();
		expect(read).toBe(0);
		expect(seen).toEqual(["0:0", "1:1"]);
		c.dispose(sp);
	});

	test("parked at a suspend, a task's and a spawn's context throw INACTIVE on reads from a listener, and their writes land at once", async () => {
		const s = c.signal(0);
		const o = c.signal({ n: 0 });
		const seen: number[] = [];
		const watcher = c.effect((c) => {
			seen.push(c.get(s));
		});
		let task!: TaskReader;
		let spawn!: SpawnReader;
		const versions: number[] = [];
		const t = c.task((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- a listener's context
			task = c;
			versions[0] = c.version();
			c.suspend(new Promise(() => {}), () => 1);
		});
		const sp = c.spawn((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- a listener's context
			spawn = c;
			versions[1] = c.version();
			c.suspend(new Promise(() => {}), () => {});
		});
		await settle();
		for (const x of [task, spawn]) {
			expect(() => x.get(s)).toThrow(INACTIVE);
			expect(() => x.loading(s)).toThrow(INACTIVE);
			expect(() => x.error(s)).toThrow(INACTIVE);
			expect(() => x.suspend(1, () => {})).toThrow(INACTIVE);
			const before = c.peek(s);
			x.set(s, before + 1);
			expect(c.peek(s)).toBe(before + 1);
			x.touch(o, (v) => {
				v.n++;
			});
			const inBatch = x.batch(() => {
				x.set(s, before + 2);
				return c.peek(s);
			});
			expect([inBatch, c.peek(s)]).toEqual([before + 1, before + 2]);
		}
		expect(c.peek(o).n).toBe(2);
		expect(seen).toEqual([0, 1, 2, 3, 4]);
		expect([task.version(), spawn.version()]).toEqual(versions);
		c.dispose(t);
		c.dispose(sp);
		c.dispose(watcher);
	});

	test("after the spawn settled, a listener's write lands at once", async () => {
		const x = c.signal(0);
		let listener!: (value: number) => number;
		const sp = c.spawn((c) => {
			listener = (value: number) => {
				c.set(x, value);
				return c.peek(x);
			};
			c.suspend(tick(), () => {});
		});
		await settle();
		expect(listener(2)).toBe(2);
		c.dispose(sp);
	});
});

const OUTER = /outer context inside an inner run/;

/** Whether fn throws OUTER, raw or in the Defect an effect wraps it in. */
function throwsOuter(fn: () => unknown): boolean {
	try {
		fn();
	} catch (err) {
		const e = err as { error?: { message?: string }; message?: string };
		return OUTER.test(String(e.error !== undefined ? e.error.message : e.message));
	}
	return false;
}

describeDev("an outer context inside an inner run", () => {
	test("a compute whose fn closes over the outer c throws, and links nothing to the outer run", () => {
		const s = c.signal(1);
		let runs = 0;
		let error = null as Defect | null;
		c.effect((c) => {
			runs++;
			// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
			const inner = c.compute(() => c.get(s) * 10);
			error = c.error(inner);
		});
		expect((error!.error as Error).message).toMatch(OUTER);
		c.set(s, 2);
		expect(runs).toBe(1);
	});

	test("two levels out throws too", () => {
		const s = c.signal(1);
		let error = null as Defect | null;
		c.effect((c) => {
			c.effect((c2) => {
				// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
				const inner = c2.compute(() => c.get(s));
				error = c2.error(inner);
			});
		});
		expect((error!.error as Error).message).toMatch(OUTER);
	});

	test("an effect whose fn closes over the outer c throws", () => {
		const s = c.signal(1);
		expect(() =>
			c.effect((c) => {
				c.effect(() => {
					// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
					c.get(s);
				});
			})
		).toThrow();
		expect(() =>
			c.root((r) => {
				r.effect((c) => {
					c.effect(() => {
						// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
						c.get(s);
					});
				});
			})
		).toThrow();
	});

	test("nested runs that read through their own c track as before", () => {
		const s = c.signal(1);
		const t = c.signal(1);
		let outerRuns = 0;
		let innerRuns = 0;
		let seen = 0;
		c.effect((c) => {
			outerRuns++;
			c.get(t);
			const inner = c.compute((c) => {
				innerRuns++;
				return c.get(s) * 10;
			});
			c.effect((c) => {
				seen = c.get(inner) + c.get(s);
			});
		});
		expect(seen).toBe(11);
		c.set(s, 2);
		expect(seen).toBe(22);
		expect(outerRuns).toBe(1);
		expect(innerRuns).toBe(2);
		c.set(t, 2);
		expect(outerRuns).toBe(2);
	});

	test("an outer run reads again once the inner run it pulled has returned", () => {
		const s = c.signal(1);
		const a = c.compute((c) => c.get(s) + 1);
		const b = c.compute((c) => c.get(a) * 2);
		let seen = 0;
		c.effect((c) => {
			seen = c.get(b) + c.get(s);
		});
		expect(seen).toBe(5);
		c.set(s, 2);
		expect(seen).toBe(8);
	});

	test("a write or a cleanup through the outer c throws, and the write never lands", () => {
		const x = c.signal(0);
		expect(
			throwsOuter(() =>
				c.effect((c) => {
					c.effect(() => {
						// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
						c.set(x, 1);
					});
				})
			)
		).toBe(true);
		expect(c.peek(x)).toBe(0);
		expect(
			throwsOuter(() =>
				c.effect((c) => {
					c.effect(() => {
						// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
						c.cleanup(() => {});
					});
				})
			)
		).toBe(true);
	});

	test("a node made through the outer c throws, and the outer run never owns it", () => {
		let made = 0;
		expect(
			throwsOuter(() =>
				c.effect((c) => {
					c.effect(() => {
						// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
						c.effect(() => {
							made++;
						});
					});
				})
			)
		).toBe(true);
		expect(made).toBe(0);
	});

	test("a post's fn that writes through the c of the run that posted throws", () => {
		const ch = c.channel(1);
		const x = c.signal(0);
		expect(
			throwsOuter(() =>
				c.effect((c) => {
					c.post(ch, () => {
						// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
						c.set(x, 2);
					});
				})
			)
		).toBe(true);
		expect(c.peek(x)).toBe(0);
	});

	test("a root's c works from any run inside it: a root owns its tree on purpose", () => {
		const s = c.signal(1);
		let made = 0;
		const r = c.root((r) => {
			r.effect((c) => {
				c.get(s);
				r.effect(() => {
					made++;
				});
			});
		});
		expect(made).toBe(1);
		c.set(s, 2);
		expect(made).toBe(2);
		c.dispose(r);
	});

	test("a bound effect or compute made in a run restores it, so the run reads on", () => {
		const s = c.signal(1);
		const t = c.signal(1);
		let seen = 0;
		let bound = 0;
		c.effect((c) => {
			c.effect(s, (v) => {
				bound = v;
			});
			const x = c.compute(s, (v) => v * 10);
			seen = c.get(t) + c.get(x);
		});
		expect(bound).toBe(1);
		expect(seen).toBe(11);
		c.set(t, 2);
		expect(seen).toBe(12);
	});

	test("an inner run that throws restores the outer one", () => {
		const s = c.signal(1);
		const bad = c.compute((c) => {
			if (c.get(s) > 1) {
				throw new Error("boom");
			}
			return 0;
		});
		let seen = 0;
		c.effect((c) => {
			if (c.error(bad) === null) {
				c.get(bad);
			}
			seen = c.get(s);
		});
		c.set(s, 2);
		expect(seen).toBe(2);
	});
});

describeDev("an outer context inside a step", () => {
	test("a compute made in a spawn's step that closes over the spawn's c throws, and the spawn does not run again", async () => {
		const s = c.signal(1);
		let error = null as Defect | null;
		let steps = 0;
		c.spawn((c) => {
			c.suspend(Promise.resolve(1), () => {
				steps++;
				// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
				error = c.error(c.compute(() => c.get(s) * 10));
			});
		});
		await settle();
		expect((error!.error as Error).message).toMatch(OUTER);
		c.set(s, 2);
		await settle();
		expect(steps).toBe(1);
	});

	test("an effect made in a spawn's step that closes over the spawn's c throws", async () => {
		const s = c.signal(1);
		let error = null as Defect | null;
		c.spawn((c) => {
			c.recover((e) => {
				error = e;
			});
			c.suspend(Promise.resolve(1), () => {
				c.effect(() => {
					// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
					c.get(s);
				});
			});
		});
		await settle();
		expect((error!.error as Error).message).toMatch(OUTER);
	});

	test("a step held behind its fn, run while an outer run is in progress, reads through its own c and tracks", () => {
		const s = c.signal(1);
		let seen = 0;
		c.effect((c) => {
			const t = c.task((c) => c.suspend<number, number>((resolve) => resolve(1), (v) => v + c.get(s)), 0);
			seen = c.get(t);
		});
		expect(seen).toBe(2);
		c.set(s, 5);
		expect(seen).toBe(6);
	});

	test("that step, closing over the outer run's c, throws", () => {
		const s = c.signal(1);
		let error = null as Defect | null;
		c.effect((c) => {
			// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
			const t = c.task((t) => t.suspend<number, number>((resolve) => resolve(1), (v) => v + c.get(s)), 0);
			error = c.error(t);
		});
		expect((error!.error as Error).message).toMatch(OUTER);
	});
});

const INSIDE = /global c inside a callback anod runs/;

/** Whether fn throws INSIDE, raw or in the Defect an effect wraps it in. */
function throwsInside(fn: () => unknown): boolean {
	try {
		fn();
	} catch (err) {
		return isInside(err);
	}
	return false;
}

/** Whether err is INSIDE, raw or in a Defect. */
function isInside(err: unknown): boolean {
	const e = err as { error?: { message?: string }; message?: string } | null;
	return e !== null && INSIDE.test(String(e.error !== void 0 ? e.error.message : e.message));
}

/**
 * The global c is for code outside anod: a listener, a timer, a module's
 * top level. Anywhere anod runs user code, it gives that code a context,
 * and the global c throws there.
 */
describeDev("the global c inside a callback anod runs", () => {
	test("a compute's fn that reads through the global c throws, and links nothing", () => {
		const s = c.signal(1);
		// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
		const k = c.compute(() => c.get(s));
		expect(isInside(c.error(k))).toBe(true);
		c.set(s, 2);
		expect(isInside(c.error(k))).toBe(true);
	});

	test("an effect's fn that writes through the global c throws", () => {
		const s = c.signal(1);
		// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
		expect(throwsInside(() => c.effect(() => c.set(s, 2)))).toBe(true);
		expect(c.peek(s)).toBe(1);
	});

	test("a root's fn that makes a node through the global c throws, and the global c works again after", () => {
		// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
		expect(throwsInside(() => c.root(() => c.signal(1)))).toBe(true);
		expect(c.peek(c.signal(2))).toBe(2);
	});

	test("a recover handler that uses the global c throws", () => {
		const s = c.signal(0);
		const errors: unknown[] = [];
		const r = c.root((r) => {
			r.effect((cx) => {
				cx.recover(() => {
					try {
						// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
						c.set(s, 9);
					} catch (err) {
						errors.push(err);
					}
					return true;
				});
				throw new Error("boom");
			});
		});
		expect(errors.length).toBe(1);
		expect(isInside(errors[0])).toBe(true);
		expect(c.peek(s)).toBe(0);
		c.dispose(r);
	});

	test("a recover handler that uses the global c throws when a step failed, after its run", async () => {
		const s = c.signal(0);
		const errors: unknown[] = [];
		c.spawn((cx) => {
			cx.recover(() => {
				try {
					// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
					c.set(s, 9);
				} catch (err) {
					errors.push(err);
				}
				return true;
			});
			cx.suspend(Promise.resolve(1), () => {
				throw new Error("boom");
			});
		});
		await settle();
		expect(errors.length).toBe(1);
		expect(isInside(errors[0])).toBe(true);
		expect(c.peek(s)).toBe(0);
	});

	test("a cleanup and a deferred fn that use the global c throw", () => {
		const s = c.signal(0);
		const errors: unknown[] = [];
		const r = c.root((r) => {
			r.effect((cx) => {
				cx.cleanup(() => {
					try {
						// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
						c.set(s, 9);
					} catch (err) {
						errors.push(err);
					}
				});
				cx.defer(() => {
					try {
						// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
						c.set(s, 9);
					} catch (err) {
						errors.push(err);
					}
				});
			});
		});
		c.dispose(r);
		expect(errors.length).toBe(2);
		expect(errors.every(isInside)).toBe(true);
		expect(c.peek(s)).toBe(0);
	});

	test("a cleanup given to a disposed effect runs at once, and the global c throws in it there too", () => {
		const s = c.signal(0);
		let kept!: EffectReader;
		const ef = c.effect((cx) => {
			// oxlint-disable-next-line anod/no-context-escape -- what a disposed node's c does
			kept = cx;
		});
		c.dispose(ef);
		let error: unknown = null;
		kept.cleanup(() => {
			try {
				// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
				c.set(s, 1);
			} catch (err) {
				error = err;
			}
		});
		expect(isInside(error)).toBe(true);
		expect(c.peek(s)).toBe(0);
	});

	test("a step that uses the global c throws", async () => {
		const s = c.signal(1);
		let error: unknown = null;
		c.spawn((cx) => {
			cx.suspend(Promise.resolve(1), () => {
				try {
					// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
					c.get(s);
				} catch (err) {
					error = err;
				}
			});
		});
		await settle();
		expect(isInside(error)).toBe(true);
	});

	test("a post's fn that uses the global c throws", async () => {
		const s = c.signal(0);
		const ch = c.channel(0);
		const errors: unknown[] = [];
		c.post(ch, () => {
			try {
				// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
				c.set(s, 2);
			} catch (err) {
				errors.push(err);
			}
		});
		await settle();
		expect(errors.length).toBe(1);
		expect(errors.every(isInside)).toBe(true);
		expect(c.peek(s)).toBe(0);
	});

	test("every method that makes a node throws at once through the global c in a run, and makes nothing", () => {
		const s = c.signal(1);
		const makers: [string, () => unknown][] = [
			["compute", () => c.compute(() => 1)],
			["effect", () => c.effect(() => {})],
			["subscribe", () => c.subscribe(s, () => {})],
			["task", () => c.task(() => 1, 0)],
			["spawn", () => c.spawn(() => {})],
			["signal", () => c.signal(1)],
			["root", () => c.root(() => {})],
			["channel", () => c.channel(1)],
		];
		const thrown: string[] = [];
		let made = 0;
		c.effect(() => {
			for (const [name, make] of makers) {
				try {
					make();
					made++;
				} catch (err) {
					if (isInside(err)) {
						thrown.push(name);
					}
				}
			}
		});
		expect(thrown).toEqual(makers.map(([name]) => name));
		expect(made).toBe(0);
	});

	test("a node made through the c of an outer run throws at once, from each kind of context", () => {
		const s = c.signal(1);
		const thrown: string[] = [];
		const attempt = (name: string, fn: () => unknown) => {
			try {
				fn();
			} catch (err) {
				if (throwsOuter(() => { throw err; })) {
					thrown.push(name);
				}
			}
		};
		c.effect((outer) => {
			outer.effect(() => {
				// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
				attempt("compute", () => outer.compute(() => 1));
				// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
				attempt("effect", () => outer.effect(() => {}));
				// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
				attempt("subscribe", () => outer.subscribe(s, () => {}));
				// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
				attempt("task", () => outer.task(() => 1, 0));
				// oxlint-disable-next-line anod/no-outer-context -- pins that the dev build throws
				attempt("spawn", () => outer.spawn(() => {}));
			});
		});
		expect(thrown).toEqual(["compute", "effect", "subscribe", "task", "spawn"]);
	});

	test("peek through the global c doesn't throw inside a run: it doesn't track", () => {
		const s = c.signal(3);
		let seen: unknown[] = [];
		c.effect(() => {
			seen = [c.peek(s)];
		});
		expect(seen).toEqual([3]);
	});

	test("a subscription's fn, given no context, may use the global c", () => {
		const s = c.signal(1);
		const t = c.signal(0);
		const sub = c.subscribe(s, (v) => {
			c.set(t, v * 10);
		});
		c.set(s, 2);
		expect(c.peek(t)).toBe(20);
		c.dispose(sub);
	});
});

/*
 * A revoke hook is outside code, as a listener is: it runs when whatever
 * ends the run does, a re-run a reader's run pulls as well as a disposal
 * at idle, and the global c writes from it the same way in both.
 */
describeDev("the global c inside a revoke hook", () => {
	test("writes on a disposal at idle and on a re-run a reader pulls", () => {
		const G = c;
		const s = G.signal(0);
		const g = G.signal(0);
		const results: string[] = [];
		const t = G.task((c) => {
			const v = c.get(s);
			c.revoke(() => {
				try {
					G.set(g, v + 10);
					results.push("ok");
				} catch (err) {
					results.push(isInside(err) ? "INSIDE" : String(err));
				}
			});
			return c.suspend(() => {});
		}, 0);
		const e = G.effect((c) => {
			c.get(s);
			c.get(t);
		});
		G.set(s, 1);
		G.dispose(e);
		G.dispose(t);
		expect(results).toEqual(["ok", "ok"]);
		expect(G.peek(g)).toBe(11);
	});
});

const OUTSIDE = /context from a run outside its tree/;

/** What a call throws: its message, raw or in the Defect it is wrapped in. */
function messageOf(fn: () => unknown): string {
	try {
		fn();
	} catch (err) {
		const e = err as { error?: { message?: string }; message?: string };
		return String(e.error !== void 0 ? e.error.message : e.message);
	}
	return "";
}

/**
 * A root's context is for the code in its tree: its fn, and the runs,
 * steps, posts and hooks of what it owns. Kept past its fn and used from
 * a run of another tree, it throws.
 */
describeDev("a root's context from a run outside its tree", () => {
	test("a root's c in a compute, a step and a post of its tree does not throw", async () => {
		const s = c.signal(1);
		const ch = c.channel(0);
		const seen: unknown[] = [];
		const r = c.root((r) => {
			const k = r.compute(() => r.get(s) + 1);
			seen.push(c.peek(k));
			r.spawn((cx) => {
				cx.suspend(Promise.resolve(1), () => {
					r.set(s, 2);
				});
			});
			r.post(ch, () => {
				seen.push(r.get(s));
			});
		});
		await settle();
		expect(seen).toEqual([2, 1]);
		expect(c.peek(s)).toBe(2);
		c.dispose(r);
	});

	test("a root's c kept past its fn throws in an effect of another tree, and makes nothing", () => {
		const s = c.signal(0);
		let make!: () => unknown;
		let ran = false;
		const b = c.root((r) => {
			make = () => r.effect(() => {
				ran = true;
			});
		});
		let message = "";
		const a = c.root((r) => {
			r.effect((cx) => {
				if (cx.get(s) === 1) {
					// oxlint-disable-next-line anod/no-foreign-root-context -- pins that the dev build throws
					message = messageOf(make);
				}
			});
		});
		c.set(s, 1);
		expect(message).toMatch(OUTSIDE);
		expect(ran).toBe(false);
		c.dispose(a);
		c.dispose(b);
	});

	test("a root's c kept past its fn throws in an unowned effect and in a step elsewhere", async () => {
		let write!: () => unknown;
		const s = c.signal(0);
		const r = c.root((r) => {
			write = () => r.set(s, 1);
		});
		const messages: string[] = [];
		const e = c.effect(() => {
			// oxlint-disable-next-line anod/no-foreign-root-context -- pins that the dev build throws
			messages.push(messageOf(write));
		});
		c.spawn((cx) => {
			cx.suspend(Promise.resolve(1), () => {
				// oxlint-disable-next-line anod/no-foreign-root-context -- pins that the dev build throws
				messages.push(messageOf(write));
			});
		});
		await settle();
		expect(messages.length).toBe(2);
		expect(messages.every((m) => OUTSIDE.test(m))).toBe(true);
		expect(c.peek(s)).toBe(0);
		c.dispose(e);
		c.dispose(r);
	});

	test("a root's cleanup uses its c when another tree's run disposes it", () => {
		const s = c.signal(0);
		const t = c.signal(0);
		const r = c.root((r) => {
			r.cleanup(() => {
				r.set(t, 1);
			});
		});
		const e = c.effect((cx) => {
			if (cx.get(s) === 1) {
				cx.dispose(r);
			}
		});
		c.set(s, 1);
		expect(c.peek(t)).toBe(1);
		c.dispose(e);
	});

	test("a recover handler uses its owner's root c when a child fails", () => {
		const s = c.signal(0);
		const r = c.root((r) => {
			r.recover(() => {
				r.set(s, 1);
				return true;
			});
			r.effect(() => {
				throw new Error("boom");
			});
		});
		expect(c.peek(s)).toBe(1);
		c.dispose(r);
	});

	test("a spawn's deferred fn, run as its async run ends, throws through the global c", async () => {
		const s = c.signal(0);
		let error: unknown = null;
		const sp = c.spawn((cx) => {
			cx.defer(() => {
				try {
					// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
					c.set(s, 1);
				} catch (err) {
					error = err;
				}
			});
			cx.suspend(Promise.resolve(1), () => {});
		});
		await settle();
		expect(isInside(error)).toBe(true);
		expect(c.peek(s)).toBe(0);
		c.dispose(sp);
	});

	test("a compute's run, through what made it, is in its root's tree", () => {
		const s = c.signal(1);
		let seen = 0;
		const r = c.root((r) => {
			r.effect((cx) => {
				const k = cx.compute(() => r.get(s) * 10);
				seen = cx.get(k);
			});
		});
		expect(seen).toBe(10);
		c.dispose(r);
	});
});
