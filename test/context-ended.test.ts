import { describe, describeDev, describeProd, test, expect, deferred, DEV } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import type { ComputeReader, SpawnReader, TaskReader } from "#anod";

/**
 * Contexts that ended, and the teardown of the run they belonged to: what
 * each method of an ended context does in the development build, its
 * c.batch() and c.suspend(), what a kept `c` does in production, where
 * it is the node, the number a cleanup gets from c.version() in a
 * disposal, and what counts as a node.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

const ENDED = /run that has ended/;
const INACTIVE = /outside its run/;

/** What a call did: "ok", or which error it threw, raw or in a Defect. */
function outcome(fn: () => unknown): string {
	try {
		fn();
		return "ok";
	} catch (err) {
		const e = err as { error?: { message?: string } | string; message?: string };
		const text = String(e !== null && typeof e === "object" && e.error !== void 0 ? (typeof e.error === "object" && e.error !== null ? e.error.message : e.error) : e.message);
		if (ENDED.test(text)) {
			return "ENDED";
		}
		if (INACTIVE.test(text)) {
			return "INACTIVE";
		}
		return "threw " + text;
	}
}

/* Contexts in each state: made fresh for each probe. */

/** A task's context, ended by each of the three ways a run ends. */
const endedTask: Record<string, () => TaskReader> = {
	"a re-run": () => {
		const s = c.signal(0);
		let kept!: TaskReader;
		c.task((c) => {
			if (c.get(s) === 0) {
				// oxlint-disable-next-line anod/no-context-escape -- what an ended context does
				kept = c;
			}
			return 1;
		}, 0, Mode.Eager);
		c.set(s, 1);
		return kept;
	},
	"a disposal": () => {
		let kept!: TaskReader;
		const t = c.task((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what an ended context does
			kept = c;
			return 1;
		});
		c.dispose(t);
		return kept;
	},
	"a write that took the place of its load": () => {
		let kept!: TaskReader;
		const t = c.task<number>((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what an ended context does
			kept = c;
			return new Promise<number>(() => {});
		});
		c.set(t, 5);
		return kept;
	}
};

/** A spawn's context, ended by a re-run or a disposal. */
const endedSpawn: Record<string, () => SpawnReader> = {
	"a re-run": () => {
		const s = c.signal(0);
		let kept!: SpawnReader;
		c.spawn((c) => {
			if (c.get(s) === 0) {
				// oxlint-disable-next-line anod/no-context-escape -- what an ended context does
				kept = c;
			}
		});
		c.set(s, 1);
		return kept;
	},
	"a disposal": () => {
		let kept!: SpawnReader;
		const sp = c.spawn((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what an ended context does
			kept = c;
		});
		c.dispose(sp);
		return kept;
	}
};

/** Fresh senders and victims for one probe. */
function kit() {
	return {
		s: c.signal(0),
		ch: c.channel(0),
		victim: c.effect(() => {}),
		stale: c.compute(() => 1)
	};
}
type Kit = ReturnType<typeof kit>;

/**
 * The methods both a task's and a spawn's context have, and what an
 * ended one does in the development build (async.md, "A task's or
 * spawn's c belongs to one run"): everything throws but peek(), which
 * reads, and version(), which gives -1.
 */
const SHARED: Array<[string, (x: TaskReader | SpawnReader, k: Kit) => unknown, string]> = [
	["get", (x, k) => x.get(k.s), "ENDED"],
	["peek", (x, k) => x.peek(k.s), "ok"],
	["set", (x, k) => x.set(k.s, 1), "ENDED"],
	["touch", (x, k) => x.touch(k.s), "ENDED"],
	["batch", (x) => x.batch(() => 1), "ENDED"],
	["signal", (x) => x.signal(0), "ENDED"],
	["channel", (x) => x.channel(0), "ENDED"],
	["root", (x) => x.root(() => {}), "ENDED"],
	["shield", (x) => x.shield(), "ENDED"],
	["loading()", (x) => x.loading(), "ENDED"],
	["loading(x)", (x, k) => x.loading(k.s), "ENDED"],
	["error", (x, k) => x.error(k.s), "ENDED"],
	["is", (x) => x.is(Status.Disposed), "ENDED"],
	["dispose(node)", (x, k) => x.dispose(k.victim), "ENDED"],
	["dispose()", (x) => x.dispose(), "ENDED"],
	["refresh(node)", (x, k) => x.refresh(k.stale), "ENDED"],
	["refresh()", (x) => x.refresh(), "ENDED"],
	["suspend", (x) => x.suspend(new Promise(() => {}), () => {}), "ENDED"],
	["revoke", (x) => x.revoke(() => {}), "ENDED"],
	["cleanup", (x) => x.cleanup(() => {}), "ENDED"],
	["defer", (x) => x.defer(() => {}), "ENDED"]
];

