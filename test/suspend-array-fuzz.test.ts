import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { Defect, Signal, Task } from "#anod";

/**
 * A seeded fuzzer of array waits, from break-it round 11.
 *
 * A spawn array-waits on a random array of tasks (duplicates allowed), a
 * signal, plain values and thenables, and may wait again on its tasks in
 * its step. Each task loads through a setup, or ends at once, or either by
 * its dep's parity. Random ops, at idle or in a batch: answer a task's
 * load, change its dep, write the task, write the signal, answer a
 * thenable, run the spawn again, dispose a task. Checked against what the
 * guide promises (docs/guide/async.md):
 *  - a step's array is a consistent snapshot: no task in it is loading,
 *    or disposed, and each slot holds its task's current value;
 *  - a run that read a settled task in its fn does not take a step after
 *    that task changed (it runs again: "runs again when what it reads
 *    changes");
 *  - a wait on a task that is disposed meanwhile fails with the
 *    disposal's PANIC, "Awaited task was disposed";
 *  - once every load and thenable has answered, no task is loading and
 *    the spawn's last run has finished.
 * "Each slot holds its task's current value" is a little stronger than
 * "consistent at some point in time", which the array paragraph backs: a
 * task that loads again meanwhile is waited for again.
 */

const tick = () => Promise.resolve();
const settle = async (n = 6) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

type Open = { resolve: (v: number) => void; done: boolean };
type Slot = ["t", number] | ["s"] | ["v", number] | ["p"];

const DISPOSED = "Cannot read a disposed node or yourself";

