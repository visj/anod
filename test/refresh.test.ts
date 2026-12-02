import { describe, test, expect, SRC, deferred } from "#test-runner";
import { c } from "#anod";
import type { Effect, Task } from "#anod";
import type { Deferred } from "#test-runner";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);
/** Runs n microtasks: enough for a chain of promise reactions to settle. */
const flush = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};


/** A fake fetch: each call is a deferred, kept in calls, aborted with its signal. */
function fakeApi() {
	const calls: { arg: unknown; signal: AbortSignal | undefined; resolve: (value: unknown) => void; reject: (error: unknown) => void; aborted: boolean }[] = [];
	const api = function (arg: unknown, signal?: AbortSignal) {
		const d = deferred();
		const call = { arg, signal, resolve: d.resolve, reject: d.reject, aborted: false };
		if (signal) {
			signal.addEventListener("abort", () => {
				call.aborted = true;
			});
		}
		calls.push(call);
		return d.promise;
	};
	api.calls = calls;
	api.last = () => calls[calls.length - 1];
	return api;
}

describe("refresh()", () => {
	describe("compute", () => {
		test("derives again from a source outside the graph", () => {
			const store = { theme: "light" };
			const theme = c.compute(() => store.theme);
			const seen: string[] = [];
			c.effect(theme, (t) => { seen.push(t); });
			store.theme = "dark";
			c.refresh(theme);
			expect(seen).toEqual(["light", "dark"]);
		});

		test("readers don't run when the value is the same", () => {
			const store = { theme: "light" };
			let runs = 0;
			const theme = c.compute(() => {
				runs++;
				return store.theme;
			});
			let effects = 0;
			c.effect(theme, () => { effects++; });
			c.refresh(theme);
			expect(runs).toBe(2);
			expect(effects).toBe(1);
		});

		test("re-runs only the node, unlike notify() on a dependency", () => {
			const s = c.signal(1);
			let runsA = 0;
			let runsB = 0;
			const a = c.compute((c) => { runsA++; return c.get(s); });
			const b = c.compute((c) => { runsB++; return c.get(s); });
			c.refresh(a);
			c.peek(a);
			c.peek(b);
			expect(runsA).toBe(2);
			expect(runsB).toBe(1);
		});

		test("a compute with no readers goes stale, and runs on its next read", () => {
			let runs = 0;
			const n = c.compute(() => ++runs);
			c.refresh(n);
			expect(runs).toBe(1);
			expect(c.peek(n)).toBe(2);
		});

		test("c.refresh() during its own run runs it once more, after the run", () => {
			let runs = 0;
			const seen: number[] = [];
			const n = c.compute((c) => {
				runs++;
				if (runs === 1) {
					c.refresh();
				}
				return runs;
			});
			c.effect(n, (v) => { seen.push(v); });
			expect(runs).toBe(2);
			expect(seen).toEqual([2]);
		});

		test("a listener that refreshes keeps a compute in sync with an outside source", () => {
			const listeners = new Set<() => void>();
			const store = {
				value: 1,
				set(v: number) {
					this.value = v;
					[...listeners].forEach((fn) => fn());
				}
			};
			const seen: number[] = [];
			const r = c.root((r) => {
				const value = r.compute((c) => {
					const onChange = () => c.refresh();
					listeners.add(onChange);
					c.cleanup(() => listeners.delete(onChange));
					return store.value;
				});
				r.effect(value, (v) => { seen.push(v); });
			});
			store.set(2);
			store.set(3);
			expect(seen).toEqual([1, 2, 3]);
			c.dispose(r);
			expect(listeners.size).toBe(0);
		});

		test("refreshes in a batch run once, when it ends", () => {
			let runs = 0;
			const n = c.compute(() => ++runs);
			c.effect(n, () => {});
			c.batch(() => {
				c.refresh(n);
				c.refresh(n);
				expect(runs).toBe(1);
			});
			expect(runs).toBe(2);
		});

		test("throws on a disposed compute, as notify() does", () => {
			const n = c.compute(() => 1);
			c.dispose(n);
			expect(() => c.refresh(n)).toThrow();
		});
	});

	describe("task", () => {
		test("loads again: the run in flight is revoked, a settled one is not, and readers see it load", async () => {
			let calls = 0;
			const revoked: number[] = [];
			const t = c.task((c) => {
				const n = ++calls;
				c.revoke(() => revoked.push(n));
				return c.suspend(Promise.resolve(), () => n);
			});
			const seen: (string | number)[] = [];
			c.effect((c) => {
				const v = c.get(t);
				seen.push(c.loading() ? "loading" : v!);
			});
			await settle();
			c.refresh(t);
			c.refresh(t);
			await settle();
			expect(seen).toEqual(["loading", 1, "loading", 3]);
			/** Run 1 had settled by the first refresh: only run 2 was in flight. */
			expect(revoked).toEqual([2]);
		});
	});

	describe("effect", () => {
		test("runs again, after its cleanups", () => {
			const log: string[] = [];
			let n = 0;
			const e = c.effect((c) => {
				const run = ++n;
				log.push("run " + run);
				c.cleanup(() => log.push("cleanup " + run));
			});
			c.refresh(e);
			expect(log).toEqual(["run 1", "cleanup 1", "run 2"]);
		});

		test("c.refresh() during its own run runs it once more, after the run", () => {
			let runs = 0;
			c.effect((c) => {
				runs++;
				if (runs === 1) {
					c.refresh();
				}
			});
			expect(runs).toBe(2);
		});

		test("refreshes in a batch run it once, when it ends", () => {
			let runs = 0;
			const e = c.effect(() => { runs++; });
			c.batch(() => {
				c.refresh(e);
				c.refresh(e);
			});
			expect(runs).toBe(2);
		});

		test("refreshed from another node's run, it runs in the same flush", () => {
			const go = c.signal(0);
			let target!: Effect;
			const seen: string[] = [];
			c.root((r) => {
				target = r.effect(() => { seen.push("target"); });
				r.effect(go, (n, c) => {
					if (n > 0) {
						c.refresh(target);
					}
				});
			});
			c.set(go, 1);
			expect(seen).toEqual(["target", "target"]);
		});
	});

	describe("subscription", () => {
		test("runs again, with its dep unchanged", () => {
			const store = { title: "a" };
			const s = c.signal(0);
			const seen: string[] = [];
			const a = c.subscribe(s, () => { seen.push(store.title); });
			store.title = "b";
			c.refresh(a);
			expect(seen).toEqual(["a", "b"]);
		});

		test("refresh() during its own run runs it once more, after the run", () => {
			const s = c.signal(1);
			let runs = 0;
			const a = c.subscribe(s, () => {
				runs++;
				if (runs === 2) {
					c.refresh(a);
				}
			});
			c.set(s, 2);
			expect(runs).toBe(3);
		});

		test("a bound subscription runs again with the same value", () => {
			const s = c.signal(1);
			const seen: number[] = [];
			const a = c.subscribe(s, (v) => { seen.push(v); });
			c.refresh(a);
			expect(seen).toEqual([1, 1]);
		});

		test("throws on a disposed subscription", () => {
			const a = c.subscribe(c.signal(1), () => {});
			c.dispose(a);
			expect(() => c.refresh(a)).toThrow();
		});
	});

	describe("spawn", () => {
		test("runs again: the run in flight is revoked and dropped", async () => {
			const log: string[] = [];
			let n = 0;
			let resolve!: (value?: unknown) => void;
			const s = c.spawn((c) => {
				const run = ++n;
				c.revoke(() => log.push("revoke " + run));
				c.suspend(new Promise((r) => { resolve = r; }), () => {
					log.push("done " + run);
				});
			});
			const first = resolve;
			c.refresh(s);
			first();
			resolve();
			await settle();
			expect(log).toEqual(["revoke 1", "done 2"]);
		});

		test("a shielded spawn runs again once its run ends", async () => {
			const log: string[] = [];
			let n = 0;
			let resolve!: (value?: unknown) => void;
			const s = c.spawn((c) => {
				const run = ++n;
				c.shield();
				c.suspend(new Promise((r) => { resolve = r; }), () => {
					log.push("done " + run);
				});
			});
			c.refresh(s);
			expect(n).toBe(1);
			resolve();
			await settle();
			expect(n).toBe(2);
			resolve();
			await settle();
			expect(log).toEqual(["done 1", "done 2"]);
		});
	});
});

