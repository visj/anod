/**
 * anod/internal: the engine, for libraries built on anod. It exports
 * everything "anod/core" does, plus the node constructors, the flags a
 * node made by hand needs, and the steps the factories take to start
 * one. An app imports "anod". A plugin imports this when the factories
 * aren't enough: a node type of its own, nodes made without a context,
 * or errors it catches outside any run.
 *
 * The async runtime's declarations, and what it adds to these, are in
 * async.d.ts: they exist once a program imports "anod" or "anod/async".
 *
 * Fields that start with `_` are the engine's. They are not declared
 * here and change between versions; the one a plugin writes is named
 * where it is needed (see {@link connect}).
 *
 * @example
 * Nodes are ES5 constructors, so a node type of its own calls the base
 * constructor and inherits its prototype:
 * ```js
 * function Derived(opts, fn, dep1, owner, args) {
 *     Effect.call(this, opts, fn, dep1, owner, args);
 * }
 * Derived.prototype = Object.create(Effect.prototype);
 * ```
 *
 * @packageDocumentation
 */

/* Sender flags (bits 0-6), readable on any Signal or Compute. Bits 7
 * and up on a plain Signal are free for a plugin, but for FLAG_VISIT. */

/**
 * A node's flag: a dependency changed, so the node runs again: a
 * compute on its next read, an effect in the flush.
 */
export declare const FLAG_STALE: number;
/**
 * A node's flag: something further upstream may have changed. The node
 * checks its dependencies before it decides whether to run.
 */
export declare const FLAG_PENDING: number;
/** A node's flag: the node has been disposed. */
export declare const FLAG_DISPOSED: number;

/* Receiver flags (bits 7 and up): only those a node made by hand
 * passes. The other bits are internal, and may move. */

/**
 * A creation flag: the node's first run links what it reads. An
 * unbound node made by hand passes `FLAG_SETUP | FLAG_TRACKING`, or
 * `FLAG_SETUP` alone to be stable, as {@link Mode.Stable} makes it. The
 * engine clears it once the first run has linked its dependencies.
 * @see {@link FLAG_TRACKING}
 */
export declare const FLAG_SETUP: number;
/**
 * A creation flag: the node links what it reads on every run, not only
 * the first. {@link Mode.Stable} is this flag left out.
 * @see {@link FLAG_SETUP}
 */
export declare const FLAG_TRACKING: number;
/**
 * A creation flag: the node is a task or a spawn, as `c.task()` and
 * `c.spawn()` make it. It needs the async runtime loaded.
 */
export declare const FLAG_ASYNC: number;
/**
 * A creation flag: the node is bound to its `dep1` for good. Its fn
 * gets the dep's value first, `fn(value, c, ...)`, and it tracks
 * nothing else. Pass it to a bound compute or effect made by hand; a
 * {@link Subscribe} sets it itself.
 * @see {@link connect}
 */
export declare const FLAG_BOUND: number;
/**
 * A creation flag for an effect: it runs before the effects below it
 * in each flush, as an effect that owns children does, though it owns
 * none. Set it on an effect that makes roots and disposes them as its
 * state changes, which its children don't include, so that a root it
 * drops never runs its effects on stale state first.
 * @see {@link disposeRoot}
 */
export declare const FLAG_SCOPE: number;
/**
 * The kind bit of a root and an effect, the nodes that own what they
 * create, in the engine's `_type` field: a context with it owns the
 * nodes made through it.
 */
export declare const TYPE_OWNER: number;
/**
 * A scratch mark on any node, set and cleared within one engine call,
 * for cycle checks and the dedupe passes of an async settle. Leave it
 * alone, and don't use it for a flag of your own.
 */
export declare const FLAG_VISIT: number;

/* The brands are private: `export {}` keeps the declarations below
 * that are not exported out of the module. */
export {};

/**
 * The creation options, fixed once the node is created. Pass one as a
 * factory's `opts`, or several joined with `|`, as in
 * `Mode.Lazy | Mode.Stable`. A joined set is typed as a number, so the
 * types check a single option alone.
 *
 * @example
 * ```ts
 * const total = c.compute((c) => c.get(a) + c.get(b), 0, Mode.Lazy);
 * ```
 */
export declare enum Mode {
	/**
	 * Skips the node's first run: a compute or a task runs when it is
	 * first read, and a bound effect or spawn when its dep first
	 * changes. An unbound effect has no dep before it runs, so it takes
	 * no Lazy.
	 */
	Lazy = 1024,
	/**
	 * Links dependencies on the first run only: later runs read through
	 * `c.get()` without subscribing, which skips the work of keeping
	 * them in step. For a node that reads the same things every run,
	 * such as a long list of signals. A bound node is always stable.
	 */
	Stable = 2048,
	/**
	 * A compute or a task runs as soon as a dependency changes, instead
	 * of when it is next read. It gives up laziness: use sparingly.
	 */
	Eager = 8388608
}

/**
 * The states {@link ReadonlySignal.is | is()} answers for. A plugin
 * can also ask {@link TRACKING}.
 *
 * @example
 * ```ts
 * if (user.is(Status.Loading)) showSpinner();
 * ```
 * @see {@link Context.loading} to subscribe to loading, rather than read it once.
 */
