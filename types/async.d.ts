/**
 * The async runtime, anod/async: tasks, spawns, channels, suspend and
 * posts. Its declarations add what it installs to the engine's
 * (internal.d.ts): `c.task()`, `c.spawn()`, `c.channel()`, `c.post()`,
 * a context's `revoke()` and `shield()`. They exist once a program
 * imports "anod" or "anod/async", as the methods do at run time; with
 * "anod/core" alone, they don't.
 *
 * anod takes callbacks and thenables, anything with a `then` method. It
 * never returns a promise, never awaits, and queues no microtasks of
 * its own.
 *
 * @packageDocumentation
 */
import type {
	Compute,
	ComputeContext,
	Context,
	Creator,
	Defect,
	Effect,
	EffectContext,
	Factory,
	Mode,
	Posted,
	Reader,
	ReadonlySignal,
	Signal,
	Writer
} from "./internal.js";

/* The brands are private: `export {}` keeps the declarations below
 * that are not exported out of the module. */
export {};

/** What a value settles a run with: a thenable's value, or itself. */
export type Resolve<T> = T extends PromiseLike<infer U> ? U : T;

/**
 * An async compute: a value that comes from elsewhere, over time. Its
 * fn returns a thenable, or waits with `c.suspend()`; while it loads,
 * reads give the previous value. A re-run drops what the old run waited
 * on. A plain `c.set()` is its value from now on, and takes the place
 * of the task's own load, if it is loading.
 * @example
 * ```ts
 * const user = c.task(userId, (id, c) =>
 *     fetch(`/api/users/${id}`).then((res) => res.json())
 * );
 * ```
 * @see {@link Factory.task}
 * @see {@link Context.loading}
 */
export interface Task<T = any> extends Compute<T> {}

declare const CHANNEL: unique symbol;

/**
 * A value that posts write to, kept in step with a server: a cart, a
 * list of todos. It holds its last value, as a signal does. A post's
 * writes are guesses, shown at once on top of its value, kept when the
 * post settles and taken back when it fails. While posts are in flight
 * it is loading. A failed post leaves its error on the channel until it
 * is written again: `c.error()` gives it, while `c.get()` gives the
 * value with the failed writes taken back. Like a signal, it has no
 * owner.
 * @example
 * ```ts
 * const todos = c.channel([]);
 * function add(c, todo) {
 *     c.set(todos, (list) => [...list, todo]); // shown at once
 *     c.suspend(() => api.add(todo)); // kept if this succeeds
 * }
 * button.onclick = () => c.post(todos, add, { text: "Milk" });
 * ```
 * @see {@link Creator.channel}
 * @see {@link Poster.post}
 */
export interface Channel<T = any> extends Signal<T>, Posted {
	/** For the type checker only: what c.post() targets. */
	readonly [CHANNEL]: T;
}

/**
 * An async effect: it runs when created and again when what it reads
 * changes, and can wait on thenables and tasks. A re-run drops what
 * the old run waited on: the steps it hadn't reached never run.
 * @see {@link Factory.spawn}
 */
export interface Spawn extends Effect {}

/**
 * A node that can be waited on: a task or a channel, or a compute or a
 * link, which never loads, so a wait on it is settled at once.
 */
export type AsyncSender<T = any> = Task<T> | Channel<T> | Compute<T>;
/**
 * What `c.suspend()` gives for one of its inputs in an array: a
 * sender's or a promise's value, or a plain value as it is. A signal in
 * the array is read when the last of the others settles.
 */
export type Settled<T> = T extends AsyncSender<infer U>
	? U
	: T extends PromiseLike<infer U>
		? U
		: T extends ReadonlySignal<infer U>
			? U
			: T;

declare const STEP: unique symbol;
/**
 * What `c.suspend()` returns, for the type checker only: at run time it
 * is undefined, and nothing can await it. Return it from the fn and from
 * each step, and the task is typed with the value the last step gives.
 * @see {@link Suspender.suspend}
 */
export interface Step<T> {
	readonly [STEP]: T;
}
/**
 * What a run settles with when a callback returns R: a step's value,
 * what a thenable gives, or R as it is.
 */
export type Outcome<R> = R extends Step<infer U> ? U : Resolve<R>;

