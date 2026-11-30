/**
 * anod/array. Run in a process of its own (bun run test:array):
 * importing anod/array installs its methods on every context, and Bun
 * shares modules across test files.
 */
import { describe, describeDev, test, expect } from "#test-runner";
import { c, Status, Mode, Defect } from "#anod";
import type { Compute, Signal, TaskReader, SpawnReader } from "#anod";
import "#anod-array";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A signal holding `list`, and how often an effect that reads it ran, with what it saw. */
function watch<T>(list: T[]) {
	const s = c.signal(list);
	const seen: T[][] = [];
	c.effect(s, (val) => {
		seen.push(val.slice());
	});
	return { s, seen };
}

describe("outside any run", () => {
	test("each method changes the array in place, and its readers run before it returns", () => {
		const arr = [3, 1, 2];
		const { s, seen } = watch(arr);
		c.push(s, 4);
		c.push(s, 5, 6);
		c.pop(s);
		c.shift(s);
		c.unshift(s, 0);
		c.unshift(s, -2, -1);
		c.splice(s, 1, 1, 9, 9);
		c.sort(s, (a, b) => a - b);
		c.reverse(s);
		c.put(s, 0, 100);
		c.put(s, 8, 7);
		c.fill(s, 1, 6);
		expect(c.peek(s)).toBe(arr);
		expect(seen).toEqual([
			[3, 1, 2],
			[3, 1, 2, 4],
			[3, 1, 2, 4, 5, 6],
			[3, 1, 2, 4, 5],
			[1, 2, 4, 5],
			[0, 1, 2, 4, 5],
			[-2, -1, 0, 1, 2, 4, 5],
			[-2, 9, 9, 0, 1, 2, 4, 5],
			[-2, 0, 1, 2, 4, 5, 9, 9],
			[9, 9, 5, 4, 2, 1, 0, -2],
			[100, 9, 5, 4, 2, 1, 0, -2],
			[100, 9, 5, 4, 2, 1, 0, -2, 7],
			[100, 9, 5, 4, 2, 1, 1, 1, 1]
		]);
	});

	test("sort without compare, or with one that is not a fn, sorts as strings", () => {
		const { s } = watch([10, 9, 1]);
		c.sort(s);
		expect(c.peek(s)).toEqual([1, 10, 9]);
		c.set(s, [10, 9, 1]);
		// @ts-expect-error: compare must be a fn; this pins what other values do
		c.sort(s, 5);
		expect(c.peek(s)).toEqual([1, 10, 9]);
	});

	test("splice without deleteCount removes the rest", () => {
		const { s } = watch([1, 2, 3, 4]);
		c.splice(s, 1);
		expect(c.peek(s)).toEqual([1]);
	});

	test("splice gives what Array's splice gives, for every shape of its arguments", () => {
		const starts: unknown[] = [0, 1, 3, 5, 6, 99, -1, -3, -5, -99, 1.5, -1.5, NaN, Infinity, -Infinity, "2", void 0];
		const counts: unknown[] = [0, 1, 2, 5, 99, -1, 1.7, NaN, Infinity, "1", void 0];
		const extras: unknown[][] = [[], ["x"], ["x", "y"], ["x", "y", "z"]];
		let checked = 0;
		for (const start of starts) {
			const shapes: unknown[][] = [[start]];
			for (const count of counts) {
				for (const extra of extras) {
					shapes.push([start, count, ...extra]);
				}
			}
			for (const args of shapes) {
				const expected = [1, 2, 3, 4, 5];
				const removed = (expected.splice as (...a: unknown[]) => unknown[])(...args);
				const s = c.signal([1, 2, 3, 4, 5] as unknown[]);
				let runs = 0;
				c.effect(s, () => { runs++; });
				(c.splice as (...a: unknown[]) => void)(s, ...args);
				const label = JSON.stringify(args.map(String));
				expect([label, c.peek(s)]).toEqual([label, expected]);
				expect([label, runs]).toEqual([label, removed.length > 0 || args.length > 2 ? 2 : 1]);
				checked++;
			}
		}
		expect(checked).toBe(starts.length * (1 + counts.length * extras.length));
	});

	test("splice queued in a run takes each shape's own path, in order", () => {
		const { s, seen } = watch([1, 2, 3, 4, 5, 6, 7, 8] as (number | string)[]);
		const go = c.signal(0);
		c.effect(go, (v, c) => {
			if (v === 1) {
				c.splice(s, 6);
				c.splice(s, 1, 2);
				c.splice(s, 0, 1, "a");
				c.splice(s, 1, 0, "b");
				c.splice(s, -1, 1, "c", "d");
			}
		});
		c.set(go, 1);
		expect(seen).toEqual([[1, 2, 3, 4, 5, 6, 7, 8], ["a", "b", 4, 5, "c", "d"]]);
	});

	test("a change that changes nothing notifies no one", () => {
		const { s, seen } = watch([] as number[]);
		c.pop(s);
		c.shift(s);
		c.reverse(s);
		c.sort(s);
		c.fill(s, 1);
		c.push(s);
		c.unshift(s);
		// @ts-expect-error: splice takes a start; this pins what none does
		c.splice(s);
		c.splice(s, 0, 0);
		c.push(s, 1);
		c.put(s, 0, 1);
		c.reverse(s);
		c.sort(s);
		expect(seen).toEqual([[], [1]]);
	});

	test("put takes an index in the array or the one past its end, and ignores any other", () => {
		const { s, seen } = watch([1, 2]);
		c.put(s, -1, 9);
		c.put(s, 3, 9);
		c.put(s, 0.5, 9);
		// @ts-expect-error: the index is a number; this pins what a string does
		c.put(s, "0", 9);
		expect(seen).toEqual([[1, 2]]);
		c.put(s, 2, 3);
		c.put(s, 1, 5);
		expect(seen).toEqual([[1, 2], [1, 2, 3], [1, 5, 3]]);
	});

	test("a value that is not an array is left alone", () => {
		const s = c.signal({ length: 1 } as unknown as number[]);
		let runs = 0;
		c.effect(s, () => { runs++; });
		c.push(s, 1);
		c.pop(s);
		c.put(s, 0, 1);
		expect(runs).toBe(1);
		expect(c.peek(s)).toEqual({ length: 1 });
	});

	test("in a batch, the changes land together, in order", () => {
		const { s, seen } = watch([1]);
		c.batch(() => {
			c.push(s, 2);
			c.push(s, 3);
			c.shift(s);
			expect(c.peek(s)).toEqual([1]);
		});
		expect(seen).toEqual([[1], [2, 3]]);
	});

	test("a compare that throws loses its own change, and throws to the caller", () => {
		const { s, seen } = watch([2, 1]);
		const boom = new Error("boom");
		let err: unknown = null;
		try {
			c.sort(s, () => { throw boom; });
		} catch (e) {
			err = e;
		}
		expect((err as Defect).error).toBe(boom);
		expect(seen).toEqual([[2, 1]]);
		c.push(s, 3);
		expect(seen).toEqual([[2, 1], [2, 1, 3]]);
	});
});

