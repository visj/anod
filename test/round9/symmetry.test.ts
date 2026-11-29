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
 * - TS: `c.suspend([someSignal], onResolve)` types onResolve's value as
 *   the Signal itself (Settled<T> only unwraps AsyncSender and
 *   PromiseLike); at run time it gets the value, and subscribes. A lone `c.suspend(signal)`
 *   is a type error, but works at run time.
 * - TS: bound task, effect and spawn get `args` at run time
 *   (`c.task(dep, (v, c, prev, args) => …, seed, opts, args)`), but their
 *   overloads have no `args` parameter. Bound compute has one.
 * - TS: README §c.equal()'s example, `c.compute((c, prev) => {…}, null)`,
 *   doesn't compile under strict: U is inferred from the `null` seed.
 */
import { describe, test, expect } from "#test-runner";
import { c } from "#anod";
import { Defect } from "#anod-internal";
import { spawnSync } from "node:child_process";

const tick = () => Promise.resolve();
const flush = async (n = 20) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

/** Runs body in its own process and parses the JSON it prints. */
/** T is the shape of what the body prints. */
function runIsolated<T = unknown>(body: string): T {
	const src = new URL("../../src/index.js", import.meta.url).href;
	const script =
		`import { c } from ${JSON.stringify(src)};\n` +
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
	/** DECIDED DIFFERENCE (2026-11-25, docs/1.0-api.md §10; README §What the caller gets): each write to a task is a step that lands once the tick's other writes have, and its updater runs then, so that it can be replayed while posts hold writes. One that throws is thrown by the flush, as a PANIC. Was B2, on a resource. */
	test("c.set(task, updater) at idle whose updater throws throws a PANIC, and the task keeps its value", () => {
		const r = c.task(() => 0);
		let err;
		try {
			c.set(r, () => {
				throw "upd";
			});
		} catch (e) {
			err = e;
		}
		expect(err.type).toBe(Defect.Panic);
		expect(err.error).toBe("upd");
		expect(c.peek(r)).toBe(0);
	});

	/** DECIDED DIFFERENCE (2026-11-25): as above. In a step the write lands when the step ends, so the updater's throw is not the step's to catch. Was U4, on a resource. Where it goes is not decided: it is unhandled today, though the spawn's root has a handler (see the round 9 summary).
	 *  PORTED to callbacks (2026-11-28). */
	test("in a step, c.set(task, updater) whose updater throws is not the step's to catch", () => {
		const out = runIsolated(`
			const r = c.task(() => 0);
			const log = [];
			c.root((rc) => {
				rc.recover((e) => log.push("root " + e.error));
				rc.spawn((c) => {
					c.suspend(Promise.resolve(), () => {
						try {
							c.set(r, () => { throw "upd"; });
						} catch (e) {
							log.push("caught " + (e !== null && typeof e === "object" ? e.error : e));
						}
					});
				});
			});
			setTimeout(() => console.log(JSON.stringify({ log, rejected, value: c.peek(r) })), 30);
		`);
		expect(out).toEqual({ log: [], rejected: ["Defect:upd"], value: 0 });
	});

	/** DECIDED DIFFERENCE (2026-11-25): as above: a task's updater runs when its write lands, a signal's and a compute's at the call. */
	test("c.set(task, updater) in a batch runs the updater when the write lands, after the batch fn", () => {
		const r = c.task(() => 0);
		const log: string[] = [];
		c.batch(() => {
			c.set(r, (p) => {
				log.push("updater");
				return p + 1;
			});
			log.push("after");
		});
		expect(log).toEqual(["after", "updater"]);
		expect(c.peek(r)).toBe(1);
	});
});
