/**
 * Break-it round 9, angle: symmetry and consistency.
 *
 * The README says tasks, resources and spawns are the async versions of
 * computes, signals and effects, and every context speaks through `c`.
 * These tests check that the same verb means the same thing on each
 * primitive and each context, and that types/ and docs/1.0-api.md match
 * what ships.
 *
 * Type findings that a runtime test can't show (checked with tsc against
 * types/index.d.ts):
 * - TS: `await c.suspend([someSignal])` is typed as giving the Signal
 *   itself (Settled<T> only unwraps AsyncSender and PromiseLike); at run
 *   time it gives the value, and subscribes. A lone `c.suspend(signal)`
 *   is a type error, but works at run time.
 * - TS: bound task, effect and spawn get `args` at run time
 *   (`c.task(dep, (v, c, prev, args) => …, seed, opts, args)`), but their
 *   overloads have no `args` parameter. Bound compute has one.
 * - TS: README §c.equal()'s example, `c.compute((c, prev) => {…}, null)`,
 *   doesn't compile under strict: U is inferred from the `null` seed.
 */
import { describe, test, expect } from "#test-runner";
import { c, signal, batch, PANIC } from "#anod";
import { spawnSync } from "node:child_process";

const tick = () => Promise.resolve();
const flush = async (n = 20) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

/** Runs body in its own process and parses the JSON it prints. */
function runIsolated(body) {
	const src = new URL("../../src/index.js", import.meta.url).href;
	const script =
		`import { root, signal, c } from ${JSON.stringify(src)};\n` +
		`const rejected = []; process.on("unhandledRejection", (r) => { rejected.push(r !== null && typeof r === "object" && "type" in r ? "Defect:" + String(r.error) : String(r)); });\n` +
		body;
	const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
	const out = spawnSync(process.execPath, args, { encoding: "utf8" });
	try {
		return JSON.parse(out.stdout.trim());
	} catch (e) {
		throw new Error("isolated run failed: " + out.stdout + out.stderr);
	}
}

describe("c.set(): the same verb on a signal and on a task", () => {
	/** DECIDED DIFFERENCE (2026-11-25, docs/1.0-api.md §10): each write to a task is a step that lands once the tick's other writes have, and its updater runs then, so that it can be replayed while posts hold writes. One that throws is thrown by the flush, as a PANIC. Was B2, on a resource. Kept failing until the README's symmetry promise is reworded, or you decide otherwise. */
	test("c.set(task, updater) at idle whose updater throws throws its own value, as for a signal", () => {
		const r = c.task(() => 0);
		let err;
		try {
			c.set(r, () => {
				throw "upd";
			});
		} catch (e) {
			err = e;
		}
		expect(err).toBe("upd");
		expect(r.get()).toBe(0);
	});

	/** DECIDED DIFFERENCE (2026-11-25): as above. In a step the write lands when the step ends, so the updater's throw is not the step's to catch. Was U4, on a resource. */
	test("in a continuation, c.set(task, updater) whose updater throws throws to the caller, as for a signal", () => {
		const out = runIsolated(`
			const r = c.task(() => 0);
			const log = [];
			root((rc) => {
				rc.recover((e) => log.push("root " + e.error));
				rc.spawn(async (c) => {
					await c.suspend(Promise.resolve());
					try {
						c.set(r, () => { throw "upd"; });
					} catch (e) {
						log.push("caught " + (e !== null && typeof e === "object" ? e.error : e));
					}
				});
			});
			setTimeout(() => console.log(JSON.stringify({ log, rejected })), 30);
		`);
		expect(out).toEqual({ log: ["caught upd"], rejected: [] });
	});

	/** DECIDED DIFFERENCE (2026-11-25): as above: a task's updater runs when its write lands, a signal's and a compute's at the call. */
	test("c.set(task, updater) in a batch runs the updater at the call, as a signal's does", () => {
		const r = c.task(() => 0);
		const log = [];
		batch(() => {
			c.set(r, (p) => {
				log.push("updater");
				return p + 1;
			});
			log.push("after");
		});
		expect(log).toEqual(["updater", "after"]);
		expect(r.get()).toBe(1);
	});

	/** DOC (verifier: confirmed, README line ~762 vs snapshot-plan rule 3 "The contextual-write guard is dropped for now"; duplicates round9/sync.test.js "a correction written back with c.set()…" and round9/scenarios.test.js's interceptor and autosave tests). README §Contextual writes still promises "c.set(signal, value) writes to a signal while preventing the current node from re-triggering itself" (and the same for c.set(resource, value, asyncFn)). Commit 7b7970e dropped the guard on purpose ("Contextual writes are dropped"); the README's interceptor example now re-runs its spawn on its own rollback. Actual: the effect runs twice. */
	test("a node is not run again by its own c.set()", () => {
		const s = signal(0);
		let runs = 0;
		c.effect((c) => {
			runs++;
			if (c.val(s) === 0) {
				c.set(s, 1);
			}
		});
		expect(runs).toBe(1);
	});

	/** DOC (verifier: confirmed, no SignalProto.set in src/internal.js; duplicates round9/sync.test.js "a signal can be written with signal.set()…" and round9/async.test.js "the quick example's query.set()…"). README §Signal, §Effect, §Batching and the quick example write `name.set("Leif")`, `counter.set(counter.get() + 1)`, `shape.set(fn)`. A signal has no set() since the snapshot change (test/types.ts: "A signal has no set() of its own"); every write goes through c.set(). Actual: undefined, so each README example throws a TypeError. */
	test("the README's signal.set() exists", () => {
		const name = signal("Vilhelm");
		expect(typeof name.set).toBe("function");
	});
});
