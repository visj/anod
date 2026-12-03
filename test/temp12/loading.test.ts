import { describe, test, expect, deferred } from "#test-runner";
import { c } from "#anod";
import type { Deferred } from "#test-runner";

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

function loader() {
	const s = c.signal(1);
	const loads: Deferred<number>[] = [];
	const t = c.task<number>((c) => {
		const v = c.get(s);
		const d = deferred<number>();
		loads.push(d);
		return c.suspend(d.promise, (x) => x + v * 0);
	}, 0);
	return { s, t, loads };
}

describe("probe: a pull from c.loading() starts the load", () => {
	test("effect reads s, then c.loading(t) where t reads s: one run per change", async () => {
		const { s, t, loads } = loader();
		const seen: [number, boolean][] = [];
		c.root((c) => {
			c.effect((c) => {
				seen.push([c.get(s), c.loading(t)]);
			});
		});
		loads[0].resolve(1);
		await settle();
		seen.length = 0;
		c.set(s, 2);
		await settle();
		expect(seen).toEqual([[2, true]]);
	});

	test("effect reads only c.loading(t), t reloads on s: one run for the start", async () => {
		const { s, t, loads } = loader();
		const seen: boolean[] = [];
		c.root((c) => {
			c.effect((c) => {
				seen.push(c.loading(t));
			});
		});
		loads[0].resolve(1);
		await settle();
		seen.length = 0;
		c.set(s, 2);
		await settle();
		expect(seen).toEqual([true]);
		loads[1].resolve(1);
		await settle();
		expect(seen).toEqual([true, false]);
	});

	test("compute reads s then c.loading(t); effect reads compute", async () => {
		const { s, t, loads } = loader();
		const runs: [number, boolean][] = [];
		let x: any;
		c.root((c) => {
			x = c.compute((c) => {
				const r: [number, boolean] = [c.get(s), c.loading(t)];
				runs.push(r);
				return r[0] + ":" + r[1];
			});
			c.effect((c) => {
				c.get(x);
			});
		});
		loads[0].resolve(1);
		await settle();
		runs.length = 0;
		c.set(s, 2);
		await settle();
		expect(runs).toEqual([[2, true]]);
	});

	test("an unattached compute reading c.loading(t), read at idle", async () => {
		const { s, t, loads } = loader();
		const x = c.compute((c) => c.loading(t));
		expect(c.get(x)).toBe(true);
		loads[0].resolve(1);
		await settle();
		expect(c.get(x)).toBe(false);
		c.set(s, 2);
		expect(c.get(x)).toBe(true);
		loads[1].resolve(5);
		await settle();
		expect(c.get(x)).toBe(false);
	});

	test("an unattached compute reading c.loading(t) and settling to equal value", async () => {
		const { s, t, loads } = loader();
		const x = c.compute((c) => c.loading(t));
		expect(c.get(x)).toBe(true);
		loads[0].resolve(1);
		await settle();
		expect(c.get(x)).toBe(false);
		c.set(s, 2);
		expect(c.get(x)).toBe(true);
		loads[1].resolve(1);
		await settle();
		expect(c.get(x)).toBe(false);
	});
});
