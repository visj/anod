import { describe, test, expect, collectAsync, expectCollected } from "#test-runner";
import { c } from "#anod";

const tick = () => Promise.resolve();
/** Runs n microtasks: enough for a chain of promise reactions to settle. */
const flush = async (n = 10) => {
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

/**
 * Runs `fn` in a child scope and returns WeakRefs to everything `fn`
 * returns. After this helper returns the only strong references should
 * be whatever the library itself still holds -- the caller can GC and
 * inspect what leaked.
 */
function capture(fn: any) {
	const nodes = fn();
	return nodes.map((n: any) => new WeakRef(n));
}

describe("equal()", () => {
    test("equal(true) suppresses notification when value changes", () => {
        const s1 = c.signal(1);
        let runs = 0;
        const c1 = c.compute(c => {
            c.equal(true);
            return c.get(s1);
        });
        const c2 = c.compute(c => {
            runs++;
            return c.get(c1);
        });

        runs = 0;
        c.set(s1, 2);
        expect(c.peek(c1)).toBe(2);
        /** c2 should not have re-run because c1 declared itself equal */
        expect(runs).toBe(0);
    });

    test("equal(false) forces notification when value stays the same", () => {
        const s1 = c.signal(1);
        let runs = 0;
        const c1 = c.compute(c => {
            c.equal(false);
            c.get(s1);
            return 42;
        });
        const c2 = c.compute(c => {
            runs++;
            return c.get(c1);
        });

        expect(c.peek(c1)).toBe(42);
        runs = 0;
        /** Value stays 42, but equal(false) forces notification */
        c.set(s1, 2);
        c.peek(c2);
        expect(runs).toBe(1);
    });

    test("equal(false) forces notification on effects", () => {
        const s1 = c.signal(1);
        let runs = 0;
        const c1 = c.compute(c => {
            c.equal(false);
            c.get(s1);
            return 42;
        });
        c.effect(c => {
            runs++;
            c.get(c1);
        });

        runs = 0;
        c.set(s1, 2);
        expect(runs).toBe(1);
    });

    test("default behavior: no notification when value stays the same", () => {
        const s1 = c.signal(1);
        let runs = 0;
        const c1 = c.compute(c => {
            c.get(s1);
            return 42;
        });
        const c2 = c.compute(c => {
            runs++;
            return c.get(c1);
        });

        runs = 0;
        c.set(s1, 2);
        c.peek(c2);
        /** c1 returns 42 both times, so c2 should not re-run */
        expect(runs).toBe(0);
    });

    test("default behavior: notifies when value changes", () => {
        const s1 = c.signal(1);
        let runs = 0;
        const c1 = c.compute(c => {
            return c.get(s1) * 2;
        });
        const c2 = c.compute(c => {
            runs++;
            return c.get(c1);
        });

        runs = 0;
        c.set(s1, 2);
        c.peek(c2);
        expect(runs).toBe(1);
        expect(c.peek(c2)).toBe(4);
		});

 //    test("dynamic re-run sweepDeps doesn't retain old deps via VSTACK", async () => {
	// 	/**
	// 	 * sweepDeps pushes (dep, depver) onto VSTACK for every pre-existing
	// 	 * dep whose `_version > TRANSACTION` (i.e. tagged by a sibling
	// 	 * running in the same transaction). With a nested dynamic compute
	// 	 * and a shared signal we can force this path, then re-run the
	// 	 * outer so the shared signal is dropped from its dep set.
	// 	 */
	// 	const refs = capture(() => {
	// 		let outer, sGate, sShared, sOther;
	// 		const r = root((r) => {
	// 			sGate = signal(true);
	// 			sShared = signal("shared");
	// 			sOther = signal("other");

	// 			outer = r.compute((c) => {
	// 				if (c.get(sGate)) {
	// 					c.get(sShared);
	// 				} else {
	// 					c.get(sOther);
	// 				}
	// 			});
	// 			r.compute((c2) => c2.get(sShared)).get();

	// 			outer.get();
	// 			sGate.set(false); // outer re-runs dynamically; sShared dropped
	// 			outer.get();
	// 		});
	// 		r.dispose();
	// 		return [outer, sGate, sShared, sOther];
	// 	});
	// 	await collectAsync();
	// 	for (const r of refs) {
	// 		expect(r.deref()).toBeUndefined();
	// 	}
	// });

    test("equal(true) then equal(false) uses last call", () => {
        const s1 = c.signal(1);
        let runs = 0;
        const c1 = c.compute(c => {
            c.equal(true);
            c.equal(false);
            c.get(s1);
            return 42;
        });
        const c2 = c.compute(c => {
            runs++;
            return c.get(c1);
        });

        runs = 0;
        c.set(s1, 2);
        c.peek(c2);
        /** Last call was equal(false), so c2 should re-run */
        expect(runs).toBe(1);
    });

    test("equal(false) then equal(true) uses last call", () => {
        const s1 = c.signal(1);
        let runs = 0;
        const c1 = c.compute(c => {
            c.equal(false);
            c.equal(true);
            return c.get(s1);
        });
        const c2 = c.compute(c => {
            runs++;
            return c.get(c1);
        });

        runs = 0;
        c.set(s1, 2);
        c.peek(c2);
        /** Last call was equal(true), so c2 should not re-run */
        expect(runs).toBe(0);
    });

    test("equal() resets between compute runs", () => {
        const s1 = c.signal(1);
        let forceNotify = false;
        let runs = 0;
        const c1 = c.compute(c => {
            if (forceNotify) {
                c.equal(false);
            }
            c.get(s1);
            return 42;
        });
        const c2 = c.compute(c => {
            runs++;
            return c.get(c1);
        });

        runs = 0;
        /** First run: no equal(false), value stays 42 → no notification */
        c.set(s1, 2);
        c.peek(c2);
        expect(runs).toBe(0);

        /** Second run: equal(false) → force notification */
        forceNotify = true;
        runs = 0;
        c.set(s1, 3);
        c.peek(c2);
        expect(runs).toBe(1);

        /** Third run: no equal(false) again → no notification */
        forceNotify = false;
        runs = 0;
        c.set(s1, 4);
        c.peek(c2);
        expect(runs).toBe(0);
    });
});

describe("c.equal() on a task", () => {
    test("c.equal(true) on a task that settles from a step still notifies", async () => {
        const s = c.signal(0);
        const t = c.task((c) => {
            const v = c.get(s);
            c.suspend(tick(), () => {
                c.equal(true);
                return v;
            });
        }, 0);
        await flush();
        const seen: any[] = [];
        c.effect((c) => {
            seen.push([c.loading(t), c.peek(t)]);
        });
        c.set(s, 1);
        await flush();
        expect(seen).toEqual([[false, 0], [true, 0], [false, 1]]);
    });

    test("c.equal(true) on a task returning a sync value suppresses its readers", () => {
        const s = c.signal(0);
        const t = c.task((c) => {
            const v = c.get(s);
            c.equal(true);
            return v;
        }, 0);
        let runs = 0;
        c.effect((c) => {
            c.get(t);
            runs++;
        });
        c.set(s, 5);
        expect(runs).toBe(1);
        expect(c.peek(t)).toBe(5);
    });

    test("c.equal(true) with a step callback over a settled task suppresses readers", () => {
        const s = c.signal(1);
        const src = c.task((c) => c.get(s));
        const t = c.task((c) => {
            c.equal(true);
            return c.suspend(src, () => "same");
        });
        let runs = 0;
        c.effect((c) => {
            runs++;
            c.get(t);
        });
        c.set(s, 2);
        expect(runs).toBe(1);
    });

    test("c.equal(false) on a sync task result notifies readers of an identical value", () => {
        const s = c.signal(1);
        const obj = {};
        const t = c.task((c) => {
            c.get(s);
            c.equal(false);
            return obj;
        });
        let runs = 0;
        c.effect((c) => {
            runs++;
            c.get(t);
        });
        c.set(s, 2);
        expect(runs).toBe(2);
    });

    test("c.equal(true) on a loading task's sync re-run still tells its c.loading() reader it ended", () => {
        const s = c.signal(0);
        const t = c.task((c) => {
            if (c.get(s) === 0) {
                return c.suspend(new Promise(() => {}));
            }
            c.equal(true);
            return void 0;
        });
        const seen: any[] = [];
        c.effect((c) => {
            seen.push(c.loading(t));
        });
        c.set(s, 1);
        expect(seen).toEqual([true, false]);
    });

    test("c.equal(true) in a step callback delivered after the task loaded still notifies its readers", async () => {
        const d = deferred();
        const a = c.task((c) => c.suspend(d.promise));
        const t = c.task((c) =>
            c.suspend(a, (v) => {
                c.equal(true);
                return v;
            }),
            "seed"
        );
        const seen: any[] = [];
        c.effect((c) => {
            seen.push([c.loading(t), c.get(t)]);
        });
        d.resolve("seed");
        await flush();
        expect(seen).toEqual([[true, "seed"], [false, "seed"]]);
    });
});
