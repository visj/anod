import { describe, test, expect, SRC } from "#test-runner";
import { c, Status } from "#anod";
import { spawnSync } from "node:child_process";
import type { Effect } from "#anod";

/**
 * A spawn's run under c.shield(true) goes to its end through its callback
 * steps before anything that would make it stale takes effect: its
 * owners' re-run or disposal waits until the run settles or fails. A
 * sibling is not held. A task's c.shield(true) is a soft shield, which
 * holds no owner: an owner that moves first drops the task's step. A step's own writes land when it returns, and a change that
 * makes its node stale drops the next step. Only c.fatal() and
 * dispose(true) cut in.
 *
 * Ported to callbacks (2026-11-28): the implicit shield (the hold between
 * a guarded await resuming and its continuation running) is gone, so
 * these tests take the hold from an explicit c.shield(true).
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

function deferred() {
	let resolve!: (value?: any) => void, reject!: (error?: any) => void;
	const promise = new Promise<any>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("owners wait for a hard-shielded run's steps", () => {
	test("an owner's re-run waits until the step has run", async () => {
		const route = c.signal(0);
		const log: any[] = [];
		const load = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				cx.spawn((cx) => {
					if (v === 0) {
						cx.shield(true);
						cx.suspend(load.promise, (page) => {
							log.push("render " + page);
						});
					}
				});
			});
		});
		c.set(route, 1);
		expect(log).toEqual(["owner 0"]);
		load.resolve("page0");
		await settle();
		expect(log).toEqual(["owner 0", "render page0", "owner 1"]);
	});

	test("the step's writes land before the owner runs again, and the owner sees them", async () => {
		const route = c.signal(0);
		const title = c.signal("");
		const log: any[] = [];
		const load = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v + " title=" + c.peek(title));
				cx.spawn((cx) => {
					if (v === 0) {
						cx.shield(true);
						cx.suspend(load.promise, (page) => {
							cx.set(title, page);
						});
					}
				});
			});
		});
		c.set(route, 1);
		load.resolve("page0");
		await settle();
		expect(log).toEqual(["owner 0 title=", "owner 1 title=page0"]);
	});

	test("a grandparent's re-run waits too", async () => {
		const route = c.signal(0);
		const log: any[] = [];
		const load = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("top " + v);
				cx.effect((cx) => {
					cx.spawn((cx) => {
						if (v === 0) {
							cx.shield(true);
							cx.suspend(load.promise, () => {
								log.push("continued");
							});
						}
					});
				});
			});
		});
		c.set(route, 1);
		expect(log).toEqual(["top 0"]);
		load.resolve();
		await settle();
		expect(log).toEqual(["top 0", "continued", "top 1"]);
	});

	test("a sibling is not held: it updates at once", async () => {
		const s = c.signal(0);
		const log: any[] = [];
		const load = deferred();
		c.root((r) => {
			r.effect((cx) => {
				log.push("sibling " + cx.get(s));
			});
			r.spawn((cx) => {
				cx.shield(true);
				cx.suspend(load.promise, () => {
					log.push("continued");
				});
			});
		});
		c.set(s, 1);
		expect(log).toEqual(["sibling 0", "sibling 1"]);
		load.resolve();
		await settle();
		expect(log).toEqual(["sibling 0", "sibling 1", "continued"]);
	});

	test("the owner's disposal waits, then tears down children first", async () => {
		const log: any[] = [];
		const load = deferred();
		const app = c.root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn((cx) => {
				cx.cleanup(() => log.push("spawn cleanup"));
				cx.shield(true);
				cx.suspend(load.promise, () => {
					log.push("continued, disposed=" + app.is(Status.Disposed));
				});
			});
		});
		c.dispose(app);
		expect(log).toEqual([]);
		load.resolve();
		await settle();
		expect(log).toEqual(["continued, disposed=false", "spawn cleanup", "root cleanup"]);
		expect(app.is(Status.Disposed)).toBe(true);
	});

	/** A task takes a soft shield even from c.shield(true): it holds no
	 *  owner. With no implicit hold, an owner that moves before the
	 *  task's step resumes disposes the task, and the step never runs. */
	test("a task's step whose owner moved before it resumed never runs, and its result never reaches a reader", async () => {
		const route = c.signal(0);
		const log: any[] = [];
		const load = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				const t = cx.task((cx) => {
					if (v === 0) {
						// @ts-expect-error: a task's shield() takes no argument; this pins that one is ignored
						cx.shield(true);
						return cx.suspend(load.promise, () => {
							log.push("return t" + v);
							return "t" + v;
						});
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
		c.set(route, 1);
		load.resolve();
		await settle();
		/** The readers belong to run 0, which the re-run replaces: the
		 *  old task's value would only reach them to be torn down. */
		expect(log).toEqual(["owner 1", "return t1", "read t1"]);
	});
});

describe("a step's own writes", () => {
	test("a change the step itself made stops the run at its next suspend", async () => {
		const show = c.signal(true);
		const log: any[] = [];
		const more = deferred();
		c.root((r) => {
			r.effect((cx) => {
				if (!cx.get(show)) {
					return;
				}
				cx.spawn((cx) => {
					cx.suspend(tick(), () => {
						cx.set(show, false);
						cx.suspend(more.promise, () => {
							log.push("resumed");
						});
					});
				});
			});
		});
		await settle();
		more.resolve();
		await settle();
		expect(log).toEqual([]);
	});

	test("a c.shield(true) made in a step keeps the owners waiting until the run ends", async () => {
		const route = c.signal(0);
		const log: any[] = [];
		const load = deferred();
		const done = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				cx.spawn((cx) => {
					if (v === 0) {
						cx.suspend(load.promise, () => {
							cx.shield(true);
							cx.suspend(done.promise, () => {
								log.push("finished");
							});
						});
					}
				});
			});
		});
		load.resolve();
		await settle();
		c.set(route, 1);
		expect(log).toEqual(["owner 0"]);
		done.resolve();
		await settle();
		expect(log).toEqual(["owner 0", "finished", "owner 1"]);
	});
});

