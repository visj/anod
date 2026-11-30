import {
	Context,
	Disposer,
	Factory,
	Owner,
	Sender,
	Receiver,
	Resolver,
	IFiber,
	ICompute,
	IEffect,
	AsyncSender,
	AsyncReceiver,
	AsyncDisposer,
	ISubscribe,
	Hooks
} from "./types.js";
import { AsyncRuntime } from "./art.js";
import { DEV, checkCurrent, devCall, devGlobal, devOwn, devRun, enterRun, leaveRun } from "./_dev.js";
import {
	DISPOSED,
	EAGER,
	ERROR,
	FATAL,
	FLAG_ASYNC,
	FLAG_BOUND,
	FLAG_CALLBACK,
	FLAG_CLEANING,
	FLAG_CURSOR,
	FLAG_DISPOSED,
	FLAG_DISPOSING,
	FLAG_EAGER,
	FLAG_EQUAL,
	FLAG_ERROR,
	FLAG_FAILED,
	FLAG_FINALIZE,
	FLAG_HELD,
	FLAG_LINKED,
	FLAG_LOADING,
	FLAG_MUTABLE,
	FLAG_PENDING,
	FLAG_PURGE,
	FLAG_RECOVER,
	FLAG_REFUSE,
	FLAG_RUNNING,
	FLAG_SCHEDULED,
	FLAG_SCOPE,
	FLAG_SETUP,
	FLAG_SHIELD,
	FLAG_SHUFFLE,
	FLAG_SOFT,
	FLAG_STALE,
	FLAG_SUSPEND,
	FLAG_TRACKING,
	FLAG_VISIT,
	LAZY,
	LOADING,
	PANIC,
	PUBLIC,
	REFUSE,
	STABLE,
	TYPE_OWNER,
	TYPE_RECEIVER,
	TYPE_SENDER
} from "./_flags.js";
import {
	Defect,
	Fault,
	Clock,
	Root,
	Scope,
	Signal,
	Compute,
	Effect,
	Subscribe
} from "./_nodes.js";

/* The flags, the node types, the options and the states: _flags.js. */

/** The creation options by name, as the public API has them:
 *  `Mode.Lazy | Mode.Stable`. The engine reads the bits. */
var Mode = { Lazy: LAZY, Stable: STABLE, Eager: EAGER };

/** The states is() answers for by name: `is(Status.Loading)`. */
var Status = { Disposed: DISPOSED, Loading: LOADING, Error: ERROR };

/**
 * What a wait gives back while it waits (suspendTask, suspendArray),
 * what a step's run gives back while it waits for its next step
 * (runStep), and what a fiber's _step is while it holds no step:
 * never a value anyone produces.
 * @const {?}
 */
var REGRET = {};

/**
 * @const
 */
var NOOP = function () { };

/**
 * What c.fatal() throws once it has marked its tree for disposal: it
 * only unwinds the code that runs, as the tree is dead already. Every
 * catch in anod that sees it stops: no handler is asked and nothing is
 * rethrown. Catching it in user code changes nothing.
 * @const
 */
const UNWIND = {};

/**
 * Thrown when a node reads a disposed node, or itself, and when a node
 * is created under a disposed owner.
 * @const
 */
var ILLEGAL_READ = "Cannot read a disposed node or yourself";

/**
 * Thrown when a pull walks a dependency cycle (checkCycle), or when an
 * wait would wait on itself through other tasks (waitsOn).
 * @const
 */
var CYCLE = "Cycle detected";

/**
 * Thrown when a node's context reads, waits or suspends outside its
 * activation: kept after its run ended, or before it started (a cleanup).
 * It may still write and create nodes. Thrown too by a cleanup or a
 * finalizer registered on a disposed node, as from a listener that
 * kept the context: it stops there.
 * @const
 */
var INACTIVE = "Cannot use a context outside its run";

/**
 * Thrown by the context of a task's or a spawn's activation that has
 * ended: its node ran again, a write took the place of its load, or it
 * was disposed. Code that kept the context, such as a listener, stops
 * at its next use of it. See TaskContext.
 * @const
 */
var ENDED = "Cannot use the context of a run that has ended";

/* Engine state: the transaction, the drain and the clock. */

/**
 * False while a batch, a flush, a root's fn or a top-level run is
 * active. A write then queues, and the active transaction flushes it.
 * A step runs in a transaction of its own, so its writes land when it
 * returns.
 * @type {boolean}
 */
var IDLE = true;

/** Whether flush() is draining the queues. A nested flush() leaves the work to it. */
var FLUSHING = false;

/**
 * The clock. Each pass of flush() raises it, and so does a write or a
 * transaction that ran user code, so that what that code pulled comes
 * before what follows (see commit). A receiver's run reads it when it
 * starts, into _time, and a compute whose value changes stamps it into
 * _ctime: the walks compare these, and nothing else.
 * @type {number}
 */
var TIME = 1;

/* Engine state: the run stamps, and the stacks of a run's reads. */

/**
 * The stamp source for dependency tracking. Each setup or dynamic run
 * does SEED += 2 and STAMP = SEED. A dynamic compute's run first tries
 * the cursor (FLAG_CURSOR): while its reads match its last run's deps,
 * in order, it only moves CURSOR and stamps nothing. On its first miss
 * it stamps as if it had tracked by stamp from the start (leaveCursor),
 * and goes on by stamp. A run by stamp first stamps its existing deps
 * STAMP - 1 (sweepDeps). A read then tags its sender with STAMP: a
 * sender found at STAMP - 1 is a reused dep, counted in REUSED, and any
 * other is new. patchDeps reconciles the deps if the counts differ.
 * STAMP is restored when the run returns; SEED only grows.
 * @type {number}
 */
var SEED = 1;

/**
 * The stamp of the run in progress (see SEED).
 * @type {number}
 */
var STAMP = 0;

/**
 * The stamp boundary of the current top-level run. Every top-level
 * entry sets FENCE = SEED, so a sender stamped above it was stamped by
 * a run still on the stack. An outer effect may read SignalA, and then
 * an inner compute it refreshes reads SignalA too, re-stamping it. The
 * inner run saves such a stamp to VSTACK and restores it when it
 * returns, so the outer run's reconciliation still finds its own.
 * @type {number}
 */
var FENCE = 0;

/**
 * @type {Array<Sender | number>}
 */
var VSTACK = [];
/** @type {number} Tail pointer into VSTACK */
var VCOUNT = 0;
/** @type {number} Count of existing deps confirmed during dynamic re-execution */
var REUSED = 0;
/**
 * Where a FLAG_CURSOR run's next expected read is in its deps: -1 for
 * _dep1, k >= 0 for _deps[k]. Saved and restored around each dynamic
 * run, as REUSED is.
 * @type {number}
 */
var CURSOR = -1;

/**
 * Pre-allocated stack for the deps of a setup run (FLAG_SETUP). Its
 * reads are written here as [sender, 0] pairs from DBASE. After the fn
 * returns, they are sliced into _deps at exact capacity, which avoids
 * the over-allocation of growing _deps with push(), and then connected,
 * which fills in each pair's subslot.
 * @see {connect}
 * @type {Array<Sender | number | null>}
 */
var DSTACK = [];
/** @type {number} Tail pointer into DSTACK */
var DCOUNT = 0;
/**
 * Base pointer for the current node's deps region in DSTACK.
 * Saved/restored for nesting (compute A's fn triggers compute B's setup).
 * @type {number}
 */
var DBASE = 0;

/* Engine state: the stack of checkRun's walk. */

/**
 * Pre-allocated stack for iterative checkRun.
 * CSTACK holds node references, CINDEX holds dep iteration positions.
 * @type {Array<Receiver>}
 */
var CSTACK = [];
/**
 * Position encoding: -1 = was checking dep1, >= 0 = index in _deps array.
 * @type {Array<number>}
 */
var CINDEX = [];
/**
 * Global stack pointer for checkRun. Supports re-entrant calls via
 * base-pointer saving (each call saves CTOP on entry).
 * @type {number}
 */
var CTOP = 0;
/**
 * Stack depth at which checkRun next makes sure it is not walking a
 * cycle. Raised past every acyclic depth reached, so only a walk deeper
 * than any before it, or a cycle, ever reaches it.
 * @see {checkCycle}
 * @type {number}
 */
var CMARK = 1024;

/* Engine state: the stack of notifyDown's walk. */

/**
 * The computes notifyDown() left with subscribers still to mark, each
 * with the place it left off in its _subs (NINDEX). The walk runs no
 * code of anyone's, so it never nests, and each starts at the bottom.
 * @type {Array<Sender | null>}
 */
var NSTACK = [];
/** @type {Array<number>} */
var NINDEX = [];

/* Engine state: the queues, in the order the drain empties them. */

/**
 * The disposal queue. The drain puts each node's owner in its slot once
 * it has disposed it, to compact the owner's _owned (purge).
 * @const @type {Array<Disposer | Owner | Clock | null>}
 */
var DISPOSES = [];

var DISPOSER_COUNT = 0;

/**
 * The write queue: three parallel arrays that share SENDER_COUNT. The
 * drain calls UPDATES[i](SENDERS[i], PAYLOADS[i]) for each entry, in
 * order, then clears them back to null. Entries are writes to signals
 * and computes, with the value or updater as payload, c.touch() (its fn
 * as payload) and refresh() marks, LATER, which runs the steps (later),
 * and whatever a library queues through postSettle(), such as an array
 * change. Sized to the longest queued burst the session has seen.
 * @const @type {Array<Sender>}
 */
var SENDERS = [];
/** @const @type {Array<Function | null>} */
var UPDATES = [];
/** @const @type {Array<*>} */
var PAYLOADS = [];
var SENDER_COUNT = 0;

/** @const @type {Array<Compute>} */
var COMPUTES = [];

var COMPUTE_COUNT = 0;

/** @const @type {Array<number>} */
var LEVELS = [0, 0, 0, 0];
/** @const @type {Array<Array<Effect>>} */
var SCOPES = [[], [], [], []];

var SCOPE_COUNT = 0;

/** @const @type {Array<Effect>} */
var RECEIVERS = [];

var RECEIVER_COUNT = 0;

/** @const @type {Array<Subscribe>} Subscriptions have a queue of their own, so
 *  its drain only ever sees one shape. */
var SUBSCRIBES = [];

var SUBSCRIBE_COUNT = 0;

/**
 * The guarded writes, as quads [writer, context, fn, time, ...], where
 * time is the writer's _time when the guard was made. The flush lands
 * them once it has drained, one writer's at a time (landGuard).
 * @type {Array<Receiver | Context | Function | number | null>}
 */
var GUARDS = [];

var GUARD_COUNT = 0;

/**
 * The writer whose guarded writes the drain commits: it is marked stale
 * while they commit, so that they never reach it, and the drain releases
 * it once they have (unguard). It is set while its guard fns run too: a
 * guard made in one joins them.
 * @type {Receiver | null}
 */
var GUARD = null;

/**
 * The callback steps that the guarded writes resumed while they
 * committed, as pairs [node, time, ...], each delivery held in its
 * node's fiber (_step). They run once the writer is
 * released (unguard): their writes are a change from elsewhere, which reaches the writer, and the
 * writer's own step is not taken for a stale run's.
 * @type {Array<AsyncReceiver | number>}
 */
var GUARD_STEPS = [];

/** @type {number} How much of GUARD_STEPS is queued. */
var GUARD_STEP_COUNT = 0;

/**
 * The array the last guard landing collected its fns in, emptied, for
 * the next (landGuard).
 * @type {Array | null}
 */
var LANDING = null;

/* Engine state: the queues of the async runtime's callback steps, which
 * the drain empties last. */

/**
 * The settled steps that wait for the writes of the step before them,
 * as pairs [node, time, ...] (runStep), each delivery held in its node's
 * fiber (_step). They run once the flush has drained: the writes, and
 * what they set off, have landed (runSteps).
 * @type {Array<AsyncReceiver | number>}
 */
var STEPS = [];

/** @type {number} How much of STEPS is queued. */
var STEP_COUNT = 0;

/**
 * The array of the last STEPS or GUARD_STEPS drained, emptied, for the
 * next to queue in: what a drain queues goes to the other.
 * @type {Array | null}
 */
var SPARE_STEPS = null;

/**
 * The queue of a walk that runs no code of anyone's, so never nests:
 * sweepTree()'s. Kept empty between walks.
 * @const @type {Array<ICompute | Owner | Receiver | null>}
 */
var WALK = [];

/**
 * The sender c.error() reads: its error is no throw (failed).
 * @type {Sender | null}
 */
var SAFE = null;

/**
 * The async runtime, null until anod/async installs it (install). The
 * engine calls into it only behind the flags and the fields that async
 * alone sets: FLAG_ASYNC, FLAG_CALLBACK, FLAG_SHIELD, FLAG_LOADING, a
 * fiber (_fib), a channel's log or a queued step. A sync engine never
 * reaches it, and a call that did would throw on the null.
 * @type {AsyncRuntime | null}
 */
var ART = null;

/* Engine state: errors on their way out of anod. */

/**
 * The outermost owner of each tree a c.fatal() ended since the last
 * flush ended, for isKilled(), each followed by its FATAL, for c.root()
 * to throw (startRoot).
 * @type {Array<Owner | Receiver | Defect>}
 */
var KILLED = [];

/**
 * The errors that the running flush, or the transaction it runs in,
 * throws once it ends, in the order the caller gets them: each a single
 * Defect, a c.fatal()'s FATAL included. They are the errors no handler
 * took (see collect), and those that happened while another was being
 * handled, which no handler is asked about: a teardown's errors after
 * its first, a failed node's teardown errors, and those of a tree a
 * c.fatal() ended (see suppress). One of those goes after the error
 * collected next, the one it happened while handling, or at the end:
 * the errors from TAIL on wait for it.
 * @type {Array<Defect>}
 */
var ERRORS = [];
/** Where the next collected error goes in ERRORS. */
var TAIL = 0;

/**
 * The error runStart last rethrew to a creator after the new effect's
 * owner chain declined it, the creator's _time, then each owner that
 * declined it and how many handlers it had then. When that run of the
 * creator fails with it, each owner has declined it already, so
 * checkRecover() does not ask the same handlers again: only one it
 * registered after. Any other failure, a sibling's with the same Defect
 * or a later run's, is asked about anew (see declined).
 * @type {Array<* | Owner | number>}
 */
var UNHANDLED = [];

/* Node classes (_nodes.js), and what their prototypes share. */
/** Global unowned context for top-level node creation. */
var c = new Clock();
if (DEV) {
	devGlobal(c);
}

var RootProto = Root.prototype;
var ScopeProto = Scope.prototype;
var SignalProto = Signal.prototype;
var ComputeProto = Compute.prototype;
var EffectProto = Effect.prototype;
var SubscribeProto = Subscribe.prototype;
var ClockProto = Clock.prototype;


RootProto._type = TYPE_OWNER;
SignalProto._type = TYPE_SENDER;
ComputeProto._type = TYPE_SENDER | TYPE_RECEIVER;
EffectProto._type = TYPE_OWNER | TYPE_RECEIVER;
SubscribeProto._type = TYPE_RECEIVER;

/** Every node answers _fib: these never have a fiber. */
SignalProto._fib = SubscribeProto._fib = null;

/** Every receiver answers _owner: a compute has none. It only stores its
 *  errors, and its owner disposes it. */
ComputeProto._owner = null;

SignalProto._ctime = 0;

/**
 * Read on disposal to find the owner to compact. An owned compute
 * keeps no reference back to its owner. It owns nothing either:
 * sweepTree() walks it as a leaf.
 */
ComputeProto._owned = null;

/**
 * The Effect fields an Subscribe does not have, for the shared paths
 * that read them: its links, a failed run and recovery.
 */
SubscribeProto._deps = SubscribeProto._owned = SubscribeProto._hooks = null;

/**
 * Never called on a signal: every call site tests a flag a signal
 * never has. They stay because removing them measurably slows the
 * compute-heavy benchmarks (Kairo diamond and triangle, about 10%).
 */
SignalProto._refresh =
	SignalProto._update = NOOP;

// Receiver#_read — internal dep tracking, called from c.get(), c.error() and track()
ComputeProto._read = EffectProto._read = _read;

/* Factories. Every node is made through a context: c.signal() and
 * c.root() on every one, the receivers on those that own. */

/**
 * c.signal(value): creates a signal. A write notifies when the value is
 * not `===` the current one. For an object changed in place, c.touch(s,
 * fn) changes it and notifies. A signal has no owner, whichever context
 * makes it: it is collected when nothing reads it.
 * @template T
 * @param {T} value
 * @returns {Signal<T>}
 */
function signal(value) {
	if (DEV) {
		checkCurrent(this);
	}
	return new Signal(value);
}

/**
 * The fn of a channel, which never runs: it marks the compute as a
 * channel, compared by identity.
 * @template T
 * @param {Compute<T>} _
 * @param {T} prev
 * @returns {T}
 */
function keepPrev(_, prev) {
	return prev;
}

/**
 * c.root(fn): creates a root, a tree of its own that lives until it is
 * disposed. Whichever context makes it, nothing owns it: its errors
 * and a c.fatal() in it end at the root.
 * @param {function(Root): void} fn
 * @returns {Root}
 */
function root(fn) {
	if (DEV) {
		checkCurrent(this);
	}
	let node = new Root();
	startRoot(node, fn);
	return node;
}

/** Root and Effect inherit them; a compute's context has them too. */
ClockProto.signal = ComputeProto.signal = signal;
ClockProto.root = ComputeProto.root = root;

/**
 * Makes a scope (Scope) under `owner`, a root, an effect or the global
 * `c`, and runs fn(scope, args) at once, as c.root() runs its fn. The
 * scope is part of the owner's tree, but the owner's _owned doesn't
 * hold it: the caller keeps it, and disposes it with disposeScope(),
 * from a cleanup on the owner at the latest. One made on the global `c`
 * is a tree of its own, as a root is. If fn throws, the scope is
 * disposed, and the error passes on to the caller. A disposed owner
 * makes none.
 * @param {Owner | Clock} owner
 * @param {function(Scope, *): void} fn
 * @param {*=} args
 * @returns {Scope}
 */
function makeScope(owner, fn, args) {
	let flag = owner._flag;
	if (flag & FLAG_DISPOSED) {
		throw new Error(ILLEGAL_READ);
	}
	let scope = new Scope((owner._type & TYPE_OWNER) !== 0 ? /** @type {Owner} */(owner) : null, owner._level, args);
	/** Made in a swept subtree, it is swept: what it makes is born
	 *  swept too (own). */
	scope._flag = flag & FLAG_DISPOSING;
	transact(startScope, scope, fn, args);
	return scope;
}

/**
 * @param {Scope} scope
 * @param {function(Scope, *): void} fn
 * @param {*} args
 * @returns {void}
 */
function startScope(scope, fn, args) {
	/** Its fn is a run, as a root's (startRoot). */
	scope._flag |= FLAG_RUNNING;
	try {
		if (DEV) {
			devRun(scope, fn, scope, args);
		} else {
			fn(scope, args);
		}
		scope._flag &= ~FLAG_RUNNING;
	} catch (error) {
		scope._flag &= ~FLAG_RUNNING;
		/** A c.fatal() in it ended its owner's tree, which takes it. */
		if (error !== UNWIND) {
			disposeNow(scope);
		}
		throw error;
	}
}

/**
 * Disposes a scope now, even in a run: its children, then its cleanups,
 * as a root's disposal does. A shield under it holds the disposal back,
 * as it would a root's. What the teardown throws goes to the scope's
 * owner's handlers, and up. Not from a run inside the scope itself.
 * @param {Scope} scope
 * @returns {void}
 */
function disposeScope(scope) {
	transact(disposeNow, scope);
}

/**
 * @param {Scope} scope
 * @returns {void}
 */
function disposeNow(scope) {
	if (!(scope._flag & FLAG_DISPOSED)) {
		let owner = scope._owner;
		let error = scope._dispose();
		if (error !== null) {
			raise(owner, error);
		}
	}
}

/**
 * Creates a compute, or a task when async is FLAG_ASYNC.
 * Unbound: compute(fn, seed?, opts?)
 * Bound:   compute(dep, fn, seed?, opts?)
 * @template T, U
 * @param {Owner | Clock} owner
 * @param {number} async
 * @param {Sender<U> | Function} depOrFn
 * @param {(function(U, T): T) | T=} fnOrSeed
 * @param {number | T=} optsOrSeed
 * @param {number=} opts
 * @returns {Compute<T, U>}
 */
function makeCompute(owner, async, depOrFn, fnOrSeed, optsOrSeed, opts) {
	let node;
	if (typeof depOrFn === "function") {
		opts = 0 | optsOrSeed;
		node = new Compute(depOrFn, (async | FLAG_SETUP | FLAG_TRACKING) ^ (opts & (STABLE | EAGER)), null, fnOrSeed);
	} else {
		opts = 0 | opts;
		node = new Compute(waitBound(/** @type {!Function} */(fnOrSeed), async, depOrFn), async | FLAG_BOUND | (opts & EAGER), depOrFn, optsOrSeed);
	}
	own(owner, node);
	if (!(opts & LAZY)) {
		pull(node);
	}
	return node;
}

/**
 * The fn of a bound node. A task or a spawn bound to a task waits for
 * its load, every load, as c.suspend(dep) would, and its fn runs on the
 * value the load settles with: a chain of tasks needs no check for a
 * value that isn't there yet. A failed load fails the run. Bound to
 * anything else, the fn runs on the value as it is: a channel's holds
 * what its posts wrote, which is meant to be seen while they settle.
 * The fn is wrapped at creation, so _update pays nothing for it.
 * @param {!Function} fn
 * @param {number} async
 * @param {Sender} dep
 * @returns {!Function}
 */
function waitBound(fn, async, dep) {
	if (!(async & dep._flag) || /** @type {Compute} */(dep)._fn === keepPrev) {
		return fn;
	}
	return function (value, c, arg) {
		if (dep._flag & FLAG_LOADING) {
			return c.suspend(dep, function (settled) {
				return fn(settled, c, arg);
			});
		}
		return fn(value, c, arg);
	};
}