describe("in a run", () => {
	test("the change lands with the tick's writes: no run in the tick sees it", () => {
		const arr = [1, 2];
		const s = c.signal(arr);
		const go = c.signal(0);
		const log: string[] = [];
		c.effect((c) => {
			if (c.get(go) === 1) {
				c.push(s, 3);
				log.push("writer after " + c.peek(s).join(","));
			}
		});
		c.effect(go, (v, c) => {
			if (v === 1) {
				log.push("sibling " + c.peek(s).join(","));
			}
		});
		c.effect(s, (val) => {
			log.push("reader " + val.join(","));
		});
		log.length = 0;
		c.set(go, 1);
		expect(log).toEqual(["writer after 1,2", "sibling 1,2", "reader 1,2,3"]);
		expect(c.peek(s)).toBe(arr);
	});

	test("a change lands on the value the writes queued before it left", () => {
		const first = [1];
		const next = [7];
		const s = c.signal(first);
		const go = c.signal(0);
		c.effect(go, (v, c) => {
			if (v === 1) {
				c.push(s, 2);
				c.set(s, next);
				c.push(s, 8);
				c.pop(s);
				c.push(s, 9);
			}
		});
		c.set(go, 1);
		expect(first).toEqual([1, 2]);
		expect(c.peek(s)).toBe(next);
		expect(next).toEqual([7, 9]);
	});

	test("its readers run once for all the changes a run made", () => {
		const { s, seen } = watch([] as number[]);
		const go = c.signal(0);
		c.effect(go, (v, c) => {
			if (v === 1) {
				c.push(s, 1);
				c.push(s, 2);
				c.unshift(s, 0);
			}
		});
		c.set(go, 1);
		expect(seen).toEqual([[], [0, 1, 2]]);
	});

	test("a compare that throws in a run loses its own change, and the flush throws it", () => {
		const { s, seen } = watch([2, 1]);
		const go = c.signal(0);
		c.effect(go, (v, c) => {
			if (v === 1) {
				c.sort(s, () => { throw boom; });
				c.push(s, 3);
			}
		});
		const boom = new Error("boom");
		let err: unknown = null;
		try {
			c.set(go, 1);
		} catch (e) {
			err = e;
		}
		expect((err as Defect).error).toBe(boom);
		expect(seen).toEqual([[2, 1], [2, 1, 3]]);
	});

	test("an effect that changes the array it reads runs again for it", () => {
		const s = c.signal([0]);
		let runs = 0;
		c.effect((c) => {
			runs++;
			const list = c.get(s);
			if (list.length < 3) {
				c.push(s, list.length);
			}
		});
		expect(runs).toBe(3);
		expect(c.peek(s)).toEqual([0, 1, 2]);
	});
});