describe("tasks", () => {
	/** A task's c.shield(true) is a soft shield: its owner does not wait,
	 *  and its re-run disposes the task, whose step never runs. */
	test("a task's owner does not wait for the task's step: the step is dropped", async () => {
		const route = c.signal(0);
		const s = c.signal(5);
		const log: any[] = [];
		const load = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				const t = cx.task((cx) => {
					if (v === 0) {
						// @ts-expect-error: a task's shield() takes no argument; this pins that one is ignored
						cx.shield(true);
						return cx.suspend(load.promise, () => {
							try {
								log.push("task read " + cx.get(s));
							} catch (e) {
								log.push("task ended");
							}
							return v;
						});
					}
					return v;
				});
				cx.effect((cx) => {
					cx.get(t);
				});
			});
		});
		c.set(route, 1);
		load.resolve();
		await settle();
		expect(log).toEqual(["owner 0", "owner 1"]);
	});
});

describe("forced endings cut in", () => {
	test("dispose(true) tears down at once, and the step never runs", async () => {
		const log: any[] = [];
		const load = deferred();
		const app = c.root((r) => {
			r.cleanup(() => log.push("root cleanup"));
			r.spawn((cx) => {
				cx.shield(true);
				cx.suspend(load.promise, () => {
					log.push("step ran");
				});
			});
		});
		c.dispose(app, true);
		expect(log).toEqual(["root cleanup"]);
		load.resolve();
		await settle();
		expect(log).toEqual(["root cleanup"]);
	});

	test("c.fatal() in a hard-shielded step ends the tree, and unlocks what the shield locked", () => {
		const src = new URL("../src/index.js", import.meta.url).href;
		const script = `import { c } from ${JSON.stringify(src)};
			const route = c.signal(0);
			const log = [];
			const rejected = [];
			process.on("unhandledRejection", (e) => rejected.push(e && e.type));
			let release;
			const load = new Promise((r) => (release = r));
			c.root((r) => {
				r.effect((cx) => {
					const v = cx.get(route);
					log.push("owner " + v);
					cx.spawn((cx) => {
						if (v === 0) {
							cx.shield(true);
							cx.suspend(load, () => {
								try { cx.fatal("stop"); } catch (e) {}
							});
						}
					});
				});
			});
			release();
			setTimeout(() => {
				const s = c.signal(0);
				c.root((r) => r.effect((cx) => log.push("new " + cx.get(s))));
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

describe("many shielded runs", () => {
	test("the owner runs again once, after every step has run", async () => {
		const route = c.signal(0);
		const log: any[] = [];
		const loads: any[] = [];
		for (let i = 0; i < 50; i++) {
			loads.push(deferred());
		}
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				for (let i = 0; i < 50; i++) {
					cx.spawn((cx) => {
						if (v === 0) {
							cx.shield(true);
							cx.suspend(loads[i].promise, () => {
								log.push("c");
							});
						}
					});
				}
			});
		});
		c.set(route, 1);
		for (const d of loads) {
			d.resolve();
		}
		await settle();
		expect(log[0]).toBe("owner 0");
		expect(log.filter((x) => x === "c").length).toBe(50);
		expect(log.slice(-1)).toEqual(["owner 1"]);
		expect(log.filter((x) => x === "owner 1").length).toBe(1);
	});

	test("a shield that ends a tick after another still holds the owner until it ends", async () => {
		const route = c.signal(0);
		const log: any[] = [];
		const first = deferred();
		const second = deferred();
		c.root((r) => {
			r.effect((cx) => {
				const v = cx.get(route);
				log.push("owner " + v);
				if (v === 0) {
					cx.spawn((cx) => {
						cx.shield(true);
						cx.suspend(first.promise, () => {
							/** Resolved in this step: the second step runs a hop later. */
							second.resolve();
						});
					});
					cx.spawn((cx) => {
						cx.shield(true);
						cx.suspend(second.promise, () => {
							log.push("second continued");
						});
					});
				}
			});
		});
		c.set(route, 1);
		first.resolve();
		await settle();
		expect(log).toEqual(["owner 0", "second continued", "owner 1"]);
	});
});

(SRC ? describe : describe.skip)("bookkeeping", () => {
	test("no lock is left after the shields end", async () => {
		const route = c.signal(0);
		const load = deferred();
		let owner!: Effect;
		c.root((r) => {
			owner = r.effect((cx) => {
				const v = cx.get(route);
				cx.spawn((cx) => {
					if (v === 0) {
						cx.shield(true);
						cx.suspend(load.promise, () => {});
					}
				});
			});
		});
		c.set(route, 1);
		load.resolve();
		await settle();
		/** FLAG_SHIELD is 1 << 19. */
		expect(owner._flag & (1 << 19)).toBe(0);
	});
});
