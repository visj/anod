/**
 * The full surface of anod, for libraries that build on its engine:
 * everything "anod" exports, plus the node constructors, the flags an
 * extension needs and the steps the factories take to start a node. "anod"
 * re-exports a selection of these.
 *
 * Nodes are ES5 constructors, so a derived type initializes itself with
 * the base constructor and inherits its prototype:
 *
 *     function Derived(opts, fn, dep1, owner, args) {
 *         Effect.call(this, opts, fn, dep1, owner, args);
 *     }
 *     Derived.prototype = Object.create(Effect.prototype);
 */

export type Resolve<T> =
	T extends Promise<infer U>
		? U
		: T extends AsyncIterable<infer U>
			? U
			: T extends AsyncIterator<infer U, any, any>
				? U
				: T;

/* Sender flags (bits 0-6) — readable on any Sender (Signal or Compute).
 * Bits 7+ on a plain Signal are free for extension, except FLAG_VISIT,
 * a scratch mark the engine sets and clears within one call. */
export declare const FLAG_STALE: number;
export declare const FLAG_PENDING: number;
export declare const FLAG_SCHEDULED: number;
export declare const FLAG_DISPOSED: number;
export declare const FLAG_ERROR: number;
export declare const FLAG_MUTABLE: number;

/* Receiver flags (bits 7+): only those an extension needs. A node that
 * registers its deps carries FLAG_TRACKING, and FLAG_SETUP while its
 * first run links them; a task or a spawn carries FLAG_ASYNC. A node
 * made by hand that is bound to one dep carries FLAG_BOUND, and
 * FLAG_SINGLE while that dep is its only one. A locked effect carries
 * FLAG_SHIELD, and a swept node, whose disposal is under way,
 * FLAG_DISPOSING. The other bits are internal, and may move. */
export declare const FLAG_SETUP: number;
export declare const FLAG_TRACKING: number;
export declare const FLAG_ASYNC: number;
export declare const FLAG_BOUND: number;
export declare const FLAG_SHIELD: number;
export declare const FLAG_SINGLE: number;
export declare const FLAG_DISPOSING: number;
export declare const TYPE_OWNER: number;
export declare const TYPE_SENDER: number;
export declare const TYPE_RECEIVER: number;
/** A scratch mark on any node, set and cleared within one engine call:
 *  cycle checks and the dedupe passes of an async settle. */
export declare const FLAG_VISIT: number;

/* The brands are private: `export {}` keeps the declarations below
 * that are not exported out of the module. */
export {};
/**
 * The creation options, fixed once the node is created. Pass one in a
 * factory's `opts`, or several joined with `|`: `Mode.Lazy | Mode.Stable`.
 * A joined set is typed as a number, so each factory checks a single
 * option only.
 */
export declare enum Mode {
	/**
	 * Skips the node's first run: a compute or a task runs when it is
	 * first read, and a bound effect when its dep first changes.
	 */
	Lazy = 1024,
	/**
	 * Tracks dependencies on the first run only. Later runs read through
	 * `c.get()` without subscribing. A bound node is always stable.
	 */
	Stable = 2048,
	/** A compute re-runs as soon as a dependency changes, instead of when it is read. */
	Eager = 8388608
}

/**
 * The states `is()` answers for. An extension can also read TRACKING,
 * from "anod/internal".
 */
export declare enum Status {
	/** The node has been disposed. */
	Disposed = 8,
	/** The node waits on async work. */
	Loading = 512,
	/** The node's value is a Defect. */
	Error = 16
}

/** The type of a Defect, in order of severity: Defect.Refuse, Defect.Panic or Defect.Fatal. */
export type DefectType = 1 | 2 | 4;

/**
 * An error in the signal graph, of type Defect.Refuse, Defect.Panic or
 * Defect.Fatal. It holds any value: pass an `Error` when you want a
 * stack. Check for one with `instanceof Defect`; fail a node by
 * throwing, or through `c.refuse()` and `c.fatal()`.
 *
 * A node's Defect is single: `inner` is null. Where errors leave anod,
 * from a write, `dispose()`, `root()`, `c.batch()` or a flush, several are
 * joined into one Defect for the main error, the first of the highest
 * type, and `inner` holds the others, in order.
 */
