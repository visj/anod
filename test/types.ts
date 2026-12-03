/**
 * Type tests, checked by `tsc -p .`: each line fails to compile if a
 * type is wrong. Nothing here runs.
 */
import { c, Mode, Status, Defect } from "../types/index.js";
import type {
	Signal,
	Channel,
	Task,
	Post,
	Spawn,
	Compute,
	Draft,
	ReadonlySignal,
	Context,
	ComputeReader,
	ComputeContext,
} from "../types/index.js";

type Equal<A, B> =
	(<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2
		? true
		: false;
function expectType<A>() {
	return <B>(value: B & (Equal<A, B> extends true ? unknown : never)) => value;
}

type User = { name: string; orgId: number };
declare const userId: Task<number>;
declare const flag: Task<boolean>;
declare const plain: Signal<number>;
declare function fetchUser(id: number): Promise<User>;
declare function org(id: number): Task<{ title: string }>;

c.root((r) => {
	// One step: a returned promise is adopted
	expectType<Task<User, undefined>>()(r.task((c) => c.suspend(userId, (id) => fetchUser(id))));

	// Two steps
	expectType<Task<number, undefined>>()(
		r.task((c) =>
			c.suspend(userId, (id) => c.suspend(fetchUser(id), (u) => u.name.length))
		)
	);

	// One arm returns a value, the other suspends
	expectType<Task<string, undefined>>()(
		r.task((c) =>
			c.suspend(userId, (id) =>
				id < 0 ? "guest" : c.suspend(org(id), (o) => o.title)
			)
		)
	);

	// onReject joins the value
	expectType<Task<number | null, undefined>>()(
		r.task((c) => c.suspend(userId, (id) => id, () => null))
	);

	// A step that returns a thenable
	expectType<Task<string, undefined>>()(
		r.task((c) => c.suspend(userId, (id) => fetchUser(id).then((u) => u.name)))
	);

	// Arrays of tasks, resources and promises
	expectType<Task<string, undefined>>()(
		r.task((c) =>
			c.suspend([userId, flag, fetchUser(1)], ([id, on, u]) =>
				on ? u.name : String(id)
			)
		)
	);

	// The setup-fn form
	expectType<Task<number, undefined>>()(r.task((c) => c.suspend<number>((resolve) => resolve(1))));

	// A step that isn't returned: name the value
	expectType<Task<string, undefined>>()(
		r.task<string>((c) => {
			c.suspend(userId, (id) => String(id));
		})
	);

	// Bound
	expectType<Task<User, undefined>>()(
		r.task(userId, (id, c) => c.suspend(fetchUser(id), (u) => u))
	);

	// A fn that returns a thenable: it is adopted
	expectType<Task<User, undefined>>()(r.task((c) => fetchUser(c.get(userId))));

	// A step is no promise: awaiting it gives no value
	r.task(async (c) => {
		// @ts-expect-error
		const id: number = await c.suspend(userId);
		return id;
	});

	// A spawn steps, or returns a thenable
	expectType<Spawn>()(
		r.spawn((c) => {
			c.suspend(userId, (id) => fetchUser(id));
		})
	);
	expectType<Spawn>()(r.spawn((c) => c.suspend(userId, (id) => id)));
	expectType<Spawn>()(r.spawn((c) => fetchUser(c.get(userId))));

	// A step has no members
	r.task((c) => {
		const step = c.suspend(userId, (id) => id);
		// @ts-expect-error
		step.then;
		return step;
	});

	// A wrong value is caught
	// @ts-expect-error
	expectType<Task<string>>()(r.task((c) => c.suspend(userId, (id) => id)));

	// A task's type follows the step it returns; one that may load reads
	// as its seed too, or undefined, until the first load settles
	expectType<Task<number>>()(r.task((c) => c.suspend(userId, (id) => id + 1), 0));
	// A null seed joins the value: reads and waits give number | null
	expectType<Task<number | null>>()(r.task((c) => c.suspend(userId, (id) => id + 1), null));
	// A plain value returned beside a step keeps its literal type, as a compute's does in a union
	expectType<Task<string | 5, undefined>>()(r.task((c) => (c.get(plain) > 0 ? c.suspend(userId, (id) => String(id)) : 5)));
	expectType<Task<number, undefined>>()(r.task((c) => c.suspend(Promise.resolve(1)), void 0, Mode.Eager));
	// A read gives the seed's type; a wait gives the settled value alone
	r.task((c) => {
		const t = r.task((c) => c.suspend(userId, (id) => id + 1));
		expectType<number | undefined>()(c.get(t));
		return c.suspend(t, (v) => {
			expectType<number>()(v);
			return v;
		});
	});
	// A task with no seed isn't a task that always has a value
	const unseeded = r.task((c) => c.suspend(userId, (id) => id));
	// @ts-expect-error
	const always: Task<number> = unseeded;
	// A fn that returns its value at once
	expectType<Task<number>>()(r.task(() => 1));
	expectType<Task<User[]>>()(r.task((c, prev) => prev, [] as User[]));
	expectType<Task<string, undefined>>()(r.task(userId, (id) => String(id)));
	expectType<Task<number>>()(r.task(userId, (id, c, prev) => id + prev, 0));
	// A callback-form fn that names U still types
	expectType<Task<number, undefined>>()(
		r.task<number>((c) => {
			c.suspend(userId, (id) => id);
		})
	);
});

// A ReadonlySignal is read wherever a node is read (bug 42)
declare const count: ReadonlySignal<number>;
function watch(c: ComputeReader) {
	expectType<number>()(c.get(count));
	expectType<boolean>()(c.loading(count));
	expectType<boolean>()(c.loading([count, flag]));
	c.error(count);
	// A write still wants a writable node
	// @ts-expect-error
	c.set(count, 1);
}
c.root((r) => {
	expectType<Compute<string>>()(r.compute(count, (n) => String(n)));
	expectType<Task<number, undefined>>()(r.task(count, async (n) => n + 1));
	r.effect(count, (n, c) => {
		expectType<number>()(n);
		// @ts-expect-error: a sync effect has no run in flight to shield
		c.shield();
	});
	r.spawn(count, (n, c) => {
		expectType<number>()(n);
		c.shield();
		// @ts-expect-error: c.shield(true) was removed
		c.shield(true);
	});
	r.task((c) => {
		c.shield();
		// @ts-expect-error: c.shield(true) was removed
		c.shield(true);
		return 1;
	});
	r.subscribe(count, (n) => {
		expectType<number>()(n);
	});
	r.subscribe(count, (n, el) => {
		expectType<number>()(n);
		expectType<{ title: string }>()(el);
	}, { title: "" });
	// A subscription's fn gets no context
	// @ts-expect-error
	r.subscribe(count, (n, c) => c.get(count));
	// A draft takes a write of its own value type, or an updater of it
	r.effect((c) => {
		expectType<Draft<number>>()(r.draft(count, (n) => n));
		c.set(r.draft(count, (n) => n), 1);
		c.set(r.draft(count, (n) => n), (n) => n + 1);
		// @ts-expect-error
		c.set(r.draft(count, (n) => n), "one");
		// @ts-expect-error: a compute is its fn's alone
		c.set(r.compute(count, (n) => n), 1);
		// @ts-expect-error: a task is never written
		c.set(userId, 1);
		// @ts-expect-error: c.touch(x, fn) is a write
		c.touch(userId, () => {});
		// A touch without fn writes nothing: any compute takes it
		c.touch(userId);
		// A draft is a compute: it reads, and waits, as one
		c.get(r.draft(() => 1));
	});
	// A concrete node still gives its own value type
	expectType<Compute<boolean>>()(r.compute(flag, (b) => !b));
	expectType<Compute<number>>()(r.compute(userId, (id) => id * 2));
});

// loading() with no argument, and refresh() on computes, effects and subscriptions
c.root((r) => {
	r.effect((c) => {
		expectType<boolean>()(c.loading());
		c.refresh();
	});
	r.compute((c) => {
		c.refresh();
		return c.loading();
	});
	c.refresh(r.compute(count, (n) => n));
	c.refresh(userId);
	c.refresh(r.effect(() => {}));
	c.refresh(r.spawn(() => {}));
	// A signal is written, not refreshed (a task runs its fn again)
	// @ts-expect-error
	c.refresh(plain);
	c.refresh(flag);
	// A root has nothing to run again
	// @ts-expect-error
	c.refresh(c.root(() => {}));
	c.refresh(r.subscribe(count, () => {}));
});

// A task, written by plain writes; a channel, written by posts
c.root((r) => {
	const count = r.task((c) => {
		const ctrl = new AbortController();
		c.revoke(() => ctrl.abort());
		return fetch("/count", { signal: ctrl.signal }).then((res) => res.json() as Promise<number>);
	}, 0);
	expectType<Task<number>>()(count);
	c.refresh(count);
	// A task is never written
	// @ts-expect-error
	c.set(count, 5);
	const likes = c.channel(0);
	expectType<Channel<number>>()(likes);
	c.set(likes, 5);
	// A channel, like a signal, has nothing to run again
	// @ts-expect-error
	c.refresh(likes);
	// A post: the arg's type comes from the fn's parameter, or from the arg
	const like = (c: Post, by: number) => {
		c.set(likes, (n) => n + by);
		c.suspend(() => fetch("/like", { method: "POST" }).then((res) => res.json() as Promise<number>), (answer) => {
			expectType<number>()(answer);
			c.set(likes, answer);
		});
	};
	r.post(likes, like, 1);
	// @ts-expect-error
	r.post(likes, like, "one");
	c.post(likes, (c, id) => {
		expectType<string>()(id);
		c.set(likes, 1);
	}, "id");
	// Without callbacks, the request's answer ends the post
	c.post(likes, (c) => {
		c.set(likes, 2);
		c.suspend((resolve, reject) => {
			fetch("/like").then(() => resolve(), reject);
		});
	});
	// A post writes its channel with the channel's value type
	c.post(likes, (c) => {
		// @ts-expect-error
		c.set(likes, "two");
	});
	// A post's write elsewhere is a plain write, still typed
	c.post(likes, (c) => {
		c.set(plain, 2);
		// @ts-expect-error
		c.set(count, "one");
	});
	// A post names a channel: not a signal, a compute or a task
	// @ts-expect-error
	c.post(plain, (c) => {});
	// @ts-expect-error
	c.post(count, (c) => {});
	// @ts-expect-error
	c.post(r.compute(() => 1), (c) => {});
	// @ts-expect-error
	c.post((c: Post) => {});
	// A post has no revoke(): it runs to completion
	c.post(likes, (c) => {
		// @ts-expect-error: revoke() is only on task and spawn contexts
		c.revoke(() => {});
		expectType<number>()(c.version());
	});
	// A post can post
	c.post(likes, (c) => {
		c.post(likes, like, 2);
	});
	r.effect((c) => {
		expectType<Defect | null>()(c.error(count));
		expectType<Defect | null>()(c.error(likes));
		expectType<boolean>()(c.loading(likes));
		expectType<number>()(c.get(likes));
		c.post(likes, like, 3);
	});
});

// An unbound effect or spawn takes Mode.Stable, not Mode.Lazy: it has
// no dep to wait on
c.root((r) => {
	r.effect((c) => {}, Mode.Stable);
	// @ts-expect-error
	r.effect((c) => {}, Mode.Lazy);
	// @ts-expect-error
	r.spawn((c) => {}, Mode.Lazy);
	const s = r.compute(() => 1);
	r.effect(s, () => {}, Mode.Lazy);
	// @ts-expect-error: Eager is a compute's
	r.effect(s, () => {}, Mode.Eager);
});

// A task takes Mode.Lazy, and options combine with |
c.task(async () => 1, 0, Mode.Lazy);
c.compute(() => 1, 0, Mode.Lazy | Mode.Stable);
// @ts-expect-error: a raw number is not a Mode
c.compute(() => 1, 0, 5);

// is() takes a Status, and nothing else
declare const n: Task<number>;
expectType<boolean>()(n.is(Status.Loading));
// @ts-expect-error
n.is(Mode.Lazy);
// @ts-expect-error
n.is(Defect.Panic);

// A Defect's type is one of its statics, and narrows
declare const err: unknown;
if (err instanceof Defect) {
	expectType<1 | 2>()(err.type);
	if (err.type === Defect.Reject) {
		expectType<1>()(err.type);
	}
	// @ts-expect-error: no overlap
	if (err.type === Status.Error) {}
}

// c.set() is the one way to write: on the global c, a root and every context
declare const list: Signal<number[]>;
c.set(plain, 1);
c.set(plain, (n) => n + 1);
// c.touch(s, fn) changes a value in place, and fn gets it typed
c.touch(list, (l) => {
	l.push(1);
});
// An updater returns the next value
// @ts-expect-error
c.set(list, (l) => {
	l.push(1);
});
c.root((r) => {
	r.set(plain, 2);
});
// A signal has no set() of its own
// @ts-expect-error
plain.set(1);
// An updater of a signal that isn't mutable returns the value
// @ts-expect-error
c.set(plain, (n) => {});
// A draft can be written, with its own value type; a compute can't
c.set(c.draft(() => 1), 2);
// @ts-expect-error
c.set(c.draft(() => 1), "two");
// @ts-expect-error
c.set(c.compute(() => 1), 2);
// A compute's fn gets no args
// @ts-expect-error
c.compute((c, prev, args) => 1, 0, void 0, {});

// A channel: written like a signal, waited on like a task
const cart = c.channel([] as User[]);
expectType<Channel<User[]>>()(cart);
expectType<Channel<number>>()(c.channel(1));
// A channel is a signal to write and read
const asSignal: Signal<User[]> = cart;
// A signal is not a channel
// @ts-expect-error
const asChannel: Channel<number> = c.signal(1);
// A task takes a fn: there is no task made from a value
// @ts-expect-error
c.task(1);
// @ts-expect-error
c.task([] as User[]);
c.set(cart, (list) => [...list, { name: "Ada", orgId: 1 }]);
// @ts-expect-error
c.set(cart, 1);
c.post(cart, (c) => {
	c.set(cart, []);
	c.suspend(Promise.resolve());
});
// A post's suspend returns nothing
c.post(cart, (c) => {
	// @ts-expect-error
	c.suspend(Promise.resolve(1)).then;
});
c.root((r) => {
	expectType<Compute<number>>()(r.compute(cart, (list) => list.length));
	expectType<Task<number, undefined>>()(r.task((c) => c.suspend(cart, (list) => list.length)));
	r.effect((c) => {
		expectType<User[]>()(c.get(cart));
		expectType<boolean>()(c.loading(cart));
	});
});
// A signal is not waited on
// @ts-expect-error
c.task((c) => c.suspend(plain, (n) => n));

// Code that outlives a task's or a spawn's run tells it is stale by c.version()
c.task((c) => {
	const v = c.version();
	return c.suspend(Promise.resolve(), () => {
		expectType<number>()(c.version());
		return v === c.version() ? 1 : 0;
	});
});
c.spawn((c) => {
	const v = c.version();
	c.suspend(Promise.resolve(), () => {
		expectType<boolean>()(v === c.version());
	});
});
// There is no current(), on any context
// @ts-expect-error
c.task((c) => c.current());
// @ts-expect-error
c.spawn((c) => { c.current(); });
// @ts-expect-error
c.compute((c) => c.current());
// @ts-expect-error
c.effect((c) => { c.current(); });

// Callbacks only: there is no c.wait()
c.root((r) => {
	r.task((c) => {
		// @ts-expect-error
		c.wait(userId);
	});
});

// dispose() returns nothing
expectType<void>()(c.dispose(c.task(async () => 1)));

// c.get() reads and subscribes where a node tracks; c.peek() reads anywhere
expectType<number>()(c.peek(count));
expectType<number>()(c.peek(plain));
c.root((r) => {
	expectType<number>()(r.peek(count));
	r.compute(count, (n, c) => c.peek(plain) + n);
	// A bound node tracks its one dep: its context has no get()
	// @ts-expect-error
	r.compute(count, (n, c) => c.get(plain));
	r.effect((c) => {
		expectType<number>()(c.get(count));
		expectType<number>()(c.peek(count));
	});
	r.post(c.channel(0), (c) => {
		expectType<number>()(c.peek(count));
	});
});
// The global c and a root track nothing: their get() reads as peek() does
expectType<number>()(c.get(count));
c.root((r) => {
	expectType<number>()(r.get(count));
});
// A node has no get() of its own
// @ts-expect-error
count.get();

// c.batch returns what its fn returns, and fn gets the context it was called on
expectType<number>()(c.batch(() => 1));
c.root((r) => {
	expectType<string>()(r.batch((rc) => String(rc.peek(plain))));
	r.effect((c) => {
		c.batch((c) => {
			c.set(plain, c.get(plain) + 1);
		});
	});
	r.spawn((c) => {
		c.batch((c) => c.touch(list, (l) => l.push(c.get(plain))));
	});
	r.post(c.channel(0), (c) => {
		c.batch((c) => c.set(plain, 1));
		// A post's touch takes no fn: a failed post can't undo a change made in place
		// @ts-expect-error
		c.touch(list, (l) => l.push(1));
	});
});

// c.touch() takes any sender but a channel, on every context
c.root((r) => {
	r.touch(plain);
	r.effect((c) => {
		c.touch(plain);
	});
	r.spawn((c) => {
		c.touch(userId);
	});
});
c.touch(plain);

// A channel is never touched: a failed post applies its writes again, and a change made in place can't be
// @ts-expect-error
c.touch(cart);
// @ts-expect-error
c.touch(cart, (l) => l.push(cart as never));
c.root((r) => {
	r.effect((c) => {
		// @ts-expect-error
		c.touch(cart);
	});
	r.post(cart, (c) => {
		// @ts-expect-error
		c.touch(cart);
	});
});

// No context has a guard()
c.root((r) => {
	r.effect((c) => {
		// @ts-expect-error: c.guard() was removed
		c.guard(() => {});
	});
});

// revoke() is a task's and a spawn's; no context has a controller()
c.root((r) => {
	r.task((c) => {
		c.revoke(() => {});
		// @ts-expect-error: controller() was removed
		c.controller();
		return 1;
	});
	r.task(count, (n, c) => {
		c.revoke(() => {});
		return n;
	});
	r.spawn((c) => {
		c.revoke(() => {});
	});
	r.spawn(count, (n, c) => {
		c.revoke(() => {});
	});
	r.compute((c) => {
		// @ts-expect-error: revoke() is only on task and spawn contexts
		c.revoke(() => {});
		return 1;
	});
	r.effect((c) => {
		// @ts-expect-error: revoke() is only on task and spawn contexts
		c.revoke(() => {});
	});
});

/** A setup answers through resolve; an async fn returns its answer. Never both. */
c.root((r) => {
	expectType<Task<number, undefined>>()(r.task((c) => c.suspend(async () => 5, (n) => n + 1)));
	expectType<Task<number, undefined>>()(r.task((c) => c.suspend(() => fetchUser(1), (u) => u.orgId)));
	r.task<number>((c) => {
		c.suspend<number>((resolve) => {
			setTimeout(() => resolve(1), 1);
		});
	});
	/** A setup may return anything but a thenable, such as a timer id. */
	r.task<number>((c) => {
		c.suspend<number>((resolve) => setTimeout(() => resolve(1), 1));
	});
	// @ts-expect-error: an async fn returns its answer, so it takes no resolve
	r.task((c) => c.suspend(async (resolve: (v: number) => void) => { resolve(5); }, (n) => n));
	// @ts-expect-error: a setup that returns a promise
	r.task((c) => c.suspend((resolve: (v: number) => void) => fetchUser(1), (n) => n));
});

/** A task bound to a task gets its settled value: it waits for each load. */
c.root((r) => {
	const user = r.task(userId, (id) => fetchUser(id));
	expectType<Task<number, undefined>>()(r.task(user, (u) => u.orgId));
});

/* c.peek(): a failed compute or task gives its Defect; a signal never holds one. */
c.root((r) => {
	const total = r.compute((c) => c.get(plain) * 2);
	expectType<number | Defect>()(c.peek(total));
	expectType<number | Defect>()(c.peek(userId));
	expectType<number>()(c.peek(plain));
});

/* return c.reject(x): the compute's value is what it returns otherwise. */
c.root((r) => {
	const age = r.compute((c) => (c.get(plain) < 0 ? c.reject("negative") : c.get(plain)));
	expectType<Compute<number>>()(age);
	expectType<Compute<number>>()(r.compute(plain, (n, c) => (n < 0 ? c.reject(n) : n)));
	expectType<Task<number>>()(r.task((c) => (c.get(plain) < 0 ? c.reject("no") : c.get(plain))));
	r.compute((c) => c.get(age) + 1);
	// c.reject() returns nothing: the call fails the run, not a value
	r.compute((c) => {
		expectType<void>()(c.reject("x"));
		return 1;
	});
	// In a task that loads, or a step
	expectType<Task<User, undefined>>()(r.task((c) => (c.get(plain) < 0 ? c.reject("no") : fetchUser(c.get(plain)))));
	expectType<Task<number, undefined>>()(r.task((c) => c.suspend(userId, (id) => (id < 0 ? c.reject("no") : id))));
	// A returned undefined is a value, not a rejection
	expectType<Task<number | undefined>>()(r.task((c) => (c.get(plain) < 0 ? undefined : c.get(plain))));
});

/* return c.pending(): a compute keeps its value while what it reads loads. */
c.root((r) => {
	expectType<Compute<number>>()(r.compute((c) => {
		const id = c.get(userId);
		if (c.loading()) {
			return c.pending();
		}
		return id * 2;
	}));
	expectType<Compute<number>>()(r.compute(userId, (id, c) => (c.loading() ? c.pending() : id)));
	expectType<Draft<number>>()(r.draft((c) => (c.loading([userId]) ? c.pending() : c.get(userId))));
	r.task((c) => {
		// @ts-expect-error: a task loads by its own runs
		c.pending();
		return 1;
	});
	r.effect((c) => {
		// @ts-expect-error: an effect has no value to keep
		c.pending();
	});
});

/* What c.root() returns is a handle: its context is the one its fn is given. */
const app = c.root((r) => {
	r.effect((c) => { c.get(plain); });
	expectType<Task<User, undefined>>()(r.task((c) => fetchUser(c.get(plain))));
});
app.recover(() => {});
// @ts-expect-error: a root's handle is no context
app.effect(() => {});
// @ts-expect-error: c.fatal() was removed
c.root((r) => r.fatal("x"));
// @ts-expect-error: dispose() takes no force argument
c.dispose(c.root(() => {}), true);
// @ts-expect-error: an effect's handle is no context
c.effect(() => {}).effect(() => {});

/* A plain value waited on is its own result; a signal is not waited on. */
c.root((r) => {
	expectType<Task<number, undefined>>()(r.task((c) => c.suspend(5, (n) => n + 1)));
	expectType<Task<string, undefined>>()(r.task((c) => c.suspend(null, () => "none")));
	r.spawn((c) => {
		c.suspend({ id: 1 }, (o) => { expectType<{ id: number }>()(o); });
		// @ts-expect-error: a fn is a setup or a request, never a plain value
		c.suspend((x: number) => x, () => {});
	});
	/** In an array, a signal is read when the rest have settled. */
	r.spawn((c) => {
		c.suspend([plain, userId, "s"], ([a, b, s]) => {
			expectType<number>()(a);
			expectType<number>()(b);
			expectType<string>()(s);
		});
	});
	const ch = r.channel(0);
	c.post(ch, (p) => { p.suspend(5, (n) => { p.set(ch, n); }); });
});

/* A channel has no owner: its maker disposes it. refresh() takes none. */
const ch = c.channel(1);
c.dispose(ch);
// @ts-expect-error: a channel never runs
c.refresh(ch);

/* Args: an effect's and a spawn's, bound or not, come after the context. */
c.root((r) => {
	r.effect((c, el: { id: number }) => { expectType<number>()(el.id); }, void 0, { id: 1 });
	r.effect(plain, (n, c, el: string) => { expectType<number>()(n); expectType<string>()(el); }, void 0, "a");
	r.spawn(plain, (n, c, el: string) => { expectType<string>()(el); }, Mode.Lazy, "a");
	// @ts-expect-error: args of the wrong type
	r.effect(plain, (n, c, el: string) => {}, void 0, 5);
	// @ts-expect-error: a compute takes no args
	r.compute(plain, (n) => n, 0, void 0, "a");
});

/* A fn that takes prev: c and prev are typed from context. U comes from
 * the seed, or is named: without either, prev fixes it as unknown. */
c.root((r) => {
	expectType<Compute<number>>()(r.compute<number>((c, prev) => c.get(plain) + (prev ?? 0)));
	expectType<Compute<number>>()(r.compute((c, prev) => c.get(plain) + prev, 0));
	expectType<Compute<number>>()(r.compute<number, number>(plain, (n, c, prev) => n + (prev ?? 0)));
	r.compute((c, prev) => { expectType<ComputeReader>()(c); return 1; });
	expectType<Compute<string>>()(r.compute(() => "x"));
	expectType<Compute<number>>()(r.compute((c) => c.get(plain)));
});

/* A task that steps in one branch and returns a value in another: name U. */
c.root((r) => {
	expectType<Task<number, undefined>>()(r.task<number>((c) => (c.get(plain) > 0 ? c.suspend(fetchUser(1), (u) => u.orgId) : 0)));
});

/* A void 0 seed, passed to reach opts, does not add undefined to U. */
c.root((r) => {
	expectType<Compute<number>>()(r.compute((c) => c.get(plain), void 0, Mode.Eager));
	expectType<Compute<number>>()(r.compute(plain, (n) => n, void 0, Mode.Eager));
	expectType<Compute<number>>()(r.compute((c, prev) => prev + 1, 0));
	expectType<Compute<number>>()(r.compute(plain, (n, c, prev) => n + prev, 0));
	// A seed and an option: prev is still the seed's type
	expectType<Compute<number>>()(r.compute(plain, (n, c, prev) => n + prev, 0, Mode.Eager));
	expectType<Task<number, undefined>>()(r.task((c) => c.suspend(Promise.resolve(c.get(plain))), void 0, Mode.Eager));
});
/* A void 0 seed with a named U, and a bound fn typed apart. */
declare function stepBound(n: number, c: ComputeContext, prev: number | undefined): number;
c.root((r) => {
	expectType<Compute<number>>()(r.compute<number>((c, prev) => c.get(plain) + (prev ?? 0), void 0, Mode.Eager));
	expectType<Compute<number>>()(r.compute(plain, stepBound, void 0, Mode.Eager));
});