export declare enum Status {
	/** The node has been disposed. */
	Disposed = 8,
	/** The node waits on async work: a task's load, a channel's posts, or a compute's deps (`c.pending()`). */
	Loading = 512,
	/** The node failed: its value is a {@link Defect}. */
	Error = 16
}

/** The type of a {@link Defect}: `Defect.Reject` or `Defect.Panic`. */
export type DefectType = 1 | 2;

/**
 * A failure in the graph. Every error anod hands you is one: a node's,
 * a handler's, and what a write, `c.root()`, `c.batch()` or
 * `c.dispose()` throws.
 *
 * - `Defect.Reject`: a compute can't produce a value, from
 *   `c.reject(x)`.
 * - `Defect.Panic`: a run failed, from a `throw`, a rejected thenable
 *   or an engine error such as "Cycle detected".
 *
 * It holds any value: pass an `Error` when you want a stack. Where
 * errors leave anod, several are joined into one: the first, with the
 * others in `inner`.
 *
 * @typeParam T - the value it holds
 * @example
 * ```ts
 * try {
 *     c.set(url, "/next");
 * } catch (err) {
 *     if (err instanceof Defect) {
 *         report(err.error);
 *         err.inner?.forEach((e) => report(e.error));
 *     }
 * }
 * ```
 * @see {@link ComputeContext.reject}
 * @see {@link OwnerHandle.recover}
 * @see {@link Context.error}
 */
export declare class Defect<T = unknown> {
	/** An expected failure: what `c.reject()` makes. */
	static readonly Reject: 1;
	/** Anything thrown that was not a Defect: a bug, or a rejection. */
	static readonly Panic: 2;
	constructor(error: T, type: DefectType);
	/** `Defect.Reject` or `Defect.Panic`. */
	type: DefectType;
	/** The value: what was thrown, given to `c.reject()`, or a promise rejected with. */
	error: T;
	/**
	 * The other errors, in order, where several leave anod at once;
	 * null on a node's own Defect, and when there was only one.
	 */
	inner: Defect[] | null;
}

/**
 * A plugin's extra state for `is()`: whether the node links what it
 * reads on every run, as an unbound node that isn't {@link Mode.Stable}
 * does. False on a bound or a disposed node. "anod" doesn't export it.
 */
export declare const TRACKING: Status;


declare const VALUE: unique symbol;

/**
 * A node that holds a value: a signal, a compute, a task or a channel.
 * A node has no methods to read it: read it through a context, with
 * {@link Reader.get | c.get()} or {@link Writer.peek | c.peek()}.
 * @typeParam T - the value it holds
 */
export interface ReadonlySignal<T = any> {
	/** For the type checker only: what c.get() gives. */
	readonly [VALUE]: T;
	/**
	 * Whether the node is in a state, without subscribing. In a run, use
	 * {@link Context.loading | c.loading()} and
	 * {@link Context.error | c.error()} to be told when it changes.
	 * @param status - a {@link Status}
	 */
	is(status: Status): boolean;
}

declare const WRITABLE: unique symbol;

/**
 * A value you write: {@link Writer.set | c.set()} writes it, and every
 * reader runs again when the new value is not `===` the old one. It has
 * no owner, and lives until nothing references it.
 * @example
 * ```ts
 * const name = c.signal("Ada");
 * c.effect(name, (n) => console.log(n));
 * c.set(name, "Grace"); // prints "Grace"
 * ```
 * @see {@link Creator.signal}
 */
export interface Signal<T = any> extends ReadonlySignal<T> {
	/** For the type checker only: what c.set() takes. */
	readonly [WRITABLE]: T;
}

/**
 * The Signal constructor, for a plugin: `new Signal(value)` is what
 * `c.signal(value)` makes, as a signal has no owner to give it to.
 */
export interface SignalConstructor {
	new <T>(value: T): Signal<T>;
	/** Initializes a derived node: `Signal.call(this, value)`. */
	call<T>(self: Signal<T>, value: T): void;
	readonly prototype: Signal;
}

export declare var Signal: SignalConstructor;

declare const RECEIVER: unique symbol;

/**
 * A derived value. It runs when created, then only when it is read
 * after a dependency changed. Only its fn sets its value: for a derived
 * value you may also write, make a {@link Draft} instead.
 * @example
 * ```ts
 * const first = c.signal("Ada"), last = c.signal("Lovelace");
 * const full = c.compute((c) => c.get(first) + " " + c.get(last));
 * ```
 * @see {@link Factory.compute}
 */
export interface Compute<T = any> extends ReadonlySignal<T> {
	/** For the type checker only: what c.refresh() takes. */
	readonly [RECEIVER]: true;
	/** Registers fn to run before the compute's next run, and when it is disposed. */
	cleanup(fn: () => void): void;
}

/**
 * A compute you may also write. `c.set()` writes it, and the write
 * stands until a dependency changes: the fn then runs again, with the
 * written value as its `prev`. A write replaces an error, so a draft
 * that starts failed (`c.reject()`) can be set later.
 * @example
 * ```ts
 * const items = c.signal(["a", "b", "c"]);
 * const selected = c.draft((c, prev) => {
 *     const list = c.get(items);
 *     return list.includes(prev) ? prev : list[0];
 * });
 * c.set(selected, "c"); // the user picks one; it survives while it is listed
 * ```
 * @see {@link Factory.draft}
 * @see {@link Compute}, which only its fn sets.
 */
