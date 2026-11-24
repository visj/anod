/**
 * Round 9, angle: real applications. Each test is an app flow (a route,
 * a form, a feed, a dashboard) built from several features at once, with
 * a fake server whose requests are deferreds, so the test asserts which
 * requests ran, which were aborted, and what the UI showed.
 */
import { describe, test, expect, describeSrc } from "#test-runner";
import { signal, resource, root, c } from "#anod";

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

/** Lets every microtask and one macrotask run. */
const idle = () => new Promise((r) => setTimeout(r, 0));

/** A fake server: every request is a deferred, recorded with its abort. */
function makeApi() {
	const log = [];
	const reqs = [];
	function call(key, signal) {
		let res, rej;
		const promise = new Promise((a, b) => {
			res = a;
			rej = b;
		});
		const req = {
			key,
			settled: false,
			aborted: false,
			resolve(v) {
				if (!req.settled) {
					req.settled = true;
					res(v);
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
	function find(key) {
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
		respond(key, v) {
			const r = find(key);
			r.resolve(v === void 0 ? key.toUpperCase() : v);
		},
		fail(key, e) {
			find(key).reject(e === void 0 ? new Error("fail " + key) : e);
		},
		open() {
			return reqs.filter((r) => !r.settled).map((r) => r.key);
		}
	};
}

/** Collects unhandled rejections during a test. */
function trapRejections() {
	const seen = [];
	const fn = (e) => seen.push(e);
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
	 */
	test("switching user while a joined page waits on one of its two queries starts both requests at once", async () => {
		const api = makeApi();
		const ui = [];
		const id = signal(1);
		root((c) => {
			const user = c.task(id, async (i, c) => await c.suspend(api.call("user" + i)));
			const posts = c.task(id, async (i, c) => await c.suspend(api.call("posts" + i)));
			c.spawn(async (c) => {
				const [u, p] = await c.suspend([user, posts]);
				ui.push(u + "|" + p);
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
	 * CONFIRMED BUG (verifier): contextSet takes `IDLE && isActive(this)` as
	 * "a step is open", and isActive is true for any LOADING node, so a handler
	 * at idle writing through a spawn that waits in c.suspend() is queued as a
	 * step's write (holdTick, two microtasks). snapshot-plan rule 1 (the current
	 * design) and docs/1.0-api.md §2 say a handler writes at once; the same
	 * handler's global c.set(), sp.refresh() and sp.dispose() are immediate.
	 * snapshot-plan "Open" only records the reverse case (the global c inside a
	 * step). Fix: a bit for "waiting at a suspend", set by c.suspend() and
	 * cleared when the continuation is delivered, tested in contextSet's IDLE
	 * branch only (not taken by sync runs, where IDLE is false), so no cost on
	 * the sync write path. Workaround until then: the global c.
	 * Hunter's note: a listener that a spawn registered writes through the spawn's `c`;
	 * while the spawn is still waiting (a socket held open until it closes), the
	 * write is treated as a step's write and lands two microtasks later, so the
	 * handler reads its own write back stale.
	 * Promise: "c.set() from outside, at idle (an event handler), is a plain
	 * write." (docs/1.0-api.md §2) and "Only a caller outside any run writes at
	 * once: an event handler, a timer, or top-level code." (docs/snapshot-plan.md
	 * rule 1); README §Read-after-write (reference 14): fresh after a write.
	 * Actual: incoming.get() is still null after c.set(incoming, "m1") returns
	 * (contextSet takes isActive(node), LOADING, for "inside a step"). With the
	 * global c, or once the spawn has settled, the same write is immediate, and
	 * so are sp.refresh() and sp.dispose() from the same handler on the same
	 * loading node.
	 */
	test("a message handler writing through its spawn's c while the spawn waits reads its write back", async () => {
		const incoming = signal(null);
		let onMessage;
		root((c) => {
			c.spawn(async (c) => {
				onMessage = (m) => c.set(incoming, m);
				await c.suspend(never());
			});
		});
		await idle();
		onMessage("m1");
		expect(incoming.get()).toBe("m1");
	});

	/**
	 * DOC (verifier: confirmed; same root as round9/sync.test.js "a correction
	 * written back with c.set()…", the one to keep: guard dropped, snapshot-plan
	 * rule 3, pinned by test/assign.test.js:75).
	 * Hunter's note: README §Contextual writes still promises the write guard ("c.set()
	 * writes back without re-triggering the spawn, which would otherwise cause an
	 * infinite loop"), but the guard is dropped (snapshot model; pinned by
	 * test/assign.test.js "the writer is re-run by its own write"). Following the
	 * README's own persistence interceptor, a rejected save's rollback is saved
	 * to the server again: an extra request the README says can't happen.
	 */
	test("README persistence interceptor: a rollback does not re-trigger the save", async () => {
		const api = makeApi();
		const name = signal("alice");
		root((c) => {
			c.spawn(async (c) => {
				const optimistic = c.val(name);
				const res = await c.suspend(api.call("save " + optimistic));
				if (!res.ok) {
					c.set(name, res.rollback);
				}
			});
		});
		c.set(name, "bob");
		api.respond("save alice", { ok: true });
		api.respond("save bob", { ok: false, rollback: "alice" });
		await idle();
		expect(api.log).toEqual(["req save alice", "req save bob"]);
	});

	/**
	 * DOC (verifier: confirmed; README line ~798 vs test/interceptor.test.js:301
	 * "the writer runs again because its own write started loading"; same
	 * dropped guard as round9/sync.test.js "a correction written back…").
	 * Hunter's note: README §Contextual writes: "c.set(resource, value, asyncFn) ... the
	 * node that writes is not run again by its own write, including the resource
	 * starting to load." The runtime re-runs it (pinned by test/interceptor.test.js
	 * "the writer runs again because its own write started loading"), so an
	 * autosave effect that also shows the saving state sends every save twice.
	 */
	test("an autosave effect that shows its own saving state saves each draft once", async () => {
		const api = makeApi();
		const draft = signal("a");
		const doc = resource("");
		const ui = [];
		root((c) => {
			c.effect((c) => {
				const d = c.val(draft);
				c.set(doc, d, async (c) => {
					await c.suspend(api.call("save " + d));
				});
				ui.push(c.pending(doc) ? "saving" : "saved");
			});
		});
		await idle();
		expect(api.log).toEqual(["req save a"]);
	});
});

/* ------------------------------------------------------------------ */
/* Uncovered guarantees (passing)                                      */
/* ------------------------------------------------------------------ */

describe("uncovered guarantees (passing)", () => {
	test("old route's request is aborted, its late response never shows, and the new route renders", async () => {
		const api = makeApi();
		const ui = [];
		const route = signal("home");
		const app = root((c) => {
			c.effect(route, (r, c) => {
				const data = c.task(async (c) => await c.suspend(api.call(r, c.controller().signal)));
				c.effect((c) => {
					ui.push(c.pending(data) ? r + ": loading" : r + ": " + c.val(data));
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
		app.dispose();
		expect(api.log.at(-1)).toBe("unmount about");
	});
	test("unmounting the app while nested requests are in flight aborts them all, and nothing rejects unhandled", async () => {
		const trap = trapRejections();
		try {
			const api = makeApi();
			const ui = [];
			const app = root((c) => {
				const user = c.task(async (c) => await c.suspend(api.call("user", c.controller().signal)));
				c.spawn(async (c) => {
					const u = await c.suspend(user);
					const posts = await c.suspend(api.call("posts:" + u, c.controller().signal));
					ui.push(posts);
				});
				c.effect((c) => {
					const inner = c.task(async (c) => await c.suspend(api.call("inner", c.controller().signal)));
					c.effect((c) => ui.push("inner " + (c.pending(inner) ? "…" : c.val(inner))));
				});
			});
			api.respond("user", "u1");
			await idle();
			expect(api.open()).toEqual(["inner", "posts:u1"]);
			app.dispose();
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
		const ui = [];
		const userId = signal(1);
		root((c) => {
			const user = c.task(userId, async (id, c) => await c.suspend(api.call("user" + id, c.controller().signal)));
			const projects = c.task(async (c) => {
				const u = await c.suspend(user);
				return await c.suspend(api.call("projects:" + u, c.controller().signal));
			});
			const details = c.task(async (c) => {
				const p = await c.suspend(projects);
				return await c.suspend(api.call("details:" + p, c.controller().signal));
			});
			c.effect((c) => {
				if (c.pending([user, projects, details])) {
					ui.push("loading");
				} else {
					ui.push(c.val(user) + "/" + c.val(projects) + "/" + c.val(details));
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
		const log = [];
		const route = signal("edit");
		const header = signal(0);
		const app = root((c) => {
			c.effect(route, (r, c) => {
				log.push("mount " + r);
				c.cleanup(() => log.push("unmount " + r));
				if (r === "edit") {
					c.spawn(async (c) => {
						c.shield();
						await c.suspend(api.call("save"));
						log.push("saved");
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
		app.dispose();
		expect(log).toEqual(["mount edit", "header 0", "header 1", "saved", "unmount edit", "mount about", "unmount about"]);
	});

	test("README shield recipe: unmounting waits for a shielded request, whose AbortSignal.timeout fails it into its handler, then the shutdown hook runs", async () => {
		const trap = trapRejections();
		try {
			const log = [];
			const fakeFetch = (signal) =>
				new Promise((res, rej) => {
					signal.addEventListener("abort", () => rej(signal.reason));
				});
			const app = root((c) => {
				c.cleanup(() => log.push("shutdown finished"));
				c.spawn(async (c) => {
					c.shield();
					c.recover((e) => log.push("recover " + e.error.name));
					c.cleanup(() => log.push("spawn cleanup"));
					const signal = AbortSignal.any([c.controller().signal, AbortSignal.timeout(10)]);
					await c.suspend(fakeFetch(signal));
					log.push("unreachable");
				});
			});
			app.dispose();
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
		const q = signal("");
		let live = 0;
		const ui = [];
		root((c) => {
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
			c.effect((c) => ui.push(c.pending(results) ? "…" : c.val(results)));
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
		const tick = signal(0);
		const hits = { effect: 0, bound: 0, spawn: 0, compute: 0, task: 0 };
		const on = (key, c) => target.addEventListener("x", () => hits[key]++, { signal: c.controller().signal });
		root((c) => {
			c.effect((c) => {
				c.val(tick);
				on("effect", c);
			});
			c.effect(tick, (v, c) => on("bound", c));
			c.spawn(async (c) => {
				c.val(tick);
				on("spawn", c);
				await c.suspend(Promise.resolve());
			});
			const k = c.compute((c) => {
				on("compute", c);
				return c.val(tick);
			});
			const t = c.task(async (c) => {
				on("task", c);
				return c.val(tick);
			});
			c.effect((c) => {
				c.val(k);
				c.val(t);
			});
		});
		for (let i = 1; i <= 1000; i++) c.set(tick, i);
		await idle();
		target.dispatchEvent(new Event("x"));
		expect(hits).toEqual({ effect: 1, bound: 1, spawn: 1, compute: 1, task: 1 });
	});
});

const waiters = (node) => (node._chan !== null && node._chan._waiters !== null ? node._chan._waiters.length / 3 : 0);

describeSrc("uncovered guarantees (passing): long sessions", () => {
	test("1,000 re-runs or remounts of a waiter on a task or resource stuck loading leave at most one waiter", async () => {
		const tick = signal(0);
		const show = signal(true);
		const r = resource(0, (c) => c.suspend(never()));
		const tasks = [];
		root((c) => {
			const viaAwait = c.task(async (c) => await c.suspend(never()));
			const viaCallback = c.task(async (c) => await c.suspend(never()));
			const viaMount = c.task(async (c) => await c.suspend(never()));
			tasks.push(viaAwait, viaCallback, viaMount);
			c.spawn(async (c) => {
				c.val(tick);
				await c.suspend(viaAwait);
			});
			c.spawn(async (c) => {
				c.val(tick);
				await c.suspend(r);
			});
			c.spawn((c) => {
				c.val(tick);
				c.suspend(viaCallback, () => {});
			});
			c.effect(show, (on, c) => {
				if (on) {
					c.spawn(async (c) => {
						await c.suspend(viaMount);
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
