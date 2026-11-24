import { describe, test, expect } from "#test-runner";
import { signal, resource, root, batch, c, LOADING, ERROR, DEFER } from "#anod";

/**
 * Random interleavings of loads, saves, plain and contextual writes,
 * refreshes and batches, checked against a model of the rules for
 * resources: only the newest activation sets the value; an older save's
 * answer is the server's value if nothing later confirmed one, and moves
 * the value only when nothing newer is in flight; a failed load makes the
 * value its Defect and keeps the server's value. Each seed reproduces.
 */

const tick = () => Promise.resolve();
const settle = async () => {
	for (let i = 0; i < 10; i++) {
		await tick();
	}
};

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** A thenable that calls back at once, inside then(). */
function syncThenable(value) {
	return { then(res) { res(value); } };
}

/** An async iterable whose next() answers are handed out by the test. */
function manualStream() {
	const pending = [];
	const s = {
		closed: false,
		push(value) {
			pending.shift().resolve({ value, done: false });
		},
		end(value) {
			pending.shift().resolve({ value, done: true });
		},
		fail(err) {
			pending.shift().reject(err);
		},
		get waiting() {
			return pending.length;
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					const d = deferred();
					pending.push(d);
					return d.promise;
				},
				return() {
					s.closed = true;
					return Promise.resolve({ done: true });
				}
			};
		}
	};
	return s;
}

/** A small seeded random generator, so failures reproduce. */
function rng(seed) {
	let x = seed >>> 0 || 1;
	return () => {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		return (x >>> 0) / 4294967296;
	};
}

/**
* An async iterable whose values are pushed by the test. Values pushed
* before next() asks for them are buffered; once return() closed it,
* pushes are ignored.
*/
function liveStream() {
	const waiting = [];
	const buffer = [];
	const s = {
		closed: 0,
		push(value) {
			s.deliver({ value, done: false });
		},
		end(value) {
			s.deliver({ value, done: true });
		},
		fail(err) {
			s.deliver({ err });
		},
		deliver(item) {
			if (s.closed > 0) {
				return;
			}
			if (waiting.length > 0) {
				const d = waiting.shift();
				if ("err" in item) {
					d.reject(item.err);
				} else {
					d.resolve(item);
				}
			} else {
				buffer.push(item);
			}
		},
		[Symbol.asyncIterator]() {
			return {
				next() {
					if (buffer.length > 0) {
						const item = buffer.shift();
						return "err" in item ? Promise.reject(item.err) : Promise.resolve(item);
					}
					const d = deferred();
					waiting.push(d);
					return d.promise;
				},
				return() {
					s.closed++;
					return Promise.resolve({ value: void 0, done: true });
				}
			};
		}
	};
	return s;
}

/**
 * A model of the README's rules for loads (that may fail), successful saves
 * and plain writes: only the newest activation sets the value, an older
 * save's answer is the server's value if nothing later confirmed one,
 * and moves the value only when nothing newer is in flight; a load that
 * fails makes the value its Defect and keeps the server's value.
 */
const LOADS = ["sync", "throw", "promise", "callback", "callbackSync", "thenable", "stream"];
const SAVES = ["sync", "promise", "callback", "thenable"];