export declare class Defect<T = unknown> {
	/** An expected failure: what `c.refuse()` makes. */
	static readonly Refuse: 1;
	/** Anything thrown that was not a Defect: a bug. */
	static readonly Panic: 2;
	/** Ends the tree: what `c.fatal()` makes. */
	static readonly Fatal: 4;
	constructor(error: T, type: DefectType);
	type: DefectType;
	error: T;
	inner: Defect[] | null;
}

/**
 * The node registers the deps it reads: not a Mode.Stable or bound node, nor
 * a disposed one. For extensions: "anod" doesn't export it.
 */
export declare const TRACKING: Status;


declare const VALUE: unique symbol;

/** A node that holds a value: read it with c.get() or c.peek(). */
export interface ReadonlySignal<T = any> {
	/** For the type checker only: what c.get() gives. */
	readonly [VALUE]: T;
	/** Whether the node has `flag` set: a state. */
	is(status: Status): boolean;
}

declare const WRITABLE: unique symbol;

/** A signal: c.set() writes it. */
export interface Signal<T = any> extends ReadonlySignal<T> {
	/** For the type checker only: what c.set() takes. */
	readonly [WRITABLE]: T;
}

export interface SignalConstructor {
	new <T>(value: T): Signal<T>;
	call<T>(self: Signal<T>, value: T): void;
	readonly prototype: Signal;
}

export declare var Signal: SignalConstructor;

/**
 * A derived value. c.set() writes it too: the write overrides what the
 * fn derived, until a dependency changes and the fn runs again, with
 * the written value as its `prev`. A compute that is out of date runs
 * once before it is written, as for a read.
 */
declare const RECEIVER: unique symbol;

export interface Compute<T = any> extends ReadonlySignal<T> {
	/** For the type checker only: what c.set() takes. */
	readonly [WRITABLE]: T;
	/** For the type checker only: what c.refresh() takes. */
	readonly [RECEIVER]: true;
	cleanup(fn: () => void): void;
}

/** Pass `null` as `dep1` for an unbound compute, or a sender to bind it. */
export interface ComputeConstructor {
	new <U>(
		fn: (c: ComputeReader, prev: U | undefined) => U,
		opts: number,
		dep1: null,
		seed?: U
	): Compute<U>;
	new <T, U>(
		fn: (val: T, c: ComputeContext, prev: U | undefined) => U,
		opts: number,
		dep1: ReadonlySignal<T>,
		seed?: U
	): Compute<U>;
	call<U>(
		self: Compute<U>,
		fn: (c: ComputeReader, prev: U | undefined) => U,
		opts: number,
		dep1: null,
		seed?: U
	): void;
	call<T, U>(
		self: Compute<U>,
		fn: (val: T, c: ComputeContext, prev: U | undefined) => U,
		opts: number,
		dep1: ReadonlySignal<T>,
		seed?: U
	): void;
	readonly prototype: Compute;
}

export declare var Compute: ComputeConstructor;

/**
 * An async compute: a value that comes from elsewhere, over time. A
 * plain c.set() is its value from now on. It takes the place of the
 * task's own load, if its fn is loading, and never of a post: while
 * posts are unsettled it joins their order. A post's c.set() is shown
 * on top of the task's value until the post settles (see Post); the
 * task is loading meanwhile, and does not run until every post that
 * wrote it has settled.
 */
export interface Task<T = any> extends Compute<T> {}

export interface Root {
	/** Whether the node has `flag` set: a creation option or a state. */
	is(status: Status): boolean;
	/**
	 * A handler that returns has handled the error. One that throws passes
	 * what it throws on, to the next handler and up the owners.
	 */
	recover(fn: (error: Defect) => void): void;
	cleanup(fn: () => void): void;
}

export interface RootConstructor {
	new (): Root;
	call(self: Root): void;
	readonly prototype: Root;
}

export declare var Root: RootConstructor;

export interface Effect extends Root {
	/** For the type checker only: what c.refresh() takes. */
	readonly [RECEIVER]: true;
}

