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
	DerivedContext,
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
 * reads give the previous value, or the seed before the first load
 * settles. A re-run drops what the old run waited on. Only its fn sets
 * its value.
 * @typeParam T - what it settles with: what a wait on it gives
 * @typeParam S - what a read gives before the first load settles: the
 *     seed's type, `undefined` with no seed, or `never` for a task that
 *     has a value from the start. A bare `Task` or `Task<unknown>` takes any
 *     task
 * @example
 * ```ts
 * const user = c.task(userId, (id, c) =>
 *     fetch(`/api/users/${id}`).then((res) => res.json())
 * );
 * ```
 * @see {@link Factory.task}
 * @see {@link Context.loading}
 */
export interface Task<T = any, S = unknown extends T ? T : never> extends Compute<T | S> {
	/** For the type checker only: what a wait on it gives. */
	readonly [SETTLED]: T;
}

declare const SETTLED: unique symbol;

/**
 * Whether a run that returns R may still be loading when it is read: R
 * holds a step or a thenable.
 */
type Loads<R> = [Extract<R, Step<any> | PromiseLike<any>>] extends [never] ? false : true;

/**
 * What a task shows before its first load settles, besides its value:
 * the seed's type S when the run may load, as Loads tells from what its
 * fn returns, R, or when it is bound to a task, which it waits for (D).
 * A task that never loads has its value from the start: nothing.
 */
export type Seeded<R, S, D = false> = Loads<R> extends true ? S : D extends true ? S : never;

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
 * draft, which loads only while `c.pending()` says so: a wait on one
 * that doesn't is settled at once.
 */
export type AsyncSender<T = any> = Task<T, any> | Channel<T> | Compute<T>;
/**
 * What `c.suspend()` gives for one of its inputs in an array: a
 * sender's or a promise's value, or a plain value as it is. A signal in
 * the array is read when the last of the others settles.
 */
export type Settled<T> = T extends { readonly [SETTLED]: infer U }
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
 * What a run settles with when a fn or a callback returns R: a step's
 * value, what a thenable gives, or R as it is. `void`, what
 * `return c.reject(x)` returns, gives no value: the run fails. A
 * returned `undefined` is a value.
 */
