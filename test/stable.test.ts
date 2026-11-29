import { describe, test, expect } from "#test-runner";
import { c, Mode } from "#anod";

describe("STABLE", () => {
	test("a compute keeps the deps of its first run, and a dep first read later is read but not tracked", () => {
		const a = c.signal(1);
		const b = c.signal(10);
		const first = c.signal(true);
		let runs = 0;
		const d = c.compute((cx) => {
			runs++;
			return cx.get(first) ? cx.get(a) : cx.get(b);
		}, void 0, Mode.Stable);
		c.effect((cx) => { cx.get(d); });
		c.set(first, false);
		expect(c.peek(d)).toBe(10);
		/** b was first read in a later run: not tracked. */
		c.set(b, 20);
		expect(runs).toBe(2);
		expect(c.peek(d)).toBe(10);
		/** a is no longer read, but is still tracked. */
		c.set(a, 2);
		expect(runs).toBe(3);
		expect(c.peek(d)).toBe(20);
	});

	test("an effect keeps the deps of its first run, and later runs read the current value of the others", () => {
		const flag = c.signal(false);
		const a = c.signal(1);
		const log: number[] = [];
		c.effect((cx) => { log.push(cx.get(flag) ? cx.get(a) : -1); }, Mode.Stable);
		c.set(flag, true);
		c.set(a, 2);
		c.set(flag, false);
		c.set(flag, true);
		expect(log).toEqual([-1, 1, -1, 2]);
	});

	test("a compute whose first run reads nothing runs again only on refresh()", () => {
		const s = c.signal(1);
		let on = false;
		let runs = 0;
		const d = c.compute((cx) => {
			runs++;
			return on ? cx.get(s) : 0;
		}, void 0, Mode.Stable);
		on = true;
		c.set(s, 2);
		expect(c.peek(d)).toBe(0);
		expect(runs).toBe(1);
		c.refresh(d);
		expect(c.peek(d)).toBe(2);
		c.set(s, 3);
		expect(c.peek(d)).toBe(2);
	});

	test("refresh() re-reads the deps it does not track too", () => {
		const a = c.signal(1);
		const b = c.signal(10);
		const d = c.compute((cx) => cx.get(a) + (cx.get(a) > 1 ? cx.get(b) : 0), void 0, Mode.Stable);
		const seen: number[] = [];
		c.effect((cx) => { seen.push(cx.get(d)); });
		c.set(a, 2);
		c.set(b, 20);
		c.refresh(d);
		expect(seen).toEqual([1, 12, 22]);
	});
});

describe("stable compute", () => {
	test("val() returns stale value for unread compute (version 0 collision)", () => {
		/**
		 * A compute node created but never pulled has _version = 0.
		 * A stable compute's _update doesn't bump VERSION, so VERSION
		 * stays at 0 (restored after all setups). When the stable node
		 * conditionally reads the unread compute for the first time:
		 *
		 *   if (sender._version === version) return sender._value;
		 *
		 * evaluates 0 === 0 → true, returning _value without checking
		 * FLAG_STALE. The compute never refreshes.
		 */
		const trigger = c.signal(1);
		const stableTrigger = c.signal("a");

		// The "victim" compute: created but never pulled during setup.
		// It reads trigger, so when trigger changes it becomes stale.
		const victim = c.compute((cx) => cx.get(trigger) * 10);
		// Don't pull victim! Its _version stays at 0.

		// Stable compute that conditionally reads victim
		let branch = false;
		const stable = c.compute((cx) => {
			cx.get(stableTrigger); // setup dep
			if (branch) {
				return cx.get(victim); // new dep in stable mode
			}
			return -1;
		}, void 0, Mode.Stable);

		// Run setup
		expect(c.peek(stable)).toBe(-1);

		// Now make victim stale
		c.set(trigger, 2);

		// Switch branch so stable reads victim on next run
		branch = true;
		c.set(stableTrigger, "b"); // marks stable as stale

		// stable re-runs in stable mode, reads victim for the first time.
		// victim._version is 0, VERSION is 0 → collision!
		// Should return 20 (trigger=2, 2*10), but might return undefined/0 (initial _value)
		expect(c.peek(stable)).toBe(20);
	});

	test("val() returns stale value: victim was pulled once then went stale (setup stamps persist)", () => {
		/**
		 * Variant: the victim WAS pulled during the outer stable node's
		 * setup (so its _version got stamped to the setup VERSION).
		 * After setup, VERSION restores to 0. Later, a DIFFERENT setup
		 * node happens to stamp with the same VERSION number? No — SEED
		 * only increases. But what about the case where the victim is
		 * read during stable mode by a different stable node?
		 *
		 * This variant just confirms the fix also handles the case where
		 * victim._version = 0 because it was never read.
		 */
		const s1 = c.signal(1);
		const s2 = c.signal(100);

		// victim: never pulled
		const victim = c.compute((cx) => cx.get(s1) + 1);

		// stable outer: reads s2 in setup, conditionally reads victim later
		let readVictim = false;
		const outer = c.compute((cx) => {
			const base = cx.get(s2);
			if (readVictim) {
				return base + cx.get(victim);
			}
			return base;
		}, void 0, Mode.Stable);

		expect(c.peek(outer)).toBe(100);

		// Make victim stale
		c.set(s1, 5);

		// Now enable reading victim
		readVictim = true;
		c.set(s2, 200);

		// Should be 200 + (5+1) = 206
		expect(c.peek(outer)).toBe(206);
	});
});
