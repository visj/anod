/**
 * The async runtime, anod/async: tasks, spawns, channels, suspend and
 * posts. Its declarations add what it installs to the engine's
 * (internal.d.ts): c.task(), c.spawn(), c.channel(), c.post(), a
 * context's revoke() and an effect's shield(). They exist once a program
 * imports "anod" or "anod/async", as the methods do at run time; with
 * "anod/core" alone, they don't.
 */
import type {
	Compute,
	ComputeContext,
	Creator,
	Defect,
	Effect,
	EffectContext,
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
 * An async compute: a value that comes from elsewhere, over time. A
 * plain c.set() is its value from now on, and takes the place of the
 * task's own load, if its fn is loading.
 */
export interface Task<T = any> extends Compute<T> {}

declare const CHANNEL: unique symbol;

/**
 * A channel: a value that posts write to, `c.post(channel, fn)`. It
 * holds its last value, as a signal does, and changes only by writes.
 * While posts to it are in flight it is loading, and shows what they
 * wrote on top of its value. A post that fails takes its writes back,
 * and the channel holds the error until it is written again:
 * `c.error()` gives it, while `c.get()` gives the value with the failed
 * writes taken back. Like a signal, it has no owner.
 */
export interface Channel<T = any> extends Signal<T>, Posted {
	/** For the type checker only: what c.post() targets. */
	readonly [CHANNEL]: T;
}

export interface Spawn extends Effect {}

export type AsyncSender<T = any> = Task<T> | Channel<T>;
/**
 * What suspend() gives for one of its inputs in an array: a sender's or
 * a promise's value, or a plain value as it is. A signal in the array is
 * read when the last of them settles.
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
 * What a callback-form suspend returns, for the type checker only: at run
 * time it is undefined. Return it from the fn or a callback, and the task
 * is typed with the value the steps settle with.
 */
export interface Step<T> {
	readonly [STEP]: T;
}
/**
 * What a run settles with when a callback returns R: a step's value, what
 * a thenable gives, or R as it is.
 */
export type Outcome<R> = R extends Step<infer U> ? U : Resolve<R>;

/**
 * c.post(channel, fn, arg): a write to a channel that takes time. It
 * runs fn(c, arg) now. The channel loads until the post settles, and
 * what fn writes to it is shown at once, on top of its value; settled,
 * those writes are its value for good. If the post fails, they are
 * dropped, and the channel holds the error until it is written again.
 * What fn writes elsewhere is a plain write. A throw in fn is thrown to
 * the caller, as one in an updater of c.set() is: its writes to the
 * channel are dropped, and its plain writes land, as in c.batch().
 *
 * A post ends with what fn does: nothing, and it settles at once; a
 * request made with `c.suspend(request, onResolve, onReject)`, and it
 * ends with its last step; or a thenable it returns, once that settles.
 */
export interface Poster {
	post<T>(channel: Channel<T>, fn: (c: Post) => void | PromiseLike<unknown>): void;
	post<T, A>(channel: Channel<T>, fn: (c: Post, arg: A) => void | PromiseLike<unknown>, arg: A): void;
}

/**
 * The context of one post. A post runs to completion: nothing re-runs
 * or disposes it. It has no owner: its failure is its channel's.
 */
export interface Post extends Writer, Poster, Creator {
	/**
	 * The post's request: `request(resolve, reject)` is called when it is
	 * the post's turn, so the posts to a channel send one at a time, in
	 * the order they started. An async fn returns its answer instead, and
	 * takes no resolve or reject;
	 * a thenable passed instead is a request already sent, whose answer
	 * is taken in the post's turn. Without callbacks, the answer ends the
	 * post. With them, it runs `onResolve`, or `onReject` with a Defect,
	 * as the post's next step: what it writes is the post's, a request it
	 * makes is the next step, and its return ends the post.
	 */
	suspend<T = void>(
		request: Setup<T> | PromiseLike<T>,
		onResolve?: (value: T) => unknown,
		onReject?: (error: Defect) => unknown
	): void;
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
	/** The post's number: posts send in this order. */
	version(): number;
}

/** Anything but a thenable: what a setup may return. */
export type NotThenable = void | undefined | null | string | number | boolean | symbol | bigint | (object & { then?: never });

/**
 * What c.suspend() takes as a plain value, its own result: not a
 * thenable, a fn or a node. A signal is a plain value at run time, but
 * waiting on one is taken for a mistake.
 */
export type Plain = null | undefined | string | number | boolean | symbol | bigint | (object & { then?: never; call?: never; is?: never });

/**
 * The setup form of a wait, for callback APIs: it calls resolve or
 * reject once. What it returns is ignored, and can't be a thenable: an
 * async fn returns its answer instead (Request), so there is one way to
 * answer.
 */
export type Setup<T> = (resolve: (value: T | PromiseLike<T>) => void, reject: (error?: any) => void) => NotThenable;

/** A request: an async fn, or any fn that returns a thenable. Its answer is the wait's. */
export type Request<T> = () => PromiseLike<T>;

/**
 * c.suspend(): waits on a task, a thenable, an array of them, or a setup,
 * and runs the run's next step with what it gives. Without callbacks,
 * the run ends with that. With them, `onResolve`, or `onReject` with a
 * Defect, is the run's next step: it reads and subscribes as the fn
 * does, its writes land when it returns, a suspend it makes is the step
 * after, and what it returns settles the run (a thenable is adopted).
 * A step runs only while its run is current: a re-run or a disposal
 * drops it. Return the step to type the run's value.
 */
export interface Suspender {
	suspend<T>(input: AsyncSender<T> | PromiseLike<T>): Step<T>;
	suspend<T, R, E = never>(
		input: AsyncSender<T> | PromiseLike<T>,
		onResolve: (value: T) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	/* A setup before a request: in this order, resolve keeps its type. */
	suspend<T, R, E = never>(
		setup: Setup<T>,
		onResolve: (value: T) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T, R, E = never>(
		request: Request<T>,
		onResolve: (value: T) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T extends readonly unknown[]>(
		inputs: [...T]
	): Step<{ [K in keyof T]: Settled<T[K]> }>;
	suspend<T extends readonly unknown[], R, E = never>(
		inputs: [...T],
		onResolve: (values: { [K in keyof T]: Settled<T[K]> }) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T = any>(setup: Setup<T>): Step<T>;
	suspend<T>(request: Request<T>): Step<T>;
	/* A plain value is its own result: anything but a thenable or a fn. */
	suspend<T extends Plain, R, E = never>(
		value: T,
		onResolve: (value: T) => R,
		onReject?: (error: Defect) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T extends Plain>(value: T): Step<T>;
}

/** Bound task callback context. It belongs to one activation of the task. */
export interface TaskContext extends ComputeContext, Suspender {
	/**
	 * Whether this run is still the node's current one: false once the
	 * node has run again, a write took the place of its load, or it was
	 * disposed. Once it is false, the context throws, except for
	 * current(), peek(), suspend() (a wait that never resumes),
	 * cleanup(), defer() and revoke() (their fn runs at once) and
	 * version() (-1).
	 */
	current(): boolean;
	/**
	 * Registers fn to run if the run is revoked: a re-run or a disposal
	 * ends it before it settles, or, on a lazy task, a change ends it
	 * while nothing reads the task. It runs before the deferred fns and
	 * the cleanups. A run that settles drops its revoke hooks unrun, and
	 * one registered after the run settled is dropped. To abort a fetch:
	 * `const ctrl = new AbortController(); c.revoke(() => ctrl.abort());`
	 */
	revoke(fn: () => void): void;
	/**
	 * A shield, from the call on: while the run loads, a change does
	 * not end it; the run settles or fails, its readers and waiters see
	 * what it landed, and then it runs once more. Its disposal does not
	 * wait, nor does an owner that runs again, which disposes it.
	 */
	shield(): void;
}

/** Unbound task callback context. */
export interface TaskReader extends TaskContext, Reader {}

/** Bound spawn callback context. It belongs to one activation of the spawn. */
export interface SpawnContext extends EffectContext, Suspender {
	/**
	 * Whether this run is still the node's current one: false once the
	 * node has run again, a write took the place of its load, or it was
	 * disposed. Once it is false, the context throws, except for
	 * current(), peek(), suspend() (a wait that never resumes),
	 * cleanup(), defer() and revoke() (their fn runs at once) and
	 * version() (-1).
	 */
	current(): boolean;
	/**
	 * Registers fn to run if the run is revoked: a re-run or a disposal
	 * ends it before it settles, or, on a lazy task, a change ends it
	 * while nothing reads the task. It runs before the deferred fns and
	 * the cleanups. A run that settles drops its revoke hooks unrun, and
	 * one registered after the run settled is dropped. To abort a fetch:
	 * `const ctrl = new AbortController(); c.revoke(() => ctrl.abort());`
	 */
	revoke(fn: () => void): void;
}

/** Unbound spawn callback context. */
export interface SpawnReader extends SpawnContext, Reader {}

declare module "./internal.js" {
	interface Creator {
		/**
		 * Creates a channel: a value that posts write to, `c.post(channel,
		 * fn)`. Like a signal, it has no owner.
		 */
		channel<T>(value: T): Channel<T>;
	}

	interface Context {
		/** A channel has no owner: disposing it is up to its maker. */
		dispose(channel: Channel): void;
	}

	interface EffectContext {
		/**
		 * Shields the current activation, from the call on: while the run
		 * loads, a change does not end it; the run settles or fails, and
		 * then runs once more. Its disposal does not wait, nor does an
		 * owner that runs again, which disposes it. A shield of a run that
		 * never loads holds nothing back.
		 */
		shield(): void;
	}

	interface Factory extends Poster {
		/** A channel has no owner: disposing it is up to its maker. */
		dispose(channel: Channel): void;
		// Unbound task
		task<U>(
			fn: (c: TaskReader, prev: Resolve<U>) => PromiseLike<U> | Step<U> | U | Defect<any>,
			seed?: Resolve<U>,
			opts?: Mode
		): Task<Resolve<U>>;
		/** A fn that returns its value at once. */
		task<U>(fn: (c: TaskReader, prev: U) => U | Defect<any>, seed: U, opts?: Mode): Task<U>;
		task<U>(
			fn: (c: TaskReader, prev: U | undefined) => U | Defect<any>,
			seed?: U,
			opts?: Mode
		): Task<U>;
		/** A callback-form fn that doesn't return its step: name U. */
		task<U>(
			fn: (c: TaskReader, prev: U) => void,
			seed?: U,
			opts?: Mode
		): Task<U>;
		// Bound task
		task<T, U>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: TaskContext, prev: Resolve<U>) => PromiseLike<U> | Step<U> | U | Defect<any>,
			seed?: Resolve<U>,
			opts?: Mode
		): Task<Resolve<U>>;
		task<T, U>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: TaskContext, prev: U) => U | Defect<any>,
			seed: U,
			opts?: Mode
		): Task<U>;
		task<T, U>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: TaskContext, prev: U | undefined) => U | Defect<any>,
			seed?: U,
			opts?: Mode
		): Task<U>;
		task<T, U>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: TaskContext, prev: U) => void,
			seed?: U,
			opts?: Mode
		): Task<U>;

		// Unbound spawn
		spawn(
			fn: (c: SpawnReader) => PromiseLike<unknown> | Step<unknown> | void,
			opts?: Mode.Stable
		): Spawn;
		spawn<W>(
			fn: (c: SpawnReader, args: W) => PromiseLike<unknown> | Step<unknown> | void,
			opts?: Mode.Stable,
			args?: W
		): Spawn;
		// Bound spawn
		spawn<T>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: SpawnContext) => PromiseLike<unknown> | Step<unknown> | void,
			opts?: Mode.Lazy | Mode.Stable
		): Spawn;
		spawn<T, W>(
			dep: ReadonlySignal<T>,
			fn: (val: T, c: SpawnContext, args: W) => PromiseLike<unknown> | Step<unknown> | void,
			opts: Mode.Lazy | Mode.Stable | undefined,
			args: W
		): Spawn;
	}
}