function runScenario(seed, opts) {
	const rand = rng(seed * 2654435761);
	/** The model. */
	const m = { value: 0, err: false, server: 0, stime: 0, time: 0, loading: false };
	const begin = (prev) => {
		m.err = false;
		m.value = prev;
		m.time++;
		return m.time;
	};
	const confirm = (v, t) => {
		m.loading = false;
		m.err = false;
		m.value = v;
		m.server = v;
		m.stime = t;
	};

	const plan = [];
	const r = resource(0, (c, prev) => plan.shift()(c, prev), DEFER);
	const pending = [];
	const problems = [];
	const writer = signal(null);
	let answer = 0;

	/** Invariant reader: never a Defect as a value without ERROR. */
	c.effect((c) => {
		const loading = c.pending(r);
		const err = c.rejected(r);
		let v;
		let threw = false;
		try {
			v = c.val(r);
		} catch (e) {
			threw = true;
		}
		if (loading !== r.is(LOADING)) problems.push("pending mismatch");
		if (threw !== (err !== null)) problems.push("threw " + threw + " but rejected " + (err !== null));
		if (!threw && v !== null && typeof v === "object") problems.push("object value");
	});

	/** A waiter that resumes with every value. */
	const log = [];
	c.spawn((c) => {
		c.suspend(r, (v) => { log.push(v); }, () => { log.push("E"); });
	});

	/** Contextual writes come from this effect. */
	c.effect((c) => {
		const w = c.val(writer);
		if (w !== null) {
			if (w.fn) c.set(r, w.value, w.fn);
			else c.set(r, w.value);
		}
	});

	/** Refreshes from inside a running effect: queued into its flush. */
	const trig = signal(0);
	c.effect((c) => {
		if (c.val(trig) > 0) {
			r.refresh();
		}
	});

	function load(kind) {
		const a = ++answer * 10;
		const op = { name: "load:" + kind, t: 0 };
		plan.push((c) => {
			switch (kind) {
				case "sync": return a;
				case "throw": throw new Error("load " + a);
				case "promise": {
					const d = deferred();
					pending.push({ op, kind: "load", a, go: (fail) => (fail ? d.reject(new Error("x")) : d.resolve(a)) });
					return d.promise;
				}
				case "callback": {
					let res, rej;
					c.suspend((y, n) => { res = y; rej = n; });
					pending.push({ op, kind: "load", a, go: (fail) => (fail ? rej(new Error("x")) : res(a)) });
					return;
				}
				case "callbackSync": c.suspend((res) => res(a)); return;
				case "thenable": return syncThenable(a);
				case "stream": {
					const s = manualStream();
					pending.push({ op, kind: "stream", a, go: (fail) => (fail ? s.fail(new Error("x")) : s.push(a)) });
					return s;
				}
			}
		});
		op.run = () => r.refresh();
		op.apply = () => {
			op.t = begin(m.err ? m.server : m.value);
			if (kind === "sync" || kind === "callbackSync" || kind === "thenable") {
				confirm(a, op.t);
			} else if (kind === "throw") {
				m.err = true;
				m.loading = false;
			} else {
				m.loading = true;
			}
		};
		return op;
	}

	function save(kind, only) {
		const a = ++answer * 10;
		const opt = a - 1;
		const op = { name: "save:" + kind + (only ? ":only" : ""), t: 0 };
		const fn = (c) => {
			switch (kind) {
				case "sync": return a;
				case "thenable": return syncThenable(a);
				case "promise": {
					const d = deferred();
					pending.push({ op, kind: "save", a, go: () => d.resolve(a) });
					return d.promise;
				}
				case "callback": {
					let res;
					c.suspend((y) => { res = y; });
					pending.push({ op, kind: "save", a, go: () => res(a) });
					return;
				}
			}
		};
		op.run = () => (only ? r.set(fn) : r.set(opt, fn));
		op.ctx = only ? null : { value: opt, fn };
		op.apply = () => {
			op.t = begin(only ? (m.err ? m.server : m.value) : opt);
			if (kind === "sync" || kind === "thenable") {
				confirm(a, op.t);
			} else {
				m.loading = true;
			}
		};
		return op;
	}

	function write() {
		const v = ++answer * 10 + 5;
		const op = { name: "write:" + v };
		op.run = () => r.set(v);
		op.ctx = { value: v };
		op.apply = () => {
			m.time++;
			confirm(v, m.time);
		};
		return op;
	}

	function answerModel(p, fail) {
		const t = p.op.t;
		if (p.kind === "save") {
			if (t === m.time) {
				confirm(p.a, t);
			} else if (t > m.stime) {
				m.server = p.a;
				m.stime = t;
				if (!m.loading) {
					m.value = p.a;
					m.err = false;
				}
			}
		} else if (t === m.time) {
			if (fail) {
				m.err = true;
				m.loading = false;
			} else {
				confirm(p.a, t);
			}
		}
	}

	const trace = [];
	const check = (where) => {
		const err = c.compute((c) => {
			try {
				c.val(r);
				return false;
			} catch (e) {
				return true;
			}
		}).get();
		const want = { value: m.err ? "ERR" : m.value, loading: m.loading };
		const got = { value: err ? "ERR" : r.get(), loading: r.is(LOADING) };
		if (want.loading !== got.loading || (!m.loading && want.value !== got.value)) {
			problems.push(where + ": want " + JSON.stringify(want) + " got " + JSON.stringify(got));
		}
	};

	return (async () => {
		const steps = 3 + Math.floor(rand() * 7);
		for (let i = 0; i < steps; i++) {
			const mode = opts.modes[Math.floor(rand() * opts.modes.length)];
			const count = mode === "batch" ? 1 + Math.floor(rand() * 3) : 1;
			const ops = [];
			for (let k = 0; k < count; k++) {
				const x = rand();
				if (x < 0.4) {
					ops.push(load(LOADS[Math.floor(rand() * LOADS.length)]));
				} else if (x < 0.75) {
					ops.push(save(SAVES[Math.floor(rand() * SAVES.length)], rand() < 0.3));
				} else {
					ops.push(write());
				}
			}
			if (mode === "effect" && ops[0].name.startsWith("load")) {
				trace.push("effect " + ops[0].name);
				c.set(trig, trig.get() + 1);
				ops[0].apply();
			} else if (mode === "ctx" && ops[0].ctx) {
				trace.push("ctx " + ops[0].name);
				c.set(writer, ops[0].ctx);
				ops[0].apply();
			} else if (mode === "batch") {
				trace.push("batch " + ops.map((o) => o.name).join(","));
				batch(() => { for (const o of ops) o.run(); });
				for (const o of ops) o.apply();
			} else {
				trace.push(ops[0].name);
				ops[0].run();
				ops[0].apply();
			}
			check(trace[trace.length - 1]);
			while (pending.length > 0 && rand() < 0.5) {
				await deliverOne();
			}
		}
		while (pending.length > 0) {
			await deliverOne();
		}
		await settle();
		return { r, m, log, problems, trace };

		async function deliverOne() {
			const i = Math.floor(rand() * pending.length);
			const p = pending.splice(i, 1)[0];
			const fail = p.kind !== "save" && opts.failures && rand() < 0.3;
			/** A callback delivered in a batch with a write after it: the
			 *  settle is queued first, so it runs first. */
			if (opts.mixed && p.op.name.includes("callback") && rand() < 0.4) {
				const w = write();
				trace.push("batch deliver " + p.op.name + "@" + p.op.t + (fail ? " fail" : "") + "," + w.name);
				batch(() => {
					p.go(fail);
					w.run();
				});
				answerModel(p, fail);
				w.apply();
				await settle();
				check(trace[trace.length - 1]);
				return;
			}
			trace.push("deliver " + p.op.name + "@" + p.op.t + (fail ? " fail" : ""));
			p.go(fail);
			await settle();
			answerModel(p, fail);
			check(trace[trace.length - 1]);
		}
	})();
}

