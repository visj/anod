import { describe, test, expect, DEV } from "#test-runner";
import { c, Status } from "#anod";
import type { Post } from "#anod";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function requests() {
	const open: { tag: unknown; ok(answer?: unknown): void; fail(err: unknown): void }[] = [];
	const sent: unknown[] = [];
	const request = <T, A = T>(c: Post, tag: T, onAnswer?: (answer: A) => unknown, onFail?: (e: any) => unknown) => {
		c.suspend<A>((resolve, reject) => {
			sent.push(tag);
			open.push({ tag, ok: (a) => resolve(a as A), fail: (e) => reject(e) });
		}, onAnswer as any, onFail as any);
	};
	const take = (tag: unknown) => {
		const i = open.findIndex((r) => r.tag === tag);
		return open.splice(i, 1)[0];
	};
	return { request, sent, take };
}

describe("probe: channels", () => {
	test("T1 waiter: an older post fails, a newer one settles without writing in its step", async () => {
		const { request, take } = requests();
		const ch = c.channel(1);
		c.post(ch, (c) => { c.set(ch, 2); request(c, "a"); });
		c.post(ch, (c) => { c.set(ch, 3); request(c, "b"); });
		const got: any[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				c.suspend(ch, (v) => { got.push(["ok", v]); }, (e) => { got.push(["err", (e.error as Error).message]); });
			});
		});
		take("a").fail(new Error("A"));
		await tick();
		expect(got).toEqual([]);
		expect(ch.is(Status.Loading)).toBe(true);
		take("b").ok();
		await tick();
		expect(got).toEqual([["err", "A"]]);
		c.dispose(r);
	});

	test("T2 a spawn that reads the channel and then waits on it", async () => {
		const { request, take } = requests();
		const ch = c.channel(1);
		const runs: any[] = [];
		const r = c.root((c) => {
			c.spawn((c) => {
				const v = c.get(ch);
				runs.push(["run", v]);
				c.suspend(ch, (w) => { runs.push(["step", v, w]); });
			});
		});
		c.post(ch, (c) => { c.set(ch, 2); request(c, "a", (x: number) => { c.set(ch, x); }); });
		await tick();
		take("a").ok(5);
		await tick();
		expect(runs).toEqual([["run", 1], ["step", 1, 1], ["run", 2], ["run", 5], ["step", 5, 5]]);
		c.dispose(r);
	});

	test("T4 c.touch(channel), with fn or without, is refused in the development build", () => {
		const ch = c.channel([1]);
		if (DEV) {
			// @ts-expect-error
			expect(() => c.touch(ch, (l: number[]) => { l.push(2); })).toThrow("Cannot touch a channel");
			// @ts-expect-error
			expect(() => c.touch(ch)).toThrow("Cannot touch a channel");
			expect(c.get(ch)).toEqual([1]);
		}
	});

	test("T6 a post made by a spawn that is then disposed still lands its step's write", async () => {
		const { request, take } = requests();
		const ch = c.channel(1);
		const r = c.root((c) => {
			c.spawn((c) => {
				c.post(ch, (c) => { c.set(ch, 2); request(c, "a", (x: number) => { c.set(ch, x); }); });
			});
		});
		c.dispose(r);
		await tick();
		take("a").ok(7);
		await tick();
		expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([7, false]);
	});

	test("T6b a post made by an effect that re-runs still lands, and its step can post again", async () => {
		const { request, take, sent } = requests();
		const ch = c.channel(1);
		const s = c.signal(0);
		const r = c.root((c) => {
			c.effect((c) => {
				if (c.get(s) === 1) {
					c.post(ch, (c) => {
						c.set(ch, 2);
						request(c, "a", (x: number) => {
							c.set(ch, x);
							c.post(ch, (c) => { c.set(ch, (v: number) => v + 1); request(c, "b"); });
						});
					});
				}
			});
		});
		c.set(s, 1);
		c.set(s, 2);
		await tick();
		take("a").ok(7);
		await tick();
		expect([c.peek(ch), sent]).toEqual([8, ["a", "b"]]);
		take("b").ok();
		await tick();
		expect([c.peek(ch), ch.is(Status.Loading)]).toEqual([8, false]);
		c.dispose(r);
	});

	test("T5 onReject that writes and returns: settles, write kept, older error ended", async () => {
		const { request, take } = requests();
		const ch = c.channel(1);
		c.post(ch, (c) => { c.set(ch, 2); request(c, "a"); });
		take("a").fail(new Error("A"));
		await tick();
		expect([c.peek(ch), ch.is(Status.Error)]).toEqual([1, true]);
		c.post(ch, (c) => { request(c, "b", undefined, () => { c.set(ch, 9); }); });
		await tick();
		take("b").fail(new Error("B"));
		await tick();
		expect([c.peek(ch), ch.is(Status.Error), ch.is(Status.Loading)]).toEqual([9, false, false]);
	});

	test("T8 a bound task over a channel sees every guess, not a request per load", async () => {
		const { request, take } = requests();
		const ch = c.channel(1);
		const runs: number[] = [];
		const t = c.task(ch, (v: number) => { runs.push(v); return v * 10; });
		const r = c.root((c) => { c.effect((c) => { c.get(t); }); });
		c.post(ch, (c) => { c.set(ch, 2); request(c, "a"); });
		await tick();
		take("a").ok();
		await tick();
		expect(runs).toEqual([1, 2]);
		expect(c.peek(t)).toBe(20);
		c.dispose(r);
	});

	test("T9 a plain updater that throws at idle with posts in flight: thrown once, value kept", async () => {
		const { request, take } = requests();
		const ch = c.channel(1);
		c.post(ch, (c) => { c.set(ch, 2); request(c, "a"); });
		expect(() => c.set(ch, () => { throw new Error("u"); })).toThrow();
		expect(c.peek(ch)).toBe(2);
		take("a").ok();
		await tick();
		expect([c.peek(ch), ch.is(Status.Loading), ch.is(Status.Error)]).toEqual([2, false, false]);
		const s = c.signal(0);
		expect(() => c.set(s, 1)).not.toThrow();
	});

	test("T10 a plain updater that throws at idle, no post: thrown once", () => {
		const ch = c.channel(1);
		expect(() => c.set(ch, () => { throw new Error("u"); })).toThrow();
		expect(c.peek(ch)).toBe(1);
		const s = c.signal(0);
		expect(() => c.set(s, 1)).not.toThrow();
	});
});