export interface Draft<T = any> extends Compute<T> {
	/** For the type checker only: what c.set() takes. */
	readonly [WRITABLE]: T;
}

/**
 * The Compute constructor, for a plugin. Pass `null` as `dep1` for an
 * unbound compute, with `FLAG_SETUP | FLAG_TRACKING` in `opts`, or a
 * sender with {@link FLAG_BOUND}, and link it with {@link connect}. A
 * compute made by hand has no owner, and runs on its first read.
 *
 * @example
 * ```js
 * const node = new Compute((value, c, prev) => value * 2, FLAG_BOUND, count);
 * node._dep1slot = connect(count, node, -1);
 * ```
 */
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
	/** Initializes a derived node, as `new` does. */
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

/** What a root's and an effect's handles share: they own nodes. */
export interface OwnerHandle {
	/**
	 * Whether the node is in a state, without subscribing.
	 * @param status - a {@link Status}
	 */
	is(status: Status): boolean;
	/**
	 * Registers a handler for the errors of the nodes it owns, and its
	 * own. A handler that returns has handled the error; one that throws
	 * passes what it throws on, to the next handler and up the owners.
	 * What no handler takes is thrown to the code that started the work.
	 * @example
	 * ```ts
	 * c.recover((err) => {
	 *     if (!(err.error instanceof TypeError)) throw err; // not ours
	 *     console.warn("network error");
	 * });
	 * ```
	 * @see {@link Defect}
	 */
	recover(fn: (error: Defect) => void): void;
	/** Registers fn to run when the node runs again, and when it is disposed. */
	cleanup(fn: () => void): void;
}

/**
 * What `c.root()` returns: a handle, to check with `is()` and to end
 * with `c.dispose()`. Its context is the one its fn is given, for the
 * code in its tree.
 * @see {@link Creator.root}
 */
export interface Root extends OwnerHandle {}

/**
 * The Root constructor, for a plugin that starts a root itself:
 * `startRoot(new Root(null, -1), fn)` is what `c.root(fn)` does on the
 * global `c`.
 * @see {@link startRoot}
 */
export interface RootConstructor {
	/**
	 * @param owner - the root or effect its unhandled errors go on to,
	 *  or null for none; it never disposes the root
	 * @param level - the owner's level, or -1 without one
	 */
	new (owner: Root | Effect | null, level: number): Root;
	/** Initializes a derived node, as `new` does. */
	call(self: Root, owner: Root | Effect | null, level: number): void;
	readonly prototype: Root;
}

export declare var Root: RootConstructor;

/**
 * A side effect: it runs when created, and again when what it reads
 * changes. It owns the nodes it creates, and disposes them before it
 * runs again.
 * @see {@link Factory.effect}
 */
export interface Effect extends OwnerHandle {
	/** For the type checker only: what c.refresh() takes. */
	readonly [RECEIVER]: true;
}

/**
 * The Effect constructor, for a plugin. Pass `null` as `dep1` for an
 * unbound effect, with `FLAG_SETUP | FLAG_TRACKING` in `opts`, or a
 * sender with {@link FLAG_BOUND}. Then do what `c.effect()` does: link
 * a bound one with {@link connect}, give it to its owner with
 * {@link addOwned}, and run it with {@link startEffect}.
 *
 * @example
 * ```js
 * const node = new Effect(FLAG_BOUND, (value, c) => render(value), dep, owner);
 * node._dep1slot = connect(dep, node, -1);
 * addOwned(owner, node);
 * startEffect(node);
 * ```
 */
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
	/** Initializes a derived node, as `new` does. */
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

/**
 * The slimmest node, made by `c.subscribe()`: it calls its fn with its
 * dep's value when the dep changes, and nothing else. It has no
 * context, tracks no reads, and owns nothing; the root or effect that
 * creates it disposes it and recovers its errors.
 * @see {@link Factory.subscribe}
 */
export interface Subscribe {
	/** For the type checker only: what c.refresh() takes. */
	readonly [RECEIVER]: true;
	/**
	 * Whether the node is in a state, without subscribing.
	 * @param status - a {@link Status}
	 */
	is(status: Status): boolean;
}

/**
 * The Subscribe constructor, for a plugin. It is bound already: link
 * it with {@link connect}, give it to its owner with {@link addOwned},
 * and run it with {@link startEffect}, as `c.subscribe()` does.
 */
export interface SubscribeConstructor {
	new <T, W = undefined, R = void>(
		fn: (val: T, args: W, prev: R | undefined) => R,
		dep1: ReadonlySignal<T>,
		owner: Owner | Clock,
		args?: W
	): Subscribe;
	/** Initializes a derived node, as `new` does. */
	call<T, W = undefined, R = void>(
		self: Subscribe,
		fn: (val: T, args: W, prev: R | undefined) => R,
		dep1: ReadonlySignal<T>,
		owner: Owner | Clock,
		args?: W
	): void;
	readonly prototype: Subscribe;
}

export declare var Subscribe: SubscribeConstructor;