/** Pass `null` as `dep1` for an unbound effect, or a sender to bind it. */
export interface EffectConstructor {
	new <W = undefined>(
		opts: number,
		fn: (c: EffectReader, args: W) => void,
		dep1: null,
		owner: Owner | null,
		args?: W
	): Effect;
	new <T, W = undefined>(
		opts: number,
		fn: (val: T, c: EffectContext, args: W) => void,
		dep1: ReadonlySignal<T>,
		owner: Owner | null,
		args?: W
	): Effect;
	call<W = undefined>(
		self: Effect,
		opts: number,
		fn: (c: EffectReader, args: W) => void,
		dep1: null,
		owner: Owner | null,
		args?: W
	): void;
	call<T, W = undefined>(
		self: Effect,
		opts: number,
		fn: (val: T, c: EffectContext, args: W) => void,
		dep1: ReadonlySignal<T>,
		owner: Owner | null,
		args?: W
	): void;
	readonly prototype: Effect;
}

export declare var Effect: EffectConstructor;

export interface Spawn extends Effect {}

/**
 * The slimmest receiver, made by `c.on()`: it calls its fn with its
 * dep's value and its args when the dep changes, and nothing else. It
 * has no context, tracks no reads, and owns nothing; the root or effect
 * that creates it disposes it and recovers its errors.
 */
export interface Action {
	/** For the type checker only: what c.refresh() takes. */
	readonly [RECEIVER]: true;
	/** Whether the node has `flag` set: a state. */
	is(status: Status): boolean;
}

export interface ActionConstructor {
	new <T, W = undefined>(
		fn: (val: T, args: W) => void,
		dep1: ReadonlySignal<T>,
		owner: Owner | Clock,
		args?: W
	): Action;
	call<T, W = undefined>(
		self: Action,
		fn: (val: T, args: W) => void,
		dep1: ReadonlySignal<T>,
		owner: Owner | Clock,
		args?: W
	): void;
	readonly prototype: Action;
}

export declare var Action: ActionConstructor;

/** Async coordination state of a node, allocated on first use. */
export interface Channel {}

export interface ChannelConstructor {
	new (): Channel;
	call(self: Channel): void;
	readonly prototype: Channel;
}

export declare var Channel: ChannelConstructor;

export type Sender<T = any> = Signal<T> | Compute<T> | Task<T>;
/** What a contextual set() writes to: a signal, a compute or a task. */
export type Writable<T = any> = Signal<T> | Compute<T>;
export type AsyncSender<T = any> = Task<T>;
/**
 * What suspend() gives for one of its inputs: a sender's or a promise's
 * value, or a plain value as it is.
 */
export type Settled<T> = T extends AsyncSender<infer U>
	? U
	: T extends PromiseLike<infer U>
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
 * a promise or async iterable gives, or R as it is.
 */
export type Outcome<R> = R extends Step<infer U> ? U : Resolve<R>;
export type Receiver = Compute | Effect | Action;
export type Owner = Root | Effect;
export type Disposer = Sender | Receiver | Root;
/** What c.dispose() takes: an owned node, or a root. */
export type Disposable = Compute | Effect | Action | Root;
/** What c.refresh() takes. */
export type Refreshable = Compute | Effect | Action;

/**
 * Base context available on compute, task, effect and spawn callbacks:
 * contextual set, cleanups, loading/error checks, is(), and the
 * activation's version and controller.
 */
/**
 * c.set(): the one way to write. In a run, after an await, or in a
 * root's fn, the write lands in the next tick; from outside any run, it
 * lands before c.set() returns. An updater runs at once, on the value
 * the writes queued before it leave.
 */
export interface Writer {
	/**
	 * Reads a sender without subscribing to it. A compute that is out of
	 * date runs first, and a failed one gives its Defect. Every context
	 * has it, an ended one too.
	 */
	peek<T>(sender: ReadonlySignal<T>): T;
	set<T>(sender: Writable<T>, value: T | ((prev: T) => T)): void;
	/**
	 * A write without a new value, for a value changed in place: every
	 * subscriber runs again. It lands as c.set() does.
	 */
	touch(sender: ReadonlySignal): void;
	/**
	 * Runs fn, and its writes land together when it returns. In a run, or
	 * in a step after an await, they do already; from outside one, as in
	 * a listener, it is a transaction of its own. Returns what fn returns.
	 * On an ended context it throws, and fn never runs.
	 */
	batch<R>(fn: (c: this) => R): R;
}

