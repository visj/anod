import { describe, test, expect, deferred } from "#test-runner";
import { c } from "#anod";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** x is pending while s < 2, and settles on s once s >= 2. */
function pendingOn(s: any) {
	return c.compute((c) => {
		const v = c.get(s) as number;
		if (v < 2) {
			c.pending();
		}
		return v;
	});
}

describe("probe: waits on a compute that c.pending() left loading", () => {
	test("P1 single suspend: the step runs when it settles", async () => {
		const s = c.signal(1);
		const x = pendingOn(s);
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				log.push("run");
				c.suspend(x, (v) => { log.push("ok " + v); });
			});
		});
		await tick();
		expect(log).toEqual(["run"]);
		c.set(s, 2);
		await tick();
		expect(log).toEqual(["run", "ok 2"]);
		c.dispose(r);
	});

	test("P2 array [x]: the step runs when it settles", async () => {
		const s = c.signal(1);
		const x = pendingOn(s);
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				log.push("run");
				c.suspend([x], ([v]) => { log.push("ok " + v); });
			});
		});
		await tick();
		expect(log).toEqual(["run"]);
		c.set(s, 2);
		await tick();
		expect(log).toEqual(["run", "ok 2"]);
		c.dispose(r);
	});

	test("P3 array [x, p], p resolves first: the step runs when x settles", async () => {
		const s = c.signal(1);
		const x = pendingOn(s);
		const p = deferred<number>();
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				log.push("run");
				c.suspend([x, p.promise], ([v, w]) => { log.push("ok " + v + " " + w); });
			});
		});
		p.resolve(7);
		await tick();
		expect(log).toEqual(["run"]);
		c.set(s, 2);
		await tick();
		expect(log).toEqual(["run", "ok 2 7"]);
		c.dispose(r);
	});

	test("P4 array [x, t], a task beside it: the step runs when x settles", async () => {
		const s = c.signal(1);
		const x = pendingOn(s);
		const t = c.task(async () => 5);
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				log.push("run");
				c.suspend([x, t], ([v, w]) => { log.push("ok " + v + " " + w); });
			});
		});
		await tick();
		expect(log).toEqual(["run"]);
		c.set(s, 2);
		await tick();
		expect(log).toEqual(["run", "ok 2 5"]);
		c.dispose(r);
	});

	test("P5 array [x, p], p rejects while x is pending: a later change of x runs the node", async () => {
		const s = c.signal(1);
		const x = pendingOn(s);
		const p = deferred<number>();
		const log: string[] = [];
		let n = 0;
		const r = c.root((c) => {
			c.spawn((c) => {
				const k = n++;
				log.push("run " + k);
				if (k === 0) {
					c.suspend([x, p.promise], () => { log.push("ok"); }, () => { log.push("err"); });
				}
			});
		});
		p.reject(new Error("no"));
		await tick();
		expect(log).toEqual(["run 0", "err"]);
		c.set(s, 2);
		await tick();
		expect(log).toEqual(["run 0", "err", "run 1"]);
		c.dispose(r);
	});

	test("P6 a draft c.pending() left loading, as an array member: a write ends the wait", async () => {
		const s = c.signal(1);
		const d = c.draft((c) => {
			c.get(s);
			c.pending();
			return 0;
		});
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				log.push("run");
				c.suspend([d], ([v]) => { log.push("ok " + v); });
			});
		});
		await tick();
		expect(log).toEqual(["run"]);
		c.set(d, 9);
		await tick();
		expect(log).toEqual(["run", "ok 9"]);
		c.dispose(r);
	});

	test("P7 x settled when the wait starts, pending when p resolves: the step waits for x", async () => {
		const s = c.signal(5);
		const x = pendingOn(s);
		const p = deferred<number>();
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				log.push("run");
				c.suspend([x, p.promise], ([v, w]) => { log.push("ok " + v + " " + w); });
			});
		});
		c.set(s, 1);
		p.resolve(7);
		await tick();
		expect(log).toEqual(["run"]);
		c.set(s, 3);
		await tick();
		expect(log).toEqual(["run", "ok 3 7"]);
		c.dispose(r);
	});

	test("P8 [t, x], x pending settles while t loads: the step gets x's value when t settles", async () => {
		const s = c.signal(1);
		const x = pendingOn(s);
		const d = deferred<number>();
		const t = c.task(() => d.promise);
		const log: string[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				log.push("run");
				c.suspend([t, x], ([w, v]) => { log.push("ok " + w + " " + v); });
			});
		});
		await tick();
		c.set(s, 2);
		await tick();
		c.set(s, 4);
		await tick();
		expect(log).toEqual(["run"]);
		d.resolve(5);
		await tick();
		expect(log).toEqual(["run", "ok 5 4"]);
		c.set(s, 6);
		await tick();
		expect(log).toEqual(["run", "ok 5 4", "run", "ok 5 6"]);
		c.dispose(r);
	});
});
