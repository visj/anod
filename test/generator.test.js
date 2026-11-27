import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";
import { Defect } from "#anod-internal";

/**
 * A task or a spawn whose fn is a generator is driven by anod: `yield x`
 * suspends on x, as c.suspend(x) would, and resumes with what x gives,
 * or throws what it fails with into the generator. The return value
 * settles the run. A re-run or a disposal returns the generator, so its
 * finally blocks run.
 */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("a generator task", () => {
	test("yields a promise, a task and an array, and settles with what it returns", async () => {
		const a = c.task(async () => 2);
		const b = c.task(async () => 3);
		const t = c.task(function* () {
			const x = yield Promise.resolve(1);
			const y = yield a;
			const [p, q] = yield [a, b];
			return x + y + p + q;
		});
		c.peek(t);
		expect(t.is(Status.Loading)).toBe(true);
		await settle();
		expect(c.peek(t)).toBe(8);
		c.dispose(t);
		c.dispose(a);
		c.dispose(b);
	});

	test("settled yields continue in one job, without a microtask, and settle the run as a sync one", () => {
		const done = c.task(() => 5);
		c.peek(done);
		const t = c.task(function* () {
			let sum = 0;
			sum += yield 1;
			sum += yield done;
			const [p, q] = yield [done, done];
			return sum + p + q;
		});
		expect(c.peek(t)).toBe(1 + 5 + 5 + 5);
		expect(t.is(Status.Loading)).toBe(false);
		c.dispose(t);
	});

	test("a long run of settled yields runs in constant stack", () => {
		const t = c.task(function* () {
			let n = 0;
			for (let i = 0; i < 100000; i++) {
				n += yield 1;
			}
			return n;
		});
		expect(c.peek(t)).toBe(100000);
		c.dispose(t);
	});

	test("a rejection is thrown in at the yield: a try/catch takes it as a Defect", async () => {
		const t = c.task(function* () {
			try {
				yield Promise.reject(new Error("boom"));
			} catch (err) {
				return err instanceof Defect ? "caught " + err.error.message : "raw";
			}
		});
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe("caught boom");
		c.dispose(t);
	});

	test("an uncaught rejection, or a throw, fails the run", async () => {
		const t = c.task(function* () {
			yield Promise.reject(new Error("boom"));
		});
		const u = c.task(function* () {
			yield 1;
			throw new Error("thrown");
		});
		c.peek(t);
		expect(u.is(Status.Error)).toBe(true);
		await settle();
		expect(t.is(Status.Error)).toBe(true);
		expect(c.peek(t).error.message).toBe("boom");
		expect(c.peek(u).error.message).toBe("thrown");
		c.dispose(t);
		c.dispose(u);
	});

	test("reads before and after a yield are tracked: a change re-runs it", async () => {
		const id = signal(1);
		const page = signal(0);
		const runs = [];
		const t = c.task(function* (c) {
			const n = c.get(id);
			const user = yield Promise.resolve("user" + n);
			runs.push(user);
			return user + ":" + c.get(page);
		});
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe("user1:0");
		c.set(page, 1);
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe("user1:1");
		c.set(id, 2);
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe("user2:1");
		expect(runs).toEqual(["user1", "user1", "user2"]);
		c.dispose(t);
	});

	test("a stale value is never sent into a newer run", async () => {
		const s = signal(0);
		const ds = [deferred(), deferred()];
		const seen = [];
		const t = c.task(function* (c) {
			const n = c.get(s);
			const v = yield ds[n].promise;
			seen.push(n + ":" + v);
			return v;
		});
		c.peek(t);
		c.set(s, 1);
		c.peek(t);
		ds[0].resolve("old");
		await settle();
		ds[1].resolve("new");
		await settle();
		expect(seen).toEqual(["1:new"]);
		expect(c.peek(t)).toBe("new");
		c.dispose(t);
	});

	test("a task waiting on a generator task resumes when it settles", async () => {
		const d = deferred();
		const gen = c.task(function* () {
			return (yield d.promise) * 2;
		});
		const waiter = c.task(async (c) => (await c.suspend(gen)) + 1);
		c.peek(waiter);
		d.resolve(5);
		await settle();
		expect(c.peek(waiter)).toBe(11);
		c.dispose(waiter);
		c.dispose(gen);
	});

	test("a bound generator task gets the dep's value", async () => {
		const s = signal(2);
		const t = c.task(s, function* (val) {
			const x = yield Promise.resolve(val);
			return x * 10;
		});
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(20);
		c.set(s, 3);
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(30);
		c.dispose(t);
	});

	test("a function that returns a generator is driven too, and a plain iterator is a value", () => {
		function* body() {
			return (yield 2) + 1;
		}
		const t = c.task(() => body());
		const it = new Map([[1, 1]]).values();
		const u = c.task(() => it);
		expect(c.peek(t)).toBe(3);
		expect(c.peek(u)).toBe(it);
		c.dispose(t);
		c.dispose(u);
	});
});