/**
 * c.touch(sender, fn): changes the value in place, and notifies. fn
 * gets what a read would now, the writes queued for it included, and
 * runs at once. A post has none: a failed post can't take a change made
 * in place back.
 */
export interface Toucher extends Writer {
	touch(sender: ReadonlySignal): void;
	touch<T>(sender: ReadonlySignal<T>, fn: (value: T) => void): void;
}

/**
 * c.post(fn, arg): a write that takes time. It runs fn(c, arg) now.
 * What fn writes to a task is shown at once, on top of the task's value,
 * and is the task's value for good once the post settles; if the post
 * fails, its writes are dropped, and the error goes to the recover
 * handlers of the owner that posted, or is thrown by the flush.
 *
 * A post ends with what fn does: nothing, and it settles at once; a
 * request made with `c.suspend(fn)`, and it ends when the request does;
 * or a promise it returns, as an async fn does.
 */
export interface Poster {
	post(fn: (c: Post) => void | PromiseLike<unknown>): void;
	post<A>(fn: (c: Post, arg: A) => void | PromiseLike<unknown>, arg: A): void;
}

/**
 * The context of one post. A post runs to completion: nothing re-runs
 * or disposes it.
 */
export interface Post extends Writer, Poster {
	/**
	 * The post's request: `request(resolve, reject)` is called when it is
	 * the post's turn, so posts that write the same task send one at a
	 * time, in the order they started. A promise it returns is adopted.
	 * In a fn that returned no promise, the request's outcome ends the
	 * post. Otherwise await what this returns.
	 */
	suspend<T = void>(
		request: (resolve: (value: T) => void, reject: (error?: any) => void) => void | PromiseLike<T>
	): Promise<T>;
	/** A promise is a request already sent: it is returned as it is. */
	suspend<T>(promise: PromiseLike<T>): PromiseLike<T>;
	/** The post's number: posts send in this order. */
	version(): number;
}

export interface Context extends Toucher {
	/** Whether anything this node has read in its current run is loading. */
	loading(): boolean;
	/** Whether a sender, or any of several, is loading. Subscribes to them. */
	loading(senders: ReadonlySignal | ReadonlySignal[]): boolean;
	/** The sender's Defect, or null. Subscribes to it, and never throws for it. */
	error(sender: ReadonlySignal): Defect | null;
	/** Runs before the next run, and on disposal. */
	cleanup(fn: () => void): void;
	/** Whether this node has `flag` set: a state. */
	is(status: Status): boolean;
	/**
	 * Runs `node`, or this node, again, as if a dependency had changed:
	 * for a value derived from outside the graph. Called during a run, it
	 * runs once the run is done; in a step after an await, once the step
	 * ends.
	 */
	refresh(node?: Refreshable): void;
	/**
	 * Disposes `node`, or this node, as `c.dispose()` on the global `c`
	 * does. In a step after an await, it takes effect when the step ends,
	 * with the step's writes. On an ended context it throws.
	 */
	dispose(node?: Disposable, force?: boolean): Promise<void>;
	/**
	 * The run's number: a new one each time the node runs, larger than
	 * the last. A cleanup gets its own run's, a re-run's teardown or a
	 * disposal's. -1 once the context has ended.
	 */
	version(): number;
	controller(): AbortController;
	/**
	 * Writes that never run this node again. fn runs once the flush this
	 * node ran in has drained, before the write that started it returns,
	 * and what it writes lands together: the change reaches every other
	 * reader, but not this node, whether it reads what was written or a
	 * compute over it. A change from anywhere else runs it, and it then
	 * reads its own writes. Dropped if this node has run again or was
	 * disposed by then. Read with c.peek() in fn.
	 */
	guard(fn: (c: this) => void): void;
}

/** Dependency tracking: get() reads and subscribes. */
export interface Reader {
	get<T>(sender: ReadonlySignal<T>): T;
}

