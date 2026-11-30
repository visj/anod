/**
 * The engine's node classes: their constructors, and the fields that
 * their prototypes share by default. Their methods are the engine's
 * (_core.js) and the async runtime's (_async.js), which write them onto
 * the prototypes.
 */
import {
	FATAL,
	FLAG_BOUND,
	FLAG_STALE,
	PANIC,
	REFUSE
} from "./_flags.js";
import {
	Factory,
	Hooks,
	ICompute,
	IEffect,
	IFiber,
	ISubscribe,
	Owner,
	Receiver,
	Sender
} from "./types.js";

/**
 * An error in the signal graph: a value that failed a compute, effect
 * or task, tagged REFUSE, PANIC or FATAL. A Defect keeps its identity
 * as it travels through reads, waits and owner chains, so a caught
 * Defect passes on unchanged. Anything else was thrown by user code and
 * is wrapped as PANIC, exactly once. It holds any value: a stack is only
 * there if what it holds has one.
 *
 * A node's Defect is single: `inner` is null. Where errors leave anod
 * (see throwCollected), several are joined into one Defect for the main
 * error, whose `inner` holds the others, each single.
 * @constructor
 * @implements {anod.Defect}
 * @param {*} error
 * @param {number} type
 */
function Defect(error, type) {
	this.error = error;
	this.type = type;
	/** @type {Array<Defect> | null} */
	this.inner = null;
}

/** A Defect's types by name, on the class: `err.type === Defect.Panic`. */
Defect.Refuse = REFUSE;
Defect.Panic = PANIC;
Defect.Fatal = FATAL;

/**
 * What a failed node holds as its value while FLAG_ERROR is set: the
 * Defect it failed with, and the value it had before, which its next
 * run starts from as prev. Only a failure allocates one, and every
 * read that sees FLAG_ERROR takes the Defect out. A run that called
 * c.refuse() but returned something else is refused with what it
 * returned, so that the error is a Defect still.
 * @constructor
 * @template T
 * @param {*} err
 * @param {T} val
 */
function Fault(err, val) {
	/** @type {Defect} */
	this._err = err instanceof Defect ? err : new Defect(err, REFUSE);
	/** @type {T} */
	this._val = val;
}

/**
 * Minimal factory-only context with no ownership. Nodes created
 * through Clock are unowned — they live until GC or manual dispose.
 * Extensible via Clock.prototype for user-defined context methods.
 * @constructor
 * @implements {Factory}
 * @implements {anod.Factory}
 */
function Clock() { }
/** @type {number} */
Clock.prototype._flag = 0;
/** @type {number} */
Clock.prototype._type = 0;
/** @type {number} */
Clock.prototype._level = -1;
/** @type {IFiber | null} */
Clock.prototype._fib = null;
/** @type {Owner | null} */
Clock.prototype._owner = null;



/**
 * What a task's and a spawn's context (_async.js) extend. It has no
 * methods of its own: a library that adds methods to every context
 * (anod/array) adds them here too, each calling the node's own. It is
 * the engine's, so the methods are there whichever loads first, the
 * library or the async runtime.
 * @constructor
 */
function AsyncContext() { }

/**
 * @constructor
 * @extends {Clock}
 * @implements {Owner}
 * @implements {anod.RootContext}
 * @implements {anod.Root}
 */
function Root() {
	/** @type {number} */
	this._flag = 0;
	/** @type {Hooks} */
	this._hooks = null;
	/** @type {Array<Receiver> | null} */
	this._owned = null;
}
/** A root is a context that owns: it inherits the global `c`'s factories. */
Root.prototype = Object.create(Clock.prototype);

/**
 * A part of its owner's tree that outlives its owner's runs: internal,
 * for libraries such as anod/dom, which make one for each row of a list
 * or branch of a page. Its errors go to its owner's handlers, a
 * c.fatal() in it ends the owner's tree, and its effects sit a level
 * below its owner. But its owner's _owned never holds it: its owner's
 * re-run leaves it alone, and whoever made it disposes it, with
 * disposeScope(). As a root's, its context reads without subscribing.
 * @constructor
 * @extends {Root}
 * @param {Owner | null} owner - null when made on the global `c`
 * @param {number} level - its owner's
 * @param {*} args
 */
function Scope(owner, level, args) {
	/** @type {number} */
	this._flag = 0;
	/** @type {Hooks} */
	this._hooks = null;
	/** @type {Array<Receiver> | null} */
	this._owned = null;
	/** @type {Owner | null} */
	this._owner = owner;
	/** @type {number} */
	this._level = level;
	/** @type {*} What its fn was given. */
	this._args = args;
}
Scope.prototype = Object.create(Root.prototype);

/**
 * @template T
 * @constructor
 * @implements {Sender<T>}
 * @implements {anod.Signal<T>}
 * @param {T} value
 */