describe("resource fuzz", () => {
	test("against the model: every loader kind, failing loads, saves, writes, batches and contextual writes (60 seeds)", async () => {
		for (let seed = 1; seed <= 60; seed++) {
			const { r, m, log, problems, trace } = await runScenario(seed, {
				modes: ["idle", "idle", "batch", "ctx", "effect"],
				failures: true,
				mixed: true
			});
			if (problems.length > 0) {
				throw new Error("seed " + seed + "\n" + problems.join("\n") + "\ntrace:\n" + trace.join("\n"));
			}
			expect([seed, r.is(LOADING)]).toEqual([seed, false]);
			expect([seed, log[log.length - 1]]).toEqual([seed, m.err ? "E" : m.value]);
		}
	});

	/**
	 * Whatever the order of loads (sync, promise, callback, stream), saves
	 * (async, failing, sync, throwing, save-only), plain and contextual
	 * writes and refreshes, once everything has answered: not loading, an
	 * effect shows the final state, a waiting spawn and a task have the
	 * final value, and nothing reached the root's handler.
	 */
	test("readers end consistent after random app-like sequences (40 seeds)", async () => {
		for (let seed = 1; seed <= 40; seed++) {
			try {
				await runApp(seed);
			} catch (err) {
				throw new Error("seed " + seed + ": " + err.message);
			}
		}
	});
});