/**
 * Creates an effect, or a spawn when async is FLAG_ASYNC.
 * Unbound: effect(fn, opts?, args?)
 * Bound:   effect(dep, fn, opts?, args?)
 * @template U, W
 * @param {Owner | Clock} owner
 * @param {number} async
 * @param {Sender<U> | (function(W): void)} depOrFn
 * @param {(function(U, W): void) | number=} fnOrOpts
 * @param {number | W=} optsOrArgs
 * @param {W=} args
 * @returns {Effect<U, W>}
 */
function makeEffect(owner, async, depOrFn, fnOrOpts, optsOrArgs, args) {
	/* An effect is eager, and only a bound one defers: LAZY waits for
	 * a dep's first change, and an unbound effect has none before its
	 * first run. A bound node is stable, so it takes no options. */
	let defer = false, node;
	if (typeof depOrFn === "function") {
		node = new Effect((async | FLAG_SETUP | FLAG_TRACKING) ^ ((0 | fnOrOpts) & STABLE), depOrFn, null, owner, optsOrArgs);
	} else {
		defer = ((0 | optsOrArgs) & LAZY) !== 0;
		node = new Effect(async | FLAG_BOUND, waitBound(/** @type {!Function} */(fnOrOpts), async, depOrFn), depOrFn, owner, args);
	}
	own(owner, node);
	let level = owner._level + 1;
	/** LEVELS and SCOPES start with levels 0 to 3, so only an owner
	 *  at level 3 or deeper needs the length check. */
	if (owner._level > 2 && level >= LEVELS.length) {
		LEVELS.push(0);
		SCOPES.push([]);
	}
	node._level = level;
	if (defer) {
		deferEffect(node);
	} else {
		startEffect(node);
	}
	return node;
}

/**
 * @this {Owner | Clock}
 * @param {?} depOrFn
 * @param {?=} fnOrSeed
 * @param {?=} optsOrSeed
 * @param {?=} opts
 * @returns {Compute}
 */
function compute(depOrFn, fnOrSeed, optsOrSeed, opts) {
	if (DEV) {
		checkCurrent(this);
	}
	return makeCompute(this, 0, depOrFn, fnOrSeed, optsOrSeed, opts);
}

/**
 * @this {Owner | Clock}
 * @param {?} depOrFn
 * @param {?=} fnOrOpts
 * @param {?=} optsOrArgs
 * @param {?=} args
 * @returns {Effect}
 */
function effect(depOrFn, fnOrOpts, optsOrArgs, args) {
	if (DEV) {
		checkCurrent(this);
	}
	return makeEffect(this, 0, depOrFn, fnOrOpts, optsOrArgs, args);
}

/**
 * Creates a subscription: it calls fn(value, args, prev) with the dep's
 * value now, and again each time the dep changes, prev being what fn
 * returned the time before (undefined the first time). Its owner
 * disposes it, and its errors go to its owner's recover handlers.
 * @this {Owner | Clock}
 * @template U, W, R
 * @param {Sender<U>} dep
 * @param {function(U, W, R): R} fn
 * @param {W=} args
 * @returns {Subscribe<U, W, R>}
 */
function subscribe(dep, fn, args) {
	if (DEV) {
		checkCurrent(this);
	}
	let node = new Subscribe(fn, dep, this, args);
	own(this, node);
	startEffect(node);
	return node;
}

/** Install factory methods on Clock, which Root and Effect inherit. */
ClockProto.compute = compute;
ClockProto.effect = effect;
ClockProto.subscribe = subscribe;


/* Reading and tracking: c.get(), and the links between nodes. */

/**
 * Dependency-tracking read. Pulls the sender up to date, registers it
 * as a dependency, and returns its value.
 * @throws
 * @template T
 * @this {AsyncReceiver}
 * @param {Sender<T>} sender
 * @returns {T}
 */
function val(sender) {
	if (DEV) {
		checkCurrent(this);
	}
	let flag = this._flag;
	let state = sender._flag;
	/** A sender that runs is read by its own run, through others. */
	if (state & (FLAG_DISPOSED | FLAG_RUNNING) || sender === /** @type {Sender} */(this)) {
		throw readError(this, sender, state);
	}
	if ((flag & (FLAG_RUNNING | FLAG_LOADING | FLAG_TRACKING)) !== (FLAG_RUNNING | FLAG_TRACKING)) {
		if (!(flag & FLAG_RUNNING)) {
			return readOutside(this, sender);
		}
		if (!(flag & FLAG_SETUP)) {
			return readStable(sender, state);
		}
	}
	/** Cursor path: a read that matches the last run's deps needs no stamp. */
	if (flag & FLAG_CURSOR && cursorRead(this, sender)) {
		if (state & (FLAG_STALE | FLAG_PENDING)) {
			sender._refresh();
		}
		if (sender._flag & FLAG_ERROR) {
			return failed(sender);
		}
		return sender._value;
	}
	/** Sync path: version-tagged dep tracking with VSTACK restore. */
	let version = STAMP;
	if (sender._stamp === version) {
		/** Already read this run: an errored sender throws on every read. */
		if (state & FLAG_ERROR) {
			return failed(sender);
		}
		return sender._value;
	}
	if (state & (FLAG_STALE | FLAG_PENDING)) {
		sender._refresh();
		state = sender._flag;
	}
	let stamp = sender._stamp;
	sender._stamp = version;
	if (stamp === version - 1) {
		REUSED++;
	} else {
		this._read(sender, stamp);
	}
	if (state & FLAG_ERROR) {
		return failed(sender);
	}
	return sender._value;
}

/**
 * c.get() in a run that tracks nothing: a stable one past setup, or one
 * that is loading. A stable run never stamps, so it skips the stamp
 * compare that would always miss. Kept out of val(), which compute fns
 * inline: each byte of it counts against V8's inlining budget.
 * @template T
 * @param {Sender<T>} sender
 * @param {number} state - sender's flags
 * @returns {T}
 */
function readStable(sender, state) {
	if (state & (FLAG_STALE | FLAG_PENDING)) {
		sender._refresh();
		state = sender._flag;
	}
	if (state & FLAG_ERROR) {
		return failed(sender);
	}
	return sender._value;
}

/**
 * The error c.get() throws for a sender that is disposed, that runs, or
 * that is the reader itself. Kept out of val(), as readStable() is.
 * @param {Receiver} node
 * @param {Sender} sender
 * @param {number} state - sender's flags
 * @returns {Error}
 */
function readError(node, sender, state) {
	/** A compute reading itself: a sender is a receiver too. */
	return new Error(state & FLAG_DISPOSED || /** @type {?} */(sender) === node ? ILLEGAL_READ : CYCLE);
}

/**
 * c.get() after the run: in a step, which links as it reads. Outside the
 * activation, there is none. Kept out of val(), as readStable() is.
 * @template T
 * @param {AsyncReceiver} node
 * @param {Sender<T>} sender
 * @returns {T}
 */
function readOutside(node, sender) {
	if (!isActive(node)) {
		throw new Error(INACTIVE);
	}
	return node._readAsync(sender);
}

/**
 * c.get() of a sender that failed: it throws the error, but a channel
 * gives the value its failed posts left, and c.error() tells of the
 * failure, until it is written again.
 * @throws
 * @param {Sender} sender
 * @returns {*}
 */
function failed(sender) {
	/** Only a compute fails. c.error() reads it without the throw. */
	if (/** @type {Compute} */(sender)._fn === keepPrev || sender === SAFE) {
		return sender._value._val;
	}
	throw sender._value._err;
}

/**
 * Registers a dependency link from sender -> this (the tracking node).
 * Called from c.get() and track() only for non-reuse cases
 * (new dep or conflict). The common reuse case (stamp === STAMP - 1)
 * is handled inline by the caller.
 *
 * @this {Receiver}
 * @param {Sender} sender
 * @param {number} stamp - sender's previous _stamp before tagging
 * @returns {void}
 */
function _read(sender, stamp) {
	/** Conflict: tagged by some other running node in this execution
	 *  tree. Save [sender, oldVersion] to VSTACK for restoration. */
	if (stamp > FENCE) {
		VSTACK[VCOUNT++] = sender;
		VSTACK[VCOUNT++] = stamp;
	}

	if (this._flag & FLAG_SETUP) {
		/** Setup path: first run, push deps to DSTACK. They are connected
		 *  after the run, once each pair's index in _deps is known. */
		if (this._dep1 === null) {
			this._dep1 = sender;
			this._dep1slot = connect(sender, this, -1);
		} else {
			DSTACK[DCOUNT++] = sender;
			DSTACK[DCOUNT++] = 0;
		}
	} else if (this._deps === null) {
		/** New deps are connected by patchDeps after the run. */
		this._deps = [sender, 0];
	} else {
		this._deps.push(sender, 0);
	}
}

/**
 * Tracks sender as a dep of node from inside node's sync run, the
 * same way c.get() does: patchDeps or the setup slice links it after
 * the run. Stable nodes past setup track nothing.
 * @param {AsyncReceiver} node
 * @param {Sender} sender
 */
function track(node, sender) {
	if (!(node._flag & (FLAG_TRACKING | FLAG_SETUP))) {
		return;
	}
	if (node._flag & FLAG_CURSOR) {
		leaveCursor(node);
	}
	let version = STAMP;
	let stamp = sender._stamp;
	if (stamp === version) {
		return;
	}
	sender._stamp = version;
	if (stamp === version - 1) {
		REUSED++;
	} else {
		node._read(sender, stamp);
	}
}

/**
 * Links sender to receiver outside receiver's sync run (reads in a
 * step, settled waiters). A sender linked first, or among the last
 * LINK_SCAN, is not linked again, as when each step reads the same few
 * signals or waits on the same task. Past that, it may be a copy, which
 * is dropped when the run settles (FLAG_LINKED, settleDeps).
 * @param {Receiver} receiver
 * @param {Sender} sender
 */
function link(receiver, sender) {
	let dep1 = receiver._dep1;
	if (dep1 === null) {
		receiver._dep1 = sender;
		receiver._dep1slot = connect(sender, receiver, -1);
	} else if (dep1 !== sender) {
		let deps = receiver._deps;
		if (deps === null) {
			receiver._deps = [sender, connect(sender, receiver, 0)];
		} else {
			let depslot = deps.length;
			let stop = depslot > LINK_SCAN ? depslot - LINK_SCAN : 0;
			for (let i = depslot - 2; i >= stop; i -= 2) {
				if (deps[i] === sender) {
					return;
				}
			}
			if (stop > 0) {
				receiver._flag |= FLAG_LINKED;
			}
			deps.push(sender, connect(sender, receiver, depslot));
		}
	}
}

/** How far back link() looks for a sender in _deps: 8 pairs. */
const LINK_SCAN = 16;

/**
 * Links receiver into the sender's subscriber list. Most senders have
 * one or two subscribers, so the first sits in _sub1, and only the
 * second allocates _subs.
 *
 * Links are two-way. _subs holds [receiver, depslot] pairs and _deps
 * holds [sender, subslot] pairs, each slot being the index of the
 * matching pair on the other side, or -1 for _sub1/_dep1. Either side
 * can then unlink in O(1) by swapping its last pair into the hole.
 * _sub1 needs no slot: it never moves, and unlinking it only clears it.
 * @param {Sender} sender
 * @param {Receiver} receiver
 * @param {number} depslot - index of the pair in receiver's _deps, -1 for _dep1
 * @returns {number} subslot - index of the pair in sender's _subs, -1 for _sub1
 */
function connect(sender, receiver, depslot) {
	if (sender._sub1 === null) {
		sender._sub1 = receiver;
		return -1;
	}
	let subs = sender._subs;
	if (subs === null) {
		sender._subs = [receiver, depslot];
		return 0;
	}
	let subslot = subs.length;
	subs.push(receiver, depslot);
	return subslot;
}

/**
 * Removes the receiver at subslot from sender's subscriber list.
 * Swap-with-last O(1), then points the moved receiver's dep pair at
 * its new index.
 * Disposed senders have already dropped their subscribers.
 * @param {Sender} sender
 * @param {number} subslot
 * @returns {void}
 */
function clearReceiver(sender, subslot) {
	if (sender._flag & FLAG_DISPOSED) {
		return;
	}
	if (subslot === -1) {
		sender._sub1 = null;
	} else {
		let subs = sender._subs;
		let lastSlot = /** @type {number} */ (subs.pop());
		let lastNode = /** @type {Receiver} */ (subs.pop());
		if (subslot !== subs.length) {
			subs[subslot] = lastNode;
			subs[subslot + 1] = lastSlot;
			if (lastSlot === -1) {
				lastNode._dep1slot = subslot;
			} else {
				lastNode._deps[lastSlot + 1] = subslot;
			}
		}
	}
}

/**
 * Points sender's pair for a dep that moved to depslot in its
 * receiver's _deps (or to _dep1, for -1). A receiver in _sub1 has no
 * pair to update, and neither has a disposed sender, whose lists
 * clearSubs dropped.
 * @param {Sender} sender
 * @param {number} subslot
 * @param {number} depslot
 * @returns {void}
 */
function moveDep(sender, subslot, depslot) {
	if (subslot !== -1 && sender._subs !== null) {
		sender._subs[subslot + 1] = depslot;
	}
}

/**
 * Removes the dep pair at i from a receiver's _deps array.
 * Swap-with-last O(1).
 * @param {Array<Sender | number>} deps
 * @param {number} i
 * @returns {void}
 */
function removeDep(deps, i) {
	clearReceiver(
		/** @type {Sender} */(deps[i]),
		/** @type {number} */(deps[i + 1])
	);
	let lastSlot = /** @type {number} */ (deps.pop());
	let lastDep = /** @type {Sender} */ (deps.pop());
	if (i !== deps.length) {
		deps[i] = lastDep;
		deps[i + 1] = lastSlot;
		moveDep(lastDep, lastSlot, i);
	}
}

/**
 * Removes receiver from all its deps' subscriber lists. One swept
 * during its own run may hold deps that run read first, pushed as
 * [sender, 0] to be linked when it ends (see _read): they are only
 * dropped. _dep1 is always linked. _deps goes last: an unlink may move
 * another of its pairs, and point it at its new slot.
 * @param {Receiver} receiver
 * @returns {void}
 */
function clearDeps(receiver) {
	if (receiver._dep1 !== null) {
		clearReceiver(receiver._dep1, receiver._dep1slot);
		receiver._dep1 = null;
	}
	let deps = receiver._deps;
	if (deps !== null) {
		for (let i = 0; i < deps.length; i += 2) {
			let sender = /** @type {Sender} */ (deps[i]);
			let slot = /** @type {number} */ (deps[i + 1]);
			let subs = sender._subs;
			if (slot === -1 || (subs !== null && subs[slot] === receiver && subs[slot + 1] === i)) {
				clearReceiver(sender, slot);
			}
		}
		receiver._deps = null;
	}
}

/**
 * Unlinks a receiver being disposed from its deps. A swept bound one
 * only holds its dep, unlinked. A swept unbound one holds none, unless
 * its run threw after the sweep, past the tail that unlinks what it
 * linked since (a setup run's deps).
 * @param {Receiver} node
 * @param {number} flag - its flags before the disposal
 * @returns {void}
 */
function dropDeps(node, flag) {
	if ((flag & (FLAG_DISPOSING | FLAG_BOUND)) === (FLAG_DISPOSING | FLAG_BOUND)) {
		node._dep1 = null;
	} else {
		clearDeps(node);
	}
}

/**
 * Nulls out sender's subscriber list on disposal.
 * Receivers self-heal: dynamic nodes remove stale deps via
 * patchDeps on next re-run, and a disposed sender never notifies its
 * stable receivers again. clearReceiver skips disposed senders, so
 * their pairs need no unlinking.
 * @param {Sender} sender
 * @returns {void}
 */
function clearSubs(sender) {
	sender._sub1 = null;
	sender._subs = null;
}

/**
 * A setup run of a node that has deps: a stable task or spawn re-run
 * before its first activation settled, or a stable node whose setup run
 * threw, which keeps it in setup. What
 * the dropped activation tracked is dropped, and it tracks again from
 * scratch, so setup never links a dep twice.
 * @param {Receiver} node
 * @returns {void}
 */
function restartSetup(node) {
	clearDeps(node);
}

/**
 * After a dynamic fn re-execution, reconciles dep subscriptions.
 * A dep read in this run carries the run's stamp (`version`); one that
 * does not was dropped, and is unlinked. The first `depCount` deps are
 * the previous run's; the deps from `existingLen` to `newLen` were first
 * read in this run, and are connected as they move into the slots of
 * the dropped ones, so the kept deps are compacted in place.
 *
 * @param {Receiver} node
 * @param {number} version
 * @param {number} depCount
 * @param {number} newLen
 * @returns {void}
 */
function patchDeps(node, version, depCount, newLen) {
	let deps = node._deps;
	let existingLen = depCount > 1 ? (depCount - 1) * 2 : 0;
	let newidx = existingLen;

	/** Check dep1 - always exists when depCount >= 1, and _read never
	 *  writes new deps into dep1 (only setup does), so the only
	 *  question is whether dep1 was reused or dropped. */
	let dep1 = node._dep1;
	if (dep1 !== null && dep1._stamp !== version) {
		clearReceiver(dep1, node._dep1slot);
		if (newidx < newLen) {
			let newDep = /** @type {Sender} */ (deps[newidx]);
			node._dep1 = newDep;
			node._dep1slot = connect(newDep, node, -1);
			newidx += 2;
		} else {
			node._dep1 = null;
		}
	}

	if (deps === null) {
		return;
	}

	/**
	 * Three-pointer scan over [sender, subslot] pairs:
	 *   i      - forward through the existing region
	 *   newidx - next new dep to consume (unsubscribed, in new region)
	 *   tail   - end of the live region, shrinks as reused deps are
	 *            taken from the back
	 */
	let i = 0;
	let tail = existingLen;
	while (i < tail) {
		let dep = /** @type {Sender} */ (deps[i]);
		if (dep._stamp === version) {
			i += 2;
			continue;
		}
		/** Dropped — unbind */
		clearReceiver(dep, /** @type {number} */(deps[i + 1]));
		if (newidx < newLen) {
			let newDep = /** @type {Sender} */ (deps[newidx]);
			deps[i] = newDep;
			deps[i + 1] = connect(newDep, node, i);
			newidx += 2;
			i += 2;
		} else {
			/** Fill the slot with a kept dep from the back, unbinding the
			 *  dropped ones passed on the way; none left ends the region. */
			for (; ;) {
				if (tail <= i + 2) {
					tail = i;
					break;
				}
				tail -= 2;
				let tDep = /** @type {Sender} */ (deps[tail]);
				let tSlot = /** @type {number} */ (deps[tail + 1]);
				if (tDep._stamp === version) {
					deps[i] = tDep;
					deps[i + 1] = tSlot;
					moveDep(tDep, tSlot, i);
					i += 2;
					break;
				}
				clearReceiver(tDep, tSlot);
			}
		}
	}
	/** No deps before this run: the first new dep becomes dep1. */
	if (node._dep1 === null && newidx < newLen) {
		let newDep = /** @type {Sender} */ (deps[newidx]);
		node._dep1 = newDep;
		node._dep1slot = connect(newDep, node, -1);
		newidx += 2;
	}
	while (newidx < newLen) {
		let dep = /** @type {Sender} */ (deps[newidx]);
		deps[tail] = dep;
		deps[tail + 1] = connect(dep, node, tail);
		tail += 2;
		newidx += 2;
	}

	/** Promote last array entry to dep1 when dep1 is empty. */
	if (node._dep1 === null && tail > 0) {
		tail -= 2;
		let dep = /** @type {Sender} */ (deps[tail]);
		let slot = /** @type {number} */ (deps[tail + 1]);
		node._dep1 = dep;
		node._dep1slot = slot;
		moveDep(dep, slot, -1);
	}

	/** Trim or null out. */
	if (tail === 0) {
		node._deps = null;
	} else {
		let excess = deps.length - tail;
		if (excess > 0) {
			/**
			 * pop() is vastly faster than setting .length
			 * likely even beyond 20, but it's a reasonable limit
			 */
			if (excess < 20) {
				while (excess-- > 0) {
					deps.pop();
				}
			} else {
				deps.length = tail;
			}
		}
	}
}

/**
 * Stamps a receiver's existing deps for a dynamic run by stamp, saving
 * any stamp above FENCE to VSTACK. The deps before `cur`, which the run
 * has read already, get the run's stamp `version`, and the rest
 * version - 1: a dep the run reads again is then counted in REUSED.
 * `cur` is a cursor position, as CURSOR: -1 before a run (an effect's,
 * or a FLAG_SHUFFLE compute's), where nothing is read yet, or where a
 * cursor run missed (leaveCursor).
 * @param {number} version
 * @param {number} cur
 * @param {Sender | null} dep1
 * @param {Array<Sender> | null} deps
 * @returns {number} the number of deps
 */
function sweepDeps(version, cur, dep1, deps) {
	let depCount = 0;
	let vstack = VSTACK;
	let vcount = VCOUNT;
	let transaction = FENCE;
	if (dep1 !== null) {
		let depver = dep1._stamp;
		if (depver > transaction) {
			vstack[vcount++] = dep1;
			vstack[vcount++] = depver;
		}
		dep1._stamp = cur === -1 ? version - 1 : version;
		depCount = 1;
	}
	if (deps !== null) {
		let count = deps.length;
		for (let i = 0; i < count; i += 2) {
			let dep = deps[i];
			let depver = dep._stamp;
			if (depver > transaction) {
				vstack[vcount++] = dep;
				vstack[vcount++] = depver;
			}
			dep._stamp = i < cur ? version : version - 1;
		}
		depCount += count >> 1;
	}
	VCOUNT = vcount;
	return depCount;
}

/**
 * A read in a FLAG_CURSOR run: true when the sender is the next dep its
 * last run read, or the one this run read just before, a repeat. The
 * read then needs no stamp. Any other read is the run's first miss: it
 * leaves the cursor (leaveCursor), and the read goes on by stamp.
 * @param {Receiver} node
 * @param {Sender} sender
 * @returns {boolean}
 */