/** A node that holds a value; a task is a compute, a channel a signal. */
export type Sender<T = any> = Signal<T> | Compute<T>;
/**
 * What `c.set()` writes: a signal, a channel or a draft. A computed
 * value is writable only as a draft: a compute or a task is its fn's
 * alone. A written draft holds the value until it runs again.
 * @example
 * ```ts
 * function reset<T>(node: Writable<T>, value: T) {
 *     c.set(node, value);
 * }
 * ```
 * @see {@link Writer.set}
 */
export type Writable<T = any> = Signal<T> | Draft<T>;

declare const POSTED: unique symbol;
/**
 * What posts write to: a channel (anod/async). For the type checker
 * only: c.touch() takes no such sender.
 */
export interface Posted {
	readonly [POSTED]: true;
}

/**
 * What `c.touch()` takes: any sender but a channel. A channel's value
 * is its writes replayed in order, and a change made in place can't be
 * replayed, so a channel takes an updater through `c.set()` instead.
 */
export type Touchable<T = any> = ReadonlySignal<T> & { readonly [POSTED]?: never };
/** A node that reads: a compute, an effect or a subscription. */
export type Receiver = Compute | Effect | Subscribe;
/** A node that owns what it creates: a root or an effect. */
export type Owner = Root | Effect;
/** Any node that can be disposed. */
export type Disposer = Sender | Receiver | Root;
/** What `c.dispose()` takes: an owned node, or a root. */
export type Disposable = Compute | Effect | Subscribe | Root;
/** What `c.refresh()` takes: a node that runs. */
export type Refreshable = Compute | Effect | Subscribe;

/**
 * How every context writes. In a run (a node's fn, a step, a root's
 * fn), writes are queued, and land together when it ends; from outside
 * any run, as in a listener, each lands before the call returns.
 */
export interface Writer {
	/**
	 * Reads a sender without subscribing. A compute that is out of date
	 * runs first; a failed one gives its Defect instead of throwing.
	 * Every context has it, an ended one too.
	 * @see {@link Reader.get}
	 */
	peek<T>(sender: Compute<T>): T | Defect;
	peek<T>(sender: ReadonlySignal<T>): T;
	/**
	 * Writes a signal, a channel or a draft. An updater,
	 * `(prev) => next`, runs when its write lands, on the value the
	 * writes queued before it left, so two in one run both count.
	 * @param value - the new value, or an updater
	 * @example
	 * ```ts
	 * c.set(count, 5);
	 * c.set(count, (n) => n + 1);
	 * ```
	 * @see {@link Writer.batch}
	 * @see {@link Toucher.touch}
	 */
	set<T>(sender: Writable<T>, value: T | ((prev: T) => T)): void;
	/**
	 * A write without a new value, for a value changed in place: every
	 * subscriber runs again. It lands as `c.set()` does.
	 * @see {@link Toucher.touch}
	 */
	touch(sender: Touchable): void;
	/**
	 * Runs fn, and its writes land together when it returns: one tick,
	 * so each reader runs once. A run's writes are one tick already;
	 * this is for code outside any run, as a listener. Returns what fn
	 * returns. On an ended context it throws, and fn never runs.
	 * @example
	 * ```ts
	 * c.batch(() => {
	 *     c.set(first, "Grace");
	 *     c.set(last, "Hopper");
	 * }); // an effect that reads both runs once
	 * ```
	 */
	batch<R>(fn: (c: this) => R): R;
}

/** A writer that changes values in place: every context but a post's. */
export interface Toucher extends Writer {
	touch(sender: Touchable): void;
	/**
	 * Changes a value in place, then tells its readers, as a write that
	 * changed it would. fn runs when the touch lands, as an updater
	 * does: at once from outside any run, and in a run once its writes
	 * land, so no run sees the object change under it. Make several
	 * changes in one fn, and readers are told once. It is a write: it
	 * takes a signal or a draft. On a failed draft fn gets the value it
	 * had before it failed, and the change replaces the error.
	 * @example
	 * ```ts
	 * const todos = c.signal([]);
	 * c.touch(todos, (list) => {
	 *     list.push("milk");
	 *     list.push("bread");
	 * });
	 * ```
	 * @see {@link Writer.set}
	 */
	touch<T>(sender: Writable<T> & Touchable<T>, fn: (value: T) => void): void;
}

