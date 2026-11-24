import { describe, test, expect } from "#test-runner";
import { c, signal, root, batch } from "#anod";

/**
 * Round 9, sync angle: README "Basic usage", "Sync reactivity", "The
 * reactive graph in depth" and "Limitations", claim by claim. The sync
 * engine held up under every combination tried (see the report); what
 * fails here is the README describing behaviour the shipped code no
 * longer has.
 */
describe("README sync promises vs the shipped API", () => {
	/** DOC (verifier: confirmed; README writes `x.set(v)` at lines 49, 215-226, 257-269, 301, 323-326, 377-383, and no Signal has set(); the clearest of three: round9/async.test.js "the quick example's query.set()…" and round9/symmetry.test.js "the README's signal.set() exists" point here). Hunter's note: README §Signal, §Compute, §Effect, §Batching and the quick example write with `signal.set(v)`, but a Signal has no `set` method since the snapshot refactor: `c.set(signal, v)` is the only write (types/internal.d.ts "c.set(): the one way to write"), so every README sync example throws a TypeError as written. */
	test("a signal can be written with signal.set(), as every README example does", () => {
		const name = signal("Vilhelm");
		expect(typeof name.set).toBe("function");
	});

	/** DOC (verifier: confirmed; docs/snapshot-plan.md rule 1 makes a root fn a run, and its "Docs that state the immediate model" list names this counter example, [0, 1]). Hunter's note: README §Effect says the loop "will print 10 times to console, once for each counter" because "Signals flush synchronously", and §Signal says "The .set() method is immediate". Inside a root's fn a write is queued until the fn returns, and reads see the snapshot, so counter.get() is 0 on every pass: the effect prints 0, then 1, and the counter ends at 1. */
	test("README counter loop in a root's fn: the effect sees every increment, and the counter ends at 10", () => {
		const seen = [];
		let counter;
		root((c) => {
			counter = signal(0);
			c.effect(counter, (val) => { seen.push(val); });
			for (let i = 0; i < 10; i++) {
				c.set(counter, counter.get() + 1);
			}
		});
		expect(counter.get()).toBe(10);
		expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	});

	/** DOC (verifier: confirmed; snapshot-plan rule 3 "The contextual-write guard is dropped for now", pinned by test/assign.test.js:75; same root as round9/scenarios.test.js's interceptor and autosave tests and round9/symmetry.test.js "a node is not run again by its own c.set()"). Hunter's note: README §Contextual writes: "c.set(signal, value) writes to a signal while preventing the current node from re-triggering itself", and the interceptor example relies on it ("c.set() writes back without re-triggering the spawn"). The guard was dropped in the snapshot refactor (test/assign.test.js pins "the writer is re-run by its own write"), so the writer runs again on its own correction. */
	test("a correction written back with c.set() does not re-run the effect that wrote it", () => {
		const name = signal("alice");
		let runs = 0;
		c.effect((c) => {
			runs++;
			if (c.val(name) === "") {
				c.set(name, "anonymous");
			}
		});
		c.set(name, "");
		expect(name.get()).toBe("anonymous");
		expect(runs).toBe(2);
	});

	/** DOC (verifier: confirmed; README line 383 vs snapshot-plan rule 3 "an updater runs at the call", decided; a resource's updater still runs at the drain, see round9/symmetry.test.js). Hunter's note: README §Batching: "Inside a batch or a flush, the write is queued and the updater runs at drain time". The updater runs at once, inside c.set(), on the value the writes queued before it leave (types/internal.d.ts: "An updater runs at once"); only the store is deferred. Observable as call order, and as an updater that reads another signal written earlier in the batch seeing its old value. */
	test("an updater passed to c.set() inside a batch runs at drain time, after the batch fn returns", () => {
		const log = [];
		const a = signal(1);
		const b = signal(0);
		batch(() => {
			c.set(a, 5);
			c.set(b, () => { log.push("updater"); return a.get() * 2; });
			log.push("batch fn end");
		});
		expect(log).toEqual(["batch fn end", "updater"]);
		expect(b.get()).toBe(10);
	});

	/** DOC (verifier: confirmed, not a bug): checkRun walks a PENDING chain iteratively (checked: a pure 15,000-deep chain reads fine in Bun), but a STALE compute must run its fn, and the fn's c.val() of a stale dep runs that dep (val -> _refresh -> _update -> fn), which is the user's own call stack. Making it iterative means pulling a STALE node's old deps before its fn runs, which can run a compute the new run no longer reads (a branch that changed), and is a sync hot-path change. Fix the Limitations sentence: reading is iterative only through computes that are pending, not through ones that each read the changed signal themselves. Hunter's note: README §Limitations: "Reading a deep chain is iterative and has no such limit". Only a pending walk (checkRun) is iterative. When the computes in the chain are stale themselves, as when each also reads a shared signal (layout offsets that read a shared scale), the read recurses through each fn's c.val() of the one before, about four frames per level: in Bun a 10,000-deep chain, which the write marks fine (Bun "handles about 20,000"), overflows on the read, and a compute in the middle stores the RangeError as its Defect. */
	test("reading a 10,000-deep chain of offsets after a shared scale changes gives the new total", () => {
		const scale = signal(0);
		let prev = scale;
		for (let i = 0; i < 10000; i++) {
			const p = prev;
			prev = c.compute((c) => c.val(p) + c.val(scale));
		}
		const tail = prev;
		c.set(scale, 1);
		expect(tail.get()).toBe(10001);
	});
});
