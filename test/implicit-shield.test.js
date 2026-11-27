import { describe, test, expect, SRC } from "#test-runner";
import { signal, root, c, Status } from "#anod";
import { spawnSync } from "node:child_process";

/**
 * A continuation the guard lets through runs before anything that would
 * make it stale takes effect: its node's re-run or disposal, and its
 * owners'. Between the guard and the continuation, jobs already queued
 * run; a change one of them makes waits, as for c.shield(true), until the
 * continuation's first stretch has run: up to its next suspend, its
 * settle, or a raw await. Only c.fatal() and dispose(true) cut in.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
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

describe("owners wait for a let-through continuation", () => {
	test("an owner's re-run in the window waits until the continuation has run", async () => {
		const route = signal(0);
		const log = [];
		const load = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				cx.spawn(async (cx) => {
					if (v === 0) {
						const page = await cx.suspend(load.promise);
						log.push("render " + page);
					}
				});
			});
		});
		load.resolve("page0");
		/** Queued after the guard's check, before the continuation. */
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		expect(log).toEqual(["owner 0", "render page0", "owner 1"]);
	});

	test("the continuation's writes land before the owner runs again, and the owner sees them", async () => {
		const route = signal(0);
		const title = signal("");
		const log = [];
		const load = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v + " title=" + c.peek(title));
				cx.spawn(async (cx) => {
					if (v === 0) {
						cx.set(title, await cx.suspend(load.promise));
					}
				});
			});
		});
		load.resolve("page0");
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		expect(log).toEqual(["owner 0 title=", "owner 1 title=page0"]);
	});

	test("a grandparent's re-run waits too", async () => {
		const route = signal(0);
		const log = [];
		const load = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("top " + v);
				cx.effect((cx) => {
					cx.spawn(async (cx) => {
						if (v === 0) {
							await cx.suspend(load.promise);
							log.push("continued");
						}
					});
				});
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		expect(log).toEqual(["top 0", "continued", "top 1"]);
	});

	test("a sibling is not held: it updates at once", async () => {
		const s = signal(0);
		const log = [];
		const load = deferred();
		root((r) => {
			r.effect((cx) => {
				log.push("sibling " + cx.get(s));
			});
			r.spawn(async (cx) => {
				await cx.suspend(load.promise);
				log.push("continued");
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.set(s, 1));
		await settle();
		expect(log).toEqual(["sibling 0", "sibling 1", "continued"]);
	});

	test("the owner's disposal in the window waits, then tears down children first", async () => {
		const log = [];
		const load = deferred();
		const app = root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn(async (cx) => {
				cx.cleanup(() => log.push("spawn cleanup"));
				await cx.suspend(load.promise);
				log.push("continued, disposed=" + app.is(Status.Disposed));
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.dispose(app));
		await settle();
		expect(log).toEqual(["continued, disposed=false", "spawn cleanup", "root cleanup"]);
		expect(app.is(Status.Disposed)).toBe(true);
	});

	test("a task's step that returns after its owner moved runs first, and its result is dropped", async () => {
		const route = signal(0);
		const log = [];
		const load = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				const t = cx.task(async (cx) => {
					if (v === 0) {
						await cx.suspend(load.promise);
					}
					log.push("return t" + v);
					return "t" + v;
				});
				cx.effect((cx) => {
					const val = cx.get(t);
					if (val !== void 0) {
						log.push("read " + val);
					}
				});
			});
		});
		await settle();
		log.length = 0;
		load.resolve();
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		/** The readers belong to run 0, which the re-run replaces: the
		 *  old task's value would only reach them to be torn down. */
		expect(log).toEqual(["return t0", "owner 1", "return t1", "read t1"]);
	});
});

describe("the window is the continuation's first stretch", () => {
	test("its next suspend ends it: a change the step itself made stops the run there", async () => {
		const show = signal(true);
		const log = [];
		const more = deferred();
		root((r) => {
			r.effect((cx) => {
				if (!cx.get(show)) {
					return;
				}
				cx.spawn(async (cx) => {
					await cx.suspend(tick());
					cx.set(show, false);
					await cx.suspend(more.promise);
					log.push("resumed");
				});
			});
		});
		await settle();
		more.resolve();
		await settle();
		expect(log).toEqual([]);
	});

	test("code after a raw await is past it: the owner runs again, and the old run's c has ended", async () => {
		const route = signal(0);
		const log = [];
		const load = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				cx.spawn(async (cx) => {
					if (v === 0) {
						await cx.suspend(load.promise);
						log.push("first stretch");
						await new Promise((res) => setTimeout(res, 5));
						try {
							cx.get(route);
							log.push("still current");
						} catch (e) {
							log.push("ended");
						}
					}
				});
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.set(route, 1));
		await new Promise((res) => setTimeout(res, 20));
		expect(log).toEqual(["owner 0", "first stretch", "owner 1", "ended"]);
	});

	test("a raw await in the stretch never blocks the owner for long", async () => {
		const route = signal(0);
		const log = [];
		const load = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				cx.spawn(async (cx) => {
					if (v === 0) {
						await cx.suspend(load.promise);
						await new Promise(() => {});
					}
				});
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		expect(log).toEqual(["owner 0", "owner 1"]);
	});

	test("a c.shield(true) made in the stretch keeps the owners waiting until the run ends", async () => {
		const route = signal(0);
		const log = [];
		const load = deferred();
		const done = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				cx.spawn(async (cx) => {
					if (v === 0) {
						await cx.suspend(load.promise);
						cx.shield(true);
						await cx.suspend(done.promise);
						log.push("finished");
					}
				});
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		expect(log).toEqual(["owner 0"]);
		done.resolve();
		await settle();
		expect(log).toEqual(["owner 0", "finished", "owner 1"]);
	});
});

