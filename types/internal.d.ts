/**
 * The engine, anod/internal, for libraries that build on it: everything
 * "anod/core" exports, plus the node constructors, the flags an
 * extension needs and the steps the factories take to start a node.
 * "anod/core" re-exports a selection of these. The async runtime's
 * declarations, and what it adds to these, are in async.d.ts: they exist
 * once a program imports "anod" or "anod/async".
 *
 * Nodes are ES5 constructors, so a derived type initializes itself with
 * the base constructor and inherits its prototype:
 *
 *     function Derived(opts, fn, dep1, owner, args) {
 *         Effect.call(this, opts, fn, dep1, owner, args);
 *     }
 *     Derived.prototype = Object.create(Effect.prototype);
 */

/* Sender flags (bits 0-6) — readable on any Sender (Signal or Compute).
 * Bits 7+ on a plain Signal are free for extension, except FLAG_VISIT,
 * a scratch mark the engine sets and clears within one call. */
export declare const FLAG_STALE: number;
export declare const FLAG_PENDING: number;
export declare const FLAG_DISPOSED: number;

/* Receiver flags (bits 7+): only those an extension needs. A node that
 * registers its deps carries FLAG_TRACKING, and FLAG_SETUP while its
 * first run links them; a task or a spawn carries FLAG_ASYNC. A node
 * made by hand that is bound to one dep carries FLAG_BOUND. A locked
 * effect carries
 * FLAG_SHIELD, and a swept node, whose disposal is under way,
 * FLAG_DISPOSING. The other bits are internal, and may move. */
export declare const FLAG_SETUP: number;
export declare const FLAG_TRACKING: number;
export declare const FLAG_ASYNC: number;
export declare const FLAG_BOUND: number;
export declare const FLAG_SHIELD: number;
export declare const FLAG_DISPOSING: number;
/** On an effect: queued by level, as an effect that owns children is,
 *  though it owns none. Set it on an effect that disposes scopes it made,
 *  so that it runs before their effects do. */
export declare const FLAG_SCOPE: number;
export declare const TYPE_OWNER: number;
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
 * from a write, `dispose()`, `c.root()`, `c.batch()` or a flush, several are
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

/** An owner's handle: what Root and Effect share. */
export interface OwnerHandle {
	/** Whether the node has `flag` set: a creation option or a state. */
	is(status: Status): boolean;
	/**
	 * A handler that returns has handled the error. One that throws passes
	 * what it throws on, to the next handler and up the owners.
	 */
	recover(fn: (error: Defect) => void): void;
	cleanup(fn: () => void): void;
}

/**
 * What c.root() returns: a handle, to check with is() and to end with
 * c.dispose(). Its context is the one its fn is given, for the code in
 * its tree.
 */
export interface Root extends OwnerHandle {}

export interface RootConstructor {
	new (): Root;
	call(self: Root): void;
	readonly prototype: Root;
}

export declare var Root: RootConstructor;

/**
 * A part of its owner's tree that outlives its owner's runs, for
 * libraries such as anod/dom. Its errors go to its owner's handlers, a
 * c.fatal() in it ends its owner's tree, and its effects sit a level
 * below its owner, but its owner's re-run leaves it alone: whoever made
 * it disposes it, with disposeScope(). Its context is a root's.
 */
export interface Scope extends RootContext {
	/** What makeScope() gave its fn; null once disposed. */
	readonly _args: unknown;
}

export interface ScopeConstructor {
	new (owner: Root | Effect | Scope | null, level: number, args?: unknown): Scope;
	readonly prototype: Scope;
}

export declare var Scope: ScopeConstructor;

