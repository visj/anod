import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER, PANIC, FATAL } from "#anod";
import { spawnSync } from "node:child_process";

const tick = () => Promise.resolve();
const settle = async () => {
	for (let i = 0; i < 10; i++) {
		await tick();
	}
};

/** A promise settled from outside, to script the order requests answer in. */
function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
	try {
		fn();
	} catch (err) {
		return err;
	}
	return null;
}

/** What c.rejected(r) gives, read from a fresh effect. */
function rejectedOf(r) {
	let err;
	c.effect((c) => {
		err = c.rejected(r);
	});
	return err;
}

/**
 * Runs `body` in a process of its own, for an unhandled rejection that
 * a test runner would fail on. The body logs one JSON line.
 */
function runIsolated(body) {
	const src = new URL("../src/index.js", import.meta.url).href;
	const script =
		`import { root, signal, resource, c, batch, LOADING, ERROR, PANIC, FATAL } from ${JSON.stringify(src)};\n` +
		`const rejected = []; process.on("unhandledRejection", (r) => { rejected.push(r !== null && typeof r === "object" && "type" in r ? { defect: true, error: String(r.error), type: r.type, inner: r.inner === null ? null : r.inner.map((x) => String(x.error)) } : { defect: false, error: String(r) }); });\n` +
		body;
	const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
	const out = spawnSync(process.execPath, args, { encoding: "utf8" });
	try {
		return JSON.parse(out.stdout.trim());
	} catch (e) {
		throw new Error("isolated run failed: " + out.stdout + out.stderr);
	}
}

describe("the Defect of a failed load or save", () => {
	test("a loader that throws a non-Error: c.rejected() and c.val() give one PANIC Defect holding it", () => {
		for (const value of [42, "bad", void 0]) {
			const r = resource(1, () => {
				throw value;
			});
			expect(r.is(ERROR)).toBe(true);
			let seen;
			let threw;
			c.effect((c) => {
				seen = c.rejected(r);
				try {
					c.val(r);
				} catch (e) {
					threw = e;
				}
			});
			expect(seen.type).toBe(PANIC);
			expect(seen.error).toBe(value);
			expect(threw).toBe(seen);
		}
	});

	test("a save that rejects with undefined still reports a failure", async () => {
		const r = resource(1);
		r.set(2, () => Promise.reject(void 0));
		await settle();
		expect(r.get()).toBe(1);
		expect(r.is(ERROR)).toBe(true);
		const err = rejectedOf(r);
		expect(err).not.toBe(null);
		expect(err.error).toBe(void 0);
	});

	test("a Defect a loader throws, or a callback rejects with, keeps its identity", async () => {
		let refused;
		root((rt) => {
			const bad = rt.compute((c) => c.refuse("nope"));
			rt.effect((c) => {
				refused = c.rejected(bad);
			});
		});
		const thrower = resource(0, () => {
			throw refused;
		});
		expect(rejectedOf(thrower)).toBe(refused);
		const panic = thrown(() => {
			root((c) => {
				c.panic("p");
			});
		});
		let rej;
		const callback = resource(0, (c) => {
			c.suspend((_, no) => {
				rej = no;
			});
		});
		rej(panic);
		await settle();
		expect(rejectedOf(callback)).toBe(panic);
	});

	test("a caught FATAL Defect a loader throws or a save rejects with becomes a PANIC with the same error", async () => {
		const fatal = thrown(() => {
			root((c) => {
				c.fatal("boom");
			});
		});
		expect(fatal.type).toBe(FATAL);
		const loaded = resource(0, () => {
			throw fatal;
		});
		const saved = resource(0);
		saved.set(1, () => Promise.reject(fatal));
		await settle();
		expect(saved.get()).toBe(0);
		for (const r of [loaded, saved]) {
			const err = rejectedOf(r);
			expect(err.type).toBe(PANIC);
			expect(err.error).toBe("boom");
		}
	});

	test("a load that resolves to a Defect object holds it as a value, not as an error", async () => {
		const defect = thrown(() => {
			root((c) => {
				c.panic("p");
			});
		});
		const r = resource(0, () => Promise.resolve(defect));
		await settle();
		expect(r.is(ERROR)).toBe(false);
		let v;
		c.effect((c) => {
			v = c.val(r);
		});
		expect(v).toBe(defect);
	});
});

