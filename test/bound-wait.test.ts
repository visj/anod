import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";

/**
 * A task or a spawn bound to a task waits for each of its loads, as
 * c.suspend(dep) does, and its fn runs on the value the load settles
 * with. Bound to anything else, a channel included, the fn runs on the
 * value as it is.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

function deferred() {
	let resolve!: (value?: any) => void, reject!: (error?: any) => void;
	const promise = new Promise<any>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("a task bound to a task", () => {
	test("waits for the task's first load: its fn never sees the value that isn't there yet", async () => {
		const d = deferred();
		const seen: any[] = [];
		const user = c.task(() => d.promise);
		const projects = c.task(user, (u) => {
			seen.push(u);
			return u.team + "-projects";
		});
		c.effect((c) => { c.get(projects); });
		expect(seen).toEqual([]);
		expect(projects.is(Status.Loading)).toBe(true);
		d.resolve({ team: "core" });
		await settle();
		expect(seen).toEqual([{ team: "core" }]);
		expect(c.peek(projects)).toBe("core-projects");
		expect(projects.is(Status.Loading)).toBe(false);
	});

	test("chains: each link waits for the one before, and a change re-runs only the links after it", async () => {
		const id = c.signal(1);
		const loads: any[] = [];
		const user = c.task(id, (i) => {
			loads.push("user" + i);
			return Promise.resolve({ team: "t" + i });
		});
		const projects = c.task(user, (u) => {
			loads.push("projects " + u.team);
			return Promise.resolve([u.team + "/a", u.team + "/b"]);
		});
		const count = c.task(projects, (list) => list.length);
		const shown: any[] = [];
		c.effect((c) => {
			shown.push(c.loading([user, projects, count]) ? "loading" : c.get(count) + " " + c.get(projects)[0]);
		});
		await settle();
		expect(shown[shown.length - 1]).toBe("2 t1/a");
		c.set(id, 2);
		await settle();
		expect(shown[shown.length - 1]).toBe("2 t2/a");
		expect(loads).toEqual(["user1", "projects t1", "user2", "projects t2"]);
	});

	test("runs at once, in the same run, when the task has settled already", () => {
		const user = c.task(() => 5);
		const doubled = c.task(user, (v) => v * 2);
		expect(doubled.is(Status.Loading)).toBe(false);
		expect(c.peek(doubled)).toBe(10);
	});

	test("waits for each reload, and its fn runs once, on the new value, with its prev", async () => {
		const id = c.signal(1);
		const runs: any[] = [];
		const user = c.task(id, (i) => Promise.resolve("u" + i));
		const label = c.task(user, (u, c, prev) => {
			runs.push([u, prev]);
			return "label " + u;
		});
		c.effect((c) => { c.get(label); });
		await settle();
		c.set(id, 2);
		expect(label.is(Status.Loading)).toBe(true);
		expect(c.peek(label)).toBe("label u1");
		await settle();
		expect(runs).toEqual([["u1", void 0], ["u2", "label u1"]]);
		expect(c.peek(label)).toBe("label u2");
	});

	test("fails with the task's Defect when the load fails", async () => {
		const d = deferred();
		const user = c.task(() => d.promise);
		let ran = false;
		const projects = c.task(user, () => {
			ran = true;
		});
		c.effect((c) => { c.error(projects); });
		d.reject(new Error("down"));
		await settle();
		expect(ran).toBe(false);
		expect(projects.is(Status.Error)).toBe(true);
		expect(c.error(projects)).toBe(c.error(user));
	});

	test("a task that failed and loads again is waited for, not failed on", async () => {
		const id = c.signal(1);
		const user = c.task(id, (i) => i === 1 ? Promise.reject(new Error("first")) : Promise.resolve("u" + i));
		const seen: any[] = [];
		const label = c.task(user, (u) => {
			seen.push(u);
			return u;
		});
		c.effect((c) => { c.error(label); });
		await settle();
		expect(label.is(Status.Error)).toBe(true);
		c.set(id, 2);
		expect(user.is(Status.Error)).toBe(true);
		expect(user.is(Status.Loading)).toBe(true);
		expect(label.is(Status.Loading)).toBe(true);
		await settle();
		expect(seen).toEqual(["u2"]);
		expect(label.is(Status.Error)).toBe(false);
		expect(c.peek(label)).toBe("u2");
	});

	test("a reload superseded before it lands runs the fn once, on the last value", async () => {
		const id = c.signal(1);
		const user = c.task(id, (i) => new Promise<any>((res) => setTimeout(() => res("u" + i), 5)));
		const seen: any[] = [];
		const label = c.task(user, (u) => {
			seen.push(u);
			return u;
		});
		c.effect((c) => { c.get(label); });
		c.set(id, 2);
		c.set(id, 3);
		await new Promise<any>((res) => setTimeout(res, 30));
		expect(seen).toEqual(["u3"]);
		expect(c.peek(label)).toBe("u3");
	});
});

describe("a spawn bound to a task", () => {
	test("waits for each load, and runs once per settle", async () => {
		const id = c.signal(1);
		const user = c.task(id, (i) => Promise.resolve("u" + i));
		const got: any[] = [];
		const r = c.root((r) => {
			r.spawn(user, (u) => {
				got.push(u);
			});
		});
		await settle();
		c.set(id, 2);
		await settle();
		expect(got).toEqual(["u1", "u2"]);
		c.dispose(r);
	});
});

describe("bound to anything else, the fn runs on the value as it is", () => {
	test("a task bound to a channel sees what posts wrote while they settle", async () => {
		const likes = c.channel(1);
		const d = deferred();
		const seen: any[] = [];
		const label = c.task(likes, (n) => {
			seen.push(n);
			return n + " likes";
		});
		c.effect((c) => { c.get(label); });
		c.post(likes, (c) => {
			c.set(likes, 2);
			c.suspend(d.promise, (server) => {
				c.set(likes, server);
			});
		});
		expect(likes.is(Status.Loading)).toBe(true);
		expect(c.peek(label)).toBe("2 likes");
		d.resolve(5);
		await settle();
		expect(seen).toEqual([1, 2, 5]);
		expect(c.peek(label)).toBe("5 likes");
	});

	test("a compute bound to a loading task gets its value as it is: only async nodes wait", async () => {
		const d = deferred();
		const user = c.task(() => d.promise, "none");
		const seen: any[] = [];
		const label = c.compute(user, (u) => {
			seen.push(u);
			return u;
		});
		c.effect((c) => { c.get(label); });
		expect(seen).toEqual(["none"]);
		d.resolve("ann");
		await settle();
		expect(seen).toEqual(["none", "ann"]);
	});

	test("a task bound to a signal runs on its value", () => {
		const s = c.signal(2);
		const t = c.task(s, (v) => v + 1);
		expect(c.peek(t)).toBe(3);
	});
});

describe("a setup and the thenable it returns race", () => {
	test("an async setup that calls resolve() settles with that value, not its promise's", async () => {
		const t = c.task((c) => {
			// @ts-expect-error: an async setup that takes resolve is an error in TypeScript; this pins the race
			c.suspend(async (resolve) => {
				await tick();
				resolve(5);
			});
		});
		c.effect((c) => { c.get(t); });
		await settle();
		expect(c.peek(t)).toBe(5);
	});

	test("an async fn that returns its answer settles with it", async () => {
		const t = c.task((c) => c.suspend(async () => {
			await tick();
			return 7;
		}, (v) => v + 1));
		c.effect((c) => { c.get(t); });
		await settle();
		expect(c.peek(t)).toBe(8);
	});

	test("an async setup that throws after an await fails the run", async () => {
		const t = c.task((c) => {
			c.suspend(async () => {
				await tick();
				throw new Error("boom");
			});
		});
		c.effect((c) => { c.error(t); });
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect((c.error(t)!.error as any).message).toBe("boom");
	});

	test("the first answer wins: a reject before the promise settles fails the run", async () => {
		const t = c.task((c) => {
			// @ts-expect-error: an async setup that takes resolve is an error in TypeScript; this pins the race
			c.suspend(async (resolve, reject) => {
				reject(new Error("first"));
				await tick();
				return 9;
			});
		});
		c.effect((c) => { c.error(t); });
		await settle();
		expect((c.error(t)!.error as any).message).toBe("first");
	});

	test("a stale async setup's resolve is dropped: the run that re-ran settles", async () => {
		const s = c.signal(1);
		const log: any[] = [];
		const t = c.task((c) => {
			const v = c.get(s);
			// @ts-expect-error: an async setup that takes resolve is an error in TypeScript; this pins the race
			c.suspend(async (resolve) => {
				await new Promise<any>((res) => setTimeout(res, 5));
				log.push("resolve " + v);
				resolve(v);
			});
		});
		c.effect((c) => { c.get(t); });
		c.set(s, 2);
		await new Promise<any>((res) => setTimeout(res, 30));
		expect(log).toEqual(["resolve 1", "resolve 2"]);
		expect(c.peek(t)).toBe(2);
	});
});
