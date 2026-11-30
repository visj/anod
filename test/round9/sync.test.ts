import { describe, test, expect } from "#test-runner";
import { c } from "#anod";
import type { Signal } from "#anod";

/**
 * Round 9, sync angle: README "Basic usage", "Sync reactivity", "The
 * reactive graph in depth" and "Limitations", claim by claim. The sync
 * engine held up under every combination tried (see the report); the
 * README has since been rewritten for the snapshot model, and these
 * tests pin what it says now.
 */
describe("README sync promises vs the shipped API", () => {
	/** Was DOC: the README wrote `signal.set(v)`. A signal has no set() since the snapshot refactor, and the README writes with c.set(). */
	test("a signal has no set() of its own: c.set() writes it, as every README example does", () => {
		const name = c.signal("Vilhelm");
		// @ts-expect-error: a signal has no set()
		expect(name.set).toBe(void 0);
		c.set(name, "Leif");
		expect(c.peek(name)).toBe("Leif");
	});

	/** Was DOC: README §Effect's counter loop ran in a root's fn. It now runs outside any run, where each write is a tick of its own. */
	test("README counter loop: each write from outside a run is a tick, and the effect sees every one", () => {
		const seen: number[] = [];
		const counter = c.signal(0);
		c.effect(counter, (val) => { seen.push(val); });
		for (let i = 0; i < 10; i++) {
			c.set(counter, (n) => n + 1);
		}
		expect(c.peek(counter)).toBe(10);
		expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	});

	/** README §Writing: a root's fn is a run, so its writes land when it returns; reads see the snapshot, and an updater runs on the value the writes before it leave. */
	test("the same loop in a root's fn lands once: reads see the snapshot, updaters stack", () => {
		const seen: string[] = [];
		let read!: Signal<number>, stacked!: Signal<number>;
		c.root((c) => {
			read = c.signal(0);
			stacked = c.signal(0);
			c.effect(read, (val) => { seen.push("read " + val); });
			c.effect(stacked, (val) => { seen.push("stacked " + val); });
			for (let i = 0; i < 10; i++) {
				c.set(read, c.peek(read) + 1);
				c.set(stacked, (n) => n + 1);
			}
		});
		expect(c.peek(read)).toBe(1);
		expect(c.peek(stacked)).toBe(10);
		expect(seen).toEqual(["read 0", "stacked 0", "read 1", "stacked 10"]);
	});

	/** Was DOC: README §Contextual writes promised a write guard, dropped in the snapshot refactor (pinned by test/assign.test.js "the writer is re-run by its own write"); the section is gone. */
	test("a correction written back with c.set() re-runs the effect that wrote it, once", () => {
		const name = c.signal("alice");
		let runs = 0;
		c.effect((c) => {
			runs++;
			if (c.get(name) === "") {
				c.set(name, "anonymous");
			}
		});
		c.set(name, "");
		expect(c.peek(name)).toBe("anonymous");
		expect(runs).toBe(3);
	});

	/** Was DOC: README §Batching said an updater runs at drain time. It runs at the call (README §Writing), and reads see the batch's snapshot. */
	test("an updater passed to c.set() inside a batch runs as the batch lands, on the writes queued before it", () => {
		const log: string[] = [];
		const a = c.signal(1);
		const b = c.signal(0);
		c.batch(() => {
			c.set(a, 5);
			c.set(b, () => { log.push("updater"); return c.peek(a) * 2; });
			log.push("batch fn end");
		});
		/** Changed 2026-11-30: a queued updater runs as the tick commits. */
		expect(log).toEqual(["batch fn end", "updater"]);
		expect(c.peek(b)).toBe(10);
		expect(c.peek(a)).toBe(5);
	});

	/** Was DOC: README §Limitations said reading any deep chain is iterative. It is only through computes that are pending; the README now says so. 3,000 stays under the write's own limit under V8. */
	test("reading a 3,000-deep chain of pending computes after its head changes gives the new total", () => {
		const head = c.signal(0);
		let prev = head;
		for (let i = 0; i < 3000; i++) {
			const p = prev;
			prev = c.compute((c) => c.get(p) + 1);
		}
		const tail = prev;
		expect(c.peek(tail)).toBe(3000);
		c.set(head, 1);
		expect(c.peek(tail)).toBe(3001);
	});
});