describe("an updater that throws", () => {
	test("r.set(updater, fn) at idle whose updater throws: it throws its own value, nothing is written, no save starts, and a load goes on", async () => {
		const d = deferred();
		let ctrl;
		const r = resource(0, (c) => {
			ctrl = c.controller();
			return d.promise;
		});
		const version = r.version();
		let saved = false;
		const err = thrown(() => r.set(() => {
			throw "upd";
		}, () => {
			saved = true;
		}));
		expect(err).toBe("upd");
		expect(saved).toBe(false);
		expect(ctrl.signal.aborted).toBe(false);
		expect(r.version()).toBe(version);
		expect(r.is(LOADING)).toBe(true);
		d.resolve(4);
		await settle();
		expect(r.get()).toBe(4);
	});

	test("in a batch, r.set(updater, fn) whose updater throws: a PANIC, the save doesn't run, the other writes land", () => {
		const r = resource(0);
		const s = signal(0);
		let saved = false;
		const err = thrown(() => {
			batch(() => {
				r.set(() => {
					throw "upd";
				}, () => {
					saved = true;
				});
				c.set(s, 1);
			});
		});
		expect(err.type).toBe(PANIC);
		expect(err.error).toBe("upd");
		expect(saved).toBe(false);
		expect(s.get()).toBe(1);
		expect(r.get()).toBe(0);
		expect(r.is(LOADING)).toBe(false);
	});
});

describe("readers that throw", () => {
	test("readers throwing on a plain write, a sync save or a sync refresh: one Defect with the others inner, and the write landed", () => {
		const twoThrowing = (r, at) => {
			root((c) => {
				c.effect((c) => {
					if (c.val(r) === at) {
						throw "a";
					}
				});
				c.effect((c) => {
					if (c.val(r) === at) {
						throw "b";
					}
				});
			});
		};
		const loading = resource(0, () => new Promise(() => {}));
		twoThrowing(loading, 1);
		let err = thrown(() => loading.set(1));
		expect([err.error, err.inner.map((e) => e.error)]).toEqual(["a", ["b"]]);
		expect(loading.get()).toBe(1);
		expect(loading.is(LOADING)).toBe(false);

		const saved = resource(0);
		twoThrowing(saved, 3);
		err = thrown(() => saved.set(1, () => 3));
		expect([err.error, err.inner.map((e) => e.error)]).toEqual(["a", ["b"]]);
		saved.set(4, () => {
			throw "no";
		});
		expect(saved.get()).toBe(3);

		let n = 0;
		const refreshed = resource(0, () => ++n);
		root((c) => {
			c.effect((c) => {
				if (c.val(refreshed) === 2) {
					throw "reader";
				}
			});
		});
		err = thrown(() => refreshed.refresh());
		expect(err.error).toBe("reader");
		expect(err.inner).toBe(null);
		expect(refreshed.get()).toBe(2);
		expect(refreshed.is(LOADING)).toBe(false);
	});

	test("a reader that throws when a save or a load starts: the write throws it, and the save or load still settles", async () => {
		const throwingReader = (r) => {
			root((rt) => {
				rt.effect((c) => {
					if (c.pending(r)) {
						throw new Error("reader failed");
					}
				});
			});
		};
		const save = deferred();
		const a = resource(0);
		throwingReader(a);
		expect(thrown(() => a.set(1, () => save.promise))).not.toBe(null);
		expect(a.is(LOADING)).toBe(true);

		const load = deferred();
		const b = resource(0, () => load.promise, DEFER);
		throwingReader(b);
		expect(thrown(() => b.refresh())).not.toBe(null);

		let next;
		const stream = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						return new Promise((res) => {
							next = res;
						});
					}
				};
			}
		};
		const d = resource(0);
		throwingReader(d);
		expect(thrown(() => d.set(() => stream))).not.toBe(null);
		await settle();
		save.resolve(2);
		load.resolve(5);
		next({ value: 3, done: false });
		await settle();
		expect([a.get(), a.is(LOADING)]).toEqual([2, false]);
		expect([b.get(), b.is(LOADING)]).toEqual([5, false]);
		expect([d.get(), d.is(LOADING)]).toEqual([3, false]);
	});
});