function cursorRead(node, sender) {
	let cur = CURSOR;
	if (cur === -1) {
		if (node._dep1 === sender) {
			CURSOR = 0;
			return true;
		}
	} else {
		let deps = node._deps;
		if (deps !== null && cur < deps.length && deps[cur] === sender) {
			CURSOR = cur + 2;
			return true;
		}
		if ((cur === 0 ? node._dep1 : deps[cur - 2]) === sender) {
			return true;
		}
	}
	leaveCursor(node);
	return false;
}

/**
 * The first miss of a cursor run pays for the stamps it skipped: the
 * deps before the cursor, which it read, are stamped as the reads would
 * have, and the rest swept (sweepDeps). REUSED counts the deps read, so
 * the run goes on by stamp as if it had started that way. The node is
 * marked FLAG_SHUFFLE: its next runs track by stamp, and skip the
 * cursor that would miss again.
 * @param {Receiver} node
 */
function leaveCursor(node) {
	let cur = CURSOR;
	sweepDeps(STAMP, cur, node._dep1, node._deps);
	REUSED = cur === -1 ? 0 : 1 + (cur >> 1);
	node._flag = (node._flag & ~FLAG_CURSOR) | FLAG_SHUFFLE;
}

/**
 * Whether any dep the node has read in its current run is loading:
 * c.loading() with no argument. The reads already subscribed, so this
 * only scans. In the sync part of a first run, the deps read so far
 * are _dep1 and the run's DSTACK slice; in a dynamic re-run, the deps
 * stamped with its version, since the others may be dropped after it.
 * A stable node reads the same deps every run, and in a step the deps
 * are linked as they are read, so then every dep counts.
 * @param {Receiver} node
 * @returns {boolean}
 */
function depsLoading(node) {
	let flag = node._flag;
	let dep = node._dep1;
	let deps = node._deps;
	let version = -1;
	if (!(flag & FLAG_LOADING) && flag & (FLAG_TRACKING | FLAG_SETUP)) {
		if (flag & FLAG_SETUP) {
			if (dep !== null && dep._flag & FLAG_LOADING) {
				return true;
			}
			for (let i = DBASE; i < DCOUNT; i += 2) {
				if (DSTACK[i]._flag & FLAG_LOADING) {
					return true;
				}
			}
			return false;
		}
		if (node._flag & FLAG_CURSOR) {
			leaveCursor(node);
		}
		version = STAMP;
	}
	if (dep !== null && dep._flag & FLAG_LOADING && (version < 0 || dep._stamp === version)) {
		return true;
	}
	if (deps !== null) {
		for (let i = 0; i < deps.length; i += 2) {
			let sender = deps[i];
			if (sender._flag & FLAG_LOADING && (version < 0 || sender._stamp === version)) {
				return true;
			}
		}
	}
	return false;
}

/* Propagation: notify() marks, needsUpdate() and checkRun() pull. */

/**
 * How many computes deep notify() and checkSingle() recurse before they
 * take the rest of the walk on a stack of their own (notifyDown,
 * checkChain). Recursion is the faster walk, and graphs this deep are
 * rare: the bound keeps the call stack a walk takes constant.
 * @const {number}
 */
var NOTIFY_DEPTH = 256;

/**
 * Marks every subscriber of `node` with `flag`, and wakes (_receive)
 * the ones that were neither pending nor stale already. Disposed,
 * swept and locked subscribers are marked but not woken; _receive
 * tests these too. A compute that wakes marks its own subscribers
 * pending, recursing until NOTIFY_DEPTH (notifyAt), and on a stack of
 * its own past it (notifyDown).
 * @param {Sender} node
 * @param {number} flag
 */
function notify(node, flag) {
	notifyAt(node, flag, NOTIFY_DEPTH);
}

/**
 * notify(), with what is left of its depth: none left, the walk goes on
 * on a stack of its own (notifyDown). Only a compute's _receive passes
 * less than NOTIFY_DEPTH, and marks pending.
 * @param {Sender} node
 * @param {number} flag
 * @param {number} depth - how much deeper a compute it wakes may recurse
 */
function notifyAt(node, flag, depth) {
	if (depth < 0) {
		notifyDown(node);
		return;
	}
	let sub = node._sub1;
	if (sub !== null) {
		let flags = sub._flag;
		sub._flag |= flag;
		if (!(flags & (FLAG_PENDING | FLAG_STALE | FLAG_DISPOSED | FLAG_SHIELD | FLAG_DISPOSING))) {
			sub._receive(depth);
		}
	}
	let subs = node._subs;
	if (subs !== null) {
		let count = subs.length;
		for (let i = 0; i < count; i += 2) {
			sub = subs[i];
			let flags = sub._flag;
			sub._flag |= flag;
			if (
				!(flags & (FLAG_PENDING | FLAG_STALE | FLAG_DISPOSED | FLAG_SHIELD | FLAG_DISPOSING))
			) {
				sub._receive(depth);
			}
		}
	}
}

/**
 * notify(node, FLAG_PENDING) for a compute that woke: marks what reads
 * it pending, and what reads those, depth first, in the order recursion
 * would. A compute it wakes is handled here, as its _receive would (the
 * two must agree), so the walk keeps its place on a stack of its own
 * (NSTACK) instead of the call stack. A compute is pushed only while it
 * has subscribers left to mark: a chain takes no stack at all. An
 * effect or a subscription only queues itself (_receive), so the walk
 * runs no code of anyone's, and never nests.
 * @param {Sender} node
 * @returns {void}
 */
function notifyDown(node) {
	let top = 0;
	let sub = node._sub1;
	let subs = node._subs;
	let count = subs === null ? 0 : subs.length;
	let i = 0;
	for (; ;) {
		if (sub === null) {
			if (i < count) {
				sub = subs[i];
				i += 2;
			} else if (top === 0) {
				return;
			} else {
				/** Back to the last compute with subscribers left. */
				node = /** @type {Sender} */(NSTACK[--top]);
				NSTACK[top] = null;
				i = NINDEX[top];
				subs = node._subs;
				count = subs.length;
				continue;
			}
		}
		let flags = sub._flag;
		sub._flag = flags | FLAG_PENDING;
		if (!(flags & (FLAG_PENDING | FLAG_STALE | FLAG_DISPOSED | FLAG_SHIELD | FLAG_DISPOSING))) {
			if (sub._type & TYPE_SENDER) {
				/** ComputeProto._receive, inline. */
				if (flags & (FLAG_EAGER | FLAG_ASYNC | FLAG_LOADING)) {
					flags |= FLAG_PENDING;
					if (flags & FLAG_EAGER || (flags & (FLAG_LOADING | FLAG_STALE)) === (FLAG_LOADING | FLAG_STALE) || hasWaiters(sub)) {
						COMPUTES[COMPUTE_COUNT++] = sub;
					}
				}
				if (sub._sub1 !== null || sub._subs !== null) {
					if (i < count) {
						NSTACK[top] = node;
						NINDEX[top++] = i;
					}
					node = sub;
					sub = node._sub1;
					subs = node._subs;
					count = subs === null ? 0 : subs.length;
					i = 0;
					continue;
				}
			} else {
				sub._receive();
			}
		}
		sub = null;
	}
}

/**
 * Checks if any dep of a receiver actually changed since it
 * last ran. Pulls stale compute deps to ensure they're current. A
 * check made outside any run, such as a promise's answer to a task,
 * runs it through transact(): pulling the deps
 * can run compute fns, and a fn must run inside a transaction. Each
 * run reads TIME when it starts, so it runs at the transaction's time.
 * @param {Receiver} node
 * @returns {boolean}
 */
function needsUpdate(node) {
	let lastRun = node._time;
	let dep = node._dep1;
	if (dep !== null) {
		let flag = dep._flag;
		/** Only a compute is ever stale or pending. */
		if (flag & (FLAG_STALE | FLAG_PENDING)) {
			FENCE = SEED;
			dep._refresh();
		} else if (flag & FLAG_RUNNING) {
			throw new Error(CYCLE);
		}
		if (dep._ctime > lastRun) {
			return true;
		}
	}
	let deps = node._deps;
	if (deps !== null) {
		let len = deps.length;
		for (let i = 0; i < len; i += 2) {
			dep = deps[i];
			let flag = dep._flag;
			if (flag & (FLAG_STALE | FLAG_PENDING)) {
				FENCE = SEED;
				dep._refresh();
			} else if (flag & FLAG_RUNNING) {
				throw new Error(CYCLE);
			}
			if (dep._ctime > lastRun) {
				return true;
			}
		}
	}
	return false;
}

/**
 * checkRun for a node with one dep (_deps null): brings it up to date,
 * then re-runs the node if that dep changed, or clears its flags. It
 * recurses along single-dep chains until NOTIFY_DEPTH, and walks the
 * rest of a chain on checkRun's stack (checkChain), so a chain of any
 * length takes bounded call stack. A pending dep with deps of its own
 * goes to checkRun.
 * @param {Receiver} node
 * @param {number} depth - how much deeper it may recurse
 * @returns {void}
 */
function checkSingle(node, depth) {
	let dep = node._dep1;
	let flag = dep._flag;
	if (flag & FLAG_STALE) {
		dep._update();
	} else if (flag & FLAG_PENDING) {
		/** A pending dep has a dep, so with no _deps it has one. */
		if (/** @type {Receiver} */(dep)._deps !== null) {
			checkRun(/** @type {Receiver} */(dep));
		} else if (depth > 0) {
			checkSingle(/** @type {Receiver} */(dep), depth - 1);
		} else {
			checkChain(/** @type {Receiver} */(dep));
		}
	} else if (flag & FLAG_RUNNING) {
		/** A dep that runs is checked by its own run, through others. */
		throw new Error(CYCLE);
	}
	if (dep._ctime > node._time) {
		node._update();
	} else {
		node._flag &= ~(FLAG_STALE | FLAG_PENDING);
	}
}

/**
 * checkSingle past its depth: walks down the chain of pending nodes
 * with one dep each, on checkRun's stack (CSTACK), brings the first dep
 * that is not one of them up to date, and then walks back up,
 * re-running each node whose dep changed and clearing the flags of the
 * others. A cycle that a change can reach has a node with two deps,
 * which goes to checkRun, but the walk still checks for one past CMARK,
 * as checkRun does.
 * @param {Receiver} node
 * @returns {void}
 */
function checkChain(node) {
	let base = CTOP;
	let mark = CMARK;
	let dep = node._dep1;
	let flag = dep._flag;
	while ((flag & (FLAG_STALE | FLAG_PENDING)) === FLAG_PENDING && /** @type {Receiver} */(dep)._deps === null) {
		CSTACK[CTOP] = node;
		if (++CTOP === mark) {
			mark = checkCycle(base);
		}
		node = /** @type {Receiver} */(dep);
		dep = node._dep1;
		flag = dep._flag;
	}
	if (flag & FLAG_STALE) {
		dep._update();
	} else if (flag & FLAG_PENDING) {
		checkRun(/** @type {Receiver} */(dep));
	} else if (flag & FLAG_RUNNING) {
		cycleAt(base);
	}
	for (; ;) {
		if (dep._ctime > node._time) {
			node._update();
		} else {
			node._flag &= ~(FLAG_STALE | FLAG_PENDING);
		}
		if (CTOP === base) {
			return;
		}
		dep = node;
		node = CSTACK[--CTOP];
		CSTACK[CTOP] = null;
	}
}

/**
 * Brings a pending receiver up to date. Walks its deps depth-first on
 * an explicit stack (CSTACK, CINDEX), re-running each node whose deps
 * changed, and clearing the flags of each node whose deps did not.
 * @param {Receiver} node
 * @returns {void}
 */
function checkRun(node) {
	let base = CTOP;
	let dep = node._dep1;
	let mark = CMARK;

	/**
	 * Fast descent: walk chains of pending dep1s without the overhead
	 * of the full scan loop. Stops at the first dep1 that is not just
	 * pending.
	 */
	if ((dep._flag & (FLAG_STALE | FLAG_PENDING)) === FLAG_PENDING) {
		do {
			CSTACK[CTOP] = node;
			CINDEX[CTOP] = -1;
			if (++CTOP === mark) {
				mark = checkCycle(base);
			}
			node = dep;
			dep = node._dep1;
		} while (
			dep !== null &&
			(dep._flag & (FLAG_STALE | FLAG_PENDING)) === FLAG_PENDING
		);
	}

	/** -2 = fresh entry (scan from dep1), -1 = resume after dep1, >= 0 = resume after _deps[n] */
	let resumeFrom = -2;

	outer: for (; ;) {
		let lastRun = node._time;
		let i;

		/**
		 * Labeled block: `break scan` skips the flag-clearing code and
		 * jumps directly to the ascend loop when a dep has changed.
		 */
		scan: {
			if (resumeFrom === -2) {
				/** Fresh entry: start scanning from dep1 */
				dep = node._dep1;
				if (dep !== null) {
					let flag = dep._flag;
					if (flag & FLAG_STALE) {
						dep._update();
					} else if (flag & FLAG_PENDING) {
						/** Descend into dep1 — push current node, resume later */
						CSTACK[CTOP] = node;
						CINDEX[CTOP] = -1;
						if (++CTOP === mark) {
							mark = checkCycle(base);
						}
						node = dep;
						continue outer;
					} else if (flag & FLAG_RUNNING) {
						cycleAt(base);
					}
					if (dep._ctime > lastRun) {
						node._update();
						break scan;
					}
				}
				i = 0;
			} else {
				/** Resumed after dep1 (-1) or _deps[resumeFrom]: the ascend
				 *  found that child unchanged already. */
				i = resumeFrom === -1 ? 0 : resumeFrom + 2;
			}

			let deps = node._deps;
			if (deps !== null) {
				let count = deps.length;
				for (; i < count; i += 2) {
					dep = deps[i];
					let flag = dep._flag;
					if (flag & FLAG_STALE) {
						dep._update();
					} else if (flag & FLAG_PENDING) {
						/** Descend into deps[i] — push current node */
						CSTACK[CTOP] = node;
						CINDEX[CTOP] = i;
						if (++CTOP === mark) {
							mark = checkCycle(base);
						}
						node = dep;
						resumeFrom = -2;
						continue outer;
					} else if (flag & FLAG_RUNNING) {
						cycleAt(base);
					}
					if (dep._ctime > lastRun) {
						node._update();
						break scan;
					}
				}
			}

			/** No dep changed - clear flags without re-executing. _time
			 *  stays: it is also the in-flight activation's token. */
			node._flag &= ~(FLAG_STALE | FLAG_PENDING);
		}

		/**
		 * Unified ascend: tight loop that either cascades updates up the
		 * stack (when child _ctime changed) or fast-clears parent flags
		 * (when child didn't change and parent has no more deps to check).
		 * Falls back to the main scan loop only when a parent has
		 * remaining unchecked deps.
		 */
		while (CTOP > base) {
			CTOP--;
			let parent = CSTACK[CTOP];
			/** Release the slot so the popped compute isn't rooted in
			 *  CSTACK until the slot is overwritten by a future call.
			 *  CINDEX holds numbers, so no cleanup needed there. */
			CSTACK[CTOP] = null;
			/**
			 * node is the child the parent was scanning when it pushed.
			 * CINDEX is only read when that child did not change.
			 */
			if (node._ctime > parent._time) {
				/** Child changed — update parent and keep cascading */
				parent._update();
				node = parent;
				continue;
			}
			/** Child unchanged — check if parent has more deps to scan */
			let idx = CINDEX[CTOP];
			if (idx === -1) {
				if (parent._deps !== null) {
					/** Has deps array — resume scanning in main loop */
					node = parent;
					resumeFrom = -1;
					continue outer;
				}
			} else if (idx + 2 < parent._deps.length) {
				/** More entries in deps array — resume scanning */
				node = parent;
				resumeFrom = idx;
				continue outer;
			}
			/** No more deps — clear parent and keep ascending */
			parent._flag &= ~(FLAG_STALE | FLAG_PENDING);
			node = parent;
		}
		return;
	}
}

/**
 * Throws "Cycle detected" out of checkRun, popping what the walk pushed
 * since `base`. A compute whose fn started the walk takes the error as
 * its value, and the walk that pulled that compute goes on: frames left
 * above its own would be popped by its ascend as its parents.
 * @param {number} base
 * @returns {void}
 */
function cycleAt(base) {
	for (let j = base; j < CTOP; j++) {
		CSTACK[j] = null;
	}
	CTOP = base;
	throw new Error(CYCLE);
}

/**
 * Called by checkRun when its stack reaches CMARK, which only happens
 * on a walk deeper than any before it or on a cycle. An acyclic walk
 * never has a node on the stack twice, so a repeat means the descent
 * has looped: it unwinds the stack and throws instead of descending
 * forever. Repeats are found by marking each node with FLAG_VISIT and
 * clearing the marks again, so the scan allocates nothing. Otherwise
 * doubles CMARK and returns it, so deep graphs pay this scan once per
 * doubling of the deepest walk, not per pull.
 * @param {number} base
 * @returns {number}
 */
function checkCycle(base) {
	let top = CTOP;
	let i = base;
	for (; i < top; i++) {
		let node = CSTACK[i];
		if (node._flag & FLAG_VISIT) {
			break;
		}
		node._flag |= FLAG_VISIT;
	}
	/** Clear the marks set so far; a repeat stopped the walk at i. */
	for (let j = base; j < i; j++) {
		CSTACK[j]._flag &= ~FLAG_VISIT;
	}
	if (i < top) {
		cycleAt(base);
	}
	/** A nested checkRun may already have raised it past this depth. */
	if (CTOP >= CMARK) {
		CMARK = CTOP << 1;
	}
	return CMARK;
}

/**
 * Marks a node stale, as notify() marks a subscriber, and wakes it if
 * nothing had yet. Disposed, swept and locked nodes are marked but
 * not woken, as there. The drain handler for a queued refresh().
 * @param {Compute | Effect} node
 * @returns {void}
 */
function markStale(node) {
	let flag = node._flag;
	node._flag = flag | FLAG_STALE;
	if (!(flag & (FLAG_PENDING | FLAG_STALE | FLAG_DISPOSED | FLAG_SHIELD | FLAG_DISPOSING))) {
		node._receive(NOTIFY_DEPTH);
	}
}

/**
 * c.refresh(node): runs the node again, as if one of its dependencies
 * had changed: for a value it derives from outside the graph, such as
 * storage or a server, that the graph can't see change. c.touch() tells
 * a node's readers that its value changed; c.refresh() asks the node
 * itself to derive it again, and only its readers that see a new value
 * run. A compute with no readers goes stale, and runs on its next read.
 * While the engine is busy, the node's own run included, it is queued,
 * as a write is; in a step, until the step ends. Without a node, a
 * node's context refreshes its own. Anything else, a signal or a root,
 * has nothing to run again.
 * @this {Receiver}
 * @param {(Compute | Effect | Subscribe)=} node
 * @returns {void}
 */
function contextRefresh(node) {
	if (DEV) {
		checkCurrent(this);
	}
	if (IDLE) {
		ended(this);
	}
	refreshNode(node !== void 0 ? node : this);
}

/**
 * contextRefresh()'s body.
 * @param {?} node
 * @returns {void}
 */
function refreshNode(node) {
	if (node._flag & FLAG_DISPOSED) {
		throw new Error(ILLEGAL_READ);
	}
	/** A channel has no fn to run. */
	if (node._type & TYPE_RECEIVER && node._fn !== keepPrev) {
		runOrPost(node, markStale);
	}
}

ClockProto.refresh = ComputeProto.refresh = contextRefresh;

/* Writes: c.set(), c.touch(), and the write queue. */

/**
 * A write to a signal. Outside any run it is a tick of its own: the
 * value is stored, and its readers run before it returns; an updater
 * that throws throws to the writer. In a run it is queued for the next
 * tick, with the value as payload, and the tick commits the writes in
 * the order they were made. An updater is queued too, and runs then, on
 * the value the writes before it left: the run that wrote it never sees
 * it run. Each tick drains its queue before the engine is idle again.
 * @template T
 * @param {Signal<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function write(node, value) {
	if (IDLE) {
		value = resolveValue(node._value, value);
		if (node._value !== value) {
			node._value = value;
			/** With no subscribers there is nothing to notify or flush.
			 *  _subs keeps an empty array once its last pair is removed. */
			let subs = node._subs;
			if (node._sub1 !== null || (subs !== null && subs.length > 0)) {
				notify(node, FLAG_STALE);
				flush();
			}
		}
	} else {
		postSettle(node, commit, value);
	}
}

/**
 * Resolves an updater against `current`.
 * @template T
 * @param {T} current
 * @param {T | (function(T): T)} value
 * @returns {T}
 */
function resolveValue(current, value) {
	return typeof value === "function" ? value(current) : value;
}

/**
 * Drain handler for a queued write to a signal: resolves an updater on
 * the value the writes before it left, stores the value, and notifies
 * if it changed. An updater that throws loses its own write alone: the
 * drain collects its error. What an updater pulled ran at this time:
 * the clock moves on, so the writes after it count as changes to it.
 * @template T
 * @param {Signal<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function commit(node, value) {
	if (typeof value === "function") {
		value = value(node._value);
		TIME++;
	}
	if (node._value !== value) {
		node._value = value;
		notify(node, FLAG_STALE);
	}
}

/**
 * A write to a compute. It overrides the value the fn derived, until a
 * dep changes: the fn then runs again, with the written value as prev.
 * In a run it is queued for the tick to commit, as a signal's write is,
 * updater and all, and outside any run it is a tick of its own, whose
 * updater runs at once. A disposed node takes no writes. A task, and a
 * compute that waits on a callback, have rules of their own (writeTask).
 *
 * A compute is brought up to date before it is written, as a read
 * would: the write overrides what the fn derives now, so a change of a
 * dep made before the write does not undo it later. Only running the fn
 * can do that: its deps are the ones its last run read, and a compute
 * marked fresh over them could miss a dep it reads now, or be left
 * waiting on one that waits on it.
 * @template T
 * @param {Compute<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function writeCompute(node, value) {
	let flag = node._flag;
	if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
		return;
	}
	if (flag & FLAG_ASYNC) {
		ART._writeTask(node, value);
		return;
	}
	if (flag & (FLAG_STALE | FLAG_PENDING) && !(flag & (FLAG_SCHEDULED | FLAG_RUNNING))) {
		refreshWrite(node);
		/** Its run, or the flush after it, may have disposed it. */
		flag = node._flag;
		if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
			return;
		}
	}
	if (IDLE) {
		if (typeof value === "function") {
			value = updateValue(node, value);
			/** The updater may have written or disposed it: its write was
			 *  first. */
			if (node._flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
				return;
			}
		}
		/** Committed as a tick of its own, which never enters the write
		 *  queue: the drain then reads signals alone, as it does in a
		 *  program that writes no computes. */
		transact(commitCompute, node, value);
	} else {
		node._flag = flag | FLAG_SCHEDULED;
		postSettle(node, typeof value === "function" ? updateCompute : commitCompute, value);
	}
}

