import { describe, test, expect, deferred } from "#test-runner";
import { c } from "#anod";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("probe: a wait member that the run also reads with c.get()", () => {
	for (const order of ["get first", "get after"]) {
		test(`A6 ${order}: x changes during the wait, the node re-runs at once`, async () => {
			const s = c.signal(1);
			const x = c.compute((c) => c.get(s) * 10);
			const p = deferred<number>();
			const runs: string[] = [];
			let n = 0;
			const r = c.root((c) => {
				c.spawn((c) => {
					const k = n++;
					if (k === 0) {
						if (order === "get first") runs.push("x=" + c.get(x));
						c.suspend([x, p.promise], ([vx]) => { runs.push("ok " + vx); }, () => { runs.push("err"); });
						if (order === "get after") runs.push("x=" + c.get(x));
					} else {
						runs.push("x=" + c.get(x));
					}
				});
			});
			c.set(s, 2);
			await tick();
			expect(runs).toEqual(["x=10", "x=20"]);
			p.reject(new Error("no"));
			await tick();
			expect(runs).toEqual(["x=10", "x=20"]);
			c.set(s, 3);
			await tick();
			expect(runs).toEqual(["x=10", "x=20", "x=30"]);
			c.dispose(r);
		});

		test(`A7 ${order}: the wait ends on a rejection, then x changes: one re-run`, async () => {
			const s = c.signal(1);
			const x = c.compute((c) => c.get(s) * 10);
			const p = deferred<number>();
			const runs: string[] = [];
			let n = 0;
			const r = c.root((c) => {
				c.spawn((c) => {
					const k = n++;
					if (k === 0) {
						if (order === "get first") runs.push("x=" + c.get(x));
						c.suspend([x, p.promise], ([vx]) => { runs.push("ok " + vx); }, () => { runs.push("err"); });
						if (order === "get after") runs.push("x=" + c.get(x));
					} else {
						runs.push("x=" + c.get(x));
					}
				});
			});
			p.reject(new Error("no"));
			await tick();
			expect(runs).toEqual(["x=10", "err"]);
			c.set(s, 3);
			await tick();
			expect(runs).toEqual(["x=10", "err", "x=30"]);
			c.set(s, 4);
			await tick();
			expect(runs).toEqual(["x=10", "err", "x=30", "x=40"]);
			c.dispose(r);
		});
	}
});