/** What the context of every node's run has. */
export interface Context extends Toucher {
	/**
	 * Whether anything this run has read so far is loading. The run then
	 * hears their loading: read first, then ask.
	 * @example
	 * ```ts
	 * c.effect((c) => {
	 *     const u = c.get(user), p = c.get(posts);
	 *     if (c.loading()) return console.log("Loading...");
	 *     console.log(u.name, p.length);
	 * });
	 * ```
	 */
	loading(): boolean;
	/**
	 * Whether a sender, or any of several, is loading. Asking is the
	 * run's: it then runs again when a load starts, or ends on an equal
	 * value, of any task it reads, which a reader of values alone isn't
	 * told about.
	 * @see {@link Status.Loading}
	 */
	loading(senders: ReadonlySignal | ReadonlySignal[]): boolean;
	/**
	 * The sender's Defect, or null. Subscribes to it, and never throws
	 * for it: the way to check an error, where `c.get()` would throw it.
	 * @example
	 * ```ts
	 * const err = c.error(data);
	 * if (err !== null) return console.log("Error:", err.error);
	 * ```
	 * @see {@link Defect}
	 */
	error(sender: ReadonlySignal): Defect | null;
	/**
	 * Registers fn to run before the node's next run, and when it is
	 * disposed: last registered first. Children are disposed before it.
	 * @example
	 * ```ts
	 * const socket = new WebSocket(c.get(url));
	 * c.cleanup(() => socket.close());
	 * ```
	 * @see {@link ComputeContext.defer} to run when this run ends instead.
	 */
	cleanup(fn: () => void): void;
	/**
	 * Whether this node is in a state, without subscribing.
	 * @param status - a {@link Status}
	 */
	is(status: Status): boolean;
	/**
	 * Runs `node`, or this node, again, as if a dependency had changed:
	 * for a value derived from outside the graph that can't tell you it
	 * changed, such as a server you poll, or for a retry. Only the node
	 * runs; its readers run if its value changes. Called in a run or a
	 * step, it waits for that to end. A source with a change event is a
	 * signal instead, written from a listener registered once.
	 * @example
	 * ```ts
	 * const status = c.task(() => fetch("/api/status").then((r) => r.json()));
	 * const timer = setInterval(() => c.refresh(status), 60_000);
	 * c.cleanup(() => clearInterval(timer));
	 * ```
	 * @see {@link Toucher.touch} to run a value's readers instead.
	 */
	refresh(node?: Refreshable): void;
	/**
	 * Disposes `node`, or this node, as `c.dispose()` on the global `c`
	 * does. In a run or a step, it waits for that to end, with its
	 * writes. On an ended context it throws.
	 * @see {@link Factory.dispose}
	 */
	dispose(node?: Disposable): void;
	/**
	 * The run's number: a new one each time the node runs, or a write
	 * takes the place of a task's load, larger than the last. A cleanup
	 * gets the number of the run it belongs to; a disposed node, and an
	 * ended context, give -1. Code that outlives the run keeps it, and
	 * compares it later to know it is stale.
	 * @example
	 * ```ts
	 * c.spawn((c) => {
	 *     const version = c.version();
	 *     fetch(c.get(url)).then((data) => {
	 *         if (c.version() !== version) return; // ran again, or disposed
	 *         process(data);
	 *     });
	 * });
	 * ```
	 * @see `c.suspend()` (anod/async), which drops a stale step for you.
	 */
	version(): number;
}

/** The read that tracks: on the context of an unbound node. */
export interface Reader {
	/**
	 * Reads a sender, and subscribes this node to it: the node runs
	 * again when the value changes. A compute that is out of date runs
	 * first; a failed one throws its Defect, which fails this node too.
	 * @see {@link Writer.peek} to read without subscribing.
	 * @see {@link Context.error} to check an error without throwing it.
	 */
	get<T>(sender: ReadonlySignal<T>): T;
}

/**
 * What every context creates: a signal and a root. A signal has no
 * owner and a root is a tree of its own, so the context only decides
 * where they are made. Through an ended context, they throw.
 */
export interface Creator {
	/**
	 * Creates a signal. A write notifies when the value is not `===`
	 * the current one; for an object changed in place, `c.touch()` does.
	 * @param value - its first value
	 * @see {@link Signal}
	 */
	signal<T>(value: T): Signal<T>;
	/**
	 * Creates a root: a tree of its own that lives until it is disposed.
	 * fn runs now, with the root's context, to create the tree. Made in
	 * another root's or an effect's run, its unhandled errors go to that
	 * owner's handlers, but that owner never disposes it.
	 * @example
	 * ```ts
	 * const app = c.root((c) => {
	 *     const count = c.signal(0);
	 *     c.effect(count, (n) => console.log(n));
	 * });
	 * c.dispose(app);
	 * ```
	 * @see {@link Factory.dispose}
	 */
	root(fn: (c: RootContext) => void): Root;
}

/**
 * What the context of a derived value's run has, a compute's and a
 * task's: its run decides the value.
 */
export interface DerivedContext extends Context, Creator {
	/**
	 * Tells the engine whether this run's value is equal to the last,
	 * where `===` can't: `c.equal()` or `c.equal(true)` keeps the readers
	 * from running, `c.equal(false)` runs them even for the same object.
	 * @example
	 * ```ts
	 * const profile = c.compute((c, prev) => {
	 *     const data = load(c.get(userId));
	 *     c.equal(deepEqual(data, prev));
	 *     return data;
	 * }, null);
	 * ```
	 */
	equal(equal?: boolean): void;
	/**
	 * Fails the run with a `Defect.Reject`, without throwing. The call
	 * decides: what the fn returns after it is dropped, so end the run
	 * there, as with `return c.reject(x)`. A later `c.reject()` in the
	 * same run replaces the Defect, and a throw fails the run instead.
	 * Given a Defect, it keeps it, so a compute can pass on a failure it
	 * checked. On a task, the run ends when its fn or step returns, and
	 * what it waited on is let go.
	 * @example
	 * ```ts
	 * const discount = c.compute(price, (val, c) =>
	 *     val <= 0 ? c.reject("Price must be positive") : val * 0.9
	 * );
	 * ```
	 * @see {@link Defect}
	 * @see {@link Context.error}
	 */
	reject(val: unknown): void;
	/**
	 * Runs fn when this run ends, whether it succeeds or fails: the last
	 * deferred runs first, as Go's `defer`. On a task, that is when its
	 * run settles. With `recover`, it works as `try/catch/finally`.
	 * @see {@link Context.cleanup}, which runs before the next run instead.
	 */
	defer(fn: () => void): void;
}