/**
 * Brings a stale or pending compute up to date before it is written
 * (writeCompute), or changed in place (c.touch()). The caller tests
 * that it is out of date and has no write queued: one queued already
 * brought it up to date, and later writes in the run keep that.
 * @param {Compute} node
 * @returns {void}
 */
function refreshWrite(node) {
	if (IDLE) {
		pull(node);
	} else {
		/** Written from a run that it is being checked for, up the
		 *  stack: the check throws "Cycle detected". Its own run
		 *  comes then, and gets the write as prev. */
		try {
			node._refresh();
		} catch (err) { }
	}
}

/**
 * Runs an updater on a compute's value. A failed compute, or one that
 * runs after it failed, holds a Fault: the updater gets the value it
 * had before.
 * @template T
 * @param {Compute<T>} node
 * @param {function(T): T} fn
 * @returns {T}
 */
function updateValue(node, fn) {
	let current = node._value;
	return fn(current instanceof Fault ? current._val : current);
}

/**
 * Drain handler for an updater queued for a compute: it runs on the
 * value the writes before it left, and its value is committed. One
 * that throws loses its own write alone.
 * @template T
 * @param {Compute<T>} node
 * @param {function(T): T} fn
 * @returns {void}
 */
function updateCompute(node, fn) {
	if (!(node._flag & (FLAG_DISPOSED | FLAG_DISPOSING))) {
		let value = updateValue(node, fn);
		/** What it pulled ran at this time (commit). */
		TIME++;
		commitCompute(node, value);
	}
}

/**
 * Drain handler for a write to a compute: stores the value, and tells
 * its readers if it changed. It runs no fn: a dep that changed in the
 * same tick left the node stale, and its run then takes the written
 * value as prev. The write replaces an error.
 * @template T
 * @param {Compute<T>} node
 * @param {T} value
 * @returns {void}
 */
function commitCompute(node, value) {
	let flag = (node._flag &= ~FLAG_SCHEDULED);
	if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
		return;
	}
	node._flag = flag & ~FLAG_ERROR;
	if (flag & FLAG_ERROR || node._value !== value) {
		node._value = value;
		node._ctime = TIME;
		notify(node, FLAG_STALE);
	}
}

/**
 * c.touch(node, fn) on a compute: a write, as c.set(node, updater) is,
 * whose updater changes the value in place. It takes the same path as
 * writeCompute: an out of date compute runs first, a failed one gives
 * fn the value it had before it failed, and the change replaces the
 * error. Unlike a write, it always notifies: the value is the same
 * object. A fn that throws changes nothing, and the error stays. A task
 * keeps the plain touch (clockTouch): its value is its fn's to settle.
 * @template T
 * @param {Compute<T>} node
 * @param {function(T): void} fn
 * @returns {void}
 */
function touchCompute(node, fn) {
	let flag = node._flag;
	if (flag & FLAG_DISPOSING) {
		return;
	}
	if (flag & (FLAG_STALE | FLAG_PENDING) && !(flag & (FLAG_SCHEDULED | FLAG_RUNNING))) {
		refreshWrite(node);
		/** Its run, or the flush after it, may have disposed it. */
		flag = node._flag;
		if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
			return;
		}
	}
	if (IDLE) {
		let value = touchValue(node, fn);
		/** fn may have disposed it. */
		if (!(node._flag & (FLAG_DISPOSED | FLAG_DISPOSING))) {
			transact(commitTouch, node, value);
		}
	} else {
		node._flag = flag | FLAG_SCHEDULED;
		postSettle(node, pokeCompute, fn);
	}
}

/**
 * Runs a touch's fn on a compute's value, and returns the value: a
 * failed compute's is the one it had before it failed (updateValue).
 * @template T
 * @param {Compute<T>} node
 * @param {function(T): void} fn
 * @returns {T}
 */
function touchValue(node, fn) {
	let value = node._value;
	if (value instanceof Fault) {
		value = value._val;
	}
	fn(value);
	return value;
}

/**
 * Drain handler for a touch queued for a compute, as updateCompute is
 * for an updater: fn runs on the value the writes before it left.
 * @template T
 * @param {Compute<T>} node
 * @param {function(T): void} fn
 * @returns {void}
 */
function pokeCompute(node, fn) {
	if (!(node._flag & (FLAG_DISPOSED | FLAG_DISPOSING))) {
		let value = touchValue(node, fn);
		/** What it pulled ran at this time (commit). */
		TIME++;
		commitTouch(node, value);
	}
}

/**
 * Commits a touch to a compute, as commitCompute commits a write, but
 * always notifies: the value changed in place.
 * @template T
 * @param {Compute<T>} node
 * @param {T} value
 * @returns {void}
 */
function commitTouch(node, value) {
	let flag = (node._flag &= ~FLAG_SCHEDULED);
	if (!(flag & (FLAG_DISPOSED | FLAG_DISPOSING))) {
		node._flag = flag & ~FLAG_ERROR;
		node._value = value;
		node._ctime = TIME;
		notify(node, FLAG_STALE);
	}
}

/**
 * Whether others wait on a task or a channel through c.suspend(). The
 * list is nulled once its last waiter goes.
 * @param {Compute | Effect | AsyncReceiver} node
 * @returns {boolean}
 */
function hasWaiters(node) {
	let fiber = node._fib;
	return fiber !== null && fiber._wait1 !== null;
}

/**
 * Drain handler for c.touch() on a signal or a task, and for a touch
 * with no fn (a compute's with one is pokeCompute). No value write:
 * every one notifies, as every changing write does. Its fn, if any,
 * changes the value first, as the writes queued before it left it. A fn
 * that throws, or disposes the node, notifies no one.
 * @template T
 * @param {Sender<T>} node
 * @param {(function(T): void)=} fn
 */
function poke(node, fn) {
	if (typeof fn === "function") {
		let value = node._value;
		fn(value instanceof Fault ? value._val : value);
		/** What it pulled ran at this time (commit). */
		TIME++;
		if (node._flag & FLAG_DISPOSED) {
			return;
		}
	}
	notify(node, FLAG_STALE);
}

/**
 * Queues `fn(node, payload)` on the write queue, which the drain
 * runs in order: a write (write, writeCompute: a compute's is marked
 * FLAG_SCHEDULED), a c.touch(), a refresh(), or a settle made while the
 * engine is busy, such as a callback resolved from inside another
 * node's fn. Each brings its own handler, so the drain loop does not
 * branch. A queued settle leaves the node loading until the drain
 * settles it, so a run in progress never sees the graph change under
 * it. A settle made while the node's own fn runs (FLAG_CALLBACK) is
 * held by the node instead.
 * @param {Sender | Disposer} node
 * @param {Function} fn
 * @param {*=} payload
 * @returns {void}
 */
function postSettle(node, fn, payload) {
	let index = SENDER_COUNT++;
	SENDERS[index] = /** @type {Sender} */(node);
	UPDATES[index] = fn;
	PAYLOADS[index] = payload;
}

/**
 * Runs fn(node, payload) now, at idle, as a transaction, or queues it
 * for the running drain (postSettle).
 * @param {Sender | Disposer} node
 * @param {function(?, ?): void} fn
 * @param {*=} payload
 * @returns {void}
 */
function runOrPost(node, fn, payload) {
	if (IDLE) {
		transact(fn, node, payload);
	} else {
		postSettle(node, fn, payload);
	}
}

/**
 * Returns the signal's current value, for c.peek(). No dependency
 * tracking: that happens through `c.get(sender)` on the context.
 * @template T
 * @this {Signal<T>}
 * @returns {T}
 */
SignalProto._peek = function () {
	return this._value;
};


/**
 * c.touch() on the global `c`: a write without a new value, for a value
 * changed in place. Every subscriber runs again, as for a write that
 * changes the value. Given fn, it changes the value first, and what fn
 * returns is ignored. Outside any run, fn gets what a read would give,
 * and the touch is a tick of its own. A run or a transaction queues it,
 * fn and all: fn runs as the tick commits, on the value the writes
 * queued before it left, so no run in this tick sees the change. On a
 * compute, fn is a write, as c.set()'s updater is (touchCompute).
 * @template T
 * @param {Sender<T>} sender
 * @param {(function(T): void)=} fn
 * @returns {void}
 */
function clockTouch(sender, fn) {
	let flag = sender._flag;
	if (flag & FLAG_DISPOSED) {
		throw new Error(ILLEGAL_READ);
	}
	if (sender._type & TYPE_RECEIVER && !(flag & FLAG_ASYNC) && typeof fn === "function") {
		touchCompute(/** @type {Compute<T>} */(sender), fn);
		return;
	}
	if (IDLE) {
		if (typeof fn === "function") {
			fn(sender._peek());
			/** fn may have disposed it. */
			if (sender._flag & FLAG_DISPOSED) {
				return;
			}
		}
		notify(sender, FLAG_STALE);
		flush();
	} else {
		postSettle(sender, poke, fn);
	}
}

/**
 * c.touch() on a node's context: as on the global `c`, once the context
 * is checked (contextSet).
 * @throws
 * @template T
 * @this {Receiver}
 * @param {Sender<T>} sender
 * @param {(function(T): void)=} fn
 * @returns {void}
 */
function contextTouch(sender, fn) {
	if (DEV) {
		checkCurrent(this);
	}
	if (IDLE) {
		ended(this);
	}
	clockTouch(sender, fn);
}

/**
 * Throws if the node's context has ended: the node was disposed, or is
 * in a tree a c.fatal() ended, which is torn down at the tick's end.
 * Only code from outside a run is checked, at idle: a teardown's own
 * cleanups still write through it.
 * @throws
 * @param {Receiver} node
 * @returns {void}
 */
function ended(node) {
	let flag = node._flag;
	if (flag & FLAG_DISPOSED || (flag & FLAG_DISPOSING && isKilled(node))) {
		throw new Error(ENDED);
	}
}

/**
 * c.set() on the global `c` and on a root: a write as from outside any
 * run, which a run or a transaction queues. A compute or a task has a
 * write path of its own (writeCompute): c.set() tells one from a signal
 * by its type, which costs a signal's write nothing that can be
 * measured, and no flag bit.
 * @template T
 * @param {Sender<T>} sender
 * @param {(function(T): T) | T} value
 * @returns {void}
 */
function clockSet(sender, value) {
	if (sender._type & TYPE_RECEIVER) {
		writeCompute(/** @type {Compute<T>} */(sender), value);
	} else {
		write(/** @type {Signal<T>} */(sender), value);
	}
}

/**
 * c.set() on a node's context. In a run or a step, the write is queued,
 * and lands when it ends. Outside its run, as from an event handler, it
 * is a write from outside, and so is one made while the run waits at a
 * suspend; once the node is disposed, it throws (ended).
 * @throws
 * @template T
 * @this {Receiver}
 * @param {Sender<T>} sender
 * @param {(function(T): T) | T} value
 * @returns {void}
 */
function contextSet(sender, value) {
	if (DEV) {
		checkCurrent(this);
	}
	if (IDLE) {
		ended(this);
	}
	clockSet(sender, value);
}

/**
 * The development build's c.set() on the global c, a root and a scope:
 * the global c checks that no callback anod runs uses it (checkCurrent).
 * clockSet() itself is the writes' body, called from other methods.
 * @this {Clock}
 * @template T
 * @param {Sender<T>} sender
 * @param {(function(T): T) | T} value
 * @returns {void}
 */
function devClockSet(sender, value) {
	checkCurrent(this);
	clockSet(sender, value);
}

if (DEV) {
	ClockProto.set = devClockSet;
} else {
	ClockProto.set = clockSet;
}
/** A root's context writes as the global `c` does, until the root is
 *  disposed: from outside a run, it has ended then, and throws (ended:
 *  a root has no run of its own). During the disposal, its cleanups
 *  still write through it. */
RootProto.set = ComputeProto.set = EffectProto.set = contextSet;
ClockProto.touch = ComputeProto.touch = contextTouch;

/**
 * c.batch(fn): fn(c) runs, and its writes land together. In a run or a
 * step, they do already, so fn just runs. From outside, as in a
 * listener, it is a transaction of its own. Returns what fn returns.
 * @throws
 * @template R
 * @this {Receiver | Context}
 * @param {function(?): R} fn
 * @returns {R}
 */
ClockProto.batch = ComputeProto.batch = function (fn) {
	if (DEV) {
		checkCurrent(this);
	}
	if (IDLE) {
		ended(nodeOf(this));
	}
	return transact(fn, this);
};

/**
 * c.guard(fn): writes that never run their writer again. fn runs when
 * the flush the writer ran in has drained, and the writes it makes land
 * together. While they commit, the writer is marked stale, which the
 * walk skips, so a change they make never reaches it: not by the
 * senders it reads, and not by the computes over them. A change from
 * anywhere else does, and it then runs again and reads its own writes.
 * A guard made at idle lands at once, and one made in a step when the
 * step's writes do.
 * @template C
 * @param {Receiver} node - the writer
 * @param {C} ctx - its context, which fn is called with
 * @param {function(C): void} fn
 * @returns {void}
 */
function guard(node, ctx, fn) {
	/** Made in a guard fn of the same writer: it joins it. */
	if (GUARD === node) {
		fn(ctx);
		return;
	}
	GUARDS[GUARD_COUNT++] = node;
	GUARDS[GUARD_COUNT++] = ctx;
	GUARDS[GUARD_COUNT++] = fn;
	GUARDS[GUARD_COUNT++] = node._time;
	if (IDLE) {
		flush();
	}
}

/**
 * Lands the guards of the first writer in GUARDS, every one it has made,
 * in order: the flush has drained, and they commit in the pass it runs
 * next. The other writers' wait for their turn, so that the writes of
 * one never hide those of another. A guard is dropped when its writer
 * has run since it was made, or was disposed: a re-run made its own
 * guards, or chose not to. For a task or a spawn, that is when its
 * context has ended. A writer that is stale or pending already runs
 * again, and reads its writes: it is not marked. A fn that throws keeps
 * the writes it made before, as batch() does, and its error goes to the
 * writer's owners.
 * @returns {void}
 */
function landGuard() {
	let node = /** @type {Receiver} */(GUARDS[0]);
	let count = GUARD_COUNT;
	/** The last landing's array, emptied: a landing inside this one
	 *  makes its own. */
	let fns = LANDING === null ? [] : LANDING;
	LANDING = null;
	let n = 0;
	let rest = 0;
	for (let i = 0; i < count; i += 4) {
		if (GUARDS[i] === node) {
			fns[n++] = GUARDS[i + 1];
			fns[n++] = GUARDS[i + 2];
			fns[n++] = GUARDS[i + 3];
		} else {
			for (let j = 0; j < 4; j++) {
				GUARDS[rest++] = GUARDS[i + j];
			}
		}
	}
	for (let i = rest; i < count; i++) {
		GUARDS[i] = null;
	}
	GUARD_COUNT = rest;
	GUARD = node;
	for (let i = 0; i < n; i += 3) {
		let ctx = fns[i];
		if (
			!(node._flag & FLAG_DISPOSED) &&
			(ctx === node ? node._time === fns[i + 2] : ctx._node === node)
		) {
			try {
				if (DEV) {
					devRun(node, fns[i + 1], ctx);
				} else {
					fns[i + 1](ctx);
				}
			} catch (err) {
				/** UNWIND, from a c.fatal() in fn, is no error. */
				if (err !== UNWIND) {
					/** A compute's or a task's has no owner: the flush
					 *  throws it, as an updater's throw. */
					raise(node._owner, failure(err));
				}
			}
		}
	}
	for (let i = 0; i < n; i++) {
		fns[i] = null;
	}
	LANDING = fns;
	/** A disposal's cleanups write once the flush runs: they are fn's too. */
	if (SENDER_COUNT + DISPOSER_COUNT > 0 && !(node._flag & (FLAG_STALE | FLAG_PENDING | FLAG_DISPOSED))) {
		node._flag |= FLAG_STALE;
	} else {
		GUARD = null;
		/** A task fn pulled may have settled and resumed a step. */
		if (GUARD_STEP_COUNT > 0) {
			runGuardSteps();
		}
	}
}

/**
 * Releases the guarded writer once its writes have committed. The walk
 * skipped it, so the computes it reads that the writes reached are
 * stale, with no mark on it: they are brought up to date now, while the
 * writes are the only change, or a later change to them would stop
 * there, and never reach it. Its marks go, those the walk left on it
 * included. It has seen the writes then: _time moves on to now, so a
 * later notice through those computes that changes nothing does not run
 * it either. The activation stays as it was, on its fiber (runOf).
 * The callback steps the writes resumed run then (GUARD_STEPS).
 * @returns {void}
 */
function unguard() {
	let node = /** @type {Receiver} */(GUARD);
	GUARD = null;
	try {
		let dep = node._dep1;
		if (dep !== null && dep._flag & (FLAG_STALE | FLAG_PENDING)) {
			FENCE = SEED;
			dep._refresh();
		}
		let deps = node._deps;
		if (deps !== null) {
			let len = deps.length;
			for (let i = 0; i < len; i += 2) {
				dep = deps[i];
				if (dep._flag & (FLAG_STALE | FLAG_PENDING)) {
					FENCE = SEED;
					dep._refresh();
				}
			}
		}
	} catch (err) {
		collect(err);
	}
	node._time = TIME;
	node._flag &= ~(FLAG_STALE | FLAG_PENDING);
	if (GUARD_STEP_COUNT > 0) {
		runGuardSteps();
	}
}

/**
 * Runs the callback steps that the guarded writes resumed (GUARD_STEPS),
 * now that the writer is released. Each still checks that its run is
 * current (relay). Their writes land in the same drain.
 * @returns {void}
 */
function runGuardSteps() {
	let steps = GUARD_STEPS;
	let count = GUARD_STEP_COUNT;
	GUARD_STEPS = takeSpare();
	GUARD_STEP_COUNT = 0;
	ART._drainSteps(steps, count);
	SPARE_STEPS = steps;
}

/**
 * The spare step queue, or a new one while a drain holds it.
 * @returns {Array}
 */
function takeSpare() {
	let spare = SPARE_STEPS;
	SPARE_STEPS = null;
	return spare === null ? [] : spare;
}

/**
 * @this {Receiver}
 * @param {function(Receiver): void} fn
 * @returns {void}
 */
ComputeProto.guard = EffectProto.guard = function (fn) {
	if (DEV) {
		checkCurrent(this);
	}
	guard(nodeOf(this), this, fn);
};

EffectProto.get = val;

/**
 * c.peek(): reads a sender without subscribing to it. Every context has
 * it, and an ended one too: the read never touches the run.
 * @template T
 * @param {Sender<T>} sender
 * @returns {T}
 */
function peek(sender) {
	return sender._peek();
}

ClockProto.peek = ComputeProto.peek = peek;

/** On the global `c` and a root, which track nothing, c.get() is
 *  c.peek(): code that takes a context reads through c.get() whichever
 *  it is given. */
if (DEV) {
	ClockProto.get = devClockGet;
} else {
	ClockProto.get = peek;
}

/**
 * The development build's c.get() on the global c, a root and a scope:
 * c.peek(), but the global c checks that no callback anod runs uses it,
 * where c.get() reads untracked, as a run's c would track.
 * @this {Clock}
 * @template T
 * @param {Sender<T>} sender
 * @returns {T}
 */
function devClockGet(sender) {
	checkCurrent(this);
	return sender._peek();
}

/* Computes and tasks. */

/**
 * Pulls and returns the compute's current value, for c.peek().
 * Triggers lazy re-evaluation if stale or pending. A disposed compute
 * has no value, so reading it throws ILLEGAL_READ, as c.get() does. A
 * failed one gives its Defect.
 * @template T
 * @this {Compute<T>}
 * @returns {T}
 */
ComputeProto._peek = function () {
	let flag = this._flag;
	if (flag & (FLAG_STALE | FLAG_PENDING | FLAG_DISPOSED)) {
		if (flag & FLAG_DISPOSED) {
			throw new Error(ILLEGAL_READ);
		}
		if (IDLE) {
			/** The flush may dispose it, which drops its value: the
			 *  read still gets what its own run computed. */
			let value = transact(readCompute, this);
			if (this._flag & FLAG_DISPOSED) {
				return value;
			}
		} else {
			this._refresh();
		}
	}
	return this._flag & FLAG_ERROR ? peekFailed(this) : this._value;
};

/**
 * _peek()'s transaction body at idle: brings the compute up to date, and
 * reads it before the flush that follows. A pending compute checks its
 * deps with needsUpdate(), lighter than checkRun() for the common case
 * of a read from outside the graph.
 * @param {Compute} node
 * @returns {*}
 */
function readCompute(node) {
	if (node._flag & FLAG_STALE || needsUpdate(node)) {
		FENCE = SEED;
		node._update();
	}
	return node._flag & FLAG_ERROR ? peekFailed(node) : node._value;
}

/**
 * c.peek() of a compute that failed: its Defect, or for a channel, the
 * value its failed posts left.
 * @param {Compute} node
 * @returns {*}
 */
function peekFailed(node) {
	return node._fn === keepPrev ? node._value._val : node._value._err;
}

ComputeProto.get = val;

/**
 * Brings the compute up to date before a read: re-runs it if stale,
 * or checks its deps if pending.
 * @this {Compute}
 * @returns {void}
 */
ComputeProto._refresh = function () {
	let flag = this._flag;
	if (flag & FLAG_STALE) {
		this._update();
	} else if (this._deps === null) {
		/** Pending, so it has a dep: _dep1 alone. */
		checkSingle(this, NOTIFY_DEPTH);
	} else {
		checkRun(this);
	}
};

