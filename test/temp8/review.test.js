import { spawnSync } from "child_process";
import { describe, test, expect, describeSrc } from "#test-runner";
import { signal, root, resource, batch, c } from "#anod";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

/** Bug 43, parts 1-6: the bugs docs/async-review.md Part A found and fixed. */
describe("endRun and checkRecover", () => {
	/** E1: a handler takes the run's error, and the replay of the shield it released throws. */
	test("a replay that throws after a handler took the run's error reaches the platform as its own error", () => {
		const src = new URL("../../src/index.js", import.meta.url).href;
		const script = `
			import { root, signal, c } from ${JSON.stringify(src)};
			let seen = null;
			process.on("unhandledRejection", (reason) => {
				seen = reason instanceof TypeError ? "TypeError" : reason && reason.error;
			});
			const s = signal(0);
			let release;
			const gate = new Promise((r) => { release = r; });
			root((r) => {
				r.recover((err) => {
					if (err.error !== "late") {
						throw err;
					}
				});
				r.effect((cx) => {
					if (cx.val(s) === 1) {
						throw "boom";
					}
					cx.spawn(async (cy) => {
						cy.shield();
						await cy.suspend(gate);
						throw "late";
					});
				});
			});
			c.set(s, 1);
			release();
			setTimeout(() => console.log(JSON.stringify({ seen })), 20);
		`;
		const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
		const out = spawnSync(process.execPath, args, { encoding: "utf8" });
		expect(JSON.parse(out.stdout.trim())).toEqual({ seen: "boom" });
	});

	/** E2: the owners declined the child's error, not the one the handler threw instead. */
	test("an owner is asked about the error a declined creation error's late handler threw instead", () => {
		const log = [];
		let thrown = null;
		try {
			root((r) => {
				r.recover((err) => {
					log.push("root:" + err.error);
					throw err;
				});
				r.effect((cx) => {
					try {
						cx.effect(() => {
							throw "child";
						});
					} catch (e) {
						cx.recover((err) => {
							log.push("late:" + err.error);
							throw "replaced";
						});
						throw e;
					}
				});
			});
		} catch (err) {
			thrown = err.error;
		}
		expect(log).toEqual(["root:child", "late:child", "root:replaced"]);
		expect(thrown).toBe("replaced");
	});

	/** E3: the handlers an owner has when the walk reaches it are the ones asked. */
	test("a handler registered during the walk is asked once, whether the owner had one handler or several", () => {
		for (const several of [false, true]) {
			const log = [];
			try {
				root((r) => {
					r.effect((cx) => {
						if (several) {
							cx.recover((err) => {
								log.push("first");
								throw err;
							});
						}
						cx.recover((err) => {
							log.push("second");
							cx.recover((e) => {
								log.push("added:" + e.error);
								throw e;
							});
							throw err;
						});
						cx.effect(() => {
							throw "child";
						});
					});
				});
			} catch (err) {
				log.push("threw:" + err.error);
			}
			const expected = several ? ["first", "second", "added:child", "threw:child"] : ["second", "added:child", "threw:child"];
			expect(log).toEqual(expected);
		}
	});

	test("a handler registered during a run error's walk is not asked in that walk", () => {
		for (const several of [false, true]) {
			const log = [];
			const s = signal(0);
			try {
				root((r) => {
					r.effect((cx) => {
						if (several) {
							cx.recover((err) => {
								log.push("first");
								throw err;
							});
						}
						cx.recover((err) => {
							log.push("second");
							cx.recover(() => {
								log.push("added");
							});
							throw err;
						});
						if (cx.val(s) === 1) {
							throw "run";
						}
					});
				});
				c.set(s, 1);
			} catch (err) {
				log.push("threw:" + err.error);
			}
			const expected = several ? ["first", "second", "threw:run"] : ["second", "threw:run"];
			expect(log).toEqual(expected);
		}
	});
});

describe("resource writes", () => {
	/** R5: set() at idle resolved the updater, and asyncAssign resolved its result again. */
	test("an optimistic save at idle writes what the updater returns, a function included, as a queued one does", () => {
		const f = () => "called";
		const idle = resource(0);
		idle.set(() => f, async () => {});
		const queued = resource(0);
		batch(() => {
			queued.set(() => f, async () => {});
		});
		expect(queued.get()).toBe(f);
		expect(idle.get()).toBe(f);
	});
});

describe("awaiting", () => {
	/** W1: a settled sender whose value is a thenable is adopted before the guard. */
	test("awaiting a signal whose value is a promise gives the promise's value", async () => {
		const s = signal(Promise.resolve(5));
		let got = null;
		root((r) => {
			r.spawn(async (cx) => {
				got = await cx.suspend(s);
			});
		});
		await settle();
		expect(got).toBe(5);
	});
});

describeSrc("array awaits leave nothing behind", () => {
	/** W2 and S2: promises in an array are not deps, and each await's waits are removed. */
	test("a spawn looping array awaits of promises keeps no deps and no responder slots", async () => {
		let node = null;
		let rounds = 0;
		root((r) => {
			node = r.spawn(async (cx) => {
				for (let i = 0; i < 200; i++) {
					await cx.suspend([Promise.resolve(i), Promise.resolve(i + 1), Promise.resolve(i + 2)]);
					rounds++;
				}
			});
		});
		await settle(2000);
		expect(rounds).toBe(200);
		expect(node._deps === null || node._deps.length === 0).toBe(true);
		expect(node._chan === null || node._chan._responds === null || node._chan._responds.length === 0).toBe(true);
	});
});