/** What posts to a channel: the global `c`, roots, effects, spawns and posts. */
export interface Poster {
	/**
	 * A write to a channel that takes time. It runs `fn(c, arg)` now,
	 * with the post's context: what fn writes to the channel is shown at
	 * once, on top of its value, and the channel loads until the post
	 * settles. Settled, the writes are its value for good; failed, they
	 * are taken back, and the channel holds the error until it is written
	 * again. What fn writes elsewhere is a plain write.
	 *
	 * The post ends with what fn does: nothing, and it settles at once;
	 * `c.suspend(request, ...)`, and it ends with its last step; or a
	 * thenable it returns, once that settles. Nothing re-runs or disposes
	 * a post, so it runs to completion even if what posted it is gone.
	 * A throw in fn is thrown to the caller, and its channel writes are
	 * dropped.
	 * @param channel - the channel it writes
	 * @param fn - `fn(c, arg)`: one function per endpoint can serve every post
	 * @param arg - passed to fn
	 * @example
	 * ```ts
	 * function setQuantity(c, n) {
	 *     c.set(qty, n);
	 *     c.suspend(() => api.putQuantity(n), (answer) => {
	 *         c.set(qty, answer.quantity);
	 *     });
	 * }
	 * c.post(qty, setQuantity, 3);
	 * ```
	 * @see {@link Channel}
	 * @see {@link Post.suspend}
	 */
	post<T>(channel: Channel<T>, fn: (c: Post) => void | PromiseLike<unknown>): void;
	post<T, A>(channel: Channel<T>, fn: (c: Post, arg: A) => void | PromiseLike<unknown>, arg: A): void;
}

/**
 * The context of one post. A post runs to completion: nothing re-runs
 * or disposes it. It has no owner: its failure is its channel's, and
 * reaches no recover handler.
 * @see {@link Poster.post}
 */
export interface Post extends Writer, Poster, Creator {
	/**
	 * The post's request. A function is called when it is the post's
	 * turn, so the posts to a channel send one at a time, in the order
	 * they started: `request(resolve, reject)`, or an async fn that
	 * returns its answer. A thenable passed instead is a request already
	 * sent, whose answer is taken in the post's turn.
	 *
	 * Without callbacks, the answer ends the post. With them, it runs
	 * `onResolve`, or `onReject` with a Defect, as the post's next step:
	 * what it writes is the post's, a request it makes is the next step,
	 * and its return ends the post. An `onReject` that returns handles
	 * the failure, and the channel keeps no error.
	 * @example
	 * ```ts
	 * function save(c, body) {
	 *     c.suspend(() => fetch(url, { method: "POST", body, signal: AbortSignal.timeout(5000) }));
	 * }
	 * ```
	 */
	suspend<T = void>(
		request: Setup<T> | PromiseLike<T>,
		onResolve?: (value: T) => unknown,
		onReject?: (error: Defect) => unknown
	): void;
	/** The post's request, as an async fn: its answer is the post's. */
	suspend<T = void>(
		request: Request<T>,
		onResolve?: (value: T) => unknown,
		onReject?: (error: Defect) => unknown
	): void;
	/** A plain value is its own answer, taken in the post's turn. */
	suspend<T extends Plain>(
		value: T,
		onResolve?: (value: T) => unknown,
		onReject?: (error: Defect) => unknown
	): void;
	/** The post's number: posts are numbered, and send, in the order they start. */
	version(): number;
}

/** Anything but a thenable: what a setup may return. */
export type NotThenable = void | undefined | null | string | number | boolean | symbol | bigint | (object & { then?: never });

/**
 * What `c.suspend()` takes as a plain value, its own result: not a
 * thenable, a fn or a node. A signal is a plain value at run time, but
 * waiting on one is taken for a mistake.
 */
export type Plain = null | undefined | string | number | boolean | symbol | bigint | (object & { then?: never; call?: never; is?: never });

/**
 * The setup form of a wait, for callback APIs such as sockets, emitters
 * and timers: it calls resolve or reject once, and allocates no promise.
 * What it returns is ignored, and can't be a thenable: an async fn
 * returns its answer instead ({@link Request}), so there is one way to
 * answer.
 * @example
 * ```ts
 * c.suspend((resolve, reject) => {
 *     ws.addEventListener("open", () => resolve());
 *     ws.addEventListener("error", reject);
 * }, () => console.log("open"));
 * ```
 */
export type Setup<T> = (resolve: (value: T | PromiseLike<T>) => void, reject: (error?: any) => void) => NotThenable;

/** A request: an async fn, or any fn that returns a thenable. Its answer is the wait's. */
export type Request<T> = () => PromiseLike<T>;

/**
 * What waits: the context of a task or a spawn. A compute or an effect
 * can't wait: `c.suspend()` there throws.
 */
