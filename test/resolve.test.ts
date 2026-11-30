import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Compute, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

describe("stale task activation", () => {
	test("old promise resolves task with stale value when re-run happens in same flush", async () => {
		/**
		 * A task re-runs within the same batch flush cycle. Both
		 * activations share the same TIME, so _time is identical.
		 * The old promise's captured time matches _time, causing
		 * resolvePromise to incorrectly accept the stale result.
		 */
		let firstResolve!: (value: unknown) => void;
		let settleCount = 0;
		let settledValues: unknown[] = [];
		const source = c.signal(1);

		const r = c.root((c) => {
			const task = c.task(source, (val, c) => {
				if (val === 1) {
					return c.suspend(new Promise((r) => { firstResolve = r; }), (v) => v);
				}
				return c.suspend(Promise.resolve("correct:" + val), (v) => v);
			});

			c.spawn((c) => {
				c.suspend(task, (result) => {
					settleCount++;
					settledValues.push(result);
				});
			});
		});

		await settle();
		expect(settleCount).toBe(0); // task still loading

		/** Re-run task within the same flush cycle by batching
		 *  with another signal that triggers a pull. */
		c.batch(() => {
			c.set(source, 2);
		});
		await settle();
		expect(settleCount).toBe(1);
		expect(settledValues).toEqual(["correct:2"]);

		/** Now resolve the OLD promise from activation 1.
		 *  This MUST be ignored — the task already settled with val=2. */
		firstResolve("STALE");
		await settle();

		/** settleCount should still be 1 — old resolve must not
		 *  trigger a second settlement. */
		expect(settleCount).toBe(1);
		expect(settledValues).toEqual(["correct:2"]);
		c.dispose(r);
	});

	test("_time++ abort in _receive does not break needsUpdate for PENDING nodes", async () => {
		/**
		 * A task with FLAG_FIBER (has abort controller) is still
		 * loading (mid-flight promise) when its dep changes.
		 * _receive sees FLAG_LOADING + FLAG_FIBER, bumps _time,
		 * clears fiber. Then a downstream effect pulls through
		 * needsUpdate. The _time bump must not break the change
		 * detection (dep._ctime > node._time).
		 */
		let taskResolve!: (value: unknown) => void;
		let taskRuns = 0;
		let effectRuns = 0;
		const source = c.signal(1);
		let doubled!: Compute<number>;
		let task!: Task<unknown>;
		const r = c.root((c) => {
			doubled = c.compute(source, (val) => val * 2);

			task = c.task(doubled, (val, c) => {
				const ctrl = c.controller(); // creates fiber -> FLAG_FIBER
				taskRuns++;
				/** Slow promise — task stays FLAG_LOADING. */
				return c.suspend(new Promise((r) => { taskResolve = r; }), (v) => v);
			});

			c.spawn((c) => {
				c.suspend(task, (result) => {
					effectRuns++;
				});
			});
		});

		/** Task is still loading (promise not resolved). */
		expect(taskRuns).toBe(1);
		expect(effectRuns).toBe(0);

		/**
		 * Change source while task is mid-flight. The task receives
		 * notification with FLAG_LOADING + FLAG_FIBER set.
		 * _receive bumps _time and clears fiber.
		 */
		taskRuns = 0;
		console.log("before set: doubled._time =", doubled._time, "task._time =", task._time);
		c.set(source, 2);
		console.log("after set: doubled._time =", doubled._time, "task._time =", task._time);

		/** Task must re-run with the new value. */
		await settle();
		console.log("after settle: doubled._time =", doubled._time, "task._time =", task._time);
		expect(taskRuns).toBe(1);

		/** Resolve the new promise so spawn can consume. */
		taskResolve(42);
		await settle();
		expect(effectRuns).toBe(1);
		c.dispose(r);
	});
});


describe("stale spawn activation", () => {
	test("old suspend resolve is ignored after spawn re-runs", async () => {
		let resolveOld!: (value: unknown) => void;
		let observed: string[] = [];
		const trigger = c.signal(0);

		const r = c.root((c) => {
			c.spawn((c) => {
				let val = c.get(trigger);
				if (val === 0) {
					c.suspend(new Promise((r) => { resolveOld = r; }), () => {
						observed.push("old:" + val);
					});
				} else {
					c.suspend(Promise.resolve(), () => {
						observed.push("new:" + val);
					});
				}
			});
		});

		await settle();
		expect(observed).toEqual([]);

		c.set(trigger, 1);
		await settle();
		expect(observed).toEqual(["new:1"]);

		resolveOld("stale");
		await settle();
		expect(observed).toEqual(["new:1"]);
		c.dispose(r);
	});

	test("stale effect promise does not trigger _settle after re-run", async () => {
		/**
		 * The async fn returns a Promise. resolvePromise receives it.
		 * If the spawn re-runs, the old activation's time doesn't match.
		 * resolvePromise should NOT call _settle on the stale activation.
		 * We verify by checking that the effect doesn't get stuck in a
		 * weird state (e.g. loading=true after it should have settled).
		 */
		const trigger = c.signal(0);
		let spawnRef = null;

		const r = c.root((c) => {
			spawnRef = c.spawn((c) => {
				c.get(trigger);
				c.suspend(tick(), () => {});
			});
		});

		await settle();
		expect(spawnRef!.is(Status.Loading)).toBe(false);

		c.set(trigger, 1);
		await settle();
		/** After re-run and settle, should not be loading. */
		expect(spawnRef!.is(Status.Loading)).toBe(false);
		c.dispose(r);
	});

	test("stale effect reject does not trigger _error after re-run", async () => {
		let rejectOld!: (reason?: unknown) => void;
		let errors: unknown[] = [];
		const trigger = c.signal(0);

		const r = c.root((c) => {
			c.spawn((c) => {
				c.recover((err) => {
					errors.push(err.error);
					return true;
				});
				let val = c.get(trigger);
				if (val === 0) {
					c.suspend(new Promise((_, rej) => { rejectOld = rej; }), () => {});
				} else {
					c.suspend(Promise.resolve(), () => {});
				}
			});
		});

		await settle();

		c.set(trigger, 1);
		await settle();
		expect(errors).toEqual([]);

		/** Reject old promise — should NOT trigger recover. */
		rejectOld(new Error("stale error"));
		await settle();
		expect(errors).toEqual([]);
		c.dispose(r);
	});

	test("a rejection after the root is disposed reaches no recover handler", async () => {
		const errors: unknown[] = [];
		const d = deferred();
		const r = c.root((r) => {
			r.recover((e) => {
				errors.push(e);
				return true;
			});
			r.spawn((c) => {
				c.recover((e) => {
					errors.push(e);
					return true;
				});
				c.suspend(d.promise, () => {});
			});
		});
		c.dispose(r);
		d.reject(new Error("late"));
		await settle();
		expect(errors.length).toBe(0);
	});
});