/** version(), and which of the fns given to revoke(), cleanup() and defer() ever ran. */
async function fallbacks(x: TaskReader | SpawnReader): Promise<unknown[]> {
	const ran: string[] = [];
	outcome(() => x.revoke(() => ran.push("revoke")));
	outcome(() => x.cleanup(() => ran.push("cleanup")));
	outcome(() => x.defer(() => ran.push("defer")));
	await settle();
	return [x.version(), ran];
}

describeDev("each method of an ended context", () => {
	for (const [cause, make] of Object.entries(endedTask)) {
		test("a task's context ended by " + cause + ": each method throws ENDED but peek() and version()", async () => {
			const got: string[] = [];
			const want: string[] = [];
			for (const [name, call, expected] of SHARED) {
				const k = kit();
				got.push(name + "=" + outcome(() => call(make(), k)));
				want.push(name + "=" + expected);
			}
			for (const [name, call] of [
				["equal", (x: TaskReader) => x.equal()],
				["refuse", (x: TaskReader) => x.refuse("r")]
			] as const) {
				got.push(name + "=" + outcome(() => call(make())));
				want.push(name + "=ENDED");
			}
			expect(got).toEqual(want);
			expect(await fallbacks(make())).toEqual([-1, []]);
		});
	}

	for (const [cause, make] of Object.entries(endedSpawn)) {
		test("a spawn's context ended by " + cause + ": each method throws ENDED but peek() and version()", async () => {
			const got: string[] = [];
			const want: string[] = [];
			const own: Array<[string, (x: SpawnReader, k: Kit) => unknown]> = [
				["compute", (x) => x.compute(() => 1)],
				["task", (x) => x.task(() => 1)],
				["effect", (x) => x.effect(() => {})],
				["spawn", (x) => x.spawn(() => {})],
				["subscribe", (x, k) => x.subscribe(k.s, () => {})],
				["post", (x, k) => x.post(k.ch, () => {})],
				["recover", (x) => x.recover(() => {})]
			];
			for (const [name, call, expected] of SHARED) {
				const k = kit();
				got.push(name + "=" + outcome(() => call(make(), k)));
				want.push(name + "=" + expected);
			}
			for (const [name, call] of own) {
				const k = kit();
				got.push(name + "=" + outcome(() => call(make(), k)));
				want.push(name + "=ENDED");
			}
			expect(got).toEqual(want);
			expect(await fallbacks(make())).toEqual([-1, []]);
		});
	}
});

describeDev("an ended task's or spawn's c.batch() while anod is busy", () => {
	test("inside a batch on the global c, it throws ENDED without running fn, as its c.set() does", () => {
		const old = endedSpawn["a re-run"]();
		const s = c.signal(0);
		let ran = false;
		expect(outcome(() => c.batch(() => old.set(s, 1)))).toBe("ENDED");
		expect(outcome(() => c.batch(() => old.batch(() => {
			ran = true;
		})))).toBe("ENDED");
		expect(ran).toBe(false);
	});

	test("inside another node's run, a stale task context's batch throws ENDED without running fn", () => {
		const old = endedTask["a disposal"]();
		let ran = false;
		let result = "";
		const e = c.effect(() => {
			result = outcome(() => old.batch(() => {
				ran = true;
			}));
		});
		expect([result, ran]).toEqual(["ENDED", false]);
		c.dispose(e);
	});
});

