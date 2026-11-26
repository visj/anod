/**
 * Interfaces for the closure compiler's type checks. Nothing here runs:
 * each interface lists the fields and methods its node types share, so
 * that code taking any of them type-checks. An interface lists only
 * what every type that implements it has, on itself or on its
 * prototype.
 */

/**
 * A node that is disposed: Root, Compute, Effect and Action.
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
		/** @type {IChannel | null} */
		this._chan;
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
		/** @type {*} The value its queued writes leave. */
		this._pending;
		/** @type {number} */
		this._stamp;
		/** @type {Receiver | null} */
		this._sub1;
		/** @type {Array<Receiver | number> | null} */
		this._subs;
		/** @type {number} */
		this._ctime;
		/** @type {IChannel | null} */
		this._chan;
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
		/** @type {IChannel | null} */
		this._chan;
	}
	/** @returns {IChannel} */
	_channel() { }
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
 * Async-capable sender: a task.
 * @interface
 * @template T
 * @extends {Sender<T>}
 * @extends {AsyncDisposer}
 */
class AsyncSender { }

/**
 * Value-consuming node: Compute, Effect and Action.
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
		/** @type {IChannel | null} */
		this._chan;
		/** @type {Function | Array<Function | number> | null} */
		this._hooks;
		/** @type {Array<Receiver> | null} */
		this._owned;
	}
	/** @returns {void} */
	_update() { }
	/** @returns {void} */
	_receive() { }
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
 * Waiters on a task: what settles them.
 * @interface
 */
class Resolver {
	constructor() {
		/** @type {Array<AsyncReceiver | Function> | null} */
		this._waiters;
	}
}

/**
 * The async state of a task or spawn.
 * @interface
 * @extends {Resolver}
 */
class IChannel {
	constructor() {
		/** @type {AsyncSender | null} */
		this._res1;
		/** @type {Array<AsyncSender | null> | null} */
		this._responds;
		/** @type {AbortController | null} */
		this._controller;
		/** @type {Array<Sender | *> | null} */
		this._defers;
		/** @type {number} */
		this._stream;
		/** @type {Array | null} */
		this._log;
		/** @type {Object | null} The current activation's context. */
		this._ctx;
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
 * An action: the slimmest receiver, bound to one dep at creation.
 * @interface
 * @extends {Receiver}
 */
class IAction {
	constructor() {
		/** @type {*} */
		this._args;
	}
}

export {
	Disposer, Owner,
	AsyncDisposer, Factory,
	Sender, AsyncSender,
	Receiver, AsyncReceiver,
	IChannel, Resolver,
	ICompute, IEffect, IAction
};
