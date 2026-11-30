import { describe, describeSrc, test, expect, isFatal } from "#test-runner";
import { c, Status } from "#anod";
import type { RootContext } from "#anod";
import { Scope, makeScope, disposeScope, FLAG_SCOPE } from "#anod-internal";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/*
 * Scope: the internal owner that libraries such as anod/dom make for a
 * part of a page. It is part of its owner's tree for errors, c.fatal()
 * and levels, but its owner's _owned never holds it: whoever made it
 * disposes it, with disposeScope(). An owner's re-run leaves it alone.
 */

describeSrc("a scope's fields", () => {
	test("it keeps args, owner and level, and lets go of owner and args on disposal", () => {
		let made!: Scope;
		let level = -1;
		const r = c.root((r) => {
			r.effect((e) => {
				made = makeScope(e, (sc) => {
					level = sc.effect(() => {})._level;
				}, "el");
			});
		});
		expect(made._args).toBe("el");
		expect(made._owner!._owner).toBe(r);
		expect(made._level).toBe(made._owner!._level);
		/** Its effects sit one level below its owner, as the owner's own do. */
		expect(level).toBe(made._owner!._level + 1);
		disposeScope(made);
		expect(made._owner).toBe(null);
		expect(made._args).toBe(null);
		c.dispose(r);
	});
});

describe("makeScope", () => {
	test("runs fn(scope, args) at once", () => {
		let seen;
		const r = c.root((r) => {
			r.effect((e) => {
				makeScope(e, (s, args) => {
					seen = [s instanceof Scope, args];
				}, "el");
			});
		});
		expect(seen).toEqual([true, "el"]);
		c.dispose(r);
	});

	test("its context reads without subscribing", () => {
		const s = c.signal(1);
		let runs = 0;
		c.root((r) => {
			r.effect((e) => {
				makeScope(e, (sc) => {
					runs++;
					sc.get(s);
				});
			});
		});
		c.set(s, 2);
		expect(runs).toBe(1);
	});

	test("an owner's re-run leaves it alone: it is not in _owned", () => {
		const s = c.signal(0);
		const t = c.signal(0);
		let made = null as Scope | null;
		let runs = 0;
		c.root((r) => {
			r.effect((e) => {
				c.peek(s);
				e.get(s);
				if (made === null) {
					made = makeScope(e, (sc) => {
						sc.effect((x) => {
							x.get(t);
							runs++;
						});
					});
				}
			});
		});
		c.set(s, 1);
		c.set(t, 1);
		expect(made!.is(Status.Disposed)).toBe(false);
		expect(runs).toBe(2);
	});

	test("a disposed owner makes no scope", () => {
		/** Its context kept past its fn, on purpose: what misuse gets. */
		let rc!: RootContext;
		// oxlint-disable-next-line anod/no-context-escape -- what a disposed owner's kept context does
		const r = c.root((x) => { rc = x; });
		c.dispose(r);
		expect(() => makeScope(rc, () => {})).toThrow();
	});

	test("an error in its fn goes to the creator, and the scope is disposed", () => {
		let made!: Scope;
		let caught;
		c.root((r) => {
			try {
				makeScope(r, (sc) => {
					made = sc;
					throw new Error("boom");
				});
			} catch (err) {
				caught = err.message;
			}
		});
		expect(caught).toBe("boom");
		expect(made.is(Status.Disposed)).toBe(true);
	});
});

describe("disposeScope", () => {
	test("disposes at once, even in its owner's run, with its children and cleanups", () => {
		const s = c.signal(0);
		const log: string[] = [];
		let made: Scope | null = null;
		c.root((r) => {
			r.effect((e) => {
				const v = e.get(s);
				if (made === null) {
					made = makeScope(e, (sc) => {
						sc.cleanup(() => log.push("cleanup"));
						sc.effect((x) => {
							log.push("child " + x.get(s));
						});
					});
				} else if (v === 1) {
					disposeScope(made);
					log.push("after dispose");
				}
			});
		});
		c.set(s, 1);
		expect(log).toEqual(["child 0", "cleanup", "after dispose"]);
	});

	test("disposing it twice is a no-op", () => {
		let made!: Scope;
		c.root((r) => {
			made = makeScope(r, () => {});
		});
		disposeScope(made);
		disposeScope(made);
		expect(made.is(Status.Disposed)).toBe(true);
	});
});

