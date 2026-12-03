import { describe, test, expect, deferred } from "#test-runner";
import { c } from "#anod";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("probe: round 11 leads", () => {
	test("L4 c.loading() from a listener, outside the run: no extra run on the next load", async () => {
		const s = c.signal(1);
		const loads: ReturnType<typeof deferred<number>>[] = [];
		const t = c.task((c) => { c.get(s); const d = deferred<number>(); loads.push(d); return c.suspend(d.promise, (v) => v); }, 0);
		let kept: any;
		let runs = 0;
		const r = c.root((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- pins that a kept context throws outside its run
			c.effect((c) => { runs++; c.get(t); kept = c; });
		});
		loads[0].resolve(1);
		await tick();
		const before = runs;
		let answer: unknown;
		let threw: unknown = null;
		try { answer = kept.loading(); } catch (e) { threw = e; }
		c.set(s, 2);
		await tick();
		// a load that keeps the old value meanwhile runs nothing that only reads the value
		expect([runs - before, threw === null ? "no throw: " + answer : "threw"]).toEqual([0, "threw"]);
		c.dispose(r);
	});

	test("L4b c.loading(t) from a listener, outside the run: no extra run on the next load", async () => {
		const s = c.signal(1);
		const loads: ReturnType<typeof deferred<number>>[] = [];
		const t = c.task((c) => { c.get(s); const d = deferred<number>(); loads.push(d); return c.suspend(d.promise, (v) => v); }, 0);
		const u = c.signal(0);
		let kept: any;
		let runs = 0;
		const r = c.root((c) => {
			// oxlint-disable-next-line anod/no-context-escape -- pins that a kept context throws outside its run
			c.effect((c) => { runs++; c.get(u); c.get(t); kept = c; });
		});
		loads[0].resolve(1);
		await tick();
		const before = runs;
		let threw: unknown = null;
		try { kept.loading(t); } catch (e) { threw = e; }
		c.set(s, 2);
		await tick();
		expect([runs - before, threw !== null]).toEqual([0, true]);
		c.dispose(r);
	});

	test("L1 a finalizer registered inside a finalizer runs, not held until the next teardown", async () => {
		const log: string[] = [];
		const s = c.signal(0);
		const r = c.root((c) => {
			c.effect((c) => {
				c.get(s);
				c.cleanup(() => {
					log.push("outer");
					c.cleanup(() => { log.push("inner"); });
				});
			});
		});
		c.set(s, 1);
		expect(log).toEqual(["outer", "inner"]);
		c.dispose(r);
		expect(log).toEqual(["outer", "inner", "outer", "inner"]);
	});

	test("L2 a disposed root's c.compute() throws ENDED", () => {
		let kept: any;
		// oxlint-disable-next-line anod/no-context-escape -- pins what a disposed root's kept context throws
		const r = c.root((c) => { kept = c; });
		c.dispose(r);
		let msg = "";
		// oxlint-disable-next-line anod/no-deferred-creation -- pins what a disposed root's kept context throws
		try { kept.compute(() => 1); } catch (e: any) { msg = e.message; }
		expect(msg).toMatch(/ended|Ended|ENDED/);
	});
});