describe("errors at idle, outside any caller", () => {
	test("an async load settling at idle whose two readers throw: one unhandled Defect with inner", () => {
		const res = runIsolated(`
			let ok;
			const r = resource(0, () => new Promise((res) => { ok = res; }));
			root((c) => {
				c.effect((c) => { if (c.val(r) === 1) throw "a"; });
				c.effect((c) => { if (c.val(r) === 1) throw "b"; });
			});
			ok(1);
			setTimeout(() => {
				console.log(JSON.stringify({ value: r.get(), loading: r.is(LOADING), rejected }));
			}, 20);
		`);
		expect(res.value).toBe(1);
		expect(res.loading).toBe(false);
		expect(res.rejected).toEqual([{ defect: true, error: "a", type: PANIC, inner: ["b"] }]);
	});

	test("an async save failing at idle whose reader throws on the fallback: one unhandled Defect", () => {
		const res = runIsolated(`
			const r = resource(0);
			root((c) => {
				c.effect((c) => { if (c.rejected(r) !== null) throw "saw"; c.val(r); });
			});
			r.set(1, () => Promise.reject("no"));
			setTimeout(() => {
				console.log(JSON.stringify({ value: r.get(), error: r.is(ERROR), rejected }));
			}, 20);
		`);
		expect(res.value).toBe(0);
		expect(res.error).toBe(true);
		expect(res.rejected).toEqual([{ defect: true, error: "saw", type: PANIC, inner: null }]);
	});

	test("failed and superseded loads and saves, with no readers or disposed ones, leave no unhandled rejection", () => {
		const res = runIsolated(`
			const a = resource(0, () => Promise.reject("load"));
			const b = resource(0);
			b.set(1, () => Promise.reject("save"));
			const d = resource(0, () => Promise.reject("stale"));
			d.set(5);
			const e = resource(0);
			e.set(1, async () => { throw "stale save"; });
			e.set(2);
			const f = resource(0, (c) => { c.suspend((res, rej) => { setTimeout(() => rej("late"), 1); }); });
			f.refresh();
			const g = resource(0, async (c) => { await c.suspend(Promise.reject("guarded")); });
			g.set(3);
			async function* gen() { yield 1; throw "stream"; }
			const h = resource(0, () => gen());
			async function* gen2() { yield 1; await new Promise((ok) => setTimeout(ok, 5)); throw "stale stream"; }
			const k = resource(0, () => gen2());
			setTimeout(() => k.set(8), 1);
			let fail;
			const w = resource(0, () => new Promise((_, rej) => { fail = rej; }));
			let resumed = false;
			const app = root((c) => {
				c.spawn(async (c) => { await c.suspend(w); resumed = true; });
				c.task(async (c) => { return await c.suspend(w); });
			});
			app.dispose();
			fail("late");
			setTimeout(() => {
				console.log(JSON.stringify({ a: a.is(ERROR), b: b.is(ERROR), d: d.get(), e: e.get(), g: g.get(), h: h.is(ERROR), w: w.is(ERROR), resumed, rejected }));
			}, 30);
		`);
		expect(res.rejected).toEqual([]);
		expect(res.a).toBe(true);
		expect(res.b).toBe(true);
		expect(res.d).toBe(5);
		expect(res.e).toBe(2);
		expect(res.g).toBe(3);
		expect(res.h).toBe(true);
		expect(res.w).toBe(true);
		expect(res.resumed).toBe(false);
	});
});