export interface Effect extends OwnerHandle {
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

/**
 * The slimmest receiver, made by `c.subscribe()`: it calls its fn with
 * its dep's value, its args and what fn returned the time before (its
 * prev) when the dep changes, and nothing else. It has no context,
 * tracks no reads, and owns nothing; the root or effect that creates it
 * disposes it and recovers its errors.
 */
export interface Subscribe {
	/** For the type checker only: what c.refresh() takes. */
	readonly [RECEIVER]: true;
	/** Whether the node has `flag` set: a state. */
	is(status: Status): boolean;
}

export interface SubscribeConstructor {
	new <T, W = undefined, R = void>(
		fn: (val: T, args: W, prev: R | undefined) => R,
		dep1: ReadonlySignal<T>,
		owner: Owner | Clock,
		args?: W
	): Subscribe;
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
/** What a contextual set() writes to: a signal, a compute or a task. */
export type Writable<T = any> = Signal<T> | Compute<T>;
export type Receiver = Compute | Effect | Subscribe;
export type Owner = Root | Effect;
export type Disposer = Sender | Receiver | Root;
/** What c.dispose() takes: an owned node, or a root. */
export type Disposable = Compute | Effect | Subscribe | Root;
/** What c.refresh() takes. */
export type Refreshable = Compute | Effect | Subscribe;

/**
 * Base context available on compute, task, effect and spawn callbacks:
 * contextual set, cleanups, loading/error checks, is(), and the
 * activation's version and controller.
 */
/**
 * c.set(): the one way to write. In a run, a step, or a root's fn, the
 * write lands when it ends; from outside any run, as in a listener, it
 * lands before c.set() returns. An updater runs when its write lands, on
 * the value the writes queued before it left.
 */
export interface Writer {
	/**
	 * Reads a sender without subscribing to it. A compute that is out of
	 * date runs first, and a failed one gives its Defect. Every context
	 * has it, an ended one too.
	 */
	peek<T>(sender: Compute<T>): T | Defect;
	peek<T>(sender: ReadonlySignal<T>): T;
	set<T>(sender: Writable<T>, value: T | ((prev: T) => T)): void;
	/**
	 * A write without a new value, for a value changed in place: every
	 * subscriber runs again. It lands as c.set() does.
	 */
	touch(sender: ReadonlySignal): void;
	/**
	 * Runs fn, and its writes land together when it returns. In a run or
	 * a step, they do already; from outside one, as in a listener, it is
	 * a transaction of its own. Returns what fn returns.
	 * On an ended context it throws, and fn never runs.
	 */
	batch<R>(fn: (c: this) => R): R;
}

/**
 * c.touch(sender, fn): changes the value in place, and notifies. fn
 * runs when the touch lands, as a write's updater does: at once from
 * outside any run, and in a run when its writes land, on the value the
 * writes queued before it left. On a compute it is a write, as an
 * updater is: fn gets the value it had before it failed, and the
 * change replaces the error. A post has none: a failed post can't
 * take a change made in place back.
 */
export interface Toucher extends Writer {
	touch(sender: ReadonlySignal): void;
	touch<T>(sender: ReadonlySignal<T>, fn: (value: T) => void): void;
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
	 * for a value derived from outside the graph. Called during a run or
	 * a step, it runs once that is done.
	 */
	refresh(node?: Refreshable): void;
	/**
	 * Disposes `node`, or this node, as `c.dispose()` on the global `c`
	 * does. In a run or a step, it takes effect when that ends, with its
	 * writes. On an ended context it throws.
	 */
	dispose(node?: Disposable, force?: boolean): void;
	/**
	 * The run's number: a new one each time the node runs, larger than
	 * the last. A cleanup gets its own run's, a re-run's teardown or a
	 * disposal's. -1 once the context has ended.
	 */
	version(): number;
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

/**
 * Every node is made through a context. c.signal() and c.root() are on
 * every one: a signal has no owner and a root is a tree of its own, so
 * the context only decides where they are made. Through a task's or a
 * spawn's context, they throw once its activation has ended.
 */
export interface Creator {
	/**
	 * Creates a signal. A write notifies when the value is not `===` the
	 * current one; for an object changed in place, c.touch() notifies.
	 */
	signal<T>(value: T): Signal<T>;
	/**
	 * Creates a root: a tree of its own that lives until it is disposed.
	 * Nothing owns it, whichever context makes it: its errors, and a
	 * c.fatal() in it, end at the root.
	 */
	root(fn: (c: RootContext) => void): Root;
}

/** Bound compute callback context. */
export interface ComputeContext extends Context, Creator {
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
}

/** Unbound effect callback context. */
export interface EffectReader extends EffectContext, Reader {}

/** Base factory — unowned node creation. Root and Effect extend this. */
export interface Factory extends Toucher, Creator {
	/**
	 * Disposes a node and everything it owns. A shielded effect under it
	 * (`c.shield(true)`) makes the disposal wait until its run ends;
	 * `force` ends it and disposes now. A cleanup on the node runs once
	 * the teardown has: use one before reusing what the tree held. Called
	 * during a run or a step, the node is disposed once that is done.
	 * Without a node, a node's context or a root means its own; the
	 * global `c` has none.
	 */
	dispose(node?: Disposable, force?: boolean): void;
	/**
	 * Runs a compute, effect or subscription again, as if a dependency had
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
	/**
	 * The sender's Defect, or null. In a run it subscribes; on the global
	 * `c` and on a root it reads without subscribing. Never throws for it.
	 */
	error(sender: ReadonlySignal): Defect | null;
	/**
	 * Whether anything a run has read is loading: the global `c` and a
	 * root read nothing, so never.
	 */
	loading(): boolean;
	/**
	 * Whether a sender, or any of several, is loading. In a run it
	 * subscribes; on the global `c` and on a root it reads without
	 * subscribing.
	 */
	loading(senders: ReadonlySignal | ReadonlySignal[]): boolean;
	// Unbound compute
	compute<U>(fn: (c: ComputeReader, prev: U) => U | Defect<any>, seed: U & ({} | null), opts?: Mode): Compute<U>;
	compute<U>(
		fn: (c: ComputeReader, prev: U | undefined) => U | Defect<any>,
		seed?: NoInfer<U>,
		opts?: Mode
	): Compute<U>;
	// Bound compute
	compute<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext, prev: U) => U | Defect<any>,
		seed: U & ({} | null)
	): Compute<U>;
	compute<T, U>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: ComputeContext, prev: U | undefined) => U | Defect<any>,
		seed?: NoInfer<U>,
		opts?: Mode
	): Compute<U>;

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
	effect<T, W>(
		dep: ReadonlySignal<T>,
		fn: (val: T, c: EffectContext, args: W) => void,
		opts: Mode.Lazy | Mode.Stable | undefined,
		args: W
	): Effect;

	/**
	 * Calls fn with the dep's value, args and prev now, and again each
	 * time the dep changes. prev is what fn returned the time before
	 * (undefined the first time). fn gets no context and its reads are
	 * not tracked, so one that needs no closure can be shared.
	 */
	subscribe<T, R = void>(dep: ReadonlySignal<T>, fn: (val: T, args: undefined, prev: R | undefined) => R): Subscribe;
	subscribe<T, W, R = void>(dep: ReadonlySignal<T>, fn: (val: T, args: W, prev: R | undefined) => R, args: W): Subscribe;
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
 * node to its dep, addOwned() it to an owning root or effect, then run an
 * effect (a subscription too) with startEffect(). A compute made by hand runs
 * on its first read. An effect also takes its owner's level + 1. c.root() is startRoot() on
 * a new Root.
 *
 * connect() links receiver into send's subscribers and returns the slot
 * the link took there. A bound node links its dep with depslot -1 and
 * keeps the slot it gets back, so that the link can be undone:
 * `node._dep1slot = connect(dep, node, -1)`. */
export declare function connect(send: Sender, receiver: Receiver, depslot: number): number;
export declare function addOwned(owner: Owner, child: Receiver): void;
export declare function startRoot(root: Root, fn: (c: RootContext) => void): void;
export declare function startEffect(node: Effect | Subscribe): void;
/**
 * Makes a scope under `owner`, a root's or an effect's context or the
 * global `c`, and runs fn(scope, args) at once. If fn throws, the scope
 * is disposed and the error passes on.
 */
export declare function makeScope<W>(owner: RootContext | Factory, fn: (scope: Scope, args: W) => void, args?: W): Scope;
/** Disposes a scope now, even in a run. Disposing it again does nothing. */
export declare function disposeScope(scope: Scope): void;

export declare function flush(): void;