describe("a compute", () => {
	test("its array changes in place, and its readers run", () => {
		const arr = [1];
		const d = c.compute(() => arr);
		const seen: number[][] = [];
		c.effect(d, (val) => { seen.push(val.slice()); });
		c.push(d, 2);
		c.put(d, 0, 0);
		expect(c.peek(d)).toBe(arr);
		expect(seen).toEqual([[1], [1, 2], [0, 2]]);
	});

	test("one out of date runs first: the change is made to what it derives now", () => {
		const s = c.signal(1);
		const d = c.compute((c) => {
			const n = c.get(s);
			const out: number[] = [];
			for (let i = 0; i < n; i++) {
				out.push(i);
			}
			return out;
		});
		c.peek(d);
		c.batch(() => {
			c.set(s, 3);
		});
		c.push(d, 9);
		expect(c.peek(d)).toEqual([0, 1, 2, 9]);
	});

	test("a change queued in a run lands with the run's writes", () => {
		const d = c.compute(() => [1]);
		const go = c.signal(0);
		const log: string[] = [];
		c.effect(go, (v, c) => {
			if (v === 1) {
				c.push(d, 2);
				log.push("writer " + (c.peek(d) as number[]).join(","));
			}
		});
		c.effect(d, (val) => { log.push("reader " + val.join(",")); });
		log.length = 0;
		c.set(go, 1);
		expect(log).toEqual(["writer 1", "reader 1,2"]);
	});

	test("a dep that changes runs it again, with the changed array as prev", () => {
		const s = c.signal(0);
		const prevs: (number[] | undefined)[] = [];
		const d = c.compute<number[]>((c, prev) => {
			prevs.push(prev && prev.slice());
			c.get(s);
			return prev || [0];
		});
		c.peek(d);
		c.push(d, 1);
		c.set(s, 1);
		c.peek(d);
		expect(prevs).toEqual([void 0, [0, 1]]);
	});

	test("a failed one changes the array it held before, and the change replaces the error", () => {
		const s = c.signal(0);
		const d = c.compute((c) => {
			if (c.get(s) === 1) {
				throw new Error("boom");
			}
			return [1];
		});
		c.peek(d);
		c.set(s, 1);
		c.peek(d);
		expect(d.is(Status.Error)).toBe(true);
		c.push(d, 2);
		expect(d.is(Status.Error)).toBe(false);
		expect(c.peek(d)).toEqual([1, 2]);
	});

	test("a disposed one is left alone", () => {
		const arr = [1];
		const d = c.compute(() => arr);
		c.peek(d);
		c.dispose(d);
		c.push(d, 2);
		expect(arr).toEqual([1]);
	});

	test("one disposed while its change waits is left alone", () => {
		const arr = [1];
		const d = c.compute(() => arr);
		c.peek(d);
		c.batch(() => {
			c.push(d, 2);
			c.dispose(d);
		});
		expect(arr).toEqual([1]);
	});

	test("a task is left alone", async () => {
		const arr = [1];
		const t = c.task(() => arr, [] as number[], Mode.Eager);
		await tick();
		c.push(t, 2);
		expect(arr).toEqual([1]);
		c.dispose(t);
	});
});

