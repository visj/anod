/**
 * Round 9, angle: real applications. Each test is an app flow (a route,
 * a form, a feed, a dashboard) built from several features at once, with
 * a fake server whose requests are deferreds, so the test asserts which
 * requests ran, which were aborted, and what the UI showed.
 */
import { describe, test, expect, describeSrc } from "#test-runner";
import { c } from "#anod";
import type { SenderFields } from "#anod-internal";
import type { Task } from "#anod";

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

/** Lets every microtask and one macrotask run. */
const idle = () => new Promise<void>((r) => setTimeout(r, 0));

/** A fake server: every request is a deferred, recorded with its abort. */
/** A request: its answer is whatever the test responds with, a string by default. */
interface Req { key: string; settled: boolean; aborted: boolean; resolve(v: unknown): void; reject(e: unknown): void }

function makeApi() {
	const log: string[] = [];
	const reqs: Req[] = [];
	function call<T = string>(key: string, signal?: AbortSignal): Promise<T> {
		let res!: (value: T) => void, rej!: (error: unknown) => void;
		const promise = new Promise<T>((a, b) => {
			res = a;
			rej = b;
		});
		const req: Req = {
			key,
			settled: false,
			aborted: false,
			resolve(v) {
				if (!req.settled) {
					req.settled = true;
					res(v as T);
				}
			},
			reject(e) {
				if (!req.settled) {
					req.settled = true;
					rej(e);
				}
			}
		};
		log.push("req " + key);
		reqs.push(req);
		if (signal) {
			const onAbort = () => {
				if (req.settled) {
					return;
				}
				req.aborted = true;
				log.push("abort " + key);
				req.reject(new Error("AbortError"));
			};
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}
		return promise;
	}
	function find(key: string) {
		for (let i = 0; i < reqs.length; i++) {
			if (reqs[i].key === key && !reqs[i].settled) {
				return reqs[i];
			}
		}
		throw new Error("no open request " + key);
	}
	return {
		log,
		reqs,
		call,
		respond(key: string, v?: unknown) {
			const r = find(key);
			r.resolve(v === void 0 ? key.toUpperCase() : v);
		},
		fail(key: string, e?: unknown) {
			find(key).reject(e === void 0 ? new Error("fail " + key) : e);
		},
		open() {
			return reqs.filter((r) => !r.settled).map((r) => r.key);
		}
	};
}

/** Collects unhandled rejections during a test. */
function trapRejections() {
	const seen: unknown[] = [];
	const fn = (e: unknown) => seen.push(e);
	process.on("unhandledRejection", fn);
	return {
		seen,
		stop() {
			process.off("unhandledRejection", fn);
		}
	};
}

const never = () => new Promise(() => {});

/* ------------------------------------------------------------------ */
/* Findings                                                            */
/* ------------------------------------------------------------------ */