describe("c.version() in the cleanups of a disposal", () => {
	test("on disposal, a cleanup of each kind gets its own run's number", () => {
		const log: Array<[string, number, number]> = [];
		const r = c.root((r) => {
			r.effect((c) => {
				const v = c.version();
				c.cleanup(() => log.push(["effect", v, c.version()]));
			});
			const k = r.compute((c) => {
				const v = c.version();
				c.cleanup(() => log.push(["compute", v, c.version()]));
				return 1;
			});
			r.effect((c) => {
				c.get(k);
			});
			r.spawn((c) => {
				const v = c.version();
				c.cleanup(() => log.push(["spawn", v, c.version()]));
			});
			r.task((c) => {
				const v = c.version();
				c.cleanup(() => log.push(["task", v, c.version()]));
				return 1;
			});
		});
		c.dispose(r);
		expect(log.length).toBe(4);
		for (const [kind, inRun, inCleanup] of log) {
			expect(kind + " " + inCleanup).toBe(kind + " " + inRun);
		}
	});
});

describe("c.suspend() through a kept context lets go of a rejecting promise quietly", () => {
	/** The development build's ended context throws ENDED; production's
	 *  `c` is the node, which is not running: INACTIVE. Either way the
	 *  promise is let go, and its rejection is no unhandled one. */
	test("a stale listener's suspend on a promise that rejects: the rejection is discarded, and the context throws", async () => {
		const old = endedSpawn["a re-run"]();
		let resumed = 0;
		expect(outcome(() => old.suspend(Promise.reject(new Error("a stale request failed")), () => resumed++, () => resumed++))).toBe(DEV ? "ENDED" : "INACTIVE");
		/* A macrotask: Node reports an unhandled rejection after the microtasks. */
		await new Promise((r) => setTimeout(r, 5));
		expect(resumed).toBe(0);
	});
});

describe("c.suspend() in a teardown lets go of a rejecting promise quietly", () => {
	test("a suspend in the cleanup of a disposed task: the rejection is discarded", async () => {
		const t = c.task((c) => {
			c.cleanup(() => {
				c.suspend(Promise.reject(new Error("a teardown request failed")));
			});
			return 1;
		});
		c.dispose(t);
		await new Promise((r) => setTimeout(r, 5));
		expect(t.is(Status.Disposed)).toBe(true);
	});
});

describe("a plain object with a short key is a plain value, in the minified and closure builds too", () => {
	const keys: string[] = [];
	for (let i = 0; i < 26; i++) {
		keys.push(String.fromCharCode(97 + i), String.fromCharCode(65 + i));
	}
	for (const a of "abcdefghijklmnopqrstuvwxyz") {
		for (const b of "abcdefghijklmnopqrstuvwxyz$_") {
			keys.push(a + b);
		}
	}
	keys.push("_", "$");

	test("a task's c.suspend(value, fn) gives fn the value, whatever its one key is called", () => {
		const bad: string[] = [];
		for (const key of keys) {
			const value = { [key]: 1 };
			let got: unknown;
			try {
				const t = c.task((c) => c.suspend(value, (v) => v));
				got = c.peek(t);
				c.dispose(t);
			} catch (err) {
				got = err;
			}
			if (got !== value) {
				bad.push(key);
			}
		}
		expect(bad).toEqual([]);
	});

	test("a plain object in an array wait is passed as it is", async () => {
		const bad: string[] = [];
		const tasks: Array<[string, object, ReturnType<typeof c.task>]> = [];
		for (const key of keys) {
			const value = { [key]: 2 };
			tasks.push([key, value, c.task((c) => c.suspend([tick(), value], ([, v]) => v))]);
		}
		await settle();
		for (const [key, value, t] of tasks) {
			let got: unknown;
			try {
				got = c.peek(t);
			} catch (err) {
				got = err;
			}
			if (got !== value) {
				bad.push(key);
			}
			c.dispose(t);
		}
		expect(bad).toEqual([]);
	});
});