describe("a scope in its owner's tree", () => {
	test("an error in a later run of its effect reaches the owner's recover", () => {
		const s = c.signal(0);
		let caught = null;
		c.root((r) => {
			r.recover((err) => {
				caught = (err.error as Error).message;
			});
			r.effect((e) => {
				makeScope(e, (sc) => {
					sc.effect((x) => {
						if (x.get(s) === 1) {
							throw new Error("deep");
						}
					});
				});
			});
		});
		c.set(s, 1);
		expect(caught).toBe("deep");
	});

	test("a c.fatal() in it ends the whole tree, up to the root", () => {
		const s = c.signal(0);
		let app;
		let thrown;
		app = c.root((r) => {
			r.effect((e) => {
				makeScope(e, (sc) => {
					sc.effect((x) => {
						if (x.get(s) === 1) {
							x.fatal("stop");
						}
					});
				});
			});
		});
		try {
			c.set(s, 1);
		} catch (err) {
			thrown = err;
		}
		expect(isFatal(thrown)).toBe(true);
		expect(app.is(Status.Disposed)).toBe(true);
	});

	/** Its owner's _owned does not hold it, yet a shield in it holds the
	 *  path up through its owner: the maker waits for the shield. */
	test("a hard shield in a scope holds its maker's re-run until it ends", async () => {
		const items = c.signal([1]);
		const log: string[] = [];
		let release!: () => void;
		const r = c.root((r) => {
			const scopes = new Map<number, Scope>();
			r.cleanup(() => scopes.forEach(disposeScope));
			r.effect(items, (list, e) => {
				log.push("run " + list.join(","));
				for (const x of list) {
					if (!scopes.has(x)) {
						scopes.set(x, makeScope(e, (sc) => {
							sc.spawn((cx) => {
								cx.shield(true);
								log.push("start " + x);
								cx.suspend(new Promise<void>((res) => { release = res; }), () => {
									log.push("end " + x);
								});
							});
						}));
					}
				}
			});
		});
		c.set(items, [1, 2]);
		expect(log).toEqual(["run 1", "start 1"]);
		release();
		await settle();
		expect(log).toEqual(["run 1", "start 1", "end 1", "run 1,2", "start 2"]);
		release();
		await settle();
		c.dispose(r);
		expect(r.is(Status.Disposed)).toBe(true);
	});
});

/** Sets the flag on _flag, which dist renames. */
describeSrc("FLAG_SCOPE", () => {
	/** A driver that owns no children is flat, and drains after every
	 *  level: a scoped effect in a scope it is about to dispose runs on
	 *  stale state first. FLAG_SCOPE queues it by level. */
	function zombie(flag: number) {
		const selected = c.signal(0);
		const items = c.signal([1, 2]);
		const seen: number[][] = [];
		c.root((r) => {
			let scopes = new Map();
			const driver = r.effect(items, (list, e) => {
				for (const [item, sc] of scopes) {
					if (list.indexOf(item) === -1) {
						disposeScope(sc);
						scopes.delete(item);
					}
				}
				for (const item of list) {
					if (!scopes.has(item)) {
						scopes.set(item, makeScope(e, (sc) => {
							sc.effect((x) => {
								seen.push([item, x.get(selected)]);
								/** Owning a child makes it a scoped effect. */
								x.effect(() => {});
							});
						}));
					}
				}
			});
			driver._flag |= flag;
		});
		seen.length = 0;
		c.batch(() => {
			c.set(selected, 1);
			c.set(items, [2]);
		});
		return seen;
	}

	test("a driver with the flag disposes a scope before its effects run", () => {
		expect(zombie(FLAG_SCOPE)).toEqual([[2, 1]]);
	});

	test("without it, the removed scope's effect runs once more", () => {
		expect(zombie(0)).toEqual([[1, 1], [2, 1]]);
	});
});
