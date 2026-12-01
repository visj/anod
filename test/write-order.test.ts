import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/*
 * One write queue: every write of a tick lands in the order it was made,
 * whatever it writes. A signal's, a compute's, a task's and a channel's
 * writes, a touch, and a post's place in its channel's log share it.
 * What a write sets off that runs user code (a waiter's step, a post's
 * request, a superseded load's cleanups) runs once every write of the
 * tick has landed.
 */

describe("a task's writes, in order with the tick's other writes", () => {
	test("a touch after a write to the task: fn gets the value the write left", async () => {
		const old = { n: 0 };
		const t = c.task(async () => old);
		await settle();
		const fresh = { n: 1 };
		let got: { n: number } | null = null;
		c.batch(() => {
			c.set(t, fresh);
			c.touch(t, (v) => {
				got = v;
				v.n += 10;
			});
		});
		expect(got).toBe(fresh);
		expect(c.peek(t)).toEqual({ n: 11 });
		expect(old).toEqual({ n: 0 });
	});

	test("from a run, a touch after an updater on the task: fn sees the updater's result", async () => {
		const t = c.task(async () => ({ n: 0 }));
		await settle();
		const go = c.signal(0);
		let got = -1;
		const r = c.root((r) => {
			r.effect(go, (v, c) => {
				if (v > 0) {
					c.set(t, (p) => ({ n: p.n + 1 }));
					c.touch(t, (p) => {
						got = p.n;
					});
				}
			});
		});
		c.set(go, 1);
		expect(got).toBe(1);
		c.dispose(r);
	});

	test("an updater of a signal written after the task sees the task's write", async () => {
		const t = c.task(async () => 1);
		await settle();
		const s = c.signal(0);
		let seen = -1;
		c.batch(() => {
			c.set(t, 5);
			c.set(s, () => {
				seen = c.peek(t) as number;
				return 1;
			});
		});
		expect(seen).toBe(5);
	});
});

describe("a post's place, in order with the tick's plain writes", () => {
	test("in one batch, c.set(ch, v) then a post that writes: the post's write shows, and stays when it settles", () => {
		const ch = c.channel(1);
		let answer!: () => void;
		c.batch(() => {
			c.set(ch, 5);
			c.post(ch, (p) => {
				p.set(ch, 9);
				p.suspend((res) => {
					answer = res;
				});
			});
		});
		expect(c.peek(ch)).toBe(9);
		answer();
		expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([9, false]);
	});

	test("in one batch, a plain updater then a post's updater apply in that order", () => {
		const ch = c.channel(1);
		c.batch(() => {
			c.set(ch, (v) => v + 100);
			c.post(ch, (p) => {
				p.set(ch, (v) => v * 2);
			});
		});
		expect(c.peek(ch)).toBe(202);
	});

	test("in a root's fn, r.set(ch, v) then r.post(ch, ...) with no request: the post's write is the value", () => {
		const ch = c.channel(1);
		const r = c.root((r) => {
			r.set(ch, 5);
			r.post(ch, (p) => {
				p.set(ch, 9);
			});
		});
		expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([9, false]);
		c.dispose(r);
	});

	test("a post made after a plain write, then another plain write: the channel shows the last", () => {
		const ch = c.channel(1);
		let answer!: () => void;
		c.batch(() => {
			c.set(ch, 5);
			c.post(ch, (p) => {
				p.set(ch, 9);
				p.suspend((res) => {
					answer = res;
				});
			});
			c.set(ch, 7);
		});
		expect(c.peek(ch)).toBe(7);
		answer();
		expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([7, false]);
	});
});

describe("what a write sets off runs once the tick's writes have landed", () => {
	test("a waiter resumed by a task write reads the whole batch", async () => {
		const t = c.task(() => new Promise<number>(() => {}), 0);
		const s = c.signal(0);
		const seen: string[] = [];
		const r = c.root((r) => {
			r.spawn((c) => {
				c.suspend(t, (v) => {
					seen.push(v + "/" + c.peek(s));
				});
			});
		});
		c.batch(() => {
			c.set(t, 1);
			c.set(s, 2);
		});
		expect(seen).toEqual(["1/2"]);
		c.dispose(r);
	});
});
