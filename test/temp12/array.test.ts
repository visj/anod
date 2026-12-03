import { describe, test, expect, deferred } from "#test-runner";
import { c } from "#anod";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("probe: array waits that end on a thenable's rejection", () => {
	test("A1 a compute member that changes during the wait: the node runs again after the rejection when it changes", async () => {
		const s = c.signal(1);
		const x = c.compute((c) => c.get(s) * 10);
		const p = deferred<number>();
		const runs: string[] = [];
		let n = 0;
		const r = c.root((c) => {
			c.spawn((c) => {
				const k = n++;
				runs.push("run " + k);
				if (k === 0) {
					c.suspend([x, p.promise], ([vx]) => { runs.push("ok " + vx); }, (e) => { runs.push("err"); });
				} else {
					runs.push("x=" + c.get(x));
				}
			});
		});
		c.set(s, 2);
		p.reject(new Error("no"));
		await tick();
		expect(runs).toEqual(["run 0", "err"]);
		c.set(s, 3);
		await tick();
		expect(runs).toEqual(["run 0", "err", "run 1", "x=30"]);
		c.dispose(r);
	});

	test("A1b the same, x unchanged during the wait (control)", async () => {
		const s = c.signal(1);
		const x = c.compute((c) => c.get(s) * 10);
		const p = deferred<number>();
		const runs: string[] = [];
		let n = 0;
		const r = c.root((c) => {
			c.spawn((c) => {
				const k = n++;
				runs.push("run " + k);
				if (k === 0) {
					c.suspend([x, p.promise], ([vx]) => { runs.push("ok " + vx); }, (e) => { runs.push("err"); });
				} else {
					runs.push("x=" + c.get(x));
				}
			});
		});
		p.reject(new Error("no"));
		await tick();
		expect(runs).toEqual(["run 0", "err"]);
		c.set(s, 3);
		await tick();
		expect(runs).toEqual(["run 0", "err", "run 1", "x=30"]);
		c.dispose(r);
	});

	test("A2 a compute member that changes during the wait, which then resolves: the step gets the new value", async () => {
		const s = c.signal(1);
		const x = c.compute((c) => c.get(s) * 10);
		const p = deferred<number>();
		const runs: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				runs.push("run");
				c.suspend([x, p.promise], ([vx]) => { runs.push("ok " + vx); });
			});
		});
		c.set(s, 2);
		p.resolve(1);
		await tick();
		expect(runs).toEqual(["run", "ok 20"]);
		c.set(s, 3);
		await tick();
		expect(runs).toEqual(["run", "ok 20", "run", "ok 30"]);
		c.dispose(r);
	});

	test("A3 a signal member written during the wait, ended by a rejection: runs again on the next write", async () => {
		const s = c.signal(1);
		const p = deferred<number>();
		const runs: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				runs.push("run");
				c.suspend([s, p.promise], () => { runs.push("ok"); }, () => { runs.push("err"); });
			});
		});
		c.set(s, 2);
		p.reject(new Error("no"));
		await tick();
		c.set(s, 3);
		await tick();
		expect(runs.slice(0, 3)).toEqual(["run", "err", "run"]);
		c.dispose(r);
	});

	test("A4 a compute member before a task that fails: changed during the wait, the node runs again on its next change", async () => {
		const s = c.signal(1);
		const x = c.compute((c) => c.get(s) * 10);
		const d = deferred<number>();
		const t = c.task(() => d.promise);
		const runs: string[] = [];
		let n = 0;
		const r = c.root((c) => {
			c.spawn((c) => {
				const k = n++;
				runs.push("run " + k);
				if (k === 0) {
					c.suspend([x, t], () => { runs.push("ok"); }, () => { runs.push("err"); });
				} else {
					runs.push("x=" + c.get(x));
				}
			});
		});
		c.set(s, 2);
		d.reject(new Error("no"));
		await tick();
		expect(runs).toEqual(["run 0", "err"]);
		c.set(s, 3);
		await tick();
		expect(runs).toEqual(["run 0", "err", "run 1", "x=30"]);
		c.dispose(r);
	});

	test("A4b control: x unchanged during the wait", async () => {
		const s = c.signal(1);
		const x = c.compute((c) => c.get(s) * 10);
		const d = deferred<number>();
		const t = c.task(() => d.promise);
		const runs: string[] = [];
		let n = 0;
		const r = c.root((c) => {
			c.spawn((c) => {
				const k = n++;
				runs.push("run " + k);
				if (k === 0) {
					c.suspend([x, t], () => { runs.push("ok"); }, () => { runs.push("err"); });
				} else {
					runs.push("x=" + c.get(x));
				}
			});
		});
		d.reject(new Error("no"));
		await tick();
		expect(runs).toEqual(["run 0", "err"]);
		c.set(s, 3);
		await tick();
		expect(runs).toEqual(["run 0", "err", "run 1", "x=30"]);
		c.dispose(r);
	});

	test("A5 a compute member before a task that is disposed: changed during the wait, the node runs again on its next change", async () => {
		const s = c.signal(1);
		const x = c.compute((c) => c.get(s) * 10);
		const d = deferred<number>();
		const t = c.task(() => d.promise);
		const runs: string[] = [];
		let n = 0;
		const r = c.root((c) => {
			c.spawn((c) => {
				const k = n++;
				runs.push("run " + k);
				if (k === 0) {
					c.suspend([x, t], () => { runs.push("ok"); }, (e) => { runs.push("err"); });
				} else {
					runs.push("x=" + c.get(x));
				}
			});
		});
		c.set(s, 2);
		c.dispose(t);
		await tick();
		expect(runs).toEqual(["run 0", "err"]);
		c.set(s, 3);
		await tick();
		expect(runs).toEqual(["run 0", "err", "run 1", "x=30"]);
		c.dispose(r);
	});

	test("A5b control: x unchanged during the wait", async () => {
		const s = c.signal(1);
		const x = c.compute((c) => c.get(s) * 10);
		const d = deferred<number>();
		const t = c.task(() => d.promise);
		const runs: string[] = [];
		let n = 0;
		const r = c.root((c) => {
			c.spawn((c) => {
				const k = n++;
				runs.push("run " + k);
				if (k === 0) {
					c.suspend([x, t], () => { runs.push("ok"); }, (e) => { runs.push("err"); });
				} else {
					runs.push("x=" + c.get(x));
				}
			});
		});
		c.dispose(t);
		await tick();
		expect(runs).toEqual(["run 0", "err"]);
		c.set(s, 3);
		await tick();
		expect(runs).toEqual(["run 0", "err", "run 1", "x=30"]);
		c.dispose(r);
	});
});