describe("findings", () => {
	/**
	 * CONFIRMED BUG (verifier): waitArray's bind() pulls and binds the members
	 * only when a member settles (onSettle -> scan). posts settling unbinds it
	 * and settleNotify clears its FLAG_WAITER, while the spawn, FLAG_BLOCKED, is
	 * not its sub yet (subscribeArray runs when the await ends). So on id 3, user
	 * (still a waiter) re-runs eagerly, posts is only marked STALE and stays lazy
	 * until user3 settles and the rescan pulls it (checked: "req posts3" only
	 * after user3 answers; without the early answer both start). README §Array
	 * promises "awaits ... concurrently"; nothing records a decision. Fix, cold
	 * path (array await / settleNotify): keep a settled member eager while the
	 * await is live, e.g. stay its waiter or rebind when it is marked stale.
	 * Hunter's note: a page that joins two queries (README §Tearing pattern, docs/reference/06)
	 * turns into a waterfall when one of them answered before the next change.
	 * Promise: "Array: awaits multiple tasks, resources and promises concurrently."
	 * (README §2. Await with c.suspend()). Actual: posts answered for user 2 while
	 * user 2 was still loading; on the switch to user 3 only user 3 is requested.
	 * posts 3 is requested only once user 3 answers, so the two requests run one
	 * after the other. Same with a task as the joiner, and with or without the
	 * first pair answered. Without the early answer both start at once.
	 * PORTED to callbacks (2026-11-28).
	 */
	test("switching user while a joined page waits on one of its two queries starts both requests at once", async () => {
		const api = makeApi();
		const ui: unknown[] = [];
		const id = c.signal(1);
		c.root((c) => {
			const user = c.task(id, (i, c) => c.suspend(api.call("user" + i), (v) => v));
			const posts = c.task(id, (i, c) => c.suspend(api.call("posts" + i), (v) => v));
			c.spawn((c) => {
				c.suspend([user, posts], ([u, p]) => {
					ui.push(u + "|" + p);
				});
			});
		});
		c.set(id, 2);
		await idle();
		api.respond("posts2");
		await idle();
		c.set(id, 3);
		await idle();
		expect(api.log.slice(0, 4)).toEqual(["req user1", "req posts1", "req user2", "req posts2"]);
		expect(api.log.slice(4).sort()).toEqual(["req posts3", "req user3"]);
		api.respond("user3");
		api.respond("posts3");
		await idle();
		expect(ui).toEqual(["USER3|POSTS3"]);
	});

	/**
	 * Was a bug: contextSet took `IDLE && isActive(this)` as "a step is
	 * open", and isActive is true for any LOADING node, so a handler at
	 * idle writing through a spawn that waits in c.suspend() was queued as
	 * a step's write, and landed later. The same handler's global c.set(),
	 * sp.refresh() and sp.dispose() were immediate.
	 * Hunter's note: a listener that a spawn registered writes through the
	 * spawn's `c`; while the spawn is still waiting (a socket held open
	 * until it closes), the handler read its own write back stale.
	 * Promise: "c.set() from outside, at idle (an event handler), is a plain
	 * write." (docs/1.0-api.md §2) and "Only a caller outside any run writes at
	 * once: an event handler, a timer, or top-level code." (docs/snapshot-plan.md
	 * rule 1); README §Read-after-write (reference 14): fresh after a write.
	 * With callbacks only, a step runs in a transaction of its own, and a
	 * write at idle through the spawn's c is a plain write.
	 */
	test("a message handler writing through its spawn's c while the spawn waits reads its write back", async () => {
		const incoming = c.signal(null);
		let onMessage!: (m: unknown) => void;
		c.root((c) => {
			c.spawn((c) => {
				onMessage = (m: unknown) => c.set(incoming, m);
				c.suspend(never(), () => {});
			});
		});
		await idle();
		onMessage("m1");
		expect(c.peek(incoming)).toBe("m1");
	});
});

/* ------------------------------------------------------------------ */
/* Uncovered guarantees (passing)                                      */
/* ------------------------------------------------------------------ */

