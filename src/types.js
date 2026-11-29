/**
 * Interfaces for the closure compiler's type checks. Nothing here runs:
 * each interface lists the fields and methods its node types share, so
 * that code taking any of them type-checks. An interface lists only
 * what every type that implements it has, on itself or on its
 * prototype.
 */

/**
 * A node that is disposed: Root, Compute, Effect and Subscribe.
 * @interface
 */
class Disposer {
	constructor() {
		/** @type {number} */
		this._flag;
		/** @type {number} */
		this._type;
		/** @type {Owner | null} */
		this._owner;
	}
	/** @returns {Object | null} the teardown's first error: a Defect, or UNWIND */
	_dispose() { }
}

/**
 * Waiters on a task: what settles them.
 * @interface
 */
class Resolver {
	constructor() {
		/** @type {AsyncReceiver | null} */
		this._wait1;
		/** @type {Array<AsyncReceiver> | null} */
		this._waiters;
	}
}

/**
 * The async state of a task or a spawn, in its _fib: Fiber.
 * @interface
 * @extends {Resolver}
 */
class IFiber {
	constructor() {
		/** @type {ICompute | null} */
		this._res1;
		/** @type {Array<ICompute> | null} */
		this._responds;
		/** @type {AbortController | null} */
		this._controller;
		/** @type {number} */
		this._run;
		/** @type {Context | null} */
		this._ctx;
		/** @type {Function | null | undefined | ?} */
		this._step;
		/** @type {*} */
		this._arg;
		/** @type {number} */
		this._wseq;
		/** @type {?} */
		this._arr;
	}
}

/**
 * What an owner needs to create nodes: Root, Effect and the global `c`.
 * @interface
 */
class Factory {
	constructor() {
		/** @type {number} */
		this._flag;
		/** @type {number} */
		this._type;
		/** @type {number} */
		this._level;
		/** @type {Owner | null} */
		this._owner;
	}
}

/**
 * Ownership boundary: Root and Effect.
 * @interface
 * @extends {Disposer}
 * @extends {Factory}
 */
class Owner {
	constructor() {
		/** @type {Function | Array<Function | number> | null} */
		this._hooks;
		/** @type {Array<Receiver> | null} */
		this._owned;
		/** @type {IFiber | null} */
		this._fib;
		/** @type {Owner | null} */
		this._owner;
	}
}

/**
 * Value-producing node: Signal and Compute.
 * @interface
 * @template T
 */
class Sender {
	constructor() {
		/** @type {number} */
		this._flag;
		/** @type {number} */
		this._type;
		/** @type {T} */
		this._value;
		/** @type {*} The value its queued writes leave. On a channel, its
		 *  post log (see channel). */
		this._pending;
		/** @type {number} */
		this._stamp;
		/** @type {Receiver | null} */
		this._sub1;
		/** @type {Array<Receiver | number> | null} */
		this._subs;
		/** @type {number} */
		this._ctime;
		/** @type {IFiber | null} */
		this._fib;
	}
	/** @returns {T} */
	_peek() { }
	/** @returns {void} */
	_refresh() { }
	/** @returns {void} */
	_update() { }
}

/**
 * Async coordination for a task or a spawn: settles a run, and fails it.
 * @interface
 * @extends {Disposer}
 */
class AsyncDisposer {
	constructor() {
		/** @type {number} */
		this._time;
		/** @type {IFiber | null} */
		this._fib;
	}
	/** @returns {IFiber} */
	_fiber() { }
	/**
	 * @param {*} value
	 * @returns {void}
	 */
	_settle(value) { }
	/**
	 * @param {*} err
	 * @returns {void}
	 */
	_error(err) { }
}

/**
 * Async-capable sender: a task or a channel.
 * @interface
 * @template T
 * @extends {Sender<T>}
 * @extends {AsyncDisposer}
 */
class AsyncSender { }

/**
 * Value-consuming node: Compute, Effect and Subscribe.
 * @interface
 * @extends {Disposer}
 */
class Receiver {
	constructor() {
		/** @type {Sender | null} */
		this._dep1;
		/** @type {number} */
		this._dep1slot;
		/** @type {Array<Sender | number> | null} */
		this._deps;
		/** @type {number} */
		this._time;
		/** @type {Function | null} */
		this._fn;
		/** @type {IFiber | null} */
		this._fib;
		/** @type {Function | Array<Function | number> | null} */
		this._hooks;
		/** @type {Array<Receiver> | null} */
		this._owned;
		/** @type {Owner | null} Null on a compute, from its prototype. */
		this._owner;
	}
	/** @returns {void} */
	_update() { }
	/**
	 * @param {number=} depth - how much deeper notify() may recurse
	 * @returns {void}
	 */
	_receive(depth) { }
}

/**
 * Async-capable receiver: a task and a spawn.
 * @interface
 * @extends {Receiver}
 * @extends {AsyncDisposer}
 */
class AsyncReceiver {
	/**
	 * @param {Sender} sender
	 * @returns {*}
	 */
	get(sender) { }
	/**
	 * @param {Sender} sender
	 * @returns {*}
	 */
	error(sender) { }
	/**
	 * @param {Sender} sender
	 * @param {number} stamp
	 * @returns {void}
	 */
	_read(sender, stamp) { }
	/**
	 * @param {Sender} sender
	 * @returns {*}
	 */
	_readAsync(sender) { }
}

/**
 * The `c` of one activation of a task or a spawn: TaskContext and
 * SpawnContext. Its methods call the node's while the activation lasts.
 * @interface
 */
class Context {
	constructor() {
		/** @type {AsyncReceiver | null} Null once the activation has ended. */
		this._node;
	}
}

/**
 * A compute or a task: a sender and a receiver at once.
 * @interface
 * @template T
 * @extends {AsyncSender<T>}
 * @extends {AsyncReceiver}
 */
class ICompute { }

/**
 * An effect or a spawn: an owner and a receiver at once.
 * @interface
 * @extends {Owner}
 * @extends {AsyncReceiver}
 */
class IEffect {
	constructor() {
		/** @type {*} */
		this._args;
	}
}

/**
 * A subscription: the slimmest receiver, bound to one dep at creation.
 * @interface
 * @extends {Receiver}
 */
class ISubscribe {
	constructor() {
		/** @type {*} */
		this._args;
		/** @type {*} What fn returned last: its next prev. */
		this._value;
	}
}

/**
 * A node's cleanups, finalizers and recover handlers, in its _hooks
 * field: null, a single fn, or [fn, kind] pairs from the second on, in
 * the order they were registered. The kind is 0 for a cleanup, or the
 * flag the node carries while it has one of that kind: FLAG_FINALIZE
 * or FLAG_RECOVER. A single fn is of the kind its node's flag says, a
 * cleanup if neither.
 * @typedef {Function | Array<Function | number> | null}
 */
var Hooks;

export {
	Disposer, Owner,
	AsyncDisposer, Factory,
	Sender, AsyncSender,
	Receiver, AsyncReceiver,
	Context, Resolver, IFiber,
	ICompute, IEffect, ISubscribe,
	Hooks
};