export interface Suspender {
	/**
	 * Waits on a task, a channel, a thenable, an array of them, a setup
	 * or a plain value, and runs the run's next step with what it gives.
	 * It works as `.then(onResolve, onReject)` for the run that made it
	 * alone: if the node has run again, a write took the place of its
	 * load, or it was disposed, the step never runs.
	 *
	 * A step is the run, as the fn is: its reads subscribe, its writes
	 * land when it returns, a `c.suspend()` it makes is the next step,
	 * and what the last one returns settles the run. `onReject` gets a
	 * Defect: returning handles it, throwing fails the run. Without
	 * callbacks, the run ends with the input's outcome. The fn and each
	 * step may suspend once; wait on several things with an array.
	 *
	 * The code after `c.suspend()` always runs before the step, whether
	 * the input has settled or not.
	 * @example
	 * ```ts
	 * const greeting = c.task((c) =>
	 *     c.suspend(user, (u) => "Hello, " + u.name, () => "Hello, guest")
	 * );
	 * c.spawn((c) => {
	 *     c.suspend([user, greeting], ([u, text]) => console.log(u.id, text));
	 * });
	 * ```
	 * @see {@link Step}
	 * @see {@link Context.version}, to check staleness by hand instead.
	 */
	suspend<T>(input: AsyncSender<T> | PromiseLike<T>): Step<T>;
	/** Waits on a task, a channel, a compute or a thenable, and runs `onResolve` with its value. */
	suspend<T, R, E = never>(
		input: AsyncSender<T> | PromiseLike<T>,
		onResolve: (value: T) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	/* A setup before a request: in this order, resolve keeps its type. */
	/** Waits on a setup, `(resolve, reject) => ...`, for callback APIs. */
	suspend<T, R, E = never>(
		setup: Setup<T>,
		onResolve: (value: T) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	/** Waits on a request: an async fn, or any fn that returns a thenable. */
	suspend<T, R, E = never>(
		request: Request<T>,
		onResolve: (value: T) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	/**
	 * Waits on all of an array's tasks and thenables, and settles with
	 * their values, in order: a consistent snapshot, as a task that loads
	 * again meanwhile is waited for again.
	 */
	suspend<T extends readonly unknown[]>(
		inputs: [...T]
	): Step<{ [K in keyof T]: Settled<T[K]> }>;
	/** Waits on all of an array's tasks and thenables, and runs `onResolve` with their values. */
	suspend<T extends readonly unknown[], R, E = never>(
		inputs: [...T],
		onResolve: (values: { [K in keyof T]: Settled<T[K]> }) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	/** Waits on a setup, and settles with what it resolves. */
	suspend<T = any>(setup: Setup<T>): Step<T>;
	/** Waits on a request, and settles with its answer. */
	suspend<T>(request: Request<T>): Step<T>;
	/* A plain value is its own result: anything but a thenable or a fn. */
	/** A plain value is its own result: the step runs with it once the run's writes land. */
	suspend<T extends Plain, R, E = never>(
		value: T,
		onResolve: (value: T) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T extends Plain>(value: T): Step<T>;
}

/**
 * The context of a task bound to one dep.
 *
 * In the development build, `c` belongs to one run: once the node has
 * run again, a write took the place of its load, or it was disposed,
 * every method but `peek()` and `version()` throws, so code that kept it
 * is told. In production, `c` is the node, as a compute's is: code that
 * outlives the run keeps `c.version()` and compares it to know it is
 * stale.
 */
export interface TaskContext extends ComputeContext, Suspender {
	/**
	 * Registers fn to run if the run is revoked: a re-run or a disposal
	 * ends it before it settles, or, on a lazy task, a change ends it
	 * while nothing reads the task. It runs first in the teardown, before
	 * the deferred fns and the cleanups. A run that settles drops its
	 * revoke hooks unrun. Hand the cancel to whatever API the run calls.
	 * @example
	 * ```ts
	 * const user = c.task(userId, (id, c) => {
	 *     const ctrl = new AbortController();
	 *     c.revoke(() => ctrl.abort());
	 *     return fetch(`/api/users/${id}`, { signal: ctrl.signal }).then((r) => r.json());
	 * });
	 * ```
	 * @see {@link TaskContext.shield}, to let the run finish instead.
	 * @see {@link Context.cleanup}
	 */
	revoke(fn: () => void): void;
	/**
	 * Lets the run in flight finish. From the call on, while the run
	 * loads, a change no longer ends it: the run settles or fails, its
	 * readers and waiters see what it landed, and then it runs once more,
	 * on the latest values. A change before the call ends the run as
	 * usual. Disposal doesn't wait, nor does an owner that runs again,
	 * which disposes it: work that must finish anyway is a post.
	 * @example
	 * ```ts
	 * const data = c.task((c) => {
	 *     const token = c.get(authToken);
	 *     c.shield(); // from here on, a new token doesn't abort the request
	 *     return fetchWithAuth(token);
	 * });
	 * ```
	 * @see {@link TaskContext.revoke}
	 * @see {@link Poster.post}, for work that must finish even if the node goes.
	 */
	shield(): void;
}

/** The context of an unbound task: it tracks what it reads. */
export interface TaskReader extends TaskContext, Reader {}

/**
 * The context of a spawn bound to one dep. Like a task's, in the
 * development build it belongs to one run (see {@link TaskContext}).
 */
export interface SpawnContext extends EffectContext, Suspender {
	/**
	 * Registers fn to run if the run is revoked: a re-run or a disposal
	 * ends it before it settles. It runs first in the teardown, before
	 * the deferred fns and the cleanups. A run that settles drops its
	 * revoke hooks unrun.
	 * @example
	 * ```ts
	 * c.spawn((c) => {
	 *     const ctrl = new AbortController();
	 *     c.revoke(() => ctrl.abort());
	 *     c.suspend(fetch(c.get(url), { signal: ctrl.signal }), (res) => show(res));
	 * });
	 * ```
	 * @see {@link SpawnContext.shield}, to let the run finish instead.
	 */
	revoke(fn: () => void): void;
	/**
	 * Lets a spawn's run in flight finish. From the call on, while the
	 * run loads, a change no longer ends it: the run settles or fails,
	 * and then runs once more, on the latest values. A change before
	 * the call ends the run as usual. Disposal doesn't wait, nor does
	 * an owner that runs again. A run that never loads has nothing to
	 * hold back.
	 * @example
	 * ```ts
	 * c.spawn((c) => {
	 *     const query = c.get(search);
	 *     c.shield(); // the search in flight shows its results, then one more runs
	 *     c.suspend(api.search(query), (hits) => c.set(results, hits));
	 * });
	 * ```
	 * @see {@link TaskContext.shield}
	 * @see {@link SpawnContext.revoke}
	 */
	shield(): void;
}

/** The context of an unbound spawn: it tracks what it reads. */
export interface SpawnReader extends SpawnContext, Reader {}

declare module "./internal.js" {
	interface Creator {
		/**
		 * Creates a channel: a value that posts write to. Like a signal,
		 * it has no owner.
		 * @param value - its first value
		 * @see {@link Channel}
		 * @see {@link Poster.post}
		 */
		channel<T>(value: T): Channel<T>;
	}

	interface Context {
		/** A channel has no owner: disposing it is up to its maker. */
		dispose(channel: Channel): void;
	}

	interface Factory extends Poster {
		/** A channel has no owner: disposing it is up to its maker. */
		dispose(channel: Channel): void;
		/**
		 * Creates a task: an async compute. Its fn returns the value, a
		 * thenable, or the step of a `c.suspend()`; while it loads, reads
		 * give the previous value. Like a compute, it runs now, and then
		 * only when read after a dependency changed. A re-run revokes the
		 * run in flight, and drops what it waited on.
		 * @param fn - `fn(c, prev)`
		 * @param seed - the value until the first load settles
		 * @param opts - a {@link Mode}
		 * @example
		 * ```ts
		 * const posts = c.task((c) => api.posts(c.get(userId)), []);
		 * ```
		 * @see {@link Task}
		 * @see {@link TaskContext.revoke}
		 */
		task<U>(
			fn: (c: TaskReader, prev: Resolve<U>) => PromiseLike<U> | Step<U> | U | Defect<any>,
			seed?: Resolve<U>,
			opts?: Mode
		): Task<Resolve<U>>;
		/**
		 * Creates a task: an async compute. Its fn returns the value, a
		 * thenable, or the step of a `c.suspend()`; while it loads, reads
		 * give the previous value. A re-run revokes the run in flight.
		 * @see {@link Task}
		 */
		task<U>(fn: (c: TaskReader, prev: U) => U | Defect<any>, seed: U, opts?: Mode): Task<U>;
		/**
		 * Creates a task: an async compute. Its fn returns the value, a
		 * thenable, or the step of a `c.suspend()`; while it loads, reads
		 * give the previous value. A re-run revokes the run in flight.
		 * @see {@link Task}
		 */
		task<U>(
			fn: (c: TaskReader, prev: U | undefined) => U | Defect<any>,
			seed?: U,
			opts?: Mode
		): Task<U>;
		/**
		 * Creates a task: an async compute. Its fn returns the value, a
		 * thenable, or the step of a `c.suspend()`; while it loads, reads
		 * give the previous value. A re-run revokes the run in flight.
		 * A fn that doesn't return its step names U: `c.task<number>(...)`.
		 * @see {@link Task}
		 */
		task<U>(
			fn: (c: TaskReader, prev: U) => void,
			seed?: U,
			opts?: Mode
		): Task<U>;
		/**
		 * Creates a task bound to one dep. Bound to a task, it waits for
		 * each load, and fn runs on the value it settles with: a chain of
		 * tasks needs no check for a value that isn't there yet.
		 * @param dep - the sender it derives from
		 * @param fn - `fn(value, c, prev)`
		 * @example
		 * ```ts
		 * const user = c.task(userId, (id) => api.user(id));
		 * const projects = c.task(user, ({ team }) => api.projects(team));
		 * ```
		 */
		task<T, U>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: TaskContext, prev: Resolve<U>) => PromiseLike<U> | Step<U> | U | Defect<any>,
			seed?: Resolve<U>,
			opts?: Mode
		): Task<Resolve<U>>;
		/**
		 * Creates a task bound to one dep: an async compute. Bound to a
		 * task, it waits for each load, and fn runs on the value it
		 * settles with. A re-run revokes the run in flight.
		 * @see {@link Task}
		 */
		task<T, U>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: TaskContext, prev: U) => U | Defect<any>,
			seed: U,
			opts?: Mode
		): Task<U>;
		/**
		 * Creates a task bound to one dep: an async compute. Bound to a
		 * task, it waits for each load, and fn runs on the value it
		 * settles with. A re-run revokes the run in flight.
		 * @see {@link Task}
		 */
		task<T, U>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: TaskContext, prev: U | undefined) => U | Defect<any>,
			seed?: U,
			opts?: Mode
		): Task<U>;
		/**
		 * Creates a task bound to one dep: an async compute. Bound to a
		 * task, it waits for each load, and fn runs on the value it
		 * settles with. A re-run revokes the run in flight.
		 * A fn that doesn't return its step names U: `c.task<number>(...)`.
		 * @see {@link Task}
		 */
		task<T, U>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: TaskContext, prev: U) => void,
			seed?: U,
			opts?: Mode
		): Task<U>;

		/**
		 * Creates a spawn: an async effect. It runs now and again when
		 * what it reads changes, and can wait with `c.suspend()` or by
		 * returning a thenable. A re-run revokes the run in flight: the
		 * steps it hadn't reached never run.
		 * @param fn - `fn(c, args)`
		 * @param opts - {@link Mode.Stable}, or undefined
		 * @example
		 * ```ts
		 * c.spawn((c) => {
		 *     c.cleanup(() => console.log("previous run cleaned up"));
		 *     c.suspend(fetch(c.get(url)).then((r) => r.json()), (data) => show(data));
		 * });
		 * ```
		 * @see {@link Spawn}
		 * @see {@link SpawnContext.revoke}
		 * @see {@link SpawnContext.shield}
		 */
		spawn(
			fn: (c: SpawnReader) => PromiseLike<unknown> | Step<unknown> | void,
			opts?: Mode.Stable
		): Spawn;
		/**
		 * Creates a spawn that passes `args` to fn, so one shared fn can
		 * serve many spawns. A re-run revokes the run in flight.
		 * @see {@link Spawn}
		 */
		spawn<W>(
			fn: (c: SpawnReader, args: W) => PromiseLike<unknown> | Step<unknown> | void,
			opts?: Mode.Stable,
			args?: W
		): Spawn;
		/**
		 * Creates a spawn bound to one dep. Bound to a task, it waits for
		 * each load, and fn runs on the value it settles with.
		 * @param opts - {@link Mode.Lazy} to wait for the dep's first change
		 */
		spawn<T>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: SpawnContext) => PromiseLike<unknown> | Step<unknown> | void,
			opts?: Mode.Lazy | Mode.Stable
		): Spawn;
		/**
		 * Creates a spawn bound to one dep, that passes `args` to fn.
		 * Bound to a task, it waits for each load.
		 * @see {@link Spawn}
		 */
		spawn<T, W>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: SpawnContext, args: W) => PromiseLike<unknown> | Step<unknown> | void,
			opts: Mode.Lazy | Mode.Stable | undefined,
			args: W
		): Spawn;
	}
}