function Signal(value) {
	/** @type {number} */
	this._flag = 0;
	/** @type {T} */
	this._value = value;
	/** @type {number} */
	this._stamp = -1;
	/** @type {Receiver | null} */
	this._sub1 = null;
	/** @type {Array<Receiver | number> | null} */
	this._subs = null;
}

/**
 * @constructor
 * @template T, U
 * @param {(function(U, T): T) | (function(T): T)} fn
 * @param {number} flag - FLAG_ASYNC, the setup or bound flags, and the options
 * @param {Sender<U> | null} dep1
 * @param {T=} seed
 * @implements {ICompute<T>}
 * @implements {anod.ComputeReader}
 * @implements {anod.Compute<T>}
 */
function Compute(fn, flag, dep1, seed) {
	/** @type {number} */
	this._flag = FLAG_STALE | flag;
	/** @type {T} */
	this._value = seed;
	/** @type {number} */
	this._stamp = -1;
	/** @type {Receiver | null} */
	this._sub1 = null;
	/** @type {Array<Receiver | number> | null} */
	this._subs = null;
	/**
	 * @type {Array | null} A channel's post log, while posts are in it,
	 *  and null otherwise: the value it holds for good, then a
	 *  [post, write] pair for each write not yet part of it, in order.
	 *  The post is null once it has settled. Other computes leave it null.
	 */
	this._log = null;
	/** @type {(function(U, T): T) | (function(T): T) | null} */
	this._fn = fn;
	/** @type {Sender<U> | null} */
	this._dep1 = dep1;
	/** @type {number} */
	this._dep1slot = -1;
	/** @type {Array<Sender | number> | null} */
	this._deps = null;
	/** @type {number} What it has seen its deps up to: when it last ran, or when a guard moved it on (unguard). Its activation is runOf(). */
	this._time = 0;
	/** @type {number} */
	this._ctime = 0;
	/** @type {Hooks} */
	this._hooks = null;
	/** @type {IFiber | null} */
	this._fib = null;
}

/**
 * @constructor
 * @extends {Clock}
 * @implements {anod.EffectReader}
 * @implements {anod.Effect}
 * @template U, W
 * @param {number} flag - FLAG_ASYNC, the setup or bound flags, and the options
 * @param {(function(U,W): void) | (function(W): void)} fn
 * @param {Sender<U> | null} dep1
 * @param {Owner | Clock} owner - the global `c` for an effect made on it
 * @param {W=} args
 * @implements {IEffect}
 */
function Effect(flag, fn, dep1, owner, args) {
	/** @type {number} */
	this._flag = flag;
	/** @type {(function(U,W): void) | (function(W): void) | null} */
	this._fn = fn;
	/** @type {Sender<U> | null} */
	this._dep1 = dep1;
	/** @type {number} */
	this._dep1slot = -1;
	/** @type {Array<Sender | number> | null} */
	this._deps = null;
	/** @type {number} What it has seen its deps up to: when it last ran, or when a guard moved it on (unguard). Its activation is runOf(). */
	this._time = 0;
	/** @type {Hooks} */
	this._hooks = null;
	/** @type {Array<Receiver> | null} */
	this._owned = null;
	/** @type {number} */
	this._level = 0;
	/** @type {Owner | null} */
	this._owner = /** @type {Owner} */(owner);
	/** @type {IFiber | null} */
	this._fib = null;
	/** @type {W | undefined} */
	this._args = args;
}
/** An effect is a context that owns, as a root is: it inherits the
 *  global `c`'s factories, and overrides what it does differently. */
Effect.prototype = Object.create(Clock.prototype);

/**
 * The slimmest receiver, made by c.subscribe(): bound to one dep at
 * creation, it calls fn(value, args, prev) when the dep changes, and
 * keeps what fn returns as the next prev. It tracks no reads and has
 * no context, hooks, children or fiber, so a fn that needs no closure
 * can be a shared function. It keeps its owner, which disposes it and
 * recovers its errors.
 * @constructor
 * @template U, W, R
 * @param {function(U, W, R): R} fn
 * @param {Sender<U>} dep1
 * @param {Owner | Clock} owner
 * @param {W=} args
 * @implements {ISubscribe}
 * @implements {anod.Subscribe}
 */
function Subscribe(fn, dep1, owner, args) {
	/** @type {number} */
	this._flag = FLAG_BOUND;
	/** @type {(function(U, W, R): R) | null} */
	this._fn = fn;
	/** @type {R | undefined} What fn returned last: its next prev. */
	this._value = void 0;
	/** @type {Sender<U>} */
	this._dep1 = dep1;
	/** @type {number} */
	this._dep1slot = -1;
	/** @type {number} */
	this._time = 0;
	/** @type {Owner | null} */
	this._owner = /** @type {Owner} */(owner);
	/** @type {W | undefined} */
	this._args = args;
}

/** The prototypes, which the methods are assigned to. @const */

export {
	Defect,
	Fault,
	Clock,
	AsyncContext,
	Root,
	Scope,
	Signal,
	Compute,
	Effect,
	Subscribe
};