/** The context of a compute bound to one dep: it tracks nothing else. */
export interface ComputeContext extends DerivedContext {
	/**
	 * Tells readers the compute is waiting for its deps, as a task that
	 * loads does: `c.loading()` of it is true, and `c.suspend()` of it
	 * waits. It keeps its last value, and its error, if it failed: the
	 * readers of its value are told nothing, as nothing changed. The
	 * call decides, as `c.reject()` does: what the fn returns is
	 * dropped, so end the run there. It runs again when a dep changes,
	 * or ends a load on the same value, and a write to a draft ends it.
	 * A `c.reject()` or a throw in the same run fails it instead.
	 * @example
	 * ```ts
	 * const total = c.compute((c) => {
	 *     const items = c.get(cart), rates = c.get(taxRates);
	 *     if (c.loading()) return c.pending();
	 *     return sum(items, rates);
	 * });
	 * ```
	 * @see {@link Context.loading}
	 */
	pending(): void;
}

/** The context of an unbound compute: it tracks what it reads. */
export interface ComputeReader extends ComputeContext, Reader {}

/** The context of a root's fn: it creates the nodes the root owns. */
export interface RootContext extends Factory {
	/** Registers fn to run when the root is disposed. */
	cleanup(fn: () => void): void;
	/**
	 * Registers a handler for the errors nothing below it handled. One
	 * that returns has handled the error; one that throws passes what
	 * it throws on, up the owners, or to the code that started the work.
	 * @see {@link OwnerHandle.recover}
	 */
	recover(fn: (error: Defect) => void): void;
	/**
	 * Whether this root is in a state.
	 * @param status - a {@link Status}
	 */
	is(status: Status): boolean;
}

/**
 * The context of an effect bound to one dep. It creates nodes, which
 * the effect owns and disposes before it runs again.
 */
export interface EffectContext extends RootContext, Context {
	/**
	 * Runs fn when this run ends, whether it succeeds or fails: the last
	 * deferred runs first, as Go's `defer`. A failed run's deferred fns
	 * run before its recover handlers.
	 * @see {@link Context.cleanup}, which runs before the next run instead.
	 */
	defer(fn: () => void): void;
}

/** The context of an unbound effect: it tracks what it reads. */
export interface EffectReader extends EffectContext, Reader {}

/**
 * What creates nodes: the global `c`, and the contexts of roots and
 * effects, which own what they create.
 */