describe("hooks registered by a handler asked about a re-run's teardown error", () => {
	/**
	 * The guide: graph.md, c.cleanup(): "A cleanup or deferred fn
	 * registered during the teardown, by a cleanup for example, runs at
	 * once: it belongs to the run that is ending, never to the next one."
	 * A recover handler asked about the teardown's error is part of it.
	 */
	test("an effect's: the cleanup runs at once, not at the next run's teardown", () => {
		const s = c.signal(0);
		const log: string[] = [];
		c.root((r) => {
			r.effect((e) => {
				const v = e.get(s);
				log.push("run " + v);
				e.recover(() => {
					e.cleanup(() => log.push("handler's cleanup of run " + v));
				});
				e.cleanup(() => {
					if (v === 0) {
						throw "teardown";
					}
				});
			});
		});
		c.set(s, 1);
		expect(log).toEqual(["run 0", "handler's cleanup of run 0", "run 1"]);
	});

	test("a spawn's, through the ending run's c: the deferred fn runs at once, not at the next run's end", () => {
		const s = c.signal(0);
		const log: string[] = [];
		c.root((r) => {
			r.spawn((cx) => {
				const v = cx.get(s);
				log.push("run " + v);
				cx.recover(() => {
					cx.defer(() => log.push("handler's deferred fn of run " + v));
				});
				cx.cleanup(() => {
					if (v === 0) {
						throw "teardown";
					}
				});
			});
		});
		c.set(s, 1);
		expect(log).toEqual(["run 0", "handler's deferred fn of run 0", "run 1"]);
	});
});

/*
 * c.refuse() and c.equal() belong to the run, as a read does: from
 * anywhere else, a listener or a cleanup, they throw INACTIVE, and the
 * run in flight and the next one stay as they were.
 */
describe("c.refuse() and c.equal() from outside the run", () => {
	test("a listener's c.refuse() while a task waits throws INACTIVE, and the load settles with its value", async () => {
		const d = deferred<number>();
		let kept!: TaskReader;
		const t = c.task<number>((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- a listener's context
			kept = c;
			return d.promise;
		});
		expect(outcome(() => kept.refuse("from a listener"))).toBe("INACTIVE");
		d.resolve(5);
		await settle();
		expect(c.error(t)).toBeNull();
		expect(c.peek(t)).toBe(5);
		c.dispose(t);
	});

	test("a listener's c.refuse() on an idle compute throws INACTIVE, and leaves it as it was", () => {
		const s = c.signal(1);
		let kept!: ComputeReader;
		const k = c.compute((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- a listener's context
			kept = c;
			return c.get(s) * 2;
		});
		c.peek(k);
		expect(outcome(() => kept.refuse("late"))).toBe("INACTIVE");
		expect([k.is(Status.Error), c.error(k), c.peek(k)]).toEqual([false, null, 2]);
	});

	test("c.equal() in a compute's cleanup throws INACTIVE, and the next run's value reaches its readers", () => {
		const s = c.signal(0);
		const got: string[] = [];
		const k = c.compute((c) => {
			c.cleanup(() => {
				got.push(outcome(() => c.equal()));
			});
			return c.get(s);
		});
		const seen: number[] = [];
		const e = c.effect(k, (v) => {
			seen.push(v);
		});
		c.set(s, 1);
		expect(seen).toEqual([0, 1]);
		expect(got).toEqual(["INACTIVE"]);
		c.dispose(e);
	});
});

/*
 * Production has no contexts: a task's or a spawn's `c` is the node, as
 * a compute's or an effect's is. Code that kept it learns that it is
 * stale from c.version(), captured in its run; through it, a read still
 * throws INACTIVE outside the node's run, and a hook joins the node's
 * current activation.
 */