/**
 * Moves a re-run's stamps on, once the previous run's teardown is done:
 * its cleanups, which still belong to it, read its version, not the new
 * run's. A node can run twice at one time, pulled again in the same pass:
 * its activation still moves past the last one, so that a step or a
 * resolve of the run before is stale.
 * @param {Receiver} node
 * @param {number} time
 * @returns {void}
 */
function stamp(node, time) {
	node._time = time;
	let fiber = node._fib;
	if (fiber !== null) {
		fiber._run = fiber._run < time ? time : fiber._run + 1;
	}
}

/**
 * Fails an effect's re-run whose teardown threw what no handler took. A
 * creation error its owners declined in the teardown, which ran under
 * the previous run's stamp, is marked as declined in the new run, which
 * the error now fails (endRun).
 * @param {Effect} node
 * @param {Defect | Object} error
 * @param {number} time
 * @returns {void}
 */
function failTeardown(node, error, time) {
	if (declined(node, /** @type {Defect} */(error))) {
		UNHANDLED[1] = time;
	}
	stamp(node, time);
	throw error;
}

/**
 * @template T
 * @this {Compute<T>}
 */
ComputeProto._update = function () {
	let flag = this._flag;
	/** A soft shield's task does not re-run while its run loads: the
	 *  settle runs it again. */
	if (flag & FLAG_SOFT && flag & FLAG_LOADING) {
		return;
	}
	let time = TIME;
	/** PENDING is cleared too: a running compute reached through a
	 *  compute dep must not be walked as a pending dep, so a cycle
	 *  through it hits the walks' RUNNING check. */
	this._flag =
		(flag &
			~(
				FLAG_STALE |
				FLAG_PENDING |
				FLAG_LOADING |
				FLAG_ERROR |
				FLAG_EQUAL |
				FLAG_MUTABLE |
				FLAG_SUSPEND |
				FLAG_CALLBACK |
				FLAG_REFUSE |
				FLAG_SOFT
			)) |
		FLAG_RUNNING;

	/** Reset fiber state from previous activation. Handles both
	 *  async nodes and sync nodes using controller().
	 *  The controller is aborted before the cleanups run. */
	if (this._fib !== null) {
		ART._resetFiber(this);
	}

	/** A failed node holds a Fault: its run starts from the value it
	 *  had before it failed. */
	let prev = this._value;
	if (flag & FLAG_ERROR) {
		prev = prev._val;
	}

	/** A new node has no cleanups, so its first run skips them too. A
	 *  cleanup that throws fails the run before the fn is called, and
	 *  the deps are kept, so the next change runs it again. */
	let value = this._hooks !== null ? cleanupRun(this) : null;
	/** What was queued when an async fn started (queuedWork): its first
	 *  step waits for what the fn queued. */
	let base = 0;
	stamp(this, time);
	let depth = 0;
	if (DEV) {
		depth = enterRun(this);
	}
	if (value !== null) {
		this._flag |= FLAG_ERROR;
	} else if (!(flag & (FLAG_TRACKING | FLAG_SETUP))) {
		try {
			let ctx = flag & FLAG_ASYNC ? ((base = ART._queuedWork()), ART._enterTask(this)) : this;
			if (flag & FLAG_BOUND) {
				let dep = this._dep1;
				if (dep._flag & (FLAG_STALE | FLAG_PENDING)) {
					dep._refresh();
				}
				value = this._fn(dep._flag & (FLAG_ERROR | FLAG_DISPOSED | FLAG_RUNNING) ? boundValue(this, dep) : dep._value, ctx, prev);
			} else {
				value = this._fn(ctx, prev);
			}
		} catch (error) {
			value = failRun(this, error);
		}
	} else {
		/** Setup or dynamic, so unbound: bump STAMP for dep tracking */
		let current = STAMP;
		let version = (SEED += 2);
		STAMP = version;
		let saveStart = VCOUNT;
		let depsLen = 0;
		let depCount = 0;
		/** @type {number} */
		let dbase;
		/** @type {number} */
		let reused;
		/** @type {number} */
		let cursor = CURSOR;
		if (flag & FLAG_SETUP) {
			if (this._dep1 !== null || this._deps !== null) {
				restartSetup(this);
			}
			dbase = DBASE;
			DBASE = DCOUNT;
		} else {
			reused = REUSED;
			REUSED = 0;
			/** A node whose last cursor run missed tracks by stamp. Any
			 *  other starts on the cursor, and sweeps nothing up front. */
			if (flag & FLAG_SHUFFLE) {
				depCount = sweepDeps(version, -1, this._dep1, this._deps);
				depsLen = this._deps !== null ? this._deps.length : 0;
			} else {
				depsLen = this._deps !== null ? this._deps.length : 0;
				depCount = (this._dep1 !== null ? 1 : 0) + (depsLen >> 1);
				this._flag |= FLAG_CURSOR;
				CURSOR = -1;
			}
		}

		/** A stable node that throws in setup stays in setup: its deps are
		 *  those of its first run that completes. */
		let threw = false;
		try {
			value = this._fn(flag & FLAG_ASYNC ? ((base = ART._queuedWork()), ART._enterTask(this)) : this, prev);
		} catch (error) {
			value = failRun(this, error);
			threw = true;
		}

		if (flag & FLAG_SETUP) {
			if (DCOUNT > DBASE) {
				let stack = DSTACK;
				let deps = (this._deps = stack.slice(DBASE, DCOUNT));
				for (let i = DBASE; i < DCOUNT; i += 2) {
					stack[i] = null;
				}
				for (let i = 0; i < deps.length; i += 2) {
					deps[i + 1] = connect(/** @type {Sender} */(deps[i]), this, i);
				}
				DCOUNT = DBASE;
			}
			DBASE = dbase;
			if (!threw || flag & FLAG_TRACKING) {
				this._flag &= ~FLAG_SETUP;
			}
		} else {
			if (this._flag & FLAG_CURSOR) {
				/** Every read matched. Deps left unread past the cursor are
				 *  dropped, which is a miss too: it stamps, so patchDeps can
				 *  tell them from the deps the run read. */
				if ((CURSOR === -1 ? 0 : 1 + (CURSOR >> 1)) !== depCount) {
					leaveCursor(this);
					patchDeps(this, version, depCount, depsLen);
				} else {
					this._flag &= ~FLAG_CURSOR;
				}
			} else {
				let newLen = this._deps !== null ? this._deps.length : 0;
				if (REUSED !== depCount || newLen !== depsLen) {
					patchDeps(this, version, depCount, newLen);
				} else if (flag & FLAG_SHUFFLE) {
					/** It kept its deps: its next run tries the cursor again. */
					this._flag &= ~FLAG_SHUFFLE;
				}
			}
			REUSED = reused;
			CURSOR = cursor;
		}

		if (VCOUNT > saveStart) {
			let count = VCOUNT;
			let stack = VSTACK;
			for (let i = saveStart; i < count; i += 2) {
				stack[i]._stamp = stack[i + 1];
				stack[i] = null;
			}
			VCOUNT = saveStart;
		}
		STAMP = current;
	}
	if (DEV) {
		leaveRun(depth);
	}

	/** flag keeps the state before the run, for the async branch. Setup
	 *  ended in the setup branch, unless the run threw. */
	let state = (this._flag &= ~(FLAG_STALE | FLAG_PENDING | FLAG_RUNNING));

	/** Async, swept in its run, or with finalizers to run. A disposal
	 *  waits for the run to end (dispose). The masks fold to one
	 *  constant: a sync compute pays a single test. */
	if (state & (FLAG_ASYNC | FLAG_DISPOSING | FLAG_FINALIZE)) {
		/** Swept in its run: what the run linked after the sweep is
		 *  unlinked again. A bound run links nothing. */
		if ((state & (FLAG_DISPOSING | FLAG_BOUND)) === FLAG_DISPOSING) {
			clearDeps(this);
		}
		/** A stable task tracks the reads of its whole first activation,
		 *  its steps' too: it stays in setup until that settles. */
		if ((flag & (FLAG_TRACKING | FLAG_SETUP)) === FLAG_SETUP && !(state & FLAG_DISPOSING)) {
			state = this._flag |= FLAG_SETUP;
		}
		/** A task's run hands its result to the async runtime: a
		 *  callback's step or a promise starts loading (REGRET). */
		if (state & FLAG_ASYNC) {
			value = ART._runTask(this, value, state, flag, time, base);
			if (value === REGRET) {
				return;
			}
		}
		/** A stable task stays in setup after a run that failed. */
		if (!(this._flag & FLAG_ERROR) || flag & FLAG_TRACKING) {
			this._flag &= ~FLAG_SETUP;
		}
		if (this._flag & FLAG_REFUSE) {
			this._flag = (this._flag | FLAG_ERROR) & ~FLAG_REFUSE;
		}
		if (this._flag & FLAG_FINALIZE) {
			value = endFinalize(this, value);
		}
		/** A sync result that ends loading is a change whatever the
		 *  value, as in _settle, and resumes the waiters: quietly, as
		 *  the readers see the change through _ctime. So is one that a
		 *  waiter bound in a step saw loading. */
		let waiters = hasWaiters(this);
		if (flag & FLAG_LOADING || waiters) {
			this._value = this._flag & FLAG_ERROR ? new Fault(/** @type {Defect} */(value), prev) : value;
			this._ctime = time;
			if (waiters) {
				ART._settleNotify(this, true, true);
			}
			return;
		}
	}

	/** flag keeps the state before the run: leaving the error state is
	 *  a change, whatever c.equal() says, as entering it is. */
	state = this._flag;
	if (state & FLAG_ERROR) {
		this._value = new Fault(/** @type {Defect} */(value), prev);
		this._ctime = time;
	} else if (value !== this._value) {
		this._value = value;
		if (!(state & FLAG_EQUAL) || flag & FLAG_ERROR) {
			this._ctime = time;
		}
	} else if (state & FLAG_MUTABLE) {
		this._ctime = time;
	}
};

/**
 * Compute notification handler: marks its subscribers PENDING, so
 * they only re-run if its value turns out to change. An eager compute,
 * or a task that others wait on, is also queued on COMPUTES
 * to re-run in the flush rather than on its next read. In-flight
 * async work is left alone: the notice may resolve to no change, so
 * it is only torn down when the node actually re-runs (_update) or is
 * disposed. A swept or disposed compute is never woken.
 * @this {Compute}
 * @param {number=} depth - how much deeper notify() may recurse: a call
 *     from outside notify() passes NOTIFY_DEPTH. Every call that can
 *     reach a compute passes it: only an effect's ignores it.
 * @returns {void}
 */
ComputeProto._receive = function (depth) {
	let flag = this._flag;
	if (
		!(
			flag &
			(FLAG_EAGER |
				FLAG_ASYNC |
				FLAG_LOADING |
				FLAG_DISPOSING |
				FLAG_DISPOSED)
		)
	) {
		notifyAt(this, FLAG_PENDING, depth - 1);
	} else if (flag & (FLAG_DISPOSING | FLAG_DISPOSED)) {
		return;
	} else {
		/** A loading task that nothing pulls stays lazy, but a dep that
		 *  changed ends its run, whose answer is dropped: the drain aborts
		 *  its request (abortCtrl). A pending notice may still resolve
		 *  to no change, so it is left alone. */
		if (flag & FLAG_EAGER || (flag & (FLAG_LOADING | FLAG_STALE)) === (FLAG_LOADING | FLAG_STALE) || hasWaiters(this)) {
			COMPUTES[COMPUTE_COUNT++] = this;
		}
		notifyAt(this, FLAG_PENDING, depth - 1);
	}
};

/**
 * @this {Compute}
 * @returns {Defect | Object | null} a cleanup's error
 */
ComputeProto._dispose = function () {
	let flag = this._flag;
	/** The finalizers of a task's run still in flight are kept, for
	 *  cleanupRun. */
	this._flag = FLAG_DISPOSED | (flag & FLAG_FINALIZE);
	clearSubs(this);
	dropDeps(this, flag);
	if (this._fib !== null) {
		ART._dropFiber(this);
	}
	/** A channel's log goes with it: the posts that waited for one of
	 *  its writes to settle no longer do. */
	if (this._log !== null) {
		let log = this._log;
		this._log = null;
		ART._wakeLog(log);
	}
	let error = this._hooks !== null ? clearHooks(this) : null;
	endContext(this);
	this._fn = this._value = this._fib = null;
	return error;
};

/**
 * Marks the node's output semantically equal (or not) to its previous
 * value. Only a compute has it.
 * @this {Compute}
 * @param {boolean=} eq
 * @returns {void}
 */
function equal(eq) {
	if (DEV) {
		checkCurrent(this);
	}
	this._flag =
		(this._flag & ~(FLAG_EQUAL | FLAG_MUTABLE)) |
		(eq === false ? FLAG_MUTABLE : FLAG_EQUAL);
}

ComputeProto.equal = equal;

/**
 * Signals an expected error from a compute. Returns a REFUSE Defect
 * for the fn to return, and flags the node, so that _update stores
 * it as the compute's error without hitting the catch path. A task
 * is flagged FLAG_REFUSE instead, which becomes FLAG_ERROR when the
 * activation settles: until then the task still holds its previous
 * value. Given a Defect, it keeps it rather than wrapping it again.
 * @template T
 * @this {Compute<T>}
 * @param {T} val
 * @returns {Defect}
 */
ComputeProto.refuse = function (val) {
	if (DEV) {
		checkCurrent(this);
	}
	this._flag |= this._flag & FLAG_ASYNC ? FLAG_REFUSE : FLAG_ERROR;
	return val instanceof Defect ? val : new Defect(val, REFUSE);
};

/* Effects, spawns and subscriptions. */

/**
 * @this {Effect}
 */
EffectProto._update = function () {
	let time = TIME;
	let flag = this._flag;
	/** A locked node does not re-run: its flags stay, and the shield's
	 *  release replays the change. Neither does a soft shield's while its
	 *  run loads: the settle replays it. */
	if (flag & (FLAG_SHIELD | FLAG_SOFT) && flag & (FLAG_SHIELD | FLAG_LOADING)) {
		return;
	}
	/** Tear down the previous activation's fiber: its controller is
	 *  aborted whether the activation is in flight or has completed,
	 *  as a compute's is. Done here rather than in _receive, so a
	 *  pending notice that resolves to no change leaves its waiters
	 *  and controller alone. */
	if (this._fib !== null) {
		ART._resetFiber(this);
		this._flag &= ~FLAG_SOFT;
	}

	/** The run it replaces never settled: resetFiber dropped the
	 *  copies its reads across steps linked. */
	if (flag & FLAG_LOADING) {
		this._flag &= ~(FLAG_LOADING | FLAG_SUSPEND);
	}
	/** The new run ends the previous one: its finalizers run if it was
	 *  still in flight, after the abort, then its children and
	 *  cleanups. Its recover handlers are dropped last, so they catch
	 *  what the teardown throws; what they don't fails this run before
	 *  the fn is called. A first run has nothing to tear down. */
	let error = this._owned !== null || this._hooks !== null ? clearRun(this) : null;
	if (error !== null) {
		failTeardown(this, error, time);
	}
	stamp(this, time);
	this._flag |= FLAG_RUNNING;

	/** @type {*} */
	let value;
	let args = this._args;
	/** As in a compute's _update. */
	let base = 0;
	let depth = 0;
	if (DEV) {
		depth = enterRun(this);
	}

	if (!(flag & (FLAG_TRACKING | FLAG_SETUP))) {
		try {
			let ctx = flag & FLAG_ASYNC ? ((base = ART._queuedWork()), ART._enterSpawn(this)) : this;
			if (flag & FLAG_BOUND) {
				let dep = this._dep1;
				if (dep._flag & (FLAG_STALE | FLAG_PENDING)) {
					dep._refresh();
				}
				value = this._fn(dep._flag & (FLAG_ERROR | FLAG_DISPOSED | FLAG_RUNNING) ? boundValue(this, dep) : dep._value, ctx, args);
			} else {
				value = this._fn(ctx, args);
			}
		} finally {
			if (DEV) {
				leaveRun(depth);
			}
			/** Kept in flag for the tail, which needs the bits the fn set. */
			flag = this._flag &= ~(FLAG_STALE | FLAG_PENDING | FLAG_RUNNING);
		}
	} else {
		/** Setup or dynamic, so unbound: bump STAMP for dep tracking */
		let current = STAMP;
		let version = (SEED += 2);
		STAMP = version;
		let saveStart = VCOUNT;
		let depCount = 0;
		let depsLen = 0;
		/** @type {number} */
		let dbase;
		/** @type {number} */
		let reused;
		if (flag & FLAG_SETUP) {
			if (this._dep1 !== null || this._deps !== null) {
				restartSetup(this);
			}
			dbase = DBASE;
			DBASE = DCOUNT;
		} else {
			reused = REUSED;
			REUSED = 0;
			let deps = this._deps;
			depCount = sweepDeps(version, -1, this._dep1, deps);
			depsLen = deps !== null ? deps.length : 0;
		}

		/** A stable node that throws in setup stays in setup, as a compute
		 *  does. */
		let threw = true;
		try {
			value = this._fn(flag & FLAG_ASYNC ? ((base = ART._queuedWork()), ART._enterSpawn(this)) : this, args);
			threw = false;
		} finally {
			if (flag & FLAG_SETUP) {
				if (DCOUNT > DBASE) {
					let stack = DSTACK;
					let deps = (this._deps = stack.slice(DBASE, DCOUNT));
					for (let i = DBASE; i < DCOUNT; i += 2) {
						stack[i] = null;
					}
					for (let i = 0; i < deps.length; i += 2) {
						deps[i + 1] = connect(/** @type {Sender} */(deps[i]), this, i);
					}
					DCOUNT = DBASE;
				}
				DBASE = dbase;
				/** A stable spawn tracks the reads of its whole first
				 *  activation, its steps' too: it stays in setup until
				 *  that settles, or the async tail sees a sync result. */
				if ((flag & (FLAG_TRACKING | FLAG_ASYNC)) !== FLAG_ASYNC && (!threw || flag & FLAG_TRACKING)) {
					this._flag &= ~FLAG_SETUP;
				}
			} else {
				let newLen = this._deps !== null ? this._deps.length : 0;
				if (REUSED !== depCount || newLen !== depsLen) {
					patchDeps(this, version, depCount, newLen);
				}
				REUSED = reused;
			}
			if (VCOUNT > saveStart) {
				let count = VCOUNT;
				let stack = VSTACK;
				for (let i = saveStart; i < count; i += 2) {
					stack[i]._stamp = stack[i + 1];
					stack[i] = null;
				}
				VCOUNT = saveStart;
			}
			STAMP = current;
			if (DEV) {
				leaveRun(depth);
			}
			flag = this._flag &= ~(FLAG_STALE | FLAG_PENDING | FLAG_RUNNING);
		}
	}

	/** Async, swept in its run, shielded, or with finalizers. A
	 *  disposal waits for the run to end (dispose). The masks fold to
	 *  one constant: a sync effect pays a single test. */
	if (flag & (FLAG_ASYNC | FLAG_SHIELD | FLAG_DISPOSING | FLAG_FINALIZE)) {
		/** Swept in its run: what the run linked after the sweep is
		 *  unlinked again. A bound run links nothing. */
		if ((flag & (FLAG_DISPOSING | FLAG_BOUND)) === FLAG_DISPOSING) {
			clearDeps(this);
		}
		/** A spawn's run hands its result to the async runtime: a
		 *  callback or a promise holds it loading. */
		if (flag & FLAG_ASYNC && ART._runSpawn(this, value, flag, base)) {
			return;
		}
		/** The run ends here: a suspend it made ends with it, and so
		 *  does a soft
		 *  shield: nothing could ask for a re-run while it ran. */
		this._flag &= ~(FLAG_SETUP | FLAG_SUSPEND | FLAG_SOFT);
		if (this._flag & FLAG_FINALIZE) {
			unwrap(clearFinalize(this));
		}
		/** It ends here, and so does its shield. A node locked only
		 *  by a shield below it keeps the lock. */
		if (flag & FLAG_SHIELD) {
			ART._unshield(this);
		}
	}
};

/**
 * Queues the effect: by level when it owns children, or carries
 * FLAG_SCOPE for the scopes it disposes, so that it runs before what it
 * owns; otherwise flat, after every level.
 * @this {Effect}
 * @returns {void}
 */
EffectProto._receive = function () {
	let flag = this._flag;
	if (flag & (FLAG_SHIELD | FLAG_DISPOSING | FLAG_DISPOSED)) {
		return;
	}
	if (this._owned === null && !(flag & FLAG_SCOPE)) {
		RECEIVERS[RECEIVER_COUNT++] = this;
	} else {
		enqueueScope(this);
	}
};

/**
 * @this {Effect}
 * @returns {Defect | Object | null} the teardown's error, if no handler took it
 */
EffectProto._dispose = function () {
	if (this._flag & FLAG_SHIELD) {
		deferDispose(this);
		return null;
	}
	let flag = this._flag;
	/** The finalizers of a run still in flight are kept, for clearRun,
	 *  and its recover handlers, for the teardown's error. */
	this._flag = FLAG_DISPOSED | (flag & (FLAG_FINALIZE | FLAG_RECOVER));
	dropDeps(this, flag);
	/** As on a re-run: abort, then the finalizers of a run still in
	 *  flight, then the children, then the cleanups. */
	if (this._fib !== null) {
		ART._resetFiber(this);
	}
	let error = clearRun(this);
	this._fn =
		this._args =
		this._fib =
		this._owned =
		this._owner =
		null;
	return error;
};

/**
 * A subscription's run: its dep, brought up to date, gives fn its value,
 * and fn's return is kept as the next prev. There is nothing to tear
 * down before it, and it tracks nothing.
 * @this {Subscribe}
 */
SubscribeProto._update = function () {
	let dep = this._dep1;
	this._time = TIME;
	if (dep._flag & (FLAG_STALE | FLAG_PENDING)) {
		dep._refresh();
	}
	this._flag &= ~(FLAG_STALE | FLAG_PENDING);
	this._value = this._fn(dep._flag & (FLAG_ERROR | FLAG_DISPOSED | FLAG_RUNNING) ? boundValue(this, dep) : dep._value, this._args, this._value);
};