export interface Factory extends Toucher, Creator {
	/**
	 * Disposes a node and everything it owns: children first, then its
	 * cleanups. Called in a run or a step, it waits for that to end.
	 * Without a node, a root's or an effect's context means its own; the
	 * global `c` has none.
	 * @see {@link Context.cleanup}
	 */
	dispose(node?: Disposable): void;
	/**
	 * Runs a compute, effect or subscription again, as if a dependency
	 * had changed: for a value derived from outside the graph. Without a
	 * node, an effect's context means its own.
	 * @see {@link Context.refresh}
	 */
	refresh(node?: Refreshable): void;
	/**
	 * Reads a sender. In a run it subscribes; on the global `c` and a
	 * root's context, which track nothing, it reads as `c.peek()` does.
	 * So code that takes a context, such as a component, reads through
	 * `c.get()` whichever it is given.
	 * @see {@link Reader.get}
	 */
	get<T>(sender: ReadonlySignal<T>): T;
	/**
	 * The sender's Defect, or null. In a run it subscribes; on the global
	 * `c` and a root's context it reads without subscribing.
	 * @see {@link Context.error}
	 */
	error(sender: ReadonlySignal): Defect | null;
	/**
	 * Whether anything a run has read is loading. The global `c` and a
	 * root's context read nothing, so it is always false there.
	 */
	loading(): boolean;
	/**
	 * Whether a sender, or any of several, is loading. In a run it
	 * subscribes; on the global `c` and a root's context it doesn't.
	 * @see {@link Context.loading}
	 */
	loading(senders: ReadonlySignal | ReadonlySignal[]): boolean;
	/**
	 * Creates a compute: a derived value, from what fn reads through
	 * `c.get()`. It runs now, and then only when read after a dependency
	 * changed. fn returns the value, or `c.reject(x)` to fail.
	 * @param fn - `fn(c, prev)`: prev is the last value, or the seed
	 * @param seed - prev on the first run
	 * @param opts - a {@link Mode}
	 * @see {@link Compute}
	 */
	compute<U>(fn: (c: ComputeReader, prev: U) => U | void, seed: U & ({} | null), opts?: Mode): Compute<U>;
	/**
	 * Creates a compute: a derived value, from what fn reads through
	 * `c.get()`. It runs now, and then only when read after a dependency
	 * changed. fn returns the value, or `c.reject(x)` to fail.
	 * @param fn - `fn(c, prev)`: prev is the last value, or the seed
	 * @param seed - prev on the first run, if any
	 * @param opts - a {@link Mode}
	 * @example
	 * ```ts
	 * const full = c.compute((c) => c.get(first) + " " + c.get(last));
	 * ```
	 * @see {@link Compute}
	 */
	compute<U>(
		fn: (c: ComputeReader, prev: U | undefined) => U | void,
		seed?: NoInfer<U>,
		opts?: Mode
	): Compute<U>;
	/**
	 * Creates a compute bound to one dep: fn gets its value, and tracks
	 * nothing else. Faster and simpler: prefer it when a node reads one
	 * thing.
	 * @param dep - the sender it derives from
	 * @param fn - `fn(value, c, prev)`
	 * @param seed - prev on the first run
	 * @param opts - a {@link Mode}
	 * @see {@link Compute}
	 */
	compute<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext, prev: U) => U | void,
		seed: U & ({} | null),
		opts?: Mode
	): Compute<U>;
	/**
	 * Creates a compute bound to one dep: fn gets its value, and tracks
	 * nothing else. Faster and simpler: prefer it when a node reads one
	 * thing.
	 * @param dep - the sender it derives from
	 * @param fn - `fn(value, c, prev)`
	 * @param seed - prev on the first run, if any
	 * @param opts - a {@link Mode}
	 * @example
	 * ```ts
	 * const isAdult = c.compute(age, (a) => a >= 18);
	 * ```
	 * @see {@link Compute}
	 */
	compute<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext, prev: U | undefined) => U | void,
		seed?: NoInfer<U>,
		opts?: Mode
	): Compute<U>;

	/**
	 * Creates a draft: a compute you may also write. A write stands until
	 * a dependency changes, and the fn then runs again, with the written
	 * value as its `prev`. It takes what {@link Factory.compute} takes.
	 * @param fn - `fn(c, prev)`: prev is the last value, written or not, or the seed
	 * @param seed - prev on the first run
	 * @param opts - a {@link Mode}
	 * @see {@link Draft}
	 */
	draft<U>(fn: (c: ComputeReader, prev: U) => U | void, seed: U & ({} | null), opts?: Mode): Draft<U>;
	/**
	 * Creates a draft: a compute you may also write. A write stands until
	 * a dependency changes, and the fn then runs again, with the written
	 * value as its `prev`. It takes what {@link Factory.compute} takes.
	 * @param fn - `fn(c, prev)`: prev is the last value, written or not, or the seed
	 * @param seed - prev on the first run, if any
	 * @param opts - a {@link Mode}
	 * @example
	 * ```ts
	 * const items = c.signal(["a", "b", "c"]);
	 * const selected = c.draft((c, prev) => {
	 *     const list = c.get(items);
	 *     return list.includes(prev) ? prev : list[0];
	 * });
	 * c.set(selected, "c"); // stands while "c" is listed
	 * ```
	 * @see {@link Draft}
	 */
	draft<U>(
		fn: (c: ComputeReader, prev: U | undefined) => U | void,
		seed?: NoInfer<U>,
		opts?: Mode
	): Draft<U>;
	/**
	 * Creates a draft bound to one dep: a compute you may also write,
	 * which runs again when the dep changes, with the written value as
	 * its `prev`.
	 * @param dep - the sender it derives from
	 * @param fn - `fn(value, c, prev)`
	 * @param seed - prev on the first run
	 * @param opts - a {@link Mode}
	 * @see {@link Draft}
	 */
	draft<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext, prev: U) => U | void,
		seed: U & ({} | null),
		opts?: Mode
	): Draft<U>;
	/**
	 * Creates a draft bound to one dep: a compute you may also write,
	 * which runs again when the dep changes, with the written value as
	 * its `prev`.
	 * @param dep - the sender it derives from
	 * @param fn - `fn(value, c, prev)`
	 * @param seed - prev on the first run, if any
	 * @param opts - a {@link Mode}
	 * @example
	 * ```ts
	 * const text = c.draft(saved, (s) => s); // edits stand until saved changes
	 * c.set(text, "edited");
	 * ```
	 * @see {@link Draft}
	 */
	draft<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext, prev: U | undefined) => U | void,
		seed?: NoInfer<U>,
		opts?: Mode
	): Draft<U>;

	/**
	 * Creates an effect: a side effect that runs now, and again when
	 * what it reads changes. It owns the nodes it creates, and disposes
	 * them before it runs again.
	 * @param fn - `fn(c, args)`
	 * @param opts - {@link Mode.Stable}, or undefined
	 * @example
	 * ```ts
	 * c.effect((c) => {
	 *     document.title = `${c.get(count)} items`;
	 * });
	 * ```
	 * @see {@link Context.cleanup}
	 */
	effect(fn: (c: EffectReader) => void, opts?: Mode.Stable): Effect;
	/**
	 * Creates an effect that passes `args` to fn, so one shared fn can
	 * serve many effects without a closure for each. It runs now, and
	 * again when what it reads changes.
	 * @see {@link Effect}
	 */
	effect<W>(
		fn: (c: EffectReader, args: W) => void,
		opts?: Mode.Stable,
		args?: W
	): Effect;
	/**
	 * Creates an effect bound to one dep: fn gets its value, and tracks
	 * nothing else.
	 * @param opts - {@link Mode.Lazy} to wait for the dep's first change
	 * @example
	 * ```ts
	 * c.effect(user, (u, c) => console.log(u.name));
	 * ```
	 */
	effect<T>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: EffectContext) => void,
		opts?: Mode.Lazy | Mode.Stable
	): Effect;
	/**
	 * Creates an effect bound to one dep, that passes `args` to fn: one
	 * shared fn can serve many effects.
	 * @see {@link Effect}
	 */
	effect<T, W>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: EffectContext, args: W) => void,
		opts: Mode.Lazy | Mode.Stable | undefined,
		args: W
	): Effect;

	/**
	 * Creates a subscription, the slimmest node: it calls
	 * `fn(value, args, prev)` now, and again each time the dep changes.
	 * prev is what fn returned the time before. fn gets no context and
	 * tracks nothing, so one shared fn can serve many nodes.
	 * @example
	 * ```ts
	 * function setText(value, el) {
	 *     el.textContent = value;
	 * }
	 * c.subscribe(name, setText, span);
	 * ```
	 * @see {@link Subscribe}
	 */
	subscribe<T, R = void>(dep: ReadonlySignal<T>, fn: (val: T, args: undefined, prev: R | undefined) => R): Subscribe;
	/**
	 * Creates a subscription that passes `args` to fn: one shared fn,
	 * `fn(value, args, prev)`, serves many nodes without a closure each.
	 * @see {@link Subscribe}
	 */
	subscribe<T, W, R = void>(dep: ReadonlySignal<T>, fn: (val: T, args: W, prev: R | undefined) => R, args: W): Subscribe;
}