/** Bound compute callback context. */
export interface ComputeContext extends Context {
	equal(equal?: boolean): void;
	/**
	 * Fails the compute with a Defect.Refuse without throwing: return what it
	 * returns. Given a Defect, it keeps it.
	 */
	refuse<E>(val: E): Defect<E>;
	/** Runs fn at the end of this run, as an effect's finalize does. */
	finalize(fn: () => void): void;
}

/** Unbound compute callback context. */
export interface ComputeReader extends ComputeContext, Reader {}

/** Root callback context — owned factories + lifecycle. */
export interface RootContext extends Factory {
	cleanup(fn: () => void): void;
	/**
	 * A handler that returns has handled the error. One that throws passes
	 * what it throws on, to the next handler and up the owners.
	 */
	recover(fn: (error: Defect) => void): void;
	/**
	 * Ends this owner's tree at once: no handler is asked, nothing in it
	 * runs again, and the flush disposes it and throws a `Defect` of type Defect.Fatal. Given
	 * a Defect, it escalates its error.
	 */
	fatal(val: unknown): never;
	/** Whether this node has `flag` set: a state. */
	is(status: Status): boolean;
}

/** Bound effect callback context. */
export interface EffectContext extends RootContext, Context {
	finalize(fn: () => void): void;
	/**
	 * Shields the current activation, from the call on. A soft shield, by
	 * default: while the run loads, a change does not end it; the run
	 * settles or fails, and then runs once more. Its disposal does not
	 * wait, nor does an owner that runs again, which disposes it. With
	 * `true`, the run goes to completion: its re-run and disposal, and
	 * those of every owner above it, wait until it ends. Only
	 * `dispose(true)` ends it early. A soft shield of a run that never
	 * loads holds nothing back.
	 */
	shield(hard?: boolean): void;
}

/** Unbound effect callback context. */
export interface EffectReader extends EffectContext, Reader {}

/**
 * A generator run: anod drives the generator a task's or a spawn's fn
 * returns. `yield x` waits on x, as c.suspend(x) does, and evaluates to
 * what x gives; a failure is thrown in at the yield, as a Defect. What it
 * returns settles the run. A re-run or a disposal returns the generator,
 * so its finally blocks run.
 */
export interface Waiter {
	/**
	 * `yield* c.wait(x)` is `yield x`, typed by x: TypeScript gives every
	 * bare yield in a generator one type.
	 */
	wait<T extends readonly unknown[]>(
		inputs: [...T]
	): Generator<unknown, { [K in keyof T]: Settled<T[K]> }, any>;
	wait<T>(input: T): Generator<unknown, Settled<T>, any>;
}

/** What a generator fn may return: a value, or a promise to adopt. */
export type Run<U> = Generator<unknown, U | PromiseLike<U>, any>;