export type Outcome<R> = R extends Step<infer U> ? U : R extends void ? (void extends R ? never : R) : Resolve<R>;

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
	suspend<X extends AsyncSender | PromiseLike<any>>(input: X): Step<Settled<X>>;
	/** Waits on a task, a channel, a compute or a thenable, and runs `onResolve` with its value. */
	suspend<X extends AsyncSender | PromiseLike<any>, R, E = never>(
		input: X,
		onResolve: (value: Settled<X>) => R,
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
export interface TaskContext extends DerivedContext, Suspender {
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
		 * give the previous value, or the seed before the first load
		 * settles. Like a compute, it runs now, and then only when read
		 * after a dependency changed. A re-run revokes the run in flight,
		 * and drops what it waited on.
		 *
		 * Its type follows what fn returns: return the step, and the task
		 * settles with what the last step gives. A fn that can load reads
		 * as the seed's type too, or `undefined` with no seed, until its
		 * first load settles.
		 * @param fn - `fn(c, prev)`: prev is the last value, or the seed
		 * @param seed - the value until the first load settles: with one
		 *     of the value's type, reads give that type from the start
		 * @param opts - a {@link Mode}
		 * @example
		 * ```ts
		 * const posts = c.task((c) => api.posts(c.get(userId)), []); // Task<Post[]>
		 * const user = c.task((c) => c.suspend(api.user(c.get(userId)))); // Task<User, undefined>
		 * ```
		 * @see {@link Task}
		 * @see {@link TaskContext.revoke}
		 */
		task<T>(
			fn: (c: TaskReader, prev: T) => T | Step<T> | PromiseLike<T> | void,
			seed: T & ({} | null),
			opts?: Mode
		): Task<T>;
		/**
		 * Creates a task: an async compute. Its fn returns the value, a
		 * thenable, or the step of a `c.suspend()`. Its type follows what
		 * fn returns; a fn that can load reads as the seed's type too, or
		 * `undefined` with no seed, until its first load settles.
		 * @param fn - `fn(c, prev)`: prev is the last value, or the seed
		 * @param seed - the value until the first load settles
		 * @param opts - a {@link Mode}
		 * @see {@link Task}
		 */
		task<R, S = undefined>(
			fn: (c: TaskReader, prev: Outcome<R> | S) => R,
			seed?: S,
			opts?: Mode
		): Task<Outcome<R>, Seeded<R, S>>;
		/**
		 * Creates a task that settles with T, named: for a fn that doesn't
		 * return its step. With no seed, reads give `undefined` until the
		 * first load settles.
		 * @see {@link Task}
		 */
		task<T>(
			fn: (c: TaskReader, prev: T | undefined) => T | Step<T> | PromiseLike<T> | void,
			seed?: undefined,
			opts?: Mode
		): Task<T, undefined>;
		/**
		 * Creates a task bound to one dep. Bound to a task, it waits for
		 * each load, and fn runs on the value it settles with: a chain of
		 * tasks needs no check for a value that isn't there yet. Until its
		 * first run settles, it reads as the seed, or `undefined`.
		 * @param dep - the sender it derives from
		 * @param fn - `fn(value, c, prev)`
		 * @param seed - the value until the first run settles
		 * @param opts - a {@link Mode}
		 * @example
		 * ```ts
		 * const user = c.task(userId, (id) => api.user(id));
		 * const projects = c.task(user, ({ team }) => api.projects(team));
		 * ```
		 * @see {@link Task}
		 */
		task<X extends ReadonlySignal<any>, T>(
			dep: X,
			fn: (val: Settled<X>, c: TaskContext, prev: T) => T | Step<T> | PromiseLike<T> | void,
			seed: T & ({} | null),
			opts?: Mode
		): Task<T>;
		/**
		 * Creates a task bound to one dep. Bound to a task, it waits for
		 * each load, and fn runs on the value it settles with. Until its
		 * first run settles, it reads as the seed, or `undefined`.
		 * @param dep - the sender it derives from
		 * @param fn - `fn(value, c, prev)`
		 * @param seed - the value until the first run settles
		 * @param opts - a {@link Mode}
		 * @see {@link Task}
		 */
		task<X extends ReadonlySignal<any>, R, S = undefined>(
			dep: X,
			fn: (val: Settled<X>, c: TaskContext, prev: Outcome<R> | S) => R,
			seed?: S,
			opts?: Mode
		): Task<Outcome<R>, Seeded<R, S, X extends { readonly [SETTLED]: any } ? true : false>>;
		/**
		 * Creates a task bound to one dep, its types named: D is the dep's
		 * value, T what the task settles with. With a seed of T, reads
		 * give T from the start.
		 * @see {@link Task}
		 */
		task<D, T>(
			dep: ReadonlySignal<D>,
			fn: (val: D, c: TaskContext, prev: T) => T | Step<T> | PromiseLike<T> | void,
			seed: T,
			opts?: Mode
		): Task<T>;
		/**
		 * Creates a task bound to one dep, its types named: D is the dep's
		 * value, T what the task settles with. With no seed, reads give
		 * `undefined` until the first run settles.
		 * @see {@link Task}
		 */
		task<D, T>(
			dep: ReadonlySignal<D>,
			fn: (val: D, c: TaskContext, prev: T | undefined) => T | Step<T> | PromiseLike<T> | void,
			seed?: undefined,
			opts?: Mode
		): Task<T, undefined>;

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
		spawn<X extends ReadonlySignal<any>>(
			dep: X,
			fn: (val: Settled<X>, c: SpawnContext) => PromiseLike<unknown> | Step<unknown> | void,
			opts?: Mode.Lazy | Mode.Stable
		): Spawn;
		/**
		 * Creates a spawn bound to one dep, that passes `args` to fn.
		 * Bound to a task, it waits for each load.
		 * @see {@link Spawn}
		 */
		spawn<X extends ReadonlySignal<any>, W>(
			dep: X,
			fn: (val: Settled<X>, c: SpawnContext, args: W) => PromiseLike<unknown> | Step<unknown> | void,
			opts: Mode.Lazy | Mode.Stable | undefined,
			args: W
		): Spawn;
	}
}