async function fuzz(seed: number, soft: boolean): Promise<string[]> {
	let x = seed >>> 0 || 1;
	const R = () => {
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		return x / 4294967296;
	};
	const I = (n: number) => Math.floor(R() * n);
	const problems: string[] = [];
	const NT = 2 + I(3);
	const sigs: Signal<number>[] = Array.from({ length: NT }, () => c.signal(0));
	/** The answer of each task's current load, if it is loading. */
	const pend: (((v: number) => void) | null)[] = Array(NT).fill(null);
	/** 0 loads, 1 ends at once, 2 loads on an even dep. */
	const kinds = Array.from({ length: NT }, () => I(3));
	const disposed: boolean[] = Array(NT).fill(false);
	const tasks: Task<number>[] = [];
	const wsig = c.signal(0);
	const extra = c.signal(100);
	const thenables: Open[] = [];
	let runs = 0;
	let lastDone = -1;
	const disposes = R() < 0.4;
	const shielded = R() < 0.3 || soft;
	const readMember = R() < 0.3 || soft;
	const second = R() < 0.4;
	if (soft) {
		kinds[0] = 2;
	}
	const shape: Slot[] = [];
	const len = 1 + I(4);
	for (let j = 0; j < len; j++) {
		const p = R();
		if (soft && j === 0) {
			shape.push(["t", 0]);
		} else if (p < 0.6) {
			shape.push(["t", I(NT)]);
		} else if (p < 0.75) {
			shape.push(["s"]);
		} else if (p < 0.85) {
			shape.push(["v", I(9)]);
		} else {
			shape.push(["p"]);
		}
	}
	const root = c.root((r) => {
		for (let i = 0; i < NT; i++) {
			tasks.push(r.task<number>((c) => {
				const v = c.get(sigs[i]);
				const k = kinds[i] === 2 ? v & 1 : kinds[i];
				if (k === 1) {
					pend[i] = null;
					return v * 10 + i;
				}
				return c.suspend((res: (v: number) => void) => {
					pend[i] = res;
				});
			}));
		}
		r.spawn((c) => {
			const run = ++runs;
			c.get(wsig);
			if (shielded) {
				c.shield();
			}
			const before = disposed.slice();
			const pre = readMember && !disposed[0] ? c.get(tasks[0]) : 0;
			const preLoading = tasks[0].is(Status.Loading);
			const arr = shape.map((e) => {
				if (e[0] === "t") {
					return tasks[e[1]];
				}
				if (e[0] === "s") {
					return extra;
				}
				if (e[0] === "v") {
					return e[1];
				}
				let open!: Open;
				const p = new Promise<number>((resolve) => {
					open = { resolve, done: false };
				});
				thenables.push(open);
				return p;
			});
			c.suspend(arr, (vals: unknown[]) => {
				for (let j = 0; j < shape.length; j++) {
					const e = shape[j];
					if (e[0] === "t") {
						const t = tasks[e[1]];
						if (disposed[e[1]]) {
							problems.push(`run ${run}: slot ${j} task ${e[1]} disposed, step ran`);
						} else if (t.is(Status.Loading)) {
							problems.push(`run ${run}: slot ${j} task ${e[1]} loading`);
						} else if (c.peek(t) !== vals[j]) {
							problems.push(`run ${run}: slot ${j} got ${vals[j]}, task holds ${c.peek(t)}`);
						}
					} else if (e[0] === "s" && vals[j] !== c.peek(extra)) {
						problems.push(`run ${run}: signal slot got ${vals[j]}, not ${c.peek(extra)}`);
					} else if (e[0] === "v" && vals[j] !== e[1]) {
						problems.push(`run ${run}: plain slot got ${vals[j]}`);
					}
				}
				if (readMember && !shielded && !before[0] && !disposed[0] && !preLoading && pre !== c.peek(tasks[0])) {
					problems.push(`run ${run}: fn read task0 ${pre}, step sees ${c.peek(tasks[0])}`);
				}
				if (second) {
					const again = shape.filter((e) => e[0] === "t").map((e) => tasks[e[1] as number]).reverse();
					c.suspend(again, () => {
						lastDone = run;
					}, () => {
						lastDone = run;
					});
				} else {
					lastDone = run;
				}
			}, (e: Defect<unknown>) => {
				lastDone = run;
				const m = (e.error as Error | null)?.message;
				if (m === DISPOSED) {
					for (const sh of shape) {
						if (sh[0] === "t" && disposed[sh[1]] && !before[sh[1]]) {
							problems.push(`run ${run}: failed with "${m}" for task ${sh[1]} disposed during the wait`);
						}
					}
				}
			});
		});
	});
	const ops = 25 + I(25);
	for (let k = 0; k < ops; k++) {
		const op = I(9);
		const i = I(NT);
		const one = () => {
			if (disposed[i] && (op === 3 || op === 4)) {
				return;
			}
			if (op === 3) {
				c.set(sigs[i], (v) => v + 1);
			} else if (op === 4) {
				c.set(tasks[i], 1000 + k);
			} else if (op === 5) {
				c.set(extra, k);
			} else if (op === 6) {
				const open = thenables.filter((p) => !p.done);
				if (open.length > 0) {
					const p = open[I(open.length)];
					p.done = true;
					p.resolve(k);
				}
			} else if (op === 7) {
				c.set(wsig, (v) => v + 1);
			} else if (disposes && op === 8 && R() < 0.3 && !disposed[i]) {
				disposed[i] = true;
				c.dispose(tasks[i]);
			} else {
				const f = pend[i];
				if (f !== null) {
					pend[i] = null;
					f(k);
				}
			}
		};
		try {
			if (R() < 0.25) {
				c.batch(() => {
					one();
					c.set(sigs[I(NT)], (v) => v + 1);
				});
			} else {
				one();
			}
		} catch (e) {
			problems.push(`op ${k} threw: ${(e?.error as Error | undefined)?.message ?? e}`);
		}
		if (R() < 0.5) {
			await settle();
		}
	}
	/** Answer everything until nothing is left. */
	for (let round = 0; round < 30; round++) {
		await settle();
		for (let i = 0; i < NT; i++) {
			if (!disposed[i]) {
				c.peek(tasks[i]);
			}
		}
		let any = false;
		for (let i = 0; i < NT; i++) {
			const f = pend[i];
			if (f !== null) {
				pend[i] = null;
				any = true;
				f(round);
			}
		}
		for (const p of thenables) {
			if (!p.done) {
				p.done = true;
				any = true;
				p.resolve(round);
			}
		}
		if (!any) {
			break;
		}
	}
	await settle(20);
	for (let i = 0; i < NT; i++) {
		if (!disposed[i] && tasks[i].is(Status.Loading)) {
			problems.push(`end: task ${i} loading`);
		}
	}
	if (lastDone !== runs) {
		problems.push(`end: spawn run ${runs} never finished (last done ${lastDone})`);
	}
	c.dispose(root);
	return problems;
}

async function sweep(from: number, to: number, soft: boolean): Promise<string[]> {
	const bad: string[] = [];
	for (let seed = from; seed <= to; seed++) {
		const p = await fuzz(seed, soft);
		if (p.length > 0) {
			bad.push(`seed ${seed}${soft ? " (soft)" : ""}: ${p.slice(0, 2).join(" | ")}`);
		}
	}
	return bad;
}

describe("array waits under random answers, writes, reloads and disposals", () => {
	test("each step gets a consistent snapshot, and every run finishes (seeds 1-3000)", async () => {
		const bad = await sweep(1, 3000, false);
		expect(bad).toEqual([]);
	});

	test("the same with a soft shield and a read of the first task, which re-runs to a value at once (seeds 1-300)", async () => {
		const bad = await sweep(1, 300, true);
		expect(bad).toEqual([]);
	});
});
