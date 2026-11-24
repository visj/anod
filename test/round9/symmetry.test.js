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
import { c, signal, resource, batch, PANIC } from "#anod";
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
		`import { root, signal, resource, c } from ${JSON.stringify(src)};\n` +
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

describe("c.set(): the same verb on a signal and on a resource", () => {
	/** CONFIRMED BUG: clockSet's resource branch runs transact(writeResource, …), so the updater runs inside the transaction and its throw is collected as a PANIC; ResourceProto.set's save branch resolves the updater before transact on purpose (docs/failing-tests.md 2.4), and no test pins the PANIC. Cold path: resolve with resolveStart before transact. Promise: "An updater that throws at idle, before anything is written, throws its own value." (README §What the caller gets). Actual: a Defect {type: PANIC, error: "upd"}; c.set(signal, …), r.set(updater, fn) and c.set(r, updater, fn) all throw "upd" itself. */
	test("c.set(resource, updater) at idle whose updater throws throws its own value, as for a signal", () => {
		const r = resource(0);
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

	/** UNCLEAR (verifier): same root cause as the batch test below: in a step, contextSet sets IDLE false, so clockSet queues the resource write (postSettle writeResource) and the updater runs in endTick's drain, where the throw belongs to no node, so rule 6 of docs/snapshot-plan.md sends it to the unhandled channel. Rule 3 moved a signal's updater to the call ("throws to the caller, raw") but said "Resources keep their current write path". Options: (a) run a resource's updater at the call too, against its last queued value, so the step catches the raw value; (b) keep it at the drain and document that it is an unhandled rejection (or route it to the writer's owners). Recommend (a). Cold path. Hunter's note: (BUG) in a step after an await, c.set(resource, updater) whose updater throws can't be caught, and no handler is asked: it becomes an unhandled rejection. Promise: "An updater that throws at idle, before anything is written, throws its own value." (README §What the caller gets); for a signal the same call in the same place throws "upd" to the caller. Actual: the catch never runs, the root's recover handler is not asked, and process gets an unhandled rejection Defect "upd". */
	test("in a continuation, c.set(resource, updater) whose updater throws throws to the caller, as for a signal", () => {
		const out = runIsolated(`
			const r = resource(0);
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

	/** DOC (verifier: confirmed; same doc mismatch as round9/sync.test.js "an updater passed to c.set() inside a batch runs at drain time", seen from the resource side; same root cause as the continuation test above). README §Batching says a queued updater "runs at drain time"; types/internal.d.ts Writer says "An updater runs at once, on the value the writes queued before it leave". Since the snapshot change a signal's updater runs at the call and a resource's at the drain, so each doc is right for one Writable only. Actual: ["after", "updater"] for a resource, ["updater", "after"] for a signal. */
	test("c.set(resource, updater) in a batch runs the updater at the call, as a signal's does", () => {
		const r = resource(0);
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

describe("c.suspend(): the same verb in every async context", () => {
	/** DOC (verifier): deliberate: ResourceProto.suspend says resources "cannot await tasks or other resources" and wraps anything not a function in Promise.resolve; types' ResourceContext takes only a promise or a setup fn, so TS catches it (the sane-input rule: no runtime throw). README §Await should say a loader's and a save's c.suspend take a promise or a setup fn only. Same root as the onResolve test below. Hunter's note: (UNCLEAR) in a loader, `await c.suspend(task)` resolves to the Task node itself, not its value (a save does the same, and an array comes back unawaited). Why: README §Await says c.suspend() "accepts a promise, a task or resource, or an array", and a loader is the async counterpart of a task's fn; but types' ResourceContext only takes a promise, and the source comment says resources "cannot await tasks". Either it should wait, or refuse loudly. Actual: r.get() is the Task object. */
	test("a loader that awaits a task through c.suspend() gets the task's value", async () => {
		const t = c.task(async (c) => {
			await c.suspend(tick());
			return 9;
		});
		const r = resource(0, async (c) => await c.suspend(t));
		await flush();
		expect(r.get()).toBe(9);
	});

	/** DOC (verifier): ResourceProto.suspend and SaveProto.suspend take one argument by design (source: "Only supports raw promises and the callback pattern"), and types have no callback overload. The README sentence quoted is in the "callbacks or await, not both" paragraph, where "callback suspend" means the setup form; README should say onResolve/onReject are for tasks and spawns. Same root as the test above. Hunter's note: (UNCLEAR) in a loader (and in a save), c.suspend(promise, onResolve) ignores onResolve: the promise is returned, the loader returns it, and the resource settles with the raw value. Why: README §Callbacks: "c.suspend(task, onResolve, onReject) reads a task, a resource, a promise, or an array of them, through callbacks", and "The same holds for a resource's loader and for a save"; types' ResourceContext has no callback overload. Actual: 4, and onResolve never runs. */
	test("a loader's c.suspend(promise, onResolve) settles with what onResolve returns", async () => {
		const r = resource(0, (c) => c.suspend(Promise.resolve(4), (v) => v * 2));
		await flush();
		expect(r.get()).toBe(8);
	});
});