describe("a generator's finally", () => {
	test("a re-run and a disposal each return the generator once, after its cleanups", async () => {
		const s = signal(0);
		const log = [];
		const sp = c.spawn(function* (c) {
			const n = c.get(s);
			c.cleanup(() => log.push("cleanup " + n));
			try {
				yield new Promise(() => {});
			} finally {
				log.push("finally " + n);
			}
		});
		await settle();
		c.set(s, 1);
		expect(log).toEqual(["cleanup 0", "finally 0"]);
		await settle();
		c.dispose(sp);
		expect(log).toEqual(["cleanup 0", "finally 0", "cleanup 1", "finally 1"]);
	});

	test("a finished generator is not returned again", async () => {
		const log = [];
		const t = c.task(function* () {
			try {
				return yield Promise.resolve(1);
			} finally {
				log.push("finally");
			}
		});
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(1);
		c.dispose(t);
		expect(log).toEqual(["finally"]);
	});

	test("what finally throws is reported as a cleanup's error", async () => {
		const errors = [];
		const r = root((r) => {
			r.recover((err) => {
				errors.push(err);
				return true;
			});
			r.spawn(function* () {
				try {
					yield new Promise(() => {});
				} finally {
					throw new Error("finally threw");
				}
			});
		});
		await settle();
		let thrown = null;
		try {
			c.dispose(r);
		} catch (err) {
			thrown = err;
		}
		const all = errors.concat(thrown === null ? [] : [thrown]);
		expect(all.length).toBe(1);
		expect(all[0].error.message).toBe("finally threw");
	});

	test("a disposal from inside a step lands when the step ends, as a write does, and returns the generator", async () => {
		const log = [];
		let sp;
		const r = root((r) => {
			sp = r.spawn(function* () {
				try {
					yield Promise.resolve();
					c.dispose(sp);
					log.push("disposed");
					yield 2;
					log.push("settled yield");
					yield new Promise(() => {});
					log.push("after");
				} finally {
					log.push("finally");
				}
			});
		});
		await settle();
		expect(sp.is(Status.Disposed)).toBe(true);
		expect(log).toEqual(["disposed", "settled yield", "finally"]);
		c.dispose(r);
	});
});

describe("a generator spawn", () => {
	test("runs its steps, and a write in one lands", async () => {
		const out = signal(0);
		const sp = c.spawn(function* (c) {
			const a = yield Promise.resolve(1);
			const b = yield Promise.resolve(2);
			c.set(out, a + b);
		});
		await settle();
		expect(c.peek(out)).toBe(3);
		c.dispose(sp);
	});

	test("a step's error goes to c.recover()", async () => {
		const errors = [];
		const r = root((r) => {
			r.recover((err) => {
				errors.push(err.error.message);
				return true;
			});
			r.spawn(function* () {
				yield Promise.resolve();
				throw new Error("step threw");
			});
		});
		await settle();
		expect(errors).toEqual(["step threw"]);
		c.dispose(r);
	});

	test("c.shield(true) holds a re-run until the generator ends", async () => {
		const s = signal(0);
		const d = deferred();
		const log = [];
		const sp = c.spawn(function* (c) {
			const n = c.get(s);
			if (n === 0) {
				c.shield(true);
			}
			log.push("start " + n);
			yield n === 0 ? d.promise : 0;
			log.push("end " + n);
		});
		c.set(s, 1);
		expect(log).toEqual(["start 0"]);
		d.resolve();
		await settle();
		expect(log).toEqual(["start 0", "end 0", "start 1", "end 1"]);
		c.dispose(sp);
	});
});

describe("c.wait()", () => {
	test("yield* c.wait(x) gives what yield x would: of a promise, a task, an array and a value", async () => {
		const a = c.task(async () => 2);
		const t = c.task(function* (c) {
			const x = yield* c.wait(Promise.resolve(1));
			const y = yield* c.wait(a);
			const [p] = yield* c.wait([a]);
			const v = yield* c.wait(4);
			return x + y + p + v;
		});
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe(9);
		c.dispose(t);
		c.dispose(a);
	});

	test("two generators that wait in turn do not mix their values", async () => {
		const da = deferred();
		const db = deferred();
		const a = c.task(function* (c) {
			return yield* c.wait(da.promise);
		});
		const b = c.task(function* (c) {
			return yield* c.wait(db.promise);
		});
		c.peek(a);
		c.peek(b);
		db.resolve("b");
		await settle();
		da.resolve("a");
		await settle();
		expect(c.peek(a)).toBe("a");
		expect(c.peek(b)).toBe("b");
		c.dispose(a);
		c.dispose(b);
	});

	test("a rejection is thrown in at the yield*", async () => {
		const t = c.task(function* (c) {
			try {
				yield* c.wait(Promise.reject(new Error("no")));
			} catch (err) {
				return "caught " + err.error.message;
			}
		});
		c.peek(t);
		await settle();
		expect(c.peek(t)).toBe("caught no");
		c.dispose(t);
	});
});