/** Bound task callback context. It belongs to one activation of the task. */
export interface TaskContext extends ComputeContext, Waiter {
	/**
	 * Whether this run is still the node's current one: false once the
	 * node has run again, a write took the place of its load, or it was
	 * disposed. Once it is false, the context throws, except for
	 * current(), peek(), suspend() (an await that never resumes),
	 * controller() (an aborted one), cleanup() and finalize() (their fn
	 * runs at once) and version() (-1).
	 */
	current(): boolean;
	/**
	 * A soft shield, from the call on: while the run loads, a change does
	 * not end it; the run settles or fails, its readers and waiters see
	 * what it landed, and then it runs once more. Its disposal does not
	 * wait, nor does an owner that runs again, which disposes it. A task
	 * only produces data, so it takes no other shield.
	 */
	shield(): void;
	suspend<T>(promise: PromiseLike<T>): Promise<T>;
	suspend<T>(sender: AsyncSender<T>): Promise<T>;
	/**
	 * Waits through callbacks. A suspend made in a callback is the run's
	 * next step, and a promise a callback returns is adopted. Return the
	 * step to type the run's value.
	 */
	suspend<T, R, E = never>(
		input: AsyncSender<T> | PromiseLike<T>,
		onResolve: (value: T) => R,
		onReject?: (error: any) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T extends readonly unknown[]>(
		inputs: [...T]
	): Promise<{ [K in keyof T]: Settled<T[K]> }>;
	suspend<T extends readonly unknown[], R, E = never>(
		inputs: [...T],
		onResolve: (values: { [K in keyof T]: Settled<T[K]> }) => R,
		onReject?: (error: any) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T = any>(
		fn: (resolve: (value?: T) => void, reject: (error?: any) => void) => void
	): Step<T>;
}

/** Unbound task callback context. */
export interface TaskReader extends TaskContext, Reader {}

/** Bound spawn callback context. It belongs to one activation of the spawn. */
export interface SpawnContext extends EffectContext, Waiter {
	/**
	 * Whether this run is still the node's current one: false once the
	 * node has run again, a write took the place of its load, or it was
	 * disposed. Once it is false, the context throws, except for
	 * current(), peek(), suspend() (an await that never resumes),
	 * controller() (an aborted one), cleanup() and finalize() (their fn
	 * runs at once) and version() (-1).
	 */
	current(): boolean;
	suspend<T>(promise: PromiseLike<T>): Promise<T>;
	suspend<T>(sender: AsyncSender<T>): Promise<T>;
	/**
	 * Waits through callbacks. A suspend made in a callback is the run's
	 * next step, and a promise a callback returns is adopted. Return the
	 * step to type the run's value.
	 */
	suspend<T, R, E = never>(
		input: AsyncSender<T> | PromiseLike<T>,
		onResolve: (value: T) => R,
		onReject?: (error: any) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T extends readonly unknown[]>(
		inputs: [...T]
	): Promise<{ [K in keyof T]: Settled<T[K]> }>;
	suspend<T extends readonly unknown[], R, E = never>(
		inputs: [...T],
		onResolve: (values: { [K in keyof T]: Settled<T[K]> }) => R,
		onReject?: (error: any) => E
	): Step<Outcome<R> | Outcome<E>>;
	suspend<T = any>(
		fn: (resolve: (value?: T) => void, reject: (error?: any) => void) => void
	): Step<T>;
}

/** Unbound spawn callback context. */
export interface SpawnReader extends SpawnContext, Reader {}

/** Base factory — unowned node creation. Root and Effect extend this. */
export interface Factory extends Toucher, Poster {
	/**
	 * Disposes a node and everything it owns. A shielded effect under it
	 * (`c.shield(true)`), or a continuation that a suspend let through,
	 * makes the disposal wait until that ends; `force` ends them and
	 * disposes now. The promise resolves once the teardown has run, its
	 * last cleanup included: await it before reusing what the tree held.
	 * It never rejects. Called during a run, the node is disposed once
	 * the run is done. Without a node, a node's context or a root means
	 * its own; the global `c` has none.
	 */
	dispose(node?: Disposable, force?: boolean): Promise<void>;
	/**
	 * Runs a compute, effect or action again, as if a dependency had
	 * changed: for a value derived from outside the graph. Without a
	 * node, a node's context means its own.
	 */
	refresh(node?: Refreshable): void;
	/**
	 * Reads a sender. In a run it subscribes; on the global `c` and on a
	 * root, which track nothing, it reads as `c.peek()` does. Code that
	 * takes a context can read through `c.get()` whichever it is given.
	 */
	get<T>(sender: ReadonlySignal<T>): T;
	// Unbound compute
	compute<U>(fn: (c: ComputeReader) => U): Compute<U>;
	compute<U>(fn: (c: ComputeReader, prev: U) => U, seed: U, opts?: Mode): Compute<U>;
	compute<U>(
		fn: (c: ComputeReader, prev: U | undefined) => U,
		seed?: U,
		opts?: Mode
	): Compute<U>;
	// Bound compute
	compute<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext) => U
	): Compute<U>;
	compute<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext, prev: U) => U,
		seed: U
	): Compute<U>;
	compute<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext, prev: U | undefined) => U,
		seed?: U,
		opts?: Mode
	): Compute<U>;

	// Unbound task
	task<U>(
		fn: (c: TaskReader, prev: Resolve<U>) => Promise<U> | Step<U>,
		seed?: Resolve<U>,
		opts?: Mode
	): Task<Resolve<U>>;
	/** A fn that returns its value at once. */
	task<U>(fn: (c: TaskReader, prev: U) => U, seed: U, opts?: Mode): Task<U>;
	/** A generator fn: anod drives it (Waiter). */
	task<U>(
		fn: (c: TaskReader, prev: U | undefined) => Run<U>,
		seed?: U,
		opts?: Mode
	): Task<U>;
	task<U>(
		fn: (c: TaskReader, prev: U | undefined) => U,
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
		fn: (val: T, c: TaskContext, prev: Resolve<U>) => Promise<U> | Step<U>,
		seed?: Resolve<U>,
		opts?: Mode
	): Task<Resolve<U>>;
	task<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: TaskContext, prev: U) => U,
		seed: U,
		opts?: Mode
	): Task<U>;
	task<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: TaskContext, prev: U | undefined) => Run<U>,
		seed?: U,
		opts?: Mode
	): Task<U>;
	task<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: TaskContext, prev: U | undefined) => U,
		seed?: U,
		opts?: Mode
	): Task<U>;
	task<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: TaskContext, prev: U) => void,
		seed?: U,
		opts?: Mode
	): Task<U>;
	/**
	 * A task made from a value, with no fn: only writes change it. A
	 * post's write is shown on top of it until the post settles, and is
	 * dropped if the post fails. A function or a node can't be the value:
	 * wrap it, `c.task(() => fn)`.
	 */
	task<T>(value: T extends Function | ReadonlySignal ? never : T): Task<T>;

	// Unbound effect
	effect(fn: (c: EffectReader) => void, opts?: Mode.Stable): Effect;
	effect<W>(
		fn: (c: EffectReader, args: W) => void,
		opts?: Mode.Stable,
		args?: W
	): Effect;
	// Bound effect
	effect<T>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: EffectContext) => void,
		opts?: Mode.Lazy | Mode.Stable
	): Effect;

	// Unbound spawn
	spawn(
		fn: (c: SpawnReader) => Promise<void> | Step<unknown> | Run<unknown> | void,
		opts?: Mode.Stable
	): Spawn;
	spawn<W>(
		fn: (c: SpawnReader, args: W) => Promise<void> | Step<unknown> | Run<unknown> | void,
		opts?: Mode.Stable,
		args?: W
	): Spawn;
	// Bound spawn
	spawn<T>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: SpawnContext) => Promise<void> | Step<unknown> | Run<unknown> | void,
		opts?: Mode.Lazy | Mode.Stable
	): Spawn;

	/**
	 * Calls fn with the dep's value and args now, and again each time the
	 * dep changes. fn gets no context and its reads are not tracked.
	 */
	on<T>(dep: ReadonlySignal<T>, fn: (val: T) => void): Action;
	on<T, W>(dep: ReadonlySignal<T>, fn: (val: T, args: W) => void, args: W): Action;
}