describe("contexts", () => {
	test("a task's and a spawn's context have the methods, and queue in a step", async () => {
		const s = c.signal([] as string[]);
		const seen: string[][] = [];
		c.effect(s, (val) => { seen.push(val.slice()); });
		let gate!: () => void;
		const wait = new Promise<void>((resolve) => { gate = resolve; });
		const r = c.root((c) => {
			c.spawn((c) => {
				c.push(s, "spawn");
				c.suspend(wait, () => {
					c.push(s, "step");
					c.push(s, "again");
				});
			});
			c.task((c) => {
				c.push(s, "task");
				return 0;
			}, 0, Mode.Eager);
		});
		gate();
		await tick();
		expect(seen).toEqual([[], ["spawn", "task"], ["spawn", "task", "step", "again"]]);
		c.dispose(r);
	});

	test("an ended task's or spawn's context throws", () => {
		const s = c.signal(0);
		const list = c.signal([] as number[]);
		let spawnCtx = null as SpawnReader | null;
		let taskCtx = null as TaskReader | null;
		const sp = c.spawn((c) => {
			if (c.get(s) === 0) {
				// oxlint-disable-next-line anod/no-context-escape -- kept to check an ended spawn's context throws
				spawnCtx = c;
			}
		});
		const t = c.task((c) => {
			if (c.get(s) === 0) {
				// oxlint-disable-next-line anod/no-context-escape -- kept to check an ended task's context throws
				taskCtx = c;
			}
			return 1;
		}, 0, Mode.Eager);
		c.set(s, 1);
		expect(() => spawnCtx!.push(list, 1)).toThrow(/run that has ended/);
		expect(() => taskCtx!.put(list, 0, 1)).toThrow(/run that has ended/);
		expect(c.peek(list)).toEqual([]);
		c.dispose(sp);
		c.dispose(t);
	});

	test("a disposed root's context throws", () => {
		let ctx!: Parameters<Parameters<typeof c.root>[0]>[0];
		// oxlint-disable-next-line anod/no-context-escape -- kept to check a disposed root's context throws
		const r = c.root((c) => { ctx = c; });
		const s = c.signal([1]);
		c.dispose(r);
		expect(() => ctx.push(s, 2)).toThrow();
		expect(c.peek(s)).toEqual([1]);
	});

	test("a post's context has none", () => {
		const ch = c.channel(0);
		let has: unknown = "unset";
		c.post(ch, (c) => {
			has = (c as unknown as { push?: unknown; }).push;
		});
		expect(has).toBe(void 0);
	});
});

describeDev("development build", () => {
	test("the global c throws inside a run", () => {
		const s = c.signal([] as number[]);
		const go = c.signal(0);
		let err: unknown = null;
		c.effect(go, (v) => {
			if (v === 1) {
				try {
					// oxlint-disable-next-line anod/no-global-context-in-run -- the development build must throw here
					c.push(s, 1);
				} catch (e) {
					err = e;
				}
			}
		});
		c.set(go, 1);
		expect(err).toBeInstanceOf(Error);
		expect(c.peek(s)).toEqual([]);
	});
});

export type { Compute, Signal };