/**
 * The global context's type: it creates nodes that nothing owns, which
 * live until they are disposed or collected.
 */
export interface Clock extends Factory {}

/**
 * The Clock constructor, for a plugin that needs a context of its own
 * that owns nothing, as the global `c` is one.
 */
export interface ClockConstructor {
	new (): Clock;
	/** Initializes a derived node, as `new` does. */
	call(self: Clock): void;
	readonly prototype: Clock;
}

export declare var Clock: ClockConstructor;

/**
 * The global context, for code outside any run: top-level code, event
 * handlers, timers. It reads, writes and posts. The nodes it creates
 * have no owner: an app creates them in a {@link Creator.root | root}.
 * Inside a callback, use the context it is given.
 * @example
 * ```ts
 * import { c } from "anod";
 * const count = c.signal(0);
 * button.onclick = () => c.set(count, (n) => n + 1);
 * ```
 */
export declare const c: Factory;

/**
 * Links a receiver into a sender's subscribers, and returns the slot
 * the link took there. A bound node made by hand links its dep with
 * `depslot` -1, and keeps the slot in its `_dep1slot` field, so that
 * the link can be undone: `node._dep1slot = connect(dep, node, -1)`.
 * The factories do this for the nodes they make.
 * @param send - the sender: the node's `dep1`
 * @param receiver - the node made by hand
 * @param depslot - -1 for `dep1`
 * @returns the slot in the sender's subscribers
 * @see {@link FLAG_BOUND}
 */
export declare function connect(send: Sender, receiver: Receiver, depslot: number): number;
/**
 * Gives a node made by hand to an owner, which disposes it when it
 * runs again or is disposed, and takes its errors. Do it before the
 * node's first run, so that an error there has an owner already.
 * @see {@link startEffect}
 */
export declare function addOwned(owner: Owner, child: Receiver): void;
/**
 * Runs a new root's fn with the root's context, as `c.root()` does. If
 * fn throws, the root is disposed and the error thrown, as the caller
 * never gets the root.
 * @see {@link RootConstructor}
 */
export declare function startRoot(root: Root, fn: (c: RootContext) => void): void;
/**
 * Runs the first run of an effect or a subscription made by hand, once
 * it is linked and owned. At idle, what the run writes lands before it
 * returns, as a write from outside does.
 * @see {@link connect}
 * @see {@link addOwned}
 */
export declare function startEffect(node: Effect | Subscribe): void;
/**
 * Disposes a root now, even in a run, where `c.dispose()` waits for the
 * run to end: for an effect that makes roots and drops them as its
 * state changes, so that a dropped root never runs its effects on stale
 * state first. Its teardown's error goes to the root's owner's handlers.
 * Not from a run inside the root itself. Disposing it again does nothing.
 * @see {@link FLAG_SCOPE}
 */
export declare function disposeRoot(root: Root): void;
/**
 * Hands an error caught outside any run, as in a ref callback or a
 * static mount, to `owner`'s recover handlers and up, as a failed run's
 * would go: so a plugin needn't make an effect only to catch it. A raw
 * value arrives as a `Defect.Panic`. One no handler takes is thrown: at
 * idle, to the caller.
 * @see {@link OwnerHandle.recover}
 */
export declare function raise(owner: Root | Effect, error: unknown): void;

/**
 * Runs the queued work until there is none. Called while the engine
 * drains already, it returns at once, and the drain picks the new work
 * up; called inside a batch, it drains now and leaves the batch open.
 */
export declare function flush(): void;