/** Unowned factory — nodes created through it live until GC or dispose. */
export interface Clock extends Factory {}

export interface ClockConstructor {
	new (): Clock;
	call(self: Clock): void;
	readonly prototype: Clock;
}

export declare var Clock: ClockConstructor;

/** The global context: creates unowned nodes. */
export declare const c: Factory;

/* What the factories do once a node is constructed: connect() a bound
 * node to its dep, addOwned() it to an owning root or effect, then run it
 * with startCompute() or startEffect() (an action too). An effect also
 * takes its owner's level + 1. root() is startRoot() on
 * a new Root.
 *
 * connect() links receiver into send's subscribers and returns the slot
 * the link took there. A bound node links its dep with depslot -1 and
 * keeps the slot it gets back, so that the link can be undone:
 * `node._dep1slot = connect(dep, node, -1)`. */
export declare function connect(send: Sender, receiver: Receiver, depslot: number): number;
export declare function addOwned(owner: Owner, child: Receiver): void;
export declare function startRoot(root: Root, fn: (c: RootContext) => void): void;
export declare function startCompute(node: Compute): void;
export declare function startEffect(node: Effect | Action): void;

export declare function signal<T>(value: T): Signal<T>;
export declare function root(fn: (c: RootContext) => void): Root;
export declare function flush(): void;