describeProd("a kept c in production is the node", () => {
	test("a task's and a spawn's c is the node, whose version() moves on with each run", () => {
		const s = c.signal(0);
		let kt!: TaskReader;
		let ks!: SpawnReader;
		const t = c.task((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what a kept c is in production
			kt = c;
			return c.get(s);
		}, 0, Mode.Eager);
		const sp = c.spawn((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what a kept c is in production
			ks = c;
			c.get(s);
		});
		expect([(kt as object) === t, (ks as object) === sp]).toEqual([true, true]);
		const versions = [kt.version(), ks.version()];
		c.set(s, 1);
		expect(versions.concat(kt.version(), ks.version()).every((v) => v > 0)).toBe(true);
		expect([kt.version() > versions[0], ks.version() > versions[1]]).toEqual([true, true]);
		c.dispose(t);
		expect(kt.version()).toBe(-1);
		c.dispose(sp);
	});

	test("a stale listener's version check bails out after a re-run", async () => {
		const s = c.signal(0);
		const ds = [deferred(), deferred()];
		const log: string[] = [];
		const sp = c.spawn((c) => {
			const n = c.get(s);
			const v = c.version();
			ds[n].promise.then(() => {
				if (v !== c.version()) {
					log.push(n + ":stale");
					return;
				}
				log.push(n + ":current");
			});
		});
		c.set(s, 1);
		ds[0].resolve();
		ds[1].resolve();
		await settle();
		expect(log).toEqual(["0:stale", "1:current"]);
		c.dispose(sp);
	});

	test("a stale listener's version check bails out after a write that took the place of the load", async () => {
		const d = deferred();
		const out = c.signal(0);
		const t = c.task<number>((c) => {
			const v = c.version();
			d.promise.then(() => {
				if (v !== c.version()) {
					return;
				}
				c.set(out, 1);
			});
			return c.suspend(new Promise<number>(() => {}));
		});
		c.peek(t);
		c.set(t, 5);
		d.resolve();
		await settle();
		expect([c.peek(t), c.peek(out)]).toEqual([5, 0]);
		c.dispose(t);
	});

	test("a stale listener's version check bails out after a disposal: version() is -1", async () => {
		const d = deferred();
		const log: number[] = [];
		const sp = c.spawn((c) => {
			const v = c.version();
			d.promise.then(() => {
				log.push(v === c.version() ? 1 : c.version());
			});
		});
		c.dispose(sp);
		d.resolve();
		await settle();
		expect(log).toEqual([-1]);
	});

	test("a kept c's get() throws INACTIVE outside the run, as loading(), equal() and refuse() do", () => {
		const s = c.signal(0);
		let kt!: TaskReader;
		let ks!: SpawnReader;
		const t = c.task((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what a kept c does in production
			kt = c;
			return c.get(s);
		}, 0, Mode.Eager);
		const sp = c.spawn((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what a kept c does in production
			ks = c;
			c.get(s);
		});
		expect([outcome(() => kt.get(s)), outcome(() => ks.get(s))]).toEqual(["INACTIVE", "INACTIVE"]);
		expect([outcome(() => kt.loading(s)), outcome(() => ks.loading(s))]).toEqual(["INACTIVE", "INACTIVE"]);
		expect([outcome(() => kt.equal()), outcome(() => kt.refuse("x"))]).toEqual(["INACTIVE", "INACTIVE"]);
		c.set(s, 1);
		expect(outcome(() => kt.get(s))).toBe("INACTIVE");
		expect(c.peek(t)).toBe(1);
		c.dispose(t);
		c.dispose(sp);
	});

	test("a kept c's cleanup registers on the current run, and runs at its teardown", () => {
		const s = c.signal(0);
		const log: string[] = [];
		let kept!: SpawnReader;
		const sp = c.spawn((c) => {
			const n = c.get(s);
			// oxlint-disable-next-line anod/no-context-escape -- what a kept c does in production
			kept = c;
			c.cleanup(() => log.push("own " + n));
		});
		c.set(s, 1);
		kept.cleanup(() => log.push("kept"));
		expect(log).toEqual(["own 0"]);
		c.set(s, 2);
		/** Cleanups run last registered first. */
		expect(log.slice(1)).toEqual(["kept", "own 1"]);
		c.dispose(sp);
		expect(log.slice(3)).toEqual(["own 2"]);
	});

	test("a kept c's cleanup, defer and revoke run at once once the node is disposed", () => {
		let kept!: TaskReader;
		const t = c.task((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- what a kept c does in production
			kept = c;
			return 1;
		});
		c.dispose(t);
		const log: string[] = [];
		kept.cleanup(() => log.push("cleanup"));
		kept.defer(() => log.push("defer"));
		kept.revoke(() => log.push("revoke"));
		expect(log).toEqual(["cleanup", "defer", "revoke"]);
	});
});
