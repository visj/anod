import { describe, test, expect, deferred } from "#test-runner";
import { c } from "#anod";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function shieldedTask() {
	const s = c.signal(1);
	const setups: ((v: number) => void)[] = [];
	const t = c.task((c) => {
		c.shield();
		const k = c.get(s);
		return c.suspend((resolve: (v: number) => void) => { setups.push(resolve); }, (v: number) => v * 100 + k);
	}, 0);
	return { s, t, setups };
}

describe("probe: soft shield held re-run", () => {
	test("S1 settled at idle: readers see the landed value, then the re-run's loading", async () => {
		const { s, t, setups } = shieldedTask();
		const seen: [number, boolean][] = [];
		const r = c.root((c) => { c.effect((c) => { seen.push([c.get(t), c.loading(t)]); }); });
		c.set(s, 2);
		expect(setups.length).toBe(1);
		setups[0](1);
		await tick();
		expect(seen).toEqual([[0, true], [101, false], [101, true]]);
		expect(setups.length).toBe(2);
		setups[1](2);
		await tick();
		expect(seen).toEqual([[0, true], [101, false], [101, true], [202, false]]);
		c.dispose(r);
	});

	test("S2 settled inside another effect's run: the same", async () => {
		const { s, t, setups } = shieldedTask();
		const seen: [number, boolean][] = [];
		const go = c.signal(0);
		const r = c.root((c) => {
			c.effect((c) => { seen.push([c.get(t), c.loading(t)]); });
			c.effect((c) => { if (c.get(go) === 1) { setups[0](1); } });
		});
		c.set(s, 2);
		c.set(go, 1);
		await tick();
		expect(seen).toEqual([[0, true], [101, false], [101, true]]);
		expect(setups.length).toBe(2);
		c.dispose(r);
	});

	test("S3 settled by a write in a batch with the dep change", async () => {
		const { s, t, setups } = shieldedTask();
		const seen: [number, boolean][] = [];
		const r = c.root((c) => { c.effect((c) => { seen.push([c.get(t), c.loading(t)]); }); });
		c.batch(() => {
			c.set(s, 2);
			setups[0](1);
		});
		await tick();
		expect(seen).toEqual([[0, true], [101, false], [101, true]]);
		expect(setups.length).toBe(2);
		c.dispose(r);
	});
});