describe("uncovered guarantees (passing)", () => {
	/** Replaces the round's autosave finding, whose effect posted to doc and read c.loading(doc) in one run: a loop of its own making. The effect that posts is bound to its input, and the saving state is read beside it. doc is a channel, which the post names.
	 *  PORTED to callbacks (2026-11-28). */
	test("an autosave bound to the draft saves each draft once, and a sibling shows the saving state", async () => {
		const api = makeApi();
		const draft = c.signal("a");
		const doc = c.channel("");
		const ui: unknown[] = [];
		c.root((c) => {
			c.effect(draft, (d, c) => {
				c.post(doc, (c) => {
					c.set(doc, d);
					c.suspend(api.call("save " + d), () => {});
				});
			});
			c.effect((c) => { ui.push(c.loading(doc) ? "saving" : "saved"); });
		});
		await idle();
		api.respond("save a", "a");
		await idle();
		c.set(draft, "ab");
		await idle();
		api.respond("save ab", "ab");
		await idle();
		expect(api.log).toEqual(["req save a", "req save ab"]);
		expect(ui).toEqual(["saved", "saving", "saved", "saving", "saved"]);
	});

	test("old route's request is aborted, its late response never shows, and the new route renders", async () => {
		const api = makeApi();
		const ui: unknown[] = [];
		const route = c.signal("home");
		const app = c.root((c) => {
			c.effect(route, (r, c) => {
				const data = c.task((c) => c.suspend(api.call(r, c.controller().signal), (v) => v));
				c.effect((c) => {
					ui.push(c.loading(data) ? r + ": loading" : r + ": " + c.get(data));
				});
				c.cleanup(() => api.log.push("unmount " + r));
			});
		});
		c.set(route, "about");
		await idle();
		api.respond("about");
		await idle();
		expect(api.log).toEqual(["req home", "abort home", "unmount home", "req about"]);
		expect(ui).toEqual(["home: loading", "about: loading", "about: ABOUT"]);
		c.dispose(app);
		expect(api.log.at(-1)).toBe("unmount about");
	});
	test("unmounting the app while nested requests are in flight aborts them all, and nothing rejects unhandled", async () => {
		const trap = trapRejections();
		try {
			const api = makeApi();
			const ui: unknown[] = [];
			const app = c.root((c) => {
				const user = c.task((c) => c.suspend(api.call("user", c.controller().signal), (v) => v));
				c.spawn((c) => {
					c.suspend(user, (u) => {
						c.suspend(api.call("posts:" + u, c.controller().signal), (posts) => {
							ui.push(posts);
						});
					});
				});
				c.effect((c) => {
					const inner = c.task((c) => c.suspend(api.call("inner", c.controller().signal), (v) => v));
					c.effect((c) => ui.push("inner " + (c.loading(inner) ? "…" : c.get(inner))));
				});
			});
			api.respond("user", "u1");
			await idle();
			expect(api.open()).toEqual(["inner", "posts:u1"]);
			c.dispose(app);
			await idle();
			expect(api.open()).toEqual([]);
			expect(api.reqs.filter((r) => r.aborted).map((r) => r.key).sort()).toEqual(["inner", "posts:u1"]);
			expect(ui).toEqual(["inner …"]);
			expect(trap.seen).toEqual([]);
		} finally {
			trap.stop();
		}
	});
	test("user -> projects -> details: switching user mid-chain aborts the chain and shows only the new user's data", async () => {
		const api = makeApi();
		const ui: unknown[] = [];
		const userId = c.signal(1);
		c.root((c) => {
			const user = c.task(userId, (id, c) => c.suspend(api.call("user" + id, c.controller().signal), (v) => v));
			const projects = c.task((c) => {
				c.suspend(user, (u) => {
					c.suspend(api.call("projects:" + u, c.controller().signal), (v) => v);
				});
			});
			const details = c.task((c) => {
				c.suspend(projects, (p) => {
					c.suspend(api.call("details:" + p, c.controller().signal), (v) => v);
				});
			});
			c.effect((c) => {
				if (c.loading([user, projects, details])) {
					ui.push("loading");
				} else {
					ui.push(c.get(user) + "/" + c.get(projects) + "/" + c.get(details));
				}
			});
		});
		api.respond("user1", "U1");
		await idle();
		api.respond("projects:U1", "P1");
		await idle();
		// details for P1 in flight: switch user
		c.set(userId, 2);
		await idle();
		api.respond("user2", "U2");
		await idle();
		api.respond("projects:U2", "P2");
		await idle();
		api.respond("details:P2", "D2");
		await idle();
		expect(api.log).toEqual([
			"req user1",
			"req projects:U1",
			"req details:P1",
			"req user2",
			"abort details:P1",
			"req projects:U2",
			"req details:P2"
		]);
		expect(ui.filter((x) => x !== "loading")).toEqual(["U2/P2/D2"]);
		expect(ui.at(-1)).toBe("U2/P2/D2");
	});

	test("a route with a shielded save: the route change waits for it, a sibling keeps updating, and the route re-runs once with the latest", async () => {
		const api = makeApi();
		const log: unknown[] = [];
		const route = c.signal("edit");
		const header = c.signal(0);
		const app = c.root((c) => {
			c.effect(route, (r, c) => {
				log.push("mount " + r);
				c.cleanup(() => log.push("unmount " + r));
				if (r === "edit") {
					c.spawn((c) => {
						c.shield(true);
						c.suspend(api.call("save"), () => {
							log.push("saved");
						});
					});
				}
			});
			c.effect(header, (v) => log.push("header " + v));
		});
		c.set(route, "home");
		c.set(header, 1);
		c.set(route, "about");
		api.respond("save");
		await idle();
		c.dispose(app);
		expect(log).toEqual(["mount edit", "header 0", "header 1", "saved", "unmount edit", "mount about", "unmount about"]);
	});

	test("README shield recipe: unmounting waits for a shielded request, whose AbortSignal.timeout fails it into its handler, then the shutdown hook runs", async () => {
		const trap = trapRejections();
		try {
			const log = [];
			const fakeFetch = (signal: AbortSignal) =>
				new Promise<never>((res, rej) => {
					signal.addEventListener("abort", () => rej(signal.reason));
				});
			const app = c.root((c) => {
				c.cleanup(() => log.push("shutdown finished"));
				c.spawn((c) => {
					c.shield(true);
					c.recover((e) => log.push("recover " + (e.error as Error).name));
					c.cleanup(() => log.push("spawn cleanup"));
					const signal = AbortSignal.any([c.controller().signal, AbortSignal.timeout(10)]);
					c.suspend(fakeFetch(signal), () => {
						log.push("unreachable");
					});
				});
			});
			c.dispose(app);
			log.push("dispose returned");
			await new Promise((r) => setTimeout(r, 40));
			expect(log).toEqual(["dispose returned", "recover TimeoutError", "spawn cleanup", "shutdown finished"]);
			expect(trap.seen).toEqual([]);
		} finally {
			trap.stop();
		}
	});

	test("a debounced search (setup timer + resolve(fetch)): 1,000 keystrokes leave one timer and send one request", async () => {
		const api = makeApi();
		const q = c.signal("");
		let live = 0;
		const ui: unknown[] = [];
		c.root((c) => {
			const results = c.task(q, (text, c) => {
				const sig = c.controller().signal;
				c.suspend((resolve) => {
					live++;
					const t = setTimeout(() => {
						live--;
						resolve(api.call("search " + text, sig));
					}, 5);
					c.cleanup(() => {
						clearTimeout(t);
						live--;
					});
				});
			});
			c.effect((c) => ui.push(c.loading(results) ? "…" : c.get(results)));
		});
		for (let i = 1; i <= 1000; i++) c.set(q, "q" + i);
		expect(live).toBe(1);
		await new Promise((r) => setTimeout(r, 20));
		expect(api.log).toEqual(["req search q1000"]);
		api.respond("search q1000", "R");
		await idle();
		expect(ui.at(-1)).toBe("R");
	});
});

