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
	/** @returns {Object | null} the teardown's first error: a Defect */
	_dispose() { }
}

/**
 * A node that keeps hooks (Hooks): cleanups, deferred fns, revoke hooks
 * and recover handlers. A scope and a receiver.
 * @interface
 */
class Hooked {
	constructor() {
		/** @type {number} */
		this._flag;
		/** @type {Hooks} */
		this._hooks;
	}
}

/**
 * Waiters on a task: what settles them.
 * @interface
 */
class Resolver {
	constructor() {
		/** @type {AsyncReceiver | null} */
		this._wait1;
		/** @type {Array<!AsyncReceiver> | null} */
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
		/** @type {Array<!ICompute> | null} */
		this._responds;
		/** @type {number} */
		this._run;
		/** @type {Context | null} Set in the development build only. */
		this._ctx;
		/** @type {Function | null | undefined | ?} */
		this._step;
		/** @type {*} */
		this._arg;
		/** @type {number} */
		this._wseq;
		/** @type {IArrayWait | null} */
		this._arr;
		/** @type {Sender | null} A Signal, made on first use (statusOf). */
		this._status;
	}
}

/**
 * What makes nodes, and what a node's _owner is: the global `c` (Clock),
 * a root and an effect. Its errors go up its _owner chain, and the
 * effects made in it sit a level below its _level.
 * @interface
 */
class Owner {
	constructor() {
		/** @type {number} */
		this._flag;
		/** @type {number} TYPE_OWNER on a Scope, 0 on the global `c`. */
		this._type;
		/** @type {number} -1 on the global `c` and a root made on it. */
		this._level;
		/** @type {Owner | null} */
		this._owner;
		/** @type {IFiber | null} */
		this._fib;
	}
}

/**
 * An owner that holds what it made, and is disposed: Root and Effect,
 * the owners with TYPE_OWNER. The global `c` holds nothing: an owner
 * whose _type has TYPE_OWNER is cast to this.
 * @interface
 * @extends {Owner}
 * @extends {Disposer}
 * @extends {Hooked}
 */
class Scope {
	constructor() {
		/** @type {Array<!Receiver> | null} */
		this._owned;
	}
}

/**
 * Value-producing node: Signal and Compute.
 * @interface
 * @template T
 * @extends {anod.ReadonlySignal<T>}
 */
class Sender {
	constructor() {
		/** @type {number} */
		this._flag;
		/** @type {number} */
		this._type;
		/** @type {T} */
		this._value;
		/** @type {number} */
		this._stamp;
		/** @type {Receiver | null} */
		this._sub1;
		/** @type {Array<!Receiver | number> | null} */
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
 * @extends {Hooked}
 */
class Receiver {
	constructor() {
		/** @type {Sender | null} */
		this._dep1;
		/** @type {number} */
		this._dep1slot;
		/** @type {Array<!Sender | number> | null} */
		this._deps;
		/** @type {number} */
		this._time;
		/** @type {Function | null} */
		this._fn;
		/** @type {IFiber | null} */
		this._fib;
		/** @type {Array<!Receiver> | null} */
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
	 * @param {!Sender} sender
	 * @returns {*}
	 */
	get(sender) { }
	/**
	 * @param {!Sender} sender
	 * @returns {*}
	 */
	error(sender) { }
	/**
	 * @param {!Sender} sender
	 * @param {number} stamp
	 * @returns {void}
	 */
	_read(sender, stamp) { }
	/**
	 * @param {!Sender} sender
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
 * @extends {anod.Compute<T>}
 */
class ICompute {
	constructor() {
		/** @type {Array<?> | null} A channel's post log, while posts are
		 *  in it: null on every other compute. */
		this._log;
	}
}

/**
 * An effect or a spawn: a scope and a receiver at once.
 * @interface
 * @extends {Scope}
 * @extends {AsyncReceiver}
 * @extends {anod.Effect}
 */
class IEffect {
	constructor() {
		/** @type {*} */
		this._args;
	}
	/**
	 * @param {*=} value - none: a spawn settles with nothing
	 * @returns {void}
	 */
	_settle(value) { }
}

/**
 * A subscription: the slimmest receiver, bound to one dep at creation.
 * @interface
 * @extends {Receiver}
 * @extends {anod.Subscribe}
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
 * The state of a node's array waits (ArrayWait), kept in its fiber for
 * the next.
 * @interface
 */
class IArrayWait {
	constructor() {
		/** @type {!AsyncReceiver} */
		this._node;
		/** @type {Array<ICompute | boolean | null> | null} */
		this._tasks;
		/** @type {Array<*> | null} */
		this._results;
		/** @type {number} */
		this._blocked;
		/** @type {number} */
		this._left;
	}
}

/**
 * The hooks of an activation a write took the place of, taken off its
 * task: a plain object, which clearHusk() tears down (supersede).
 * @interface
 * @extends {Hooked}
 */
class Husk {
	constructor() {
		/** @type {Array<!Receiver> | null} Always null: a task owns no children. */
		this._owned;
		/** @type {!AsyncReceiver} */
		this._node;
		/** @type {number} The run the hooks belong to. */
		this._run;
		/** @type {Context | null | undefined} Set in the development build only. */
		this._ctx;
	}
}

/**
 * A node's cleanups, deferred fns, revoke hooks and recover handlers, in
 * its _hooks field: null, a single fn, or [fn, kind] pairs from the
 * second on, in the order they were registered. The kind is 0 for a
 * cleanup, or the flag the node carries while it has one of that kind:
 * FLAG_DEFER, FLAG_REVOKE or FLAG_RECOVER. A single fn is of the
 * kind its node's flag says, a cleanup if none.
 * @typedef {Function | Array<!Function | number> | null}
 */
var Hooks;

export {
	Disposer, Hooked, Owner, Scope,
	AsyncDisposer,
	Sender, AsyncSender,
	Receiver, AsyncReceiver,
	Context, Resolver, IFiber,
	ICompute, IEffect, ISubscribe,
	IArrayWait, Husk,
	Hooks
};