/**
 * @this {Subscribe}
 * @returns {void}
 */
SubscribeProto._receive = function () {
	if (!(this._flag & (FLAG_DISPOSING | FLAG_DISPOSED))) {
		SUBSCRIBES[SUBSCRIBE_COUNT++] = this;
	}
};

/**
 * @this {Subscribe}
 * @returns {null} no error: a subscription has no teardown of its own
 */
SubscribeProto._dispose = function () {
	let flag = this._flag;
	this._flag = FLAG_DISPOSED;
	dropDeps(this, flag);
	this._fn = this._args = this._value = this._owner = null;
	return null;
};

/* The context methods every run shares. */

/**
 * Whether the node has any of the bits in `flag` set: the creation
 * option EAGER, or a state (DISPOSED, LOADING, ERROR, TRACKING). Any
 * other bit reads as unset, LAZY too: it only applies at creation.
 * @this {Disposer}
 * @param {number} flag
 * @returns {boolean}
 */
function is(flag) {
	return (this._flag & flag & PUBLIC) !== 0;
}

SignalProto.is = RootProto.is = ComputeProto.is = EffectProto.is = SubscribeProto.is = is;

/**
 * Whether `node`'s body runs: its fn, or a step's callback, which runs
 * loading with FLAG_CALLBACK (runStep). Its context may read and suspend
 * only then. Parked at a suspend, or waiting on a thenable its fn
 * returned, the run has no code running: a listener that uses its
 * context is code from outside.
 * @param {Receiver} node
 * @returns {boolean}
 */
function isActive(node) {
	let flag = node._flag;
	return (flag & FLAG_RUNNING) !== 0 || (flag & (FLAG_LOADING | FLAG_CALLBACK)) === (FLAG_LOADING | FLAG_CALLBACK);
}

/**
 * Registers a cleanup fn on this owner, in its hooks (see Hooks).
 * @this {Owner}
 * @param {function(): void} fn
 * @returns {void}
 */
function cleanup(fn) {
	if (DEV) {
		checkCurrent(this);
	}
	addHook(this, fn, 0);
}

/**
 * Adds a cleanup or a finalizer to the node's hooks. Disposed, in its
 * teardown, on a re-run too, or a context that ended, its hooks have
 * run or run now: one added then, in a hook of the teardown or from a
 * listener that kept the context, runs at once, and what it throws goes to
 * the caller. It never joins the next run.
 * @param {Owner | Receiver | null} node
 * @param {function(): void} fn
 * @param {number} kind - 0 for a cleanup, or FLAG_FINALIZE
 * @returns {void}
 */
function addHook(node, fn, kind) {
	if (node === null || node._flag & (FLAG_DISPOSED | FLAG_CLEANING)) {
		if (DEV) {
			devCall(fn);
		} else {
			fn();
		}
	} else {
		hook(node, fn, kind);
	}
}

/**
 * Registers a recover handler on this owner. A handler that returns
 * has handled the error; one that throws passes what it throws on.
 * @this {Owner}
 * @param {function(Defect): void} fn
 * @returns {void}
 */
function recover(fn) {
	if (DEV) {
		checkCurrent(this);
	}
	/** A disposed node has nothing left to recover. */
	if (!(this._flag & FLAG_DISPOSED)) {
		hook(this, fn, FLAG_RECOVER);
	}
}

/** cleanup on Root, Effect and Compute; recover on Root and Effect. */
RootProto.cleanup = EffectProto.cleanup = ComputeProto.cleanup = cleanup;
RootProto.recover = EffectProto.recover = recover;

/**
 * Registers a finalize callback that runs immediately when this
 * activation completes, regardless of error. Effect-level `finally`.
 * @this {Effect}
 * @param {function(): void} fn
 */
function finalize(fn) {
	if (DEV) {
		checkCurrent(this);
	}
	addHook(this, fn, FLAG_FINALIZE);
}

/** finalize on Effect and Compute: a task's run ends as a spawn's does. */
EffectProto.finalize = ComputeProto.finalize = finalize;

/**
 * Ends this owner's tree: no handler is asked, and nothing in it runs
 * again from now. The tick's flush disposes it and throws a FATAL:
 * outside anod, that is now, so the caller gets the FATAL. Otherwise
 * UNWIND is thrown, to stop the code that runs, and the tree is torn
 * down when the tick ends: once the run, the root's fn or the step is
 * done. Given a Defect, it escalates its error.
 * @this {Owner}
 * @param {*} val
 * @returns {void}
 */
EffectProto.fatal = RootProto.fatal = function (val) {
	if (DEV) {
		checkCurrent(this);
	}
	let node = nodeOf(this);
	killTree(node, val instanceof Defect ? val.error : val);
	if (IDLE) {
		flush();
	}
	throw UNWIND;
};

/**
 * c.loading(): checks if one or more tasks are currently loading.
 * Subscribes to each task as a dep (so the caller re-runs when they
 * settle). Accepts a single task or an array of tasks. Subscribes
 * through c.error(), which tracks like c.get() but never throws for an
 * errored task: checking errors is c.error()'s job. With no argument,
 * checks what the node has read so far in its run.
 *
 * Usage: `if (c.loading([taskA, taskB])) return;`
 *
 * @this {AsyncReceiver}
 * @param {(Sender | Array<Sender>)=} tasks
 * @returns {boolean} true if any task has FLAG_LOADING set
 */
function loadingOf(tasks) {
	if (DEV) {
		checkCurrent(this);
	}
	if (tasks === void 0) {
		/** The global `c` and a root read nothing. */
		return this._type & TYPE_RECEIVER ? depsLoading(this) : false;
	}
	let list = Array.isArray(tasks);
	let count = list ? tasks.length : 1;
	let loading = false;
	for (let i = 0; i < count; i++) {
		let task = list ? /** @type {Array<Sender>} */(tasks)[i] : /** @type {Sender} */(tasks);
		this.error(task);
		if (task._flag & FLAG_LOADING) {
			loading = true;
		}
	}
	return loading;
}

/**
 * c.error(): subscribes to a sender and returns its Defect if
 * FLAG_ERROR is set, or null otherwise. Unlike c.get(), does not throw
 * on error: this is the safe way to check and consume errors
 * reactively. On the global `c` and a root, it reads without
 * subscribing, as their c.get() does.
 *
 * Usage: `let err = c.error(task); if (err) handleError(err);`
 * @this {AsyncReceiver | Clock | Root}
 * @param {Sender} sender
 * @returns {{ error: *, type: number } | null}
 */
function errorOf(sender) {
	if (DEV) {
		checkCurrent(this);
	}
	/** The read links and refreshes as c.get() does, but the sender's
	 *  own error is the answer, not a throw (failed). Misuse throws. */
	let prev = SAFE;
	SAFE = sender;
	try {
		this.get(sender);
	} finally {
		SAFE = prev;
	}
	return sender._flag & FLAG_ERROR ? sender._value._err : null;
}

ClockProto.loading = ComputeProto.loading = loadingOf;
ClockProto.error = ComputeProto.error = errorOf;

/**
 * Returns the current activation's sequence number. It grows with
 * each re-run (it is the time of the flush that started the run), and
 * with a write that takes the place of a load. Useful for manual
 * staleness detection across async boundaries. A disposed node's is
 * -1, which matches no activation: a listener that checks its version
 * bails out, as it does after a re-run.
 * @this {Receiver}
 * @returns {number}
 */
ComputeProto.version = EffectProto.version = function () {
	return this._flag & FLAG_DISPOSED ? -1 : runOf(this);
};

/**
 * Ends the context of the node's activation, if it has one. Called once
 * its teardown is done, so that its cleanups may still use it, and when
 * a run fails before its fn gets a new one.
 * @param {Receiver | Owner} node
 * @returns {void}
 */
function endContext(node) {
	let fiber = node._fib;
	if (fiber !== null && fiber._ctx !== null) {
		fiber._ctx._node = null;
		fiber._ctx = null;
	}
}

/**
 * The node of a context whose activation lasts. Throws ENDED otherwise.
 * @param {*} ctx
 * @returns {?}
 */
function nodeOf(ctx) {
	let node = liveOf(ctx);
	if (node === null) {
		throw new Error(ENDED);
	}
	return node;
}

/**
 * The node of a context, or null once its activation has ended. A
 * node, a root or the global `c` is its own.
 * @param {*} ctx
 * @returns {?}
 */
function liveOf(ctx) {
	let node = ctx._node;
	return node === void 0 ? ctx : node;
}

/**
 * The node's activation: the time its run started, or a write took its
 * run's place. A step records it, and runs only while it is the
 * same. _time is that too until a guard moves it on (unguard): it
 * is what the node has seen its deps up to. Only a task and a spawn
 * wait, and each has a fiber from its first run (enterTask): a node
 * without one has no step, and _time serves.
 * @param {Owner | Receiver} node
 * @returns {number}
 */
function runOf(node) {
	let fiber = node._fib;
	return fiber !== null ? fiber._run : node._time;
}

/**
 * Runs the settled steps that waited for the writes before them to land
 * (STEPS), once the flush has drained: each if its run is still current
 * and still waits on it. Their own writes drain after, in the same flush.
 * @returns {void}
 */
function runSteps() {
	let steps = STEPS;
	let count = STEP_COUNT;
	STEPS = takeSpare();
	STEP_COUNT = 0;
	ART._drainSteps(steps, count);
	SPARE_STEPS = steps;
}

/* Ownership and teardown. */

/**
 * Shared across Root/Compute/Effect/Subscribe. Queues onto DISPOSES, and
 * when idle runs the drain for it at once: writes and disposes made by
 * cleanups join the same transaction and flush once the whole subtree is
 * disposed, so nothing being torn down re-runs. An effect's live owner
 * then drops it from `_owned`. A locked node waits for the shields under
 * it; `force` ends them and disposes it now, also after a plain
 * dispose() it is waiting on. A cleanup on the node runs once it is
 * torn down: at once, once the running drain has disposed it, or once
 * the locks it waits for end.
 * @param {Disposer} node
 * @param {boolean=} force
 * @returns {void}
 */
function disposeNode(node, force) {
	if (force === true) {
		/** A shield anywhere under it locks it. Inside a run or
		 *  a transaction, it is scheduled as any disposal is: the node
		 *  that asked may be in the subtree, and finishes its run first. */
		runOrPost(node, forceDispose);
	} else if (!(node._flag & FLAG_DISPOSED)) {
		DISPOSES[DISPOSER_COUNT++] = node;
		if (IDLE) {
			flush();
		}
	}
}

/**
 * c.dispose(node, force): disposes the node (disposeNode). In a step, it
 * takes effect when the step ends, with the step's writes, as c.set()
 * does; through an ended context, it throws. Without a node, a node's
 * context disposes its own.
 * @this {Receiver}
 * @param {Disposer=} node
 * @param {boolean=} force
 * @returns {void}
 */
function contextDispose(node, force) {
	if (DEV) {
		checkCurrent(this);
	}
	if (IDLE) {
		ended(this);
	}
	disposeNode(node !== void 0 ? node : this, force);
}

/**
 * The global `c` has no node of its own, and no step.
 * @this {Receiver}
 * @param {Disposer=} node
 * @param {boolean=} force
 * @returns {void}
 */
ClockProto.dispose = function (node, force) {
	if (DEV) {
		checkCurrent(this);
	}
	if (node !== void 0) {
		disposeNode(node, force);
	}
};
RootProto.dispose = ComputeProto.dispose = EffectProto.dispose = contextDispose;

/**
 * Disposes the root: its children first, then its cleanups. A locked
 * root waits for the shields under it.
 * @this {Root}
 * @returns {Defect | Object | null} the teardown's error, if no handler took it
 */
RootProto._dispose = function () {
	if (this._flag & FLAG_SHIELD) {
		deferDispose(this);
		return null;
	}
	/** Its recover handlers are kept, for the teardown's error. */
	this._flag = FLAG_DISPOSED | (this._flag & FLAG_RECOVER);
	let error = clearRun(this);
	this._owned = null;
	return error;
};

/**
 * Disposes the scope as a root, and lets go of its owner and its args.
 * @this {Scope}
 * @returns {Defect | Object | null}
 */
ScopeProto._dispose = function () {
	let error = RootProto._dispose.call(this);
	if (this._flag & FLAG_DISPOSED) {
		this._owner = this._args = null;
	}
	return error;
};

/**
 * Appends `child` to `owner._owned`, lazily allocating the array. An
 * effect or a subscription knows its owner from its constructor; a compute
 * has none: it only stores its errors, and its owner disposes it.
 * @param {Owner} owner
 * @param {Receiver} child
 * @returns {void}
 */
function addOwned(owner, child) {
	if (owner._owned === null) {
		owner._owned = [child];
	} else {
		owner._owned.push(child);
	}
}

/**
 * Gives a new node to the context that creates it, before its first
 * run: an owner adopts it, so a child that throws on its first run is
 * owned already, and a bound node links its dep. Made in a swept
 * subtree, it is born swept: it links nothing, and its dep is a
 * reference (sweep); an effect still runs once now if it is due. A
 * disposed owner creates nothing.
 * @param {Owner | Clock} owner
 * @param {Receiver} node
 * @returns {void}
 */
function own(owner, node) {
	if (DEV) {
		devOwn(owner, node);
	}
	let flag = owner._flag;
	if (flag & FLAG_DISPOSED) {
		throw new Error(ILLEGAL_READ);
	}
	if (flag & FLAG_DISPOSING) {
		node._flag = (node._flag | FLAG_DISPOSING) & ~(FLAG_TRACKING | FLAG_SETUP);
	} else if (node._flag & FLAG_BOUND) {
		node._dep1slot = connect(/** @type {Sender} */(node._dep1), node, -1);
	}
	if (owner._type & TYPE_OWNER) {
		addOwned(/** @type {Owner} */(owner), node);
	}
}

/**
 * Disposes all owned children, last created first. Called before
 * re-running an owner effect and on disposal. Only call when
 * `_owned !== null` — owned is lazy and only allocated when an effect
 * or root actually adopts children.
 * @param {Owner} owner
 * @returns {Defect | Object | null} the first error a child's teardown ended with
 */
function clearOwned(owner) {
	let owned = owner._owned;
	let count = owned.length;
	let error = null;
	/** Detached while the children go: a node a teardown creates on the
	 *  owner belongs to its next run, as one its own cleanup creates. */
	owner._owned = null;
	while (count-- > 0) {
		let mark = ERRORS.length;
		error = firstAt(error, owned.pop()._dispose(), mark);
	}
	if (owner._owned === null) {
		owner._owned = owned;
	}
	return error;
}

/**
 * Tears down what an owner's run made: the finalizers of a run still in
 * flight, its children, then its cleanups. The first error, a
 * child's teardown's included, goes to the run's own recover handlers,
 * which are dropped after; the others are suppressed. After a c.fatal(),
 * until the flush ends, no handler is asked: it is suppressed too.
 * @param {Owner} owner
 * @returns {Defect | Object | null} the error, if no handler took it, or
 *     UNWIND if a c.fatal() in it ended the owner's tree
 */
function clearRun(owner) {
	let error = clearHooks(owner);
	if (error !== null && !isKilled(owner)) {
		error = checkRecover(owner, /** @type {Defect} */(error), declined(owner, /** @type {Defect} */(error)));
	}
	/** A c.fatal() in it, or in a handler, froze the owner: the run it
	 *  was about to start is aborted. No handler is asked about the
	 *  teardown's error: the caller gets it. */
	if (isKilled(owner)) {
		suppress(error);
		error = owner._flag & FLAG_DISPOSING ? UNWIND : null;
	}
	if (owner._flag & FLAG_RECOVER) {
		takeHooks(owner, FLAG_RECOVER);
	}
	/** The run's teardown is done: a spawn's context ends with it. */
	endContext(owner);
	return error;
}

/**
 * Runs a node's teardown: the finalizers of a run still in flight, its
 * children, last created first, then its cleanups, last registered
 * first. Each is taken off the node before any of them runs, so each
 * runs exactly once; the recover handlers stay, for the teardown's
 * error (clearRun). It runs with FLAG_CLEANING set, after the abort:
 * the finalizers see the run's aborted controller, as the cleanups do.
 * @param {Owner | Receiver} node
 * @returns {Defect | Object | null} the first error, see callHooks()
 */
function clearHooks(node) {
	let flag = node._flag;
	node._flag = flag | FLAG_CLEANING;
	let error = flag & FLAG_FINALIZE ? clearFinalize(node) : null;
	let mark = ERRORS.length;
	if (node._owned !== null) {
		error = firstAt(error, clearOwned(/** @type {Owner} */(node)), mark);
		mark = ERRORS.length;
	}
	let list = node._hooks !== null ? takeHooks(node, 0) : null;
	if (list !== null) {
		if (DEV) {
			error = firstAt(error, devRun(node, callHooks, list, 0), mark);
		} else {
			error = firstAt(error, callHooks(list, 0), mark);
		}
	}
	node._flag &= flag | ~FLAG_CLEANING;
	return error;
}

/**
 * Runs a compute's teardown before its run, which it marks running
 * already: the teardown is outside the run, as an effect's is, and
 * after the abort: its finalizers see the aborted controller too.
 * @param {Compute} node
 * @returns {Defect | Object | null} the first error, see callHooks()
 */
function cleanupRun(node) {
	node._flag &= ~FLAG_RUNNING;
	let error = clearHooks(node);
	node._flag |= FLAG_RUNNING;
	/** The run's teardown is done: a task's context ends with it. */
	endContext(node);
	return error;
}

/**
 * Runs a node's finalizers, first registered first. They are taken off
 * the node before any of them runs, and its cleanups stay.
 * @param {Owner | Receiver} node
 * @returns {Defect | null} the first error, see callHooks()
 */
function clearFinalize(node) {
	let list = /** @type {!Function | !Array} */(takeHooks(node, FLAG_FINALIZE));
	if (DEV) {
		return devRun(node, callHooks, list, FLAG_FINALIZE);
	}
	return callHooks(list, FLAG_FINALIZE);
}

/**
 * Runs the finalizers of a task's or a spawn's run at its end. One that
 * throws fails a run that ended without an error; a failed run keeps
 * its own, read first, in case a finalizer disposes the node.
 * @param {AsyncReceiver} node
 * @param {*} value - what the run ends with
 * @returns {*} that value, or the finalizer's Defect
 */
function endFinalize(node, value) {
	let failed = node._flag & FLAG_ERROR;
	let error = clearFinalize(node);
	if (error !== null) {
		if (failed) {
			suppress(error);
		} else {
			node._flag |= FLAG_ERROR;
			return error;
		}
	}
	return value;
}

/**
 * Adds a hook to the node's hooks (see Hooks).
 * @param {Owner | Receiver} node
 * @param {Function} fn
 * @param {number} kind - 0 for a cleanup, FLAG_FINALIZE or FLAG_RECOVER
 * @returns {void}
 */
function hook(node, fn, kind) {
	let list = node._hooks;
	let flag = node._flag;
	if (list === null) {
		node._hooks = fn;
	} else {
		if (typeof list === "function") {
			list = node._hooks = [list, flag & (FLAG_FINALIZE | FLAG_RECOVER)];
		}
		list.push(fn, kind);
	}
	node._flag = flag | kind;
}

/**
 * Takes the hooks of one kind off the node, before any of them runs, so
 * each runs exactly once. The others stay, in order. A finalizer or a
 * recover handler is only taken from a node that has one.
 * @param {Owner | Receiver} node
 * @param {number} kind - 0 for the cleanups, FLAG_FINALIZE or FLAG_RECOVER
 * @returns {Hooks} the single fn if it is of that kind, or the list the
 *     kind was taken from, for callHooks() to pick it from
 */
function takeHooks(node, kind) {
	let list = node._hooks;
	let flag = node._flag;
	node._flag = flag & ~kind;
	if (typeof list === "function") {
		if ((flag & (FLAG_FINALIZE | FLAG_RECOVER)) !== kind) {
			return null;
		}
		node._hooks = null;
		return list;
	}
	/** Cleanups alone are all taken. */
	let kept = null;
	if (flag & (FLAG_FINALIZE | FLAG_RECOVER)) {
		for (let i = 0; i < list.length; i += 2) {
			if (list[i + 1] !== kind) {
				if (kept === null) {
					kept = [];
				}
				kept.push(list[i], list[i + 1]);
			}
		}
	}
	node._hooks = kept;
	return list;
}

/**
 * Calls the cleanups or the finalizers in a node's hooks: a single fn,
 * which its caller knows is of that kind, or the pairs of that kind.
 * One that throws does not stop the rest: the first error is returned,
 * for the caller to raise once the teardown has finished, and the
 * others are suppressed. A c.fatal() only cut its callback short, so
 * UNWIND is no error: one of the node's own tree is seen by isKilled()
 * (see clearRun).
 * @param {Function | Array<Function | number>} list
 * @param {number} kind - 0 for the cleanups, last registered first, or
 *     FLAG_FINALIZE, first registered first
 * @returns {Defect | null}
 */
function callHooks(list, kind) {
	/** One callback, the common case: no list to walk. */
	if (typeof list === "function") {
		return callOne(list);
	}
	let error = null;
	let count = list.length;
	for (let i = 0; i < count; i += 2) {
		let j = kind === 0 ? count - 2 - i : i;
		if (list[j + 1] === kind) {
			/** What a call suppressed came first: its own error goes after. */
			let err = callOne(/** @type {Function} */(list[j]));
			if (error === null) {
				error = err;
			} else {
				suppress(err);
			}
		}
	}
	return error;
}

/**
 * Calls one cleanup or finalizer, see callHooks().
 * @param {Function} fn
 * @returns {Defect | null} what it threw, unless it was UNWIND
 */
function callOne(fn) {
	try {
		fn();
	} catch (err) {
		if (err !== UNWIND) {
			return failure(err);
		}
	}
	return null;
}

/**
 * Throws `error`, unless it is null.
 * @param {Defect | Object | null} error
 * @returns {void}
 */
function unwrap(error) {
	if (error !== null) {
		throw error;
	}
}