describe("uncovered guarantees (passing): interop", () => {
	test("listeners added with { signal: c.controller().signal } are removed on every re-run: one left after 1,000 runs of each node kind", async () => {
		const target = new EventTarget();
		const tick = c.signal(0);
		const hits: Record<string, number> = { effect: 0, bound: 0, spawn: 0, compute: 0, task: 0 };
		/** Any run's context: each has a controller. */
		const on = (key: string, c: { controller(): AbortController }) => target.addEventListener("x", () => hits[key]++, { signal: c.controller().signal });
		c.root((c) => {
			c.effect((c) => {
				c.get(tick);
				on("effect", c);
			});
			c.effect(tick, (v, c) => on("bound", c));
			c.spawn((c) => {
				c.get(tick);
				on("spawn", c);
				c.suspend(Promise.resolve(), () => {});
			});
			const k = c.compute((c) => {
				on("compute", c);
				return c.get(tick);
			});
			const t = c.task((c) => {
				on("task", c);
				return Promise.resolve(c.get(tick));
			});
			c.effect((c) => {
				c.get(k);
				c.get(t);
			});
		});
		for (let i = 1; i <= 1000; i++) c.set(tick, i);
		await idle();
		target.dispatchEvent(new Event("x"));
		expect(hits).toEqual({ effect: 1, bound: 1, spawn: 1, compute: 1, task: 1 });
	});
});

const waiters = (node: Pick<SenderFields, "_fib">) => (node._fib === null ? 0 : (node._fib._wait1 !== null ? 1 : 0) + (node._fib._waiters === null ? 0 : node._fib._waiters.length));

describeSrc("uncovered guarantees (passing): long sessions", () => {
	test("1,000 re-runs or remounts of a waiter on a task stuck loading leave at most one waiter", async () => {
		const tick = c.signal(0);
		const show = c.signal(true);
		const r = c.task((c) => c.suspend(never()), 0);
		const tasks: Task<void>[] = [];
		c.root((c) => {
			const viaStep = c.task((c) => c.suspend(never(), () => {}));
			const viaCallback = c.task((c) => c.suspend(never(), () => {}));
			const viaMount = c.task((c) => c.suspend(never(), () => {}));
			tasks.push(viaStep, viaCallback, viaMount);
			/** Waits on the task from a step, not from the fn. */
			c.spawn((c) => {
				c.get(tick);
				c.suspend(Promise.resolve(), () => {
					c.suspend(viaStep, () => {});
				});
			});
			c.spawn((c) => {
				c.get(tick);
				c.suspend(r, () => {});
			});
			c.spawn((c) => {
				c.get(tick);
				c.suspend(viaCallback, () => {});
			});
			c.effect(show, (on, c) => {
				if (on) {
					c.spawn((c) => {
						c.suspend(viaMount, () => {});
					});
				}
			});
		});
		for (let i = 1; i <= 1000; i++) {
			c.set(tick, i);
			c.set(show, i % 2 === 0);
		}
		await idle();
		expect(tasks.map(waiters).concat(waiters(r))).toEqual([1, 1, 1, 1]);
	});
});