describe("tasks", () => {
	test("a task's owner waits for the task's continuation, which reads as current", async () => {
		const route = signal(0);
		const s = signal(5);
		const log = [];
		const load = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				const t = cx.task(async (cx) => {
					if (v === 0) {
						await cx.suspend(load.promise);
						try {
							log.push("task read " + cx.get(s));
						} catch (e) {
							log.push("task ended");
						}
					}
					return v;
				});
				cx.effect((cx) => {
					cx.get(t);
				});
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		expect(log).toEqual(["owner 0", "task read 5", "owner 1"]);
	});
});

describe("forced endings cut in", () => {
	test("dispose(true) in the window tears down at once", async () => {
		const log = [];
		const load = deferred();
		const app = root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn(async (cx) => {
				await cx.suspend(load.promise);
				try {
					cx.get(signal(0));
					log.push("still alive");
				} catch (e) {
					log.push("ended");
				}
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.dispose(app, true));
		await settle();
		expect(log).toEqual(["root cleanup", "ended"]);
	});

	test("c.fatal() in the window ends the tree, and unlocks what the hold locked", () => {
		const src = new URL("../src/index.js", import.meta.url).href;
		const script = `import { root, signal, c } from ${JSON.stringify(src)};
			const route = signal(0);
			const log = [];
			const rejected = [];
			process.on("unhandledRejection", (e) => rejected.push(e && e.type));
			let release;
			const load = new Promise((r) => (release = r));
			root((r) => {
				r.effect((cx) => {
					const v = cx.get(route);
					log.push("owner " + v);
					cx.spawn(async (cx) => {
						if (v === 0) {
							await cx.suspend(load);
							try { cx.fatal("stop"); } catch (e) {}
						}
					});
				});
			});
			release();
			setTimeout(() => {
				const s = signal(0);
				root((r) => r.effect((cx) => log.push("new " + cx.get(s))));
				c.set(s, 1);
				console.log(JSON.stringify({ log, rejected }));
			}, 10);`;
		const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
		const out = spawnSync(process.execPath, args, { encoding: "utf8" });
		const res = JSON.parse(out.stdout.trim());
		expect(res.rejected).toEqual([4]);
		expect(res.log).toEqual(["owner 0", "new 0", "new 1"]);
	});
});

describe("many continuations in one tick", () => {
	test("the owner runs again once, after every continuation has run", async () => {
		const route = signal(0);
		const log = [];
		const loads = [];
		for (let i = 0; i < 50; i++) {
			loads.push(deferred());
		}
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				for (let i = 0; i < 50; i++) {
					cx.spawn(async (cx) => {
						if (v === 0) {
							await cx.suspend(loads[i].promise);
							log.push("c");
						}
					});
				}
			});
		});
		for (const d of loads) {
			d.resolve();
		}
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		expect(log[0]).toBe("owner 0");
		expect(log.filter((x) => x === "c").length).toBe(50);
		expect(log.slice(-1)).toEqual(["owner 1"]);
		expect(log.filter((x) => x === "owner 1").length).toBe(1);
	});

	test("a guard that runs after the release was armed waits for the next one", async () => {
		const route = signal(0);
		const log = [];
		const first = deferred();
		const second = deferred();
		root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				if (v === 0) {
					cx.spawn(async (cx) => {
						await cx.suspend(first.promise);
						/** Resolved in this stretch: its guard runs a hop later. */
						second.resolve();
					});
					cx.spawn(async (cx) => {
						await cx.suspend(second.promise);
						log.push("second continued");
					});
				}
			});
		});
		first.resolve();
		Promise.resolve().then(() => Promise.resolve()).then(() => c.set(route, 1));
		await settle();
		expect(log).toEqual(["owner 0", "second continued", "owner 1"]);
	});
});

(SRC ? describe : describe.skip)("bookkeeping", () => {
	test("no lock is left after the holds end", async () => {
		const route = signal(0);
		const load = deferred();
		let owner;
		root((r) => {
			owner = r.effect((cx) => {
				const v = cx.get(route);
				cx.spawn(async (cx) => {
					if (v === 0) {
						await cx.suspend(load.promise);
					}
				});
			});
		});
		load.resolve();
		Promise.resolve().then(() => c.set(route, 1));
		await settle();
		/** FLAG_SHIELD is 1 << 19. */
		expect(owner._flag & (1 << 19)).toBe(0);
	});
});