/**
 * Drops disposed children from a live owner's `_owned`, so an owner that
 * outlives its children does not keep a slot for every child it ever had.
 * The dispose drain calls it once per owner (FLAG_PURGE) after it has
 * taken children down on their own. Keeps creation order, so clearOwned
 * still disposes them in reverse.
 * @param {Owner} owner
 * @returns {void}
 */
function purge(owner) {
	let owned = owner._owned;
	owner._flag &= ~FLAG_PURGE;
	if (owned !== null) {
		let write = 0;
		let count = owned.length;
		for (let read = 0; read < count; read++) {
			let child = owned[read];
			if (!(child._flag & FLAG_DISPOSED)) {
				owned[write++] = child;
			}
		}
		owned.length = write;
	}
}

/**
 * Whether a walk up the owners goes on through `node`: an owner that
 * is not torn down. One whose disposal waits (FLAG_HELD) still counts.
 * @param {Owner | Receiver | Clock} node
 * @returns {boolean}
 */
function isOwner(node) {
	return (node._type & TYPE_OWNER) !== 0 && !(node._flag & FLAG_DISPOSED);
}

/**
 * Sweeps the subtree of an owner that only ends in its disposal: a
 * c.fatal() ended its tree, or its disposal is held for its shields. It
 * is disposed in part, once: every node in it leaves its deps, and is
 * no longer tracking, so no change reaches it
 * again and nothing links it again. A compute keeps its last value.
 * Its teardown later does the rest. Activations in flight go on, and a
 * run in progress unlinks what it linked after the sweep when it ends.
 * The walk is a queue, WALK, as waitsOn()'s: it runs no code of
 * anyone's, so it never nests, and the order a sweep takes is no
 * matter.
 * @param {Owner | Receiver} node
 * @returns {void}
 */
function sweepTree(node) {
	let list = WALK;
	let count = 1;
	list[0] = node;
	for (let i = 0; i < count; i++) {
		node = /** @type {Owner | Receiver} */(list[i]);
		list[i] = null;
		let flag = node._flag;
		if (!(flag & (FLAG_DISPOSED | FLAG_DISPOSING))) {
			/** A root tracks nothing. */
			if (node._type & TYPE_RECEIVER) {
				sweep(/** @type {Receiver} */(node));
			} else {
				node._flag = flag | FLAG_DISPOSING;
			}
			let owned = node._owned;
			if (owned !== null) {
				let len = owned.length;
				for (let j = 0; j < len; j++) {
					list[count++] = owned[j];
				}
			}
		}
	}
}

/**
 * Disposes a receiver in part: unlinks it from its deps, and clears its
 * tracking, so nothing links it again. An
 * effect or subscription loses its stale bits, so a queued run is skipped. A
 * compute is fixed at the graph as it is now: up to date, a read gets
 * its value; stale, pending (its deps can no longer be checked) or never
 * run (LAZY), it is stale, and runs once when read, linking nothing. A
 * bound node keeps _dep1 to read, unlinked. Its teardown leaves its deps
 * alone (FLAG_DISPOSING).
 * @param {Receiver} node
 * @returns {void}
 */
function sweep(node) {
	let flag = node._flag;
	let stale = node._type & TYPE_SENDER && flag & (FLAG_STALE | FLAG_PENDING) ? FLAG_STALE : 0;
	node._flag = ((flag | FLAG_DISPOSING) & ~(FLAG_TRACKING | FLAG_SETUP | FLAG_STALE | FLAG_PENDING)) | stale;
	if (flag & FLAG_BOUND) {
		clearReceiver(node._dep1, node._dep1slot);
	} else {
		clearDeps(node);
	}
}

/* Disposal of a shielded owner: deferred, or forced. The shields
 * themselves are the async runtime's (c.shield()). */

/**
 * Records the disposal of a locked owner, which waits until the shields
 * under it release. It is not marked disposed until then, so it
 * still reads and creates children. Its subtree is swept meanwhile
 * (sweepTree).
 * @param {Owner} node
 * @returns {void}
 */
function deferDispose(node) {
	node._flag |= FLAG_HELD;
	sweepTree(node);
}

/**
 * Removes `item` from an unordered list without allocating: the last
 * item takes its place.
 * @template T
 * @param {Array<T>} list
 * @param {T} item
 * @returns {boolean} Whether it was in the list.
 */
function unlist(list, item) {
	let i = list.indexOf(item);
	if (i === -1) {
		return false;
	}
	let last = list.pop();
	if (i !== list.length) {
		list[i] = last;
	}
	return true;
}

/**
 * dispose(true), run as a transaction at idle, or by the drain when
 * made while busy (runOrPost). A locked node has every shield under it
 * ended, its own included, and is disposed now. The shielded
 * activations are dropped at their next suspend, and what they deferred
 * is not replayed, since the disposal takes it. An owner above that
 * this frees replays its own deferred request. The shields may have
 * ended meanwhile: then it is a plain disposal, if one is left.
 * @param {Owner} node
 * @returns {void}
 */
function forceDispose(node) {
	if (node._flag & FLAG_SHIELD) {
		ART._forceShield(node);
	} else if (!(node._flag & FLAG_DISPOSED)) {
		DISPOSES[DISPOSER_COUNT++] = node;
	}
}

/* Errors: classifying, collecting, recovering. */

/**
 * The value a bound node's fn gets from its dep when the dep is errored,
 * disposed or running. A failed channel gives the value its failed
 * posts left. Otherwise the node fails without calling its fn: an
 * errored dep passes its own Defect on, a running one is a cycle, and a
 * disposed one fails it as c.get() of it would, so the fn never runs
 * with the dep's null. A disposed node's subscriber lists only hold
 * links made after its disposal, such as the bound factory's own, so
 * they are dropped. The run fails before its fn: the last one's context
 * ends. Kept out of _update, where it would only add bytecode.
 * @throws
 * @param {Receiver} node
 * @param {Sender} dep
 * @returns {*}
 */
function boundValue(node, dep) {
	let flag = dep._flag;
	/** Only a compute fails: a signal here is disposed. */
	if ((flag & (FLAG_DISPOSED | FLAG_RUNNING)) === 0) {
		if (/** @type {Compute} */(dep)._fn === keepPrev) {
			return dep._value._val;
		}
		/** A failed task that loads again: a task or a spawn bound to it
		 *  waits for the load (waitBound). */
		if (flag & node._flag & FLAG_ASYNC && flag & FLAG_LOADING) {
			return void 0;
		}
	}
	endContext(node);
	/** A running dep is a cycle, as c.get() reads it. */
	if (flag & FLAG_RUNNING) {
		throw defect(new Error(CYCLE));
	}
	if (flag & FLAG_DISPOSED) {
		clearSubs(dep);
		throw defect(new Error(ILLEGAL_READ));
	}
	throw dep._value._err;
}

/**
 * Fails a compute's run with what it threw. A throw wins over a
 * callback, settled or not: the step is dropped. Kept out of _update,
 * where it would only add bytecode.
 * @param {Compute} node
 * @param {*} error
 * @returns {Defect}
 */
function failRun(node, error) {
	if (node._flag & FLAG_CALLBACK) {
		ART._dropStep(node);
	}
	node._flag = (node._flag | FLAG_ERROR) & ~FLAG_CALLBACK;
	return defect(error);
}

/**
 * Classifies a caught value as a Defect of a type `keep` allows: a
 * Defect of such a type keeps its identity, one of another type is a
 * PANIC with the same error and inner errors, and anything else, thrown
 * by user code, is a PANIC. The types are bits, so `keep` is a mask.
 * @param {*} error
 * @param {number} keep
 * @returns {Defect}
 */
function classify(error, keep) {
	let inner = null;
	if (error instanceof Defect) {
		if (error.type & keep) {
			return error;
		}
		inner = error.inner;
		error = error.error;
	}
	let panic = new Defect(error, PANIC);
	panic.inner = inner;
	return panic;
}

/**
 * A value that becomes a node's value: a compute's or a task's. A
 * REFUSE stays. A FATAL thrown back into a node, by a
 * flush that a write in it started, is a PANIC there.
 * @param {*} error
 * @returns {Defect}
 */
function defect(error) {
	/** A c.fatal() in the fn ended the node's tree: it is read as the
	 *  disposed node it is about to be. UNWIND is never a value. */
	return classify(error === UNWIND ? new Error(ILLEGAL_READ) : error, REFUSE | PANIC);
}

/**
 * A value that failed a run, a teardown or a recover handler: always a
 * PANIC. An effect has no value to refuse, so an expected failure it did
 * not check is a bug in it, and recover handlers only ever see PANIC.
 * @param {*} error
 * @returns {Defect}
 */
function failure(error) {
	return classify(error, PANIC);
}

/**
 * Adds an error to a list of single Defects: a joined one as its main
 * error, then its inner ones, so a list never holds a list.
 * @param {Array<Defect>} list
 * @param {Defect} error
 * @returns {void}
 */
function addError(list, error) {
	let inner = error.inner;
	if (inner === null) {
		/** One Defect that failed several nodes is one error. */
		if (list.indexOf(error) === -1) {
			list.push(error);
		}
	} else {
		list.push(new Defect(error.error, error.type));
		for (let i = 0; i < inner.length; i++) {
			list.push(inner[i]);
		}
	}
}

/**
 * Records an error no handler took, for the running flush, or the
 * transaction it runs in, to throw once it ends: a Defect, or a value
 * anything threw, unless it was UNWIND, which only unwinds. It leaves
 * anod as the Defect the caller gets: a REFUSE no node checked is a
 * PANIC, as in failure(). A FATAL stays: it is a flush's, thrown
 * through a fn or a callback.
 * @param {*} error
 * @returns {void}
 */
function collect(error) {
	if (error !== UNWIND) {
		/** It goes before the errors suppressed while it was handled,
		 *  which then have their place too. */
		addAt(classify(error, PANIC | FATAL), TAIL);
		TAIL = ERRORS.length;
	}
}

/**
 * Adds an error to ERRORS at `at`, before the ones from there on.
 * @param {Defect} error
 * @param {number} at
 * @returns {number} how many entries it added
 */
function addAt(error, at) {
	let tail = ERRORS.splice(at);
	addError(ERRORS, error);
	let added = ERRORS.length - at;
	for (let i = 0; i < tail.length; i++) {
		ERRORS.push(tail[i]);
	}
	return added;
}

/**
 * Records an error that happened while another was being handled, which
 * no handler is asked about: the caller gets it, after the others.
 * @param {Defect | Object | null} error - null and UNWIND are no error
 * @returns {void}
 */
function suppress(error) {
	if (error !== null && error !== UNWIND) {
		addError(ERRORS, /** @type {Defect} */(error));
	}
}

/**
 * The first error of a teardown, so far: the stage's, `err`, unless one
 * came before it, which suppresses it. A stage may have suppressed
 * errors of its own: its first goes before them, at `mark`, where the
 * stage began, so the errors stay in the order they happened.
 * @param {Defect | Object | null} error - the first so far
 * @param {Defect | Object | null} err - the stage's first
 * @param {number} mark - ERRORS.length before the stage
 * @returns {Defect | Object | null}
 */
function firstAt(error, err, mark) {
	if (error === null) {
		return err;
	}
	if (err !== null && err !== UNWIND) {
		let added = addAt(/** @type {Defect} */(err), mark);
		if (TAIL > mark) {
			TAIL += added;
		}
	}
	return error;
}

/**
 * One Defect for a list of single Defects: a new one for the main error,
 * the first of the highest type, with the others in its `inner`, in
 * order. A lone error is itself.
 * @param {Array<Defect>} list - taken over
 * @returns {Defect}
 */
function joinAll(list) {
	if (list.length === 1) {
		return list[0];
	}
	let top = 0;
	for (let i = 1; i < list.length; i++) {
		if (list[i].type > list[top].type) {
			top = i;
		}
	}
	let main = list[top];
	let error = new Defect(main.error, main.type);
	list.splice(top, 1);
	error.inner = list;
	return error;
}

/**
 * One Defect for two errors in the order they came: `error`, if any,
 * then `thrown`, which a flush threw.
 * @param {Defect | null} error
 * @param {Defect} thrown
 * @returns {Defect}
 */
function joinTwo(error, thrown) {
	if (error === null) {
		return thrown;
	}
	let list = [];
	addError(list, error);
	addError(list, thrown);
	return joinAll(list);
}

/**
 * Asks one owner's recover handlers, in registration order. A handler
 * that returns has handled the error, whatever it returns. One that
 * throws passes its own error on, to the next handler and then up the
 * owner chain, as a panic in a Go deferred call replaces the one being
 * recovered. A handler that calls c.fatal() ends the walk: its tree is
 * dead already.
 * @param {Owner | Receiver} owner
 * @param {Defect} error
 * @param {boolean=} rethrown - error is a creation error the owners
 *  declined (UNHANDLED): only handlers registered since are asked
 * @returns {Defect | null} null if a handler took it, or the error to pass on
 */
function checkRecover(owner, error, rethrown) {
	if (owner._flag & FLAG_RECOVER) {
		let list = owner._hooks;
		/** One handler, the common case, is not a list. A handler
		 *  registered during the walk is not asked in it, whether the
		 *  list grew in place or not: it is new since (see runStart). */
		let single = typeof list === "function";
		let count = single ? 2 : list.length;
		let skip = 0;
		if (rethrown) {
			let j = UNHANDLED.indexOf(owner);
			if (j !== -1) {
				skip = /** @type {number} */(UNHANDLED[j + 1]);
			}
		}
		for (let i = 0; i < count; i += 2) {
			if (single || list[i + 1] === FLAG_RECOVER) {
				if (skip > 0) {
					skip--;
					continue;
				}
				try {
					if (DEV) {
						devRun(owner, single ? list : list[i], error);
					} else {
						(single ? list : list[i])(error);
					}
					return null;
				} catch (err) {
					/** A c.fatal() of the handler's tree ends the walk. */
					if (err === UNWIND) {
						return null;
					}
					error = failure(err);
				}
			}
		}
	}
	return error;
}

/**
 * How many recover handlers the owner has.
 * @param {Owner | Clock} owner
 * @returns {number}
 */
function countRecover(owner) {
	let count = 0;
	if (owner._flag & FLAG_RECOVER) {
		let list = owner._hooks;
		if (typeof list === "function") {
			return 1;
		}
		for (let i = 1; i < list.length; i += 2) {
			if (list[i] === FLAG_RECOVER) {
				count++;
			}
		}
	}
	return count;
}

/**
 * Asks the handlers of `owner` and of each owner above it in turn.
 * @param {Owner | null} owner
 * @param {Defect} error
 * @param {boolean=} rethrown - see checkRecover(), until a handler
 *  replaces the error
 * @returns {Defect | null} null if a handler took it, or the error to pass on
 */
function bubble(owner, error, rethrown) {
	let original = error;
	while (owner !== null && error !== null) {
		error = checkRecover(owner, error, rethrown && error === original);
		owner = owner._owner;
	}
	return error;
}

/**
 * Passes the error a disposal ended with on from `owner`, the disposed
 * node's owner, up. The flush throws one that no handler takes once it
 * ends. UNWIND, from a tree a c.fatal() ended, is no error.
 * @param {Owner | null} owner
 * @param {Defect | Object} error
 * @returns {void}
 */
function raise(owner, error) {
	if (error !== UNWIND) {
		error = bubble(owner, /** @type {Defect} */(error));
		if (error !== null) {
			collect(error);
		}
	}
}

/**
 * Marks the tree `node` is in for disposal, for c.fatal(). Its
 * outermost owner, a root or an effect made on the global `c`, is
 * swept, so nothing in it runs again, and queued: code of the tree may
 * still be on the stack, so the flush disposes it once that has
 * unwound. Its shields are ended now, so the disposal doesn't wait for
 * them, as dispose(true) does. Every other tree is left alone.
 * @param {Owner} node
 * @param {*} error - what c.fatal() was given
 * @returns {Owner} the outermost owner
 */
function killTree(node, error) {
	let fatal = new Defect(error, FATAL);
	collect(fatal);
	let top = node;
	while (top._owner !== null && isOwner(top._owner)) {
		top = top._owner;
	}
	KILLED.push(top, fatal);
	if (top._flag & FLAG_SHIELD) {
		ART._endShields(top);
	}
	sweepTree(top);
	/** Queued even when disposed already, so that a flush runs and
	 *  throws the FATAL. */
	DISPOSES[DISPOSER_COUNT++] = top;
	return top;
}

/**
 * Whether a c.fatal() ended the tree `node` is in, during the flush
 * that disposes it. The walk follows `_owner` alone: the tree may be
 * disposed already, which ends isOwner(), and it stops at a root or
 * at the global `c`. A compute has no owner to walk up: a task in the
 * tree was swept, which unlinked it from what it waits on, so nothing
 * resumes it, and the flush disposes it before idle.
 * @param {Owner | Subscribe | Receiver} node
 * @returns {boolean}
 */
function isKilled(node) {
	return killedTop(node) !== null;
}

/**
 * The top of the tree a c.fatal() ended that `node` is in, see isKilled().
 * @param {Owner | Subscribe | Receiver | null} node
 * @returns {Owner | Receiver | null}
 */
function killedTop(node) {
	if (KILLED.length !== 0) {
		for (let next = node; next !== null; next = next._owner) {
			if (KILLED.indexOf(next) !== -1) {
				return /** @type {Owner | Receiver} */(next);
			}
		}
	}
	return null;
}

/**
 * Whether code in the tree under `top` runs: a node's fn, a step, a
 * guard, or a root's or a scope's fn. The runs nest, so that code is
 * on the stack below the caller. A scope is not in its owner's _owned,
 * and is not walked, as sweepTree() does not. The walk is a queue,
 * WALK, as sweepTree()'s: it runs no code of anyone's.
 * @param {Owner | Receiver | null} top
 * @returns {boolean}
 */
function runsIn(top) {
	if (top === null) {
		return false;
	}
	let list = WALK;
	let count = 1;
	let found = false;
	list[0] = top;
	for (let i = 0; i < count; i++) {
		let node = /** @type {Owner | Receiver} */(list[i]);
		list[i] = null;
		if (!found) {
			if (isActive(/** @type {Receiver} */(node)) || node === GUARD) {
				found = true;
			} else {
				let owned = node._owned;
				if (owned !== null) {
					for (let j = 0; j < owned.length; j++) {
						list[count++] = owned[j];
					}
				}
			}
		}
	}
	return found;
}

/**
 * Whether `error` is the creation error runStart rethrew into this run
 * of `node`, the creator: its owners declined it already.
 * @param {Owner | Receiver} node
 * @param {Defect} error
 * @returns {boolean}
 */
function declined(node, error) {
	return error === UNHANDLED[0] && node === UNHANDLED[2] && runOf(node) === UNHANDLED[1];
}

/**
 * Aborts an effect's run that threw: drops a held delivery, clears the
 * run's flags and `mask`, runs its finalizers, and ends the run.
 * @param {Effect | Subscribe} node
 * @param {*} error
 * @param {number} mask
 * @returns {Defect | null} what endRun() returns
 */
function abortRun(node, error, mask) {
	if (node._flag & FLAG_CALLBACK) {
		ART._dropStep(/** @type {Effect} */(node));
	}
	node._flag &= ~(mask | FLAG_SUSPEND | FLAG_CALLBACK | FLAG_SOFT);
	if (node._flag & FLAG_FINALIZE) {
		suppress(clearFinalize(node));
	}
	return endRun(node, failure(error));
}

/**
 * Ends an effect's or subscription's failed run. Its own recover handlers are
 * asked first: one that takes the error keeps it alive. Otherwise its
 * owners' are asked, and it is disposed; the teardown's own error is
 * suppressed, as the run's comes first. The shield ends either way: a locked effect's
 * disposal waits for it, which a throwing teardown does not skip.
 *
 * An error that runStart rethrew from one of node's own children has
 * been declined by node and its owners already, so they are not asked
 * again: only a handler node registered since then is.
 * @param {Effect | Subscribe} node
 * @param {Defect} error
 * @returns {Defect | null} the error, if no handler took it
 */
function endRun(node, error) {
	let rethrown = declined(node, error);
	/** The record of who declined it, emptied once the walk below is
	 *  done with it, so that it keeps no Defect, creator or owner chain
	 *  alive. A handler may have made a new one meanwhile (runStart). */
	let record = UNHANDLED;
	/** Once: its owners are still looked up below. */
	if (rethrown) {
		UNHANDLED[0] = null;
	}
	/** A c.fatal() cut the run short. */
	let unwind = error.error === UNWIND;
	/** Its tree is ended by a c.fatal(): no handler is asked, and the
	 *  flush disposes it. */
	if (isKilled(node)) {
		if (rethrown) {
			record.length = 0;
		}
		if (!unwind) {
			suppress(error);
		}
		return null;
	}
	/** Another tree's c.fatal() only cut the run short, synchronously
	 *  or before its wait: it ends, and so does its shield. */
	let err = unwind ? null : checkRecover(node, error, rethrown);
	/** One its own handler threw instead is new to its owners. */
	if (err !== null) {
		error = bubble(node._owner, err, rethrown && err === error);
	}
	if (rethrown) {
		record.length = 0;
	}
	if (err === null) {
		if (node._flag & FLAG_SHIELD) {
			ART._unshield(node);
		}
		return null;
	}
	/** Its own shield ends first, so that its disposal does not wait for
	 *  it, and the teardown's error is suppressed here. */
	let owner = node._owner;
	let shielded = ART !== null && ART._freeLock(node);
	/** Its handlers declined the run's error: not asked about it again. */
	if (node._flag & FLAG_RECOVER) {
		takeHooks(node, FLAG_RECOVER);
	}
	try {
		suppress(node._dispose());
	} finally {
		if (node._flag & FLAG_HELD) {
			node._flag |= FLAG_FAILED;
		}
		/** Its flush may throw what it collected: the run's error, which
		 *  came first, goes in front, unless an owner took it. A flush
		 *  only throws a Defect. */
		if (shielded) {
			try {
				ART._replay(owner);
			} catch (thrown) {
				error = joinTwo(error, thrown);
			}
		}
	}
	return error;
}

/* Transactions and the drain. */