function lcg(seed) {
	return () => {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff;
		return seed / 0x7fffffff;
	};
}

async function runApp(seed) {
	const R = lcg(seed);
	const pick = (n) => Math.floor(R() * n);
	const open = [];
	let counter = 100;
	const r = resource(0, (c) => {
		const k = pick(4);
		if (k === 0) {
			return ++counter;
		}
		if (k === 1) {
			const d = deferred();
			const v = ++counter;
			open.push(() => (R() < 0.2 ? d.reject("L") : d.resolve(v)));
			return c.suspend(d.promise);
		}
		if (k === 2) {
			const s = liveStream();
			let n = pick(3) + 1;
			const step = () => {
				if (n-- > 0) {
					s.push(R() < 0.3 ? counter : ++counter);
					open.push(step);
				} else {
					s.end();
				}
			};
			open.push(step);
			return s;
		}
		c.suspend((res) => {
			open.push(() => res(++counter));
		});
	});
	const trigger = signal(0);
	let write = null;
	const seen = [];
	const spawned = [];
	const errors = [];
	let task;
	root((c) => {
		c.recover((e) => {
			errors.push(e);
		});
		c.effect((c) => {
			if (c.val(trigger) > 0) {
				write(c);
			}
		});
		const dbl = c.compute((c) => (c.rejected(r) !== null ? "E" : c.val(r) * 2));
		c.effect((c) => {
			seen.push(c.rejected(r) !== null ? "E" : c.val(dbl) / 2);
		});
		c.spawn(async (c) => {
			c.recover(() => {
				spawned.push("E");
			});
			spawned.push(await c.suspend(r));
		});
		task = c.task(async (c) => (await c.suspend(r)) + 0.5);
		c.effect((c) => {
			c.rejected(task);
		});
	});
	for (let i = 0; i < 25; i++) {
		const k = pick(12);
		if (k === 0) {
			r.set(++counter);
		} else if (k === 1) {
			const d = deferred();
			open.push(() => (R() < 0.3 ? d.reject("S") : d.resolve(R() < 0.5 ? void 0 : ++counter)));
			r.set(++counter, () => d.promise);
		} else if (k === 2) {
			const d = deferred();
			open.push(() => d.resolve(++counter));
			r.set(() => d.promise);
		} else if (k === 3) {
			r.refresh();
		} else if (k === 4) {
			const v = ++counter;
			const again = R() < 0.5;
			batch(() => {
				r.set(v);
				if (again) {
					r.refresh();
				}
			});
		} else if (k === 5) {
			const fail = R() < 0.3;
			r.set(++counter, () => {
				if (fail) {
					throw "T";
				}
				return ++counter;
			});
		} else if (k === 6) {
			const v = R() < 0.3 ? r.get() : ++counter;
			write = (c) => c.set(r, v);
			c.set(trigger, trigger.get() + 1);
		} else if (k === 7) {
			const d = deferred();
			open.push(() => (R() < 0.3 ? d.reject("S") : d.resolve(++counter)));
			const v = ++counter;
			write = (c) => c.set(r, v, () => d.promise);
			c.set(trigger, trigger.get() + 1);
		} else if (open.length > 0) {
			open.splice(pick(open.length), 1)[0]();
			await settle();
		}
	}
	for (let j = 0; j < 200 && open.length > 0; j++) {
		open.shift()();
		await settle();
	}
	await settle();
	const loadFailed = r.is(ERROR) && r.get() instanceof Object && "type" in r.get();
	const value = loadFailed ? "E" : r.get();
	expect(r.is(LOADING)).toBe(false);
	expect(seen[seen.length - 1]).toBe(r.is(ERROR) ? "E" : value);
	expect(spawned[spawned.length - 1]).toBe(value);
	task.get();
	await settle();
	if (loadFailed) {
		expect(task.is(ERROR)).toBe(true);
	} else {
		expect(task.get()).toBe(value + 0.5);
	}
	expect(errors).toEqual([]);
}