describe("refresh() of async nodes", () => {
	test("refresh() on a loading task with a c.loading() reader does not tell the reader twice", async () => {
		let n = 0;
		const ds: Deferred<unknown>[] = [];
		const t = c.task((c) => {
			n++;
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise);
		});
		const seen: boolean[] = [];
		c.effect((c) => {
			seen.push(c.loading(t));
		});
		expect(seen).toEqual([true]);
		c.refresh(t);
		expect(n).toBe(2);
		expect(seen).toEqual([true]);
		ds[0].resolve("old");
		await flush();
		expect(seen).toEqual([true]);
		ds[1].resolve("new");
		await flush();
		expect(seen).toEqual([true, false]);
		expect(c.peek(t)).toBe("new");
	});

	test("refresh() of a loading task keeps its waiting spawn suspended until the new run settles", async () => {
		const ds: Deferred<unknown>[] = [];
		const t = c.task((c) => {
			const d = deferred();
			ds.push(d);
			return c.suspend(d.promise);
		}, 0);
		const seen: unknown[] = [];
		c.spawn((c) => {
			c.suspend(t, (v) => {
				seen.push(v);
			});
		});
		c.refresh(t);
		ds[0].resolve("old");
		await flush();
		expect(seen).toEqual([]);
		ds[1].resolve("new");
		await flush();
		expect(seen).toEqual(["new"]);
	});

	/** The step settles its run with what it returns, then the refresh
	 *  runs the task again: the reader of its loading sees it load again. */
	test("c.refresh() in a task's step: the run settles, then the task runs again and settles with the new run", async () => {
		let n = 0;
		const t = c.task((c) => {
			const k = ++n;
			return c.suspend(tick(), () => {
				if (k === 1) {
					c.refresh();
				}
				return "run" + k;
			});
		});
		const seen: string[] = [];
		c.effect((c) => {
			seen.push(c.loading(t) ? "loading" : c.get(t)!);
		});
		await flush();
		expect(n).toBe(2);
		expect(c.peek(t)).toBe("run2");
		expect(seen).toEqual(["loading", "loading", "run2"]);
	});

	test("refresh() of a task waiting with callbacks drops the old wait, and only the new run's callback settles it", async () => {
		const d = deferred<number>();
		const a = c.task((c) => c.suspend(d.promise));
		let runs = 0;
		const t = c.task((c) => {
			runs++;
			const n = runs;
			return c.suspend(a, (v) => v + n);
		});
		c.refresh(t);
		c.peek(t);
		if (SRC) {
			/** Engine fields: renamed in dist. */
			expect((a._fib!._wait1 !== null ? 1 : 0) + (a._fib!._waiters === null ? 0 : a._fib!._waiters.length)).toBe(1);
		}
		d.resolve(10);
		await flush();
		expect(c.peek(t)).toBe(12);
		expect(runs).toBe(2);
	});

	test("a refresh() retry after a failure shows loading, then the value", async () => {
		/** README c.refresh(): "A retry: runs the task again"; readers see it start loading (Task). */
		let n = 0;
		const reqs: Deferred<unknown>[] = [];
		const log: string[] = [];
		let t!: Task<unknown>;
		const r = c.root((r) => {
			t = r.task((c) => {
				n++;
				const d = deferred();
				reqs.push(d);
				return c.suspend(d.promise, (v) => v);
			});
			r.effect((c) => {
				if (c.loading(t)) {
					log.push("loading");
				} else {
					const e = c.error(t);
					log.push(e ? "error" : "ok:" + c.get(t));
				}
			});
		});
		reqs[0].reject(new Error("x"));
		await flush();
		c.refresh(t);
		reqs[1].resolve(5);
		await flush();
		expect(n).toBe(2);
		expect(log).toEqual(["loading", "error", "loading", "ok:5"]);
		c.dispose(r);
	});

	test("a spawn polling with c.refresh() from its step runs again after the step, once per poll", async () => {
		/** README c.refresh(): "as c.refresh() from inside its run"; "While the engine is busy, the node's own run included, the refresh is queued". */
		const api = fakeApi();
		const seen: unknown[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				c.suspend(api(api.calls.length), (res) => {
					seen.push(res);
					if (res !== "done") {
						c.refresh();
					}
				});
			});
		});
		api.calls[0].resolve("wait");
		await flush();
		api.calls[1].resolve("wait");
		await flush();
		api.calls[2].resolve("done");
		await flush();
		expect(seen).toEqual(["wait", "wait", "done"]);
		expect(api.calls.length).toBe(3);
		c.dispose(r);
	});

	test("c.refresh() from a spawn's own step waits for the step", async () => {
		/** README c.suspend(): "the continuation's own writes and disposals: they land when the step ends". */
		let runs = 0;
		let changed = null;
		const r = c.root((r) => {
			r.spawn((c) => {
				const run = ++runs;
				c.suspend(Promise.resolve(), () => {
					if (run === 1) {
						const before = c.version();
						c.refresh();
						changed = c.version() !== before;
					}
				});
			});
		});
		await flush();
		expect(changed).toBe(false);
		expect(runs).toBe(2);
		c.dispose(r);
	});
});