/**
 * Runs `fn` with the root node itself as the argument. Prototype methods
 * on Root (compute, effect, task, etc.) use `this` (the root) as the owner.
 * The fn is a run: what it writes, refreshes or disposes is queued, and
 * lands once it has returned, as one tick; a c.fatal() in it tears the
 * tree down then, and c.root() throws the FATAL. A root created inside a
 * running node stays in its transaction, and the dependency fence is
 * kept. If `fn` or its tick throws, the caller never gets the root
 * back, so it is disposed, and the error is thrown first.
 * @param {Root} root
 * @param {function(Root): void} fn
 * @returns {void}
 */
function startRoot(root, fn) {
	/** Its fn is a run: a c.fatal() that ends its tree unwinds it
	 *  (runStart). */
	root._flag |= FLAG_RUNNING;
	if (!IDLE) {
		try {
			if (DEV) {
				devRun(root, fn, root);
			} else {
				fn(root);
			}
			root._flag &= ~FLAG_RUNNING;
		} catch (error) {
			root._flag &= ~FLAG_RUNNING;
			/** Its tree is marked for disposal, which the running flush
			 *  takes, and the creator goes on. */
			if (error !== UNWIND) {
				disposeNode(root);
				throw error;
			}
			/** A c.fatal() ended its own tree: c.root() throws the FATAL to
			 *  the creator, which holds the root, and to no one else. The
			 *  teardown waits for the tick. */
			let i = KILLED.indexOf(root);
			if (i !== -1) {
				let fatal = /** @type {Defect} */(KILLED[i + 1]);
				let j = ERRORS.indexOf(fatal);
				if (j !== -1) {
					ERRORS.splice(j, 1);
					if (j < TAIL) {
						TAIL--;
					}
				}
				throw fatal;
			}
		}
		return;
	}
	IDLE = false;
	FENCE = SEED;
	TIME++;
	try {
		if (DEV) {
			devRun(root, fn, root);
		} else {
			fn(root);
		}
		root._flag &= ~FLAG_RUNNING;
	} catch (error) {
		root._flag &= ~FLAG_RUNNING;
		if (error !== UNWIND) {
			collect(error);
			DISPOSES[DISPOSER_COUNT++] = root;
		}
	} finally {
		IDLE = true;
	}
	/** The tick's flush throws an error no handler took: c.root() throws
	 *  it too, so the caller never gets the root, which is disposed. Its
	 *  teardown's errors go behind the tick's. */
	if (queued()) {
		try {
			flush();
		} catch (error) {
			try {
				disposeNode(root);
			} catch (thrown) {
				error = joinTwo(error, thrown);
			}
			throw error;
		}
	}
}

/**
 * Runs a new effect's first activation. When idle, it also flushes
 * what the run queued, writes it made before it failed included, and
 * the flush throws the run's error first. The flush sits outside the
 * run's try: an error from an effect it triggers belongs to that
 * effect's owners, and passes straight to the caller.
 * @param {Subscribe | Effect} node
 * @returns {void}
 */
function startEffect(node) {
	transact(runStart, node);
}

/**
 * Runs a new effect's first activation, and handles the error it
 * throws. The effect's handlers and owner chain see it once. If none
 * handles it, the effect is disposed and the error is rethrown to the
 * creator, recorded in UNHANDLED with the creator's run, so the
 * creator's endRun for that run does not ask them again, even when a
 * callback fails it later.
 * UNWIND is rethrown when it ended the effect's own tree: the code that
 * created it is the tree's too, and unwinds; the flush throws a FATAL.
 * One of another tree only ended the effect's run.
 * @param {Effect | Subscribe} node
 * @returns {void}
 */
function runStart(node) {
	try {
		node._update();
	} catch (error) {
		/** Read first: the teardown clears node._owner. */
		let creator = node._owner;
		/** The creator's run: a later run of it has a new one. */
		let owners = [null, runOf(/** @type {Receiver} */(creator))];
		for (let owner = creator; owner !== null; owner = owner._owner) {
			owners.push(owner, countRecover(owner));
		}
		let err = abortRun(node, error, 0);
		if (err !== null) {
			owners[0] = err;
			UNHANDLED = owners;
			throw err;
		}
		/** Its tree ended while code in it runs: the code that created
		 *  it unwinds too. With none running, it was created from
		 *  outside the tree, through a context kept past its fn, and
		 *  that code goes on. */
		if (error === UNWIND && runsIn(killedTop(creator))) {
			throw UNWIND;
		}
	}
}

/**
 * Starts a bound effect created with LAZY without running it.
 * A stale or pending compute does not pass notifications on, so the
 * dep is brought up to date first: its next change then reaches the
 * effect. The effect counts as having run now, so a dep that does not
 * change after this does not run it either.
 * @param {Effect} node
 * @returns {void}
 */
function deferEffect(node) {
	let dep = node._dep1;
	/** A disposed dep fails the effect as its first run would. */
	if (dep._flag & FLAG_DISPOSED) {
		startEffect(node);
		return;
	}
	node._time = TIME;
	if (dep._flag & (FLAG_STALE | FLAG_PENDING)) {
		pull(/** @type {Compute} */(dep));
	}
}

/**
 * Enqueues a scoped effect into the level-indexed SCOPES queue.
 * Only used for effects with owned children, flat effects go
 * directly to RECEIVERS in the hot path.
 * @param {Effect} node
 */
function enqueueScope(node) {
	let level = node._level;
	let count = LEVELS[level];
	SCOPES[level][count] = node;
	LEVELS[level] = count + 1;
	SCOPE_COUNT++;
}

/**
 * Moves the nodes queued while a queue was draining to its front, so the
 * next cycle runs them. Only reached when a node settles or resumes
 * synchronously mid-drain; returns how many are left.
 * @template T
 * @param {Array<T>} queue
 * @param {number} count - the entries already drained
 * @param {number} total - the entries queued now
 * @returns {number}
 */
function requeue(queue, count, total) {
	let left = 0;
	for (let i = count; i < total; i++) {
		let node = queue[i];
		queue[i] = null;
		queue[left++] = node;
	}
	return left;
}

/**
 * Drains a queue of effect nodes: checks staleness, updates, handles
 * errors with finalize/recover/dispose, and collects the errors no
 * handler took.
 * @param {Array<Effect>} queue
 * @param {number} count
 * @returns {void}
 */
function flushEffects(queue, count) {
	for (let i = 0; i < count; i++) {
		let node = queue[i];
		queue[i] = null;
		/** The pre-run check is inside the try: a throw from it, such as
		 *  a cycle, is the node's error too, and the queue drains on. */
		try {
			/** A node swept after it was queued does not run. */
			if (
				(node._flag & (FLAG_STALE | FLAG_DISPOSING)) === FLAG_STALE ||
				((node._flag & (FLAG_PENDING | FLAG_DISPOSING)) === FLAG_PENDING &&
					needsUpdate(node))
			) {
				FENCE = SEED;
				node._update();
			} else if (!(node._flag & FLAG_DISPOSING)) {
				node._flag &= ~(FLAG_STALE | FLAG_PENDING);
			}
		} catch (error) {
			/** The throw ends the activation, a callback suspend's too, and
			 *  its shield: a locked node is disposed once that releases.
			 *  A throw before the run clears the flags that queued it. */
			let err = abortRun(node, error, FLAG_STALE | FLAG_PENDING);
			if (err !== null) {
				collect(err);
			}
		}
	}
}

/**
 * Drains the subscription queue: a subscription runs if its dep changed. One that
 * throws goes to its owners' handlers, and is disposed.
 * @param {number} count
 * @returns {void}
 */
function flushSubscribes(count) {
	for (let i = 0; i < count; i++) {
		let node = SUBSCRIBES[i];
		SUBSCRIBES[i] = null;
		try {
			/** A node swept after it was queued does not run. */
			if (
				(node._flag & (FLAG_STALE | FLAG_DISPOSING)) === FLAG_STALE ||
				((node._flag & (FLAG_PENDING | FLAG_DISPOSING)) === FLAG_PENDING &&
					needsUpdate(node))
			) {
				FENCE = SEED;
				node._update();
			} else {
				node._flag &= ~(FLAG_STALE | FLAG_PENDING);
			}
		} catch (error) {
			let err = abortRun(node, error, FLAG_STALE | FLAG_PENDING);
			if (err !== null) {
				collect(err);
			}
		}
	}
}

/**
 * Drains the queues until they are empty. Called during a drain, it
 * returns at once and the running drain picks up the new work. Called
 * inside a batch, it drains now and leaves the batch open.
 * @returns {void}
 */
function flush() {
	if (FLUSHING) {
		return;
	}
	/** @type {number} */
	let cycle = 0;
	/** @type {boolean} */
	let idle = IDLE;
	FLUSHING = true;
	IDLE = false;
	try {
		for (;;) {
		do {
			++TIME;
			if (DISPOSER_COUNT > 0) {
				let count = 0;
				let i = 0;
				/** Disposes queued by a cleanup during the drain run in the same pass. */
				do {
					count = DISPOSER_COUNT;
					for (; i < count; i++) {
						let node = DISPOSES[i];
						/** Disposed already: queued twice, or with an owner
						 *  that went first, or by killTree, to throw. */
						if (node._flag & FLAG_DISPOSED) {
							DISPOSES[i] = null;
							continue;
						}
						/** A compute has no owner: it stays in its owner's
						 *  _owned until that runs again or is disposed. */
						let owner = node._owner;
						let err = node._dispose();
						/** Its owner takes the slot, to be purged below. The
						 *  global `c` owns nothing. */
						DISPOSES[i] = owner;
						if (owner !== null && owner._type & TYPE_OWNER) {
							owner._flag |= FLAG_PURGE;
						}
						if (err !== null) {
							raise(owner, err);
						}
					}
				} while (DISPOSER_COUNT > count && ++cycle < 1e5);
				/** Once per owner, however many of its children went. */
				for (let j = 0; j < i; j++) {
					let owner = DISPOSES[j];
					DISPOSES[j] = null;
					if (owner !== null && owner._flag & FLAG_PURGE) {
						purge(/** @type {Owner} */(owner));
					}
				}
				DISPOSER_COUNT = 0;
				/** What a cleanup pulled ran at this time: the writes
				 *  come after it. */
				TIME++;
			}
			if (SENDER_COUNT > 0) {
				let count = 0;
				let i = 0;
				/** Writes queued while the queue drains, by an updater,
				 *  drain in the same pass, in order. */
				do {
					count = SENDER_COUNT;
					for (; i < count; i++) {
						let node = SENDERS[i];
						/** A sender disposed after its write was queued takes no writes. */
						if (!(node._flag & FLAG_DISPOSED)) {
							try {
								UPDATES[i](node, PAYLOADS[i]);
							} catch (err) {
								/** A failing updater only loses its own write. */
								collect(err);
							}
						}
					}
				} while (SENDER_COUNT > count && ++cycle < 1e5);
				/** Cleared once every write has run, so an unchanged write can't hide a later change.
				 *  A runaway stop leaves writes behind; they are dropped here with their marker. */
				count = SENDER_COUNT;
				for (let i = 0; i < count; i++) {
					SENDERS[i]._flag &= ~FLAG_SCHEDULED;
					SENDERS[i] = UPDATES[i] = PAYLOADS[i] = null;
				}
				SENDER_COUNT = 0;
				if (GUARD !== null) {
					unguard();
				}
			}
			if (COMPUTE_COUNT > 0) {
				let count = COMPUTE_COUNT;
				for (let i = 0; i < count; i++) {
					let node = COMPUTES[i];
					COMPUTES[i] = null;
					let flag = node._flag;
					/** Swept after it was queued: it runs for a read alone,
					 *  as in flushEffects. */
					if (flag & FLAG_DISPOSING) {
						continue;
					}
					/** A lazy task whose run went stale while loading: only
					 *  its request is aborted, and it waits for a read. A
					 *  soft shield's run goes on. */
					if ((flag & (FLAG_EAGER | FLAG_LOADING | FLAG_STALE | FLAG_SOFT)) === (FLAG_LOADING | FLAG_STALE) && !hasWaiters(node)) {
						ART._abortCtrl(node);
						continue;
					}
					try {
						if (
							flag & FLAG_STALE ||
							(flag & FLAG_PENDING && needsUpdate(node))
						) {
							FENCE = SEED;
							node._update();
						} else {
							node._flag &= ~(FLAG_STALE | FLAG_PENDING);
						}
					} catch (err) {
						/** A compute catches its fn's errors, so this is a throw
						 *  from the pre-run check, such as a cycle. It is
						 *  rethrown when the drain ends, as a pull rethrows it,
						 *  and the node stays queueable. */
						node._flag &= ~(FLAG_STALE | FLAG_PENDING);
						collect(err);
					}
				}
				COMPUTE_COUNT = COMPUTE_COUNT > count ? requeue(COMPUTES, count, COMPUTE_COUNT) : 0;
			}
			if (SCOPE_COUNT > 0) {
				/** Each level takes its count off as it drains: an effect
				 *  scoped meanwhile at a deeper level drains in this pass,
				 *  at its own level or above in the next. */
				let levels = LEVELS.length;
				for (let i = 0; i < levels; i++) {
					let count = LEVELS[i];
					if (count === 0) {
						continue;
					}
					SCOPE_COUNT -= count;
					flushEffects(SCOPES[i], count);
					LEVELS[i] = LEVELS[i] > count ? requeue(SCOPES[i], count, LEVELS[i]) : 0;
				}
			}
			if (RECEIVER_COUNT > 0) {
				let count = RECEIVER_COUNT;
				flushEffects(RECEIVERS, count);
				RECEIVER_COUNT = RECEIVER_COUNT > count ? requeue(RECEIVERS, count, RECEIVER_COUNT) : 0;
			}
			if (SUBSCRIBE_COUNT > 0) {
				let count = SUBSCRIBE_COUNT;
				flushSubscribes(count);
				SUBSCRIBE_COUNT = SUBSCRIBE_COUNT > count ? requeue(SUBSCRIBES, count, SUBSCRIBE_COUNT) : 0;
			}
			if (cycle++ >= 1e5) {
				collect(new Error(CYCLE));
				for (let i = 0; i < SENDER_COUNT; i++) {
					SENDERS[i]._flag &= ~FLAG_SCHEDULED;
				}
				/** The slots let go of what they held: a dispose loop the guard
				 *  stopped leaves nodes past its count. */
				SENDERS.length = UPDATES.length = PAYLOADS.length = DISPOSES.length =
					COMPUTES.length = RECEIVERS.length = SUBSCRIBES.length = 0;
				for (let i = 0; i < LEVELS.length; i++) {
					LEVELS[i] = 0;
					SCOPES[i].length = 0;
				}
				DISPOSER_COUNT = SENDER_COUNT = COMPUTE_COUNT = SCOPE_COUNT = RECEIVER_COUNT = SUBSCRIBE_COUNT = 0;
				GUARDS.length = GUARD_COUNT = GUARD_STEP_COUNT = STEP_COUNT = 0;
				GUARD_STEPS = [];
				STEPS = [];
				if (GUARD !== null) {
					GUARD._flag &= ~(FLAG_STALE | FLAG_PENDING);
					GUARD = null;
				}
				break;
			}
		} while (
			(SENDER_COUNT |
				DISPOSER_COUNT |
				COMPUTE_COUNT |
				SCOPE_COUNT |
				RECEIVER_COUNT |
				SUBSCRIBE_COUNT) !== 0
		);
		/** Drained. A writer whose guard fns only disposed, with no
		 *  write after, is released here; else the next writer's guards
		 *  land, and the drain goes on with their writes. */
		if (GUARD !== null) {
			unguard();
		} else if (GUARD_COUNT > 0) {
			landGuard();
		} else if (STEP_COUNT > 0) {
			runSteps();
		} else {
			break;
		}
		}
	} finally {
		/** Only the outermost transaction goes back to idle. */
		FLUSHING = false;
		IDLE = idle;
		if (KILLED.length !== 0) {
			KILLED = [];
		}
		if (ERRORS.length !== 0) {
			let list = ERRORS;
			ERRORS = [];
			TAIL = 0;
			throw joinAll(list);
		}
	}
}

/**
 * Runs fn(a, b, c, d) as a transaction: at idle, what it writes,
 * refreshes or disposes is queued, and drains once it has returned;
 * busy, fn runs at once, inside the transaction already running. So
 * does anod when it runs user code at idle on its own, such as a settle
 * with its finalizers, recover handlers and callbacks, or dispose(true):
 * a callback continues its run, and a c.fatal() in it waits for it to
 * finish. What the flush has to throw then, a FATAL or a teardown's
 * error, it throws now: nothing else would. It is batch() too.
 * @param {Function} fn
 * @param {*=} a
 * @param {*=} b
 * @param {*=} c
 * @param {*=} d
 * @param {*=} e
 * @param {*=} f
 * @returns {*} what fn returned
 */
function transact(fn, a, b, c, d, e, f) {
	if (!IDLE) {
		return fn(a, b, c, d, e, f);
	}
	IDLE = false;
	FENCE = SEED;
	/** A new time: a node it pulls changes after its readers last ran. */
	TIME++;
	let result;
	try {
		result = fn(a, b, c, d, e, f);
	} catch (err) {
		/** It came first, so it is the first error of the flush, which
		 *  commits the writes made before the throw. */
		collect(err);
	}
	IDLE = true;
	if (queued()) {
		flush();
	}
	return result;
}

/**
 * Brings a stale or pending sender up to date. At idle, as from a
 * callback, its fn runs in a transaction, as c.peek() runs it: what it
 * writes is queued until it returns.
 * @param {Sender} sender
 * @returns {void}
 */
function pull(sender) {
	transact(refreshSender, sender);
}

/**
 * pull()'s transaction body. Not named refresh: that is the method
 * shared by the receiver prototypes.
 * @param {Sender} sender
 * @returns {void}
 */
function refreshSender(sender) {
	sender._refresh();
}

/**
 * Whether a transaction left work for the flush: writes, disposals,
 * guarded writes, steps, queued nodes, or an error to throw.
 * @returns {boolean}
 */
function queued() {
	/** Counts, never negative: one test for all of them. */
	return (
		(ERRORS.length |
			GUARD_COUNT |
			STEP_COUNT |
			SENDER_COUNT |
			DISPOSER_COUNT |
			COMPUTE_COUNT |
			SCOPE_COUNT |
			RECEIVER_COUNT |
			SUBSCRIBE_COUNT) !== 0
	);
}

/* The async runtime's way in: it installs itself, and reads and writes
 * the engine state only through these. */

/**
 * Installs the async runtime: anod/async calls it once, when it loads.
 * @param {AsyncRuntime} art
 * @returns {void}
 */
function install(art) {
	ART = art;
}

/** @returns {boolean} Whether no transaction or drain is open. */
function idle() {
	return IDLE;
}

/** @returns {boolean} Whether a drain is running. */
function flushing() {
	return FLUSHING;
}

/** @returns {number} The clock. */
function now() {
	return TIME;
}

/** @returns {number} The clock, advanced by one. */
function tick() {
	return ++TIME;
}

/** @returns {boolean} Whether a guarded write holds its writer. */
function guarding() {
	return GUARD !== null;
}

/** @returns {number} How many writes are queued. */
function senderCount() {
	return SENDER_COUNT;
}

/** @returns {Sender | undefined} The last write queued. */
function lastSender() {
	return SENDERS[SENDER_COUNT - 1];
}

/** @returns {number} The writes, disposals and guards queued. */
function pendingWork() {
	return SENDER_COUNT + DISPOSER_COUNT + GUARD_COUNT;
}

/**
 * @param {Compute} node
 * @returns {void}
 */
function queueCompute(node) {
	COMPUTES[COMPUTE_COUNT++] = node;
}

/**
 * Queues a settled step to run once the flush has drained (runSteps).
 * @param {AsyncReceiver} node
 * @param {number} time
 * @returns {void}
 */
function queueStep(node, time) {
	let n = STEP_COUNT;
	STEPS[n] = node;
	STEPS[n + 1] = time;
	STEP_COUNT = n + 2;
}

/**
 * Queues a step that a guarded write resumed, to run once the writer is
 * released (runGuardSteps).
 * @param {AsyncReceiver} node
 * @param {number} time
 * @returns {void}
 */
function queueGuardStep(node, time) {
	GUARD_STEPS[GUARD_STEP_COUNT++] = node;
	GUARD_STEPS[GUARD_STEP_COUNT++] = time;
}

/** The entries' exports: anod/core and anod/internal. */
export {
	Mode,
	Status,
	c,
	connect,
	addOwned,
	startRoot,
	startEffect,
	flush,
	makeScope,
	disposeScope
};
/**
 * Everything the async runtime (_async.js) and the DOM modules (dom.js,
 * vdom.js, _html.js) take from the engine, as one object they
 * destructure into their own bindings when they load. A named import from another chunk is read through the
 * exporting module's binding cell on every call, which V8 doesn't fold
 * or inline as well as a local constant: importing the engine's
 * functions by name cost the async paths 5%. Add new names here, not to
 * the export list. The node classes are the exception: they import them
 * from _nodes.js, as the closure compiler needs them as types.
 */
export const CORE = {
	CYCLE,
	ClockProto,
	ComputeProto,
	ENDED,
	EffectProto,
	ILLEGAL_READ,
	INACTIVE,
	NOOP,
	NOTIFY_DEPTH,
	REGRET,
	UNWIND,
	addHook,
	clearHooks,
	clockSet,
	clockTouch,
	collect,
	defect,
	disposeScope,
	endContext,
	endFinalize,
	endRun,
	failRun,
	failed,
	failure,
	flush,
	flushing,
	guarding,
	hasWaiters,
	idle,
	install,
	isActive,
	isKilled,
	isOwner,
	keepPrev,
	lastSender,
	link,
	liveOf,
	makeCompute,
	makeEffect,
	makeScope,
	needsUpdate,
	nodeOf,
	notify,
	now,
	peek,
	pendingWork,
	postSettle,
	pull,
	purge,
	queueCompute,
	queueGuardStep,
	queueStep,
	raise,
	removeDep,
	runOf,
	senderCount,
	suppress,
	tick,
	track,
	transact,
	unlist
};
