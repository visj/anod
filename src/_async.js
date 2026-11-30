/**
 * The async runtime: tasks, spawns, channels, suspend, posts and
 * shields. It installs itself into the engine (_core.js) when it loads,
 * and adds its methods to the engine's prototypes. The engine calls into
 * it only behind flags that this module alone sets.
 */
import {
	FATAL,
	FLAG_ASYNC,
	FLAG_BLOCKED,
	FLAG_CALLBACK,
	FLAG_CLEANING,
	FLAG_DISPOSED,
	FLAG_DISPOSING,
	FLAG_ERROR,
	FLAG_FAILED,
	FLAG_FINALIZE,
	FLAG_HELD,
	FLAG_LINKED,
	FLAG_LOADING,
	FLAG_PENDING,
	FLAG_REFUSE,
	FLAG_RUNNING,
	FLAG_SCHEDULED,
	FLAG_SETUP,
	FLAG_SHIELD,
	FLAG_SOFT,
	FLAG_STALE,
	FLAG_SUSPEND,
	FLAG_TRACKING,
	FLAG_VISIT,
	PANIC,
	TYPE_OWNER,
	TYPE_SENDER
} from "./_flags.js";
import { DEV, checkCurrent, devOwn, devRun } from "./_dev.js";
/**
 * The node classes are imported by name: they are the closure compiler's
 * types as well, and it can't take a type from CORE.
 */
import {
	Clock,
	Compute,
	Defect,
	Effect,
	Fault,
	Signal,
	Subscribe
} from "./_nodes.js";
import { CORE } from "./_core.js";
import {
	Context,
	Disposer,
	Owner,
	Sender,
	Receiver,
	Resolver,
	IFiber,
	ICompute,
	AsyncSender,
	AsyncReceiver
} from "./types.js";

/** The engine's functions and constants (see CORE in _core.js). */
const {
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
} = CORE;

/**
 * Thrown when the callback form of suspend() follows another suspend()
 * in the same activation.
 * @const
 */
var SUSPEND_TWICE = "Cannot call suspend() on a node that is already suspended";

/**
 * What a run, a step or a post fails with when it suspends and returns
 * a thenable too: it would have two ends.
 * @const
 */
var SUSPEND_ASYNC = "Cannot both suspend() and return a thenable";

/**
 * Thrown by suspend() in a compute or an effect: only a task and a spawn
 * wait, the callback form included.
 * @const
 */
var SUSPEND_SYNC = "Cannot suspend() in a compute or an effect: use a task or a spawn";


/**
 * The effects whose shields lock their owner paths. An owner is
 * FLAG_SHIELD while a shield is at it or below it: lock() sets the flag
 * up the path, and a shield that ends clears its path and sets again
 * what the others lock (lockAll). A shield lasts until its activation
 * ends. Only a few are ever active.
 * @const @type {Array<Effect>}
 */
var LOCKS = [];

/**
 * How many posts have started: a post's number is its _time.
 * @type {number}
 */
var POSTS = 0;

/**
 * How many waits have started: a wait's number is its waiter's _wseq.
 * @type {number}
 */
var WAITS = 0;

/**
 * The waits of the waiters that settles resume (settleNotify), as a
 * stack: a settle a waiter's step makes pushes its own above, up to
 * WSEQ_TOP, and pops them once it has resumed them.
 * @const @type {Array<number>}
 */
var WSEQS = [];

/** @type {number} */
var WSEQ_TOP = 0;

/**
 * A post's writes while it has none: its landing is queued already,
 * to start the channel loading (runPost). Never written to.
 * @const @type {Array}
 */
var NO_WRITES = [];

/**
 * What waits for the tick's writes to land, as [fn, node, a, b, c]
 * fives up to LATER_COUNT, run in order as fn(node, a, b, c): a write to a task, every
 * step of a post (its writes, its request, its settle), and a queued
 * settle of a task or spawn. These run user code, a request, an
 * updater, a waiter's callback, a recover handler, which must see the
 * whole tick, not the writes that happened to be queued before it. One
 * entry on the write queue stands for all of them (LATER, runLater).
 * @const @type {Array}
 */
var LATERS = [];

/** @type {number} How much of LATERS is queued. */
var LATER_COUNT = 0;

/** @type {number} Where runLater goes on from, once a write stopped it. */
var LATER_HEAD = 0;

/**
 * How many slots of LATERS steps filled since it was last empty, five
 * to a step. A step that queues another, which queues another, without
 * end, is stopped as a cycle past 100000 steps (runLater). Steps that a
 * batch or an effect queues don't count: a batch may hold any number.
 * @type {number}
 */
var CHAIN = 0;

/**
 * The async state of a task or spawn, held in its _fib field. Created
 * by _fiber() on first use: every run of a task or spawn makes one,
 * for its context (enterTask), and so does a sync node's controller().
 * A channel, which never runs, needs one only for its waiters: its post
 * log is in its _pending.
 * @constructor
 * @implements {IFiber}
 */
function Fiber() {
	/** @type {Compute | null} The first task the node waits on: a run
	 *  usually waits on one at a time, which then allocates nothing. */
	this._res1 = null;
	/** @type {Array<Compute> | null} The tasks it waits on besides _res1. */
	this._responds = null;
	/** @type {AsyncReceiver | null} The first node that waits on this
	 *  task: one usually does, which then allocates nothing. */
	this._wait1 = null;
	/** @type {Array<AsyncReceiver> | null} The nodes that wait on it besides _wait1. */
	this._waiters = null;
	/**
	 * @type {number} The node's own wait, while it has one: a number no
	 *  other wait gets (WAITS), 0 once it has ended. A run waits on one
	 *  thing at a time, so this is all a task needs to know of a waiter:
	 *  a settle takes it when it detaches its waiters, and resumes one
	 *  only if its wait is still the same (resumeWaiters).
	 */
	this._wseq = 0;
	/** @type {ArrayWait | null} The state of its array waits, kept for the next. */
	this._arr = null;
	/** @type {AbortController | null} */
	this._controller = null;
	/** @type {number} The node's activation, as runOf() reads it: the time its run started, or a write took its place. */
	this._run = 0;
	/** @type {Context | null} The current activation's context. */
	this._ctx = null;
	/**
	 * @type {Function | null | undefined | ?} The run's next step. While
	 *  it waits (_wseq), the step for a resolve, its onResolve. Once a
	 *  delivery is held, the step to take: undefined to settle with _arg,
	 *  null to fail with it, or a step's callback to call with it. REGRET
	 *  when there is none. A delivery made while the node's fn or a step's
	 *  callback runs stays until that returns, and _update or the step
	 *  takes it (runStep); any other is taken at once (relay). A throw, a
	 *  re-run or a disposal drops it, and the end of a wait its steps.
	 */
	this._step = REGRET;
	/** @type {*} What _step does not know yet: while the run waits, the
	 *  step for a reject, its onReject; once a delivery is held, the value
	 *  _step takes. */
	this._arg = null;
}

/**
 * The `c` of one activation of a task. Its methods are the node's, and
 * call them on the node while the activation lasts. Once it has ended,
 * when the node runs again, a write takes the place of its load, or the
 * node is disposed, `_node` is null, and the context throws ENDED: a
 * listener that kept it cannot reach the node's next activation. Its teardown still has it: a cleanup may write through it.
 * Only a task and a spawn get one. A sync compute or effect gets the
 * node itself, as nothing of its run outlives it but its cleanups.
 * @constructor
 * @implements {Context}
 * @implements {anod.TaskReader}
 * @param {Compute} node
 */
function TaskContext(node) {
	/** @type {Compute | null} Null once the activation has ended. */
	this._node = node;
}

/**
 * The `c` of one activation of a spawn, as TaskContext is a task's.
 * @constructor
 * @implements {Context}
 * @implements {anod.SpawnReader}
 * @param {Effect} node
 */
function SpawnContext(node) {
	/** @type {Effect | null} Null once the activation has ended. */
	this._node = node;
}

/**
 * One post: a run of c.post(channel, fn, arg), and the context its fn
 * gets. What it writes to its channel is shown at once, and is the
 * channel's value for good once the post settles, or is dropped if it
 * fails. A post runs to completion: nothing re-runs or disposes it. It
 * has no owner: its failure is its channel's.
 * @constructor
 * @implements {anod.Post}
 * @param {Compute | null} target - the channel
 */
function Post(target) {
	/**
	 * @type {number} FLAG_RUNNING while the fn or a step runs,
	 *  FLAG_SUSPEND while its request is open, and FLAG_ERROR once it has
	 *  failed: its settle is handed the error.
	 */
	this._flag = FLAG_RUNNING;
	/**
	 * @type {Compute | null} The channel it posts to: what it writes there
	 *  is shown until it settles, and its failure is the channel's error.
	 *  Null once it has settled, or if it has none.
	 */
	this._target = target;
	/** @type {number} Its place among the posts: they send in this order. */
	this._time = ++POSTS;
	/** @type {Array | null} What it wrote to its channel this tick, until it commits them. */
	this._pending = null;
	/** @type {*} Its request, until its turn to send it: REGRET when it
	 *  has none, as null is a value to send. */
	this._send = REGRET;
	/** @type {Function | null} The request's onResolve step, if any. */
	this._resolve = null;
	/** @type {Function | null} */
	this._reject = null;
}

/**
 * The node that stands on the write queue for what LATERS holds: a
 * signal, so that the drain sees no new kind of node.
 * @const
 */
var LATER = new Signal(void 0);
var PostProto = Post.prototype;
var TaskContextProto = TaskContext.prototype;
var SpawnContextProto = SpawnContext.prototype;

ComputeProto._readAsync = EffectProto._readAsync = _readAsync;

/**
 * c.task(fn) and c.task(dep, fn).
 * @this {Owner | Clock}
 * @param {?} depOrFn
 * @param {?=} fnOrSeed
 * @param {?=} optsOrSeed
 * @param {?=} opts
 * @returns {Compute}
 */
function task(depOrFn, fnOrSeed, optsOrSeed, opts) {
	if (DEV) {
		checkCurrent(this);
	}
	return makeCompute(this, FLAG_ASYNC, depOrFn, fnOrSeed, optsOrSeed, opts);
}

/**
 * c.channel(value): a value that posts write to, c.post(channel, fn). It holds
 * its last value, as a signal does, and changes only by writes. While
 * posts to it are in flight it loads, and shows what they wrote on top
 * of its value. A post that fails takes its writes back, and the channel
 * holds the error until it is written again. Like a signal it has no
 * owner, and is collected when nothing reads it.
 * @template T
 * @param {T} value
 * @returns {Compute<T>}
 */
function channel(value) {
	if (DEV) {
		checkCurrent(this);
	}
	let node = new Compute(keepPrev, FLAG_ASYNC, null, value);
	/** It never runs: no owner, no deps, and its fn keeps the value. */
	node._flag = FLAG_ASYNC;
	/** Its post log, while posts are in it: a write to a channel is
	 *  never queued in _pending (writeTask). */
	node._pending = null;
	return node;
}

/** Root and Effect inherit it from Clock; a compute's context has it too. */
ClockProto.channel = ComputeProto.channel = channel;

/**
 * @this {Owner | Clock}
 * @param {?} depOrFn
 * @param {?=} fnOrOpts
 * @param {?=} optsOrArgs
 * @param {?=} args
 * @returns {Effect}
 */
function spawn(depOrFn, fnOrOpts, optsOrArgs, args) {
	if (DEV) {
		checkCurrent(this);
	}
	return makeEffect(this, FLAG_ASYNC, depOrFn, fnOrOpts, optsOrArgs, args);
}
ClockProto.task = task;
ClockProto.spawn = spawn;

/**
 * @template T
 * @this {Receiver}
 * @param {Sender<T>} sender
 * @returns {T}
 */
function _readAsync(sender) {
	if (sender._flag & (FLAG_STALE | FLAG_PENDING)) {
		pull(sender);
	}
	if (this._flag & (FLAG_TRACKING | FLAG_SETUP)) {
		link(this, sender);
	}
	if (sender._flag & FLAG_ERROR) {
		return failed(sender);
	}
	return sender._value;
}

/**
 * A write to a task: its value from now on, as a server's push is. It
 * never runs the task: one that is stale loads on its next read, with
 * the write as prev.
 *
 * Each write is a step of its own, which lands once the tick's other
 * writes have (later), in the order it was made among the task's
 * writes, the posts' steps and the settles. An updater is kept, and
 * runs when its write lands, on the value the task holds then: not at
 * the call, as a signal's does. While posts hold writes in a channel's
 * log, a write to it goes into the log as it is, and is replayed with
 * them, so it is applied over the server's answer to a post, not over
 * the post's guess.
 * @template T
 * @param {Compute<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function writeTask(node, value) {
	later(commitTask, node, value);
	if (idle()) {
		flush();
	}
}

/**
 * Queues fn(node, a, b, c) to run once the tick's writes have landed
 * (LATERS). LATER carries FLAG_SCHEDULED while it is on the write
 * queue, and the drain clears it with the queue. So when a drain is
 * stopped as a cycle, the steps it left behind are not lost: a post's
 * settle among them would leave its tasks loading for good. They run
 * with the next step that is queued, before it.
 * @param {function(?, ?, ?, ?): void} fn
 * @param {AsyncReceiver | Post} node
 * @param {*} a
 * @param {*=} b
 * @param {*=} c
 * @returns {void}
 */
function later(fn, node, a, b, c) {
	let n = LATER_COUNT;
	LATERS[n] = fn;
	LATERS[n + 1] = node;
	LATERS[n + 2] = a;
	LATERS[n + 3] = b;
	LATERS[n + 4] = c;
	LATER_COUNT = n + 5;
	if (!(LATER._flag & FLAG_SCHEDULED)) {
		LATER._flag |= FLAG_SCHEDULED;
		postSettle(LATER, runLater);
	}
}

/**
 * Drain handler for LATER: runs what LATERS holds, in order. A write
 * queued behind it lands first: it moves to the end of the queue until
 * it is the last entry, and again whenever one of the steps it runs
 * queues a write, so the next step sees that too. Each step runs at a
 * time of its own: what it pulled is older than what the next one
 * changes. One that throws does not keep the rest from running. Steps
 * that queue steps without end are stopped as a cycle (CHAIN), and
 * what is queued then is dropped.
 * @param {Signal} node - LATER
 * @returns {void}
 */
function runLater(node) {
	if (lastSender() !== node) {
		postSettle(node, runLater);
		return;
	}
	let laters = LATERS;
	let i = LATER_HEAD;
	while (i < LATER_COUNT) {
		/** What ran lets go of what it held. */
		let fn = laters[i];
		let a = laters[i + 1];
		let b = laters[i + 2];
		let c = laters[i + 3];
		let d = laters[i + 4];
		laters[i] = laters[i + 1] = laters[i + 2] = laters[i + 3] = laters[i + 4] = null;
		LATER_HEAD = i += 5;
		/** What the step queues is queued by a step: runLater never
		 *  nests, as a flush in a step leaves the work to this one. */
		let before = LATER_COUNT;
		try {
			fn(a, b, c, d);
		} catch (err) {
			collect(err);
		}
		CHAIN += LATER_COUNT - before;
		tick();
		if (CHAIN > 5e5) {
			for (; i < LATER_COUNT; i++) {
				laters[i] = null;
			}
			CHAIN = 0;
			collect(new Error(CYCLE));
		} else if (lastSender() !== node) {
			break;
		}
	}
	if (i < LATER_COUNT) {
		postSettle(node, runLater);
	} else {
		LATER_HEAD = LATER_COUNT = 0;
		CHAIN = 0;
		node._flag &= ~FLAG_SCHEDULED;
	}
}

/**
 * Lands one write to a task, once the tick's other writes have. It
 * replaces an error. A load in flight started before the write, so the
 * write takes its place (supersede), and the task's waiters resume with
 * the value (settleTask). On a channel that holds the writes of posts,
 * the write joins their order, settled already: it shows at once, and is
 * the channel's value for good once the posts before it have settled.
 * @template T
 * @param {Compute<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function commitTask(node, value) {
	let flag = node._flag;
	if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
		return;
	}
	let log = node._pending;
	if (node._fn === keepPrev && log !== null) {
		/** A write ends an error the channel holds. */
		let failed = (flag & FLAG_ERROR) !== 0;
		if (failed) {
			node._value = node._value._val;
			node._flag = flag & ~FLAG_ERROR;
		}
		log.push(null, value);
		refold(node, log, failed);
		return;
	}
	/** An updater, on the value the task holds: one that throws writes
	 *  nothing. It may have disposed the task. */
	if (typeof value === "function") {
		let current = node._value;
		value = value(current instanceof Fault ? current._val : current);
		flag = node._flag;
		if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
			return;
		}
	}
	let loading = (flag & FLAG_LOADING) !== 0;
	if (loading) {
		supersede(node);
		flag = node._flag;
	}
	node._flag = flag & ~FLAG_ERROR;
	let changed = loading || (flag & FLAG_ERROR) !== 0 || node._value !== value;
	if (changed) {
		node._value = value;
		node._ctime = now();
	}
	settleTask(node, changed);
}

/**
 * Tells the readers and the waiters of a task that it holds a value
 * now, after a write or once its log has ended. A task that is stale or
 * pending settles nothing, as nowhere else: it runs again, and its
 * waiters wait for that run. A pending one is run too, without the
 * check: a check that finds no change would leave its waiters waiting.
 * @param {Compute} task
 * @param {boolean} changed - whether its readers are told
 * @returns {void}
 */
function settleTask(task, changed) {
	let flag = task._flag;
	if (flag & (FLAG_STALE | FLAG_PENDING)) {
		task._flag = flag | FLAG_STALE;
		if (changed) {
			notify(task, FLAG_STALE);
		}
		task._receive(NOTIFY_DEPTH);
	} else if (hasWaiters(task)) {
		settleNotify(task, !changed);
	} else if (changed) {
		notify(task, FLAG_STALE);
	}
}

/**
 * Ends the activation of a task that is in flight, for a write that
 * takes its place: the controller is aborted, its waits are dropped,
 * its finalizers and cleanups run, and a new activation number makes
 * what it delivers later stale. The task's own waiters stay.
 * @param {Compute} node
 * @returns {void}
 */
function supersede(node) {
	let fiber = node._fib;
	if (fiber !== null) {
		resetFiber(node);
	}
	/** It waits no more before its cleanups run, as for a re-run (_update):
	 *  a callback one of them answers never resumes it. */
	node._flag &= ~(FLAG_SUSPEND | FLAG_CALLBACK);
	if (node._hooks !== null) {
		let error = clearHooks(node);
		if (error !== null) {
			collect(error);
		}
	}
	endContext(node);
	node._flag &= ~(FLAG_LOADING | FLAG_SOFT | FLAG_REFUSE);
	/** The cleanups ran at this time, and the activation it replaces may
	 *  have started at it. */
	let time = (node._time = tick());
	if (node._fib !== null) {
		node._fib._run = time;
	}
}

/**
 * Settles an async compute. Clears loading, resolves waiters, notifies
 * subscribers, and re-runs if a change arrived while a soft shield held
 * the run. It only settles a loading run, and a settle that ends
 * loading is a change whatever the value, so c.equal() has no say.
 * Handles both value and error: when FLAG_REFUSE is set, by c.refuse()
 * or by _error(), the value is treated as an error. FLAG_ERROR before
 * the call is the last run's error, which the settle replaces.
 * @template T
 * @this {Compute}
 * @param {T} value
 */
ComputeProto._settle = function (value) {
	let flag = this._flag;
	/** The activation that settles. A waiter that resumes below may run
	 *  the task again: that run is not the one a held re-run is for. */
	let time = runOf(this);
	/** The value a failure here keeps for the next run. While loading,
	 *  the error of the last run is kept (startedLoading), in a Fault
	 *  that holds the value before it. */
	let last = this._value;
	if (flag & FLAG_ERROR) {
		last = last._val;
		flag &= ~FLAG_ERROR;
	}
	if (flag & FLAG_REFUSE) {
		flag = (flag | FLAG_ERROR) & ~FLAG_REFUSE;
	}
	/** The activation ends: a stable task's first one ends its setup,
	 *  unless it failed, and a soft shield ends with it. */
	this._flag = flag & ~(FLAG_LOADING | FLAG_SOFT | (flag & FLAG_ERROR ? 0 : FLAG_SETUP));

	if (flag & FLAG_FINALIZE) {
		value = endFinalize(this, value);
		flag |= this._flag & FLAG_ERROR;
	}

	/** Only a loading run settles here, and ending loading is a change
	 *  whatever the value: its readers were told it started
	 *  (startedLoading), and a reader of c.loading() must see it end. */
	this._value = flag & FLAG_ERROR ? new Fault(/** @type {Defect} */(value), last) : value;

	/** Outside a drain, the flush() below starts the pass at TIME + 1.
	 *  Inside one (a queued settle), that flush() returns at once, and
	 *  the readers re-run in the current pass, at TIME. */
	this._ctime = flushing() ? now() : now() + 1;

	/** A callback step that ends the run settles it here too: its
	 *  steps read after the fn has, and may link a dep twice. */
	if (this._flag & FLAG_LINKED) {
		settleDeps(this);
	}
	/** A change that a soft shield held back: the run still lands,
	 *  failed or not, and its readers see it as they would any settle.
	 *  The re-run follows, below. */
	let stale = flag & FLAG_SOFT ? isStale(this) : false;
	if (stale) {
		this._flag &= ~(FLAG_STALE | FLAG_PENDING);
	}

	if (hasWaiters(this)) {
		settleNotify(this, false);
	} else {
		notify(this, FLAG_STALE);
	}
	try {
		flush();
	} catch (err) {
		if (!stale) {
			throw err;
		}
		/** The re-run below still happens: its flush throws this. */
		collect(err);
	}

	/** The held re-run. It is queued and flushed, as a fn must never
	 *  run while idle, and its readers are told, as by _receive: they
	 *  see it start loading again. Unless the flush disposed it, or a
	 *  reader ran it again already. */
	if (stale) {
		if (runOf(this) === time && !(this._flag & FLAG_DISPOSED)) {
			this._flag |= FLAG_STALE;
			queueCompute(this);
			notify(this, FLAG_PENDING);
		}
		flush();
	}
};

/**
 * Settles an async effect. Clears loading, checks deferred deps,
 * re-runs if stale, and ends the activation's shield, which replays
 * what it deferred. When FLAG_ERROR is set before calling, treats
 * the value as an error: attempts recovery, disposes if
 * unrecoverable.
 * @this {Effect}
 * @param {*=} err
 */
EffectProto._settle = function (err) {
	let flag = this._flag;
	/** The activation ends: a stable spawn's first one ends its setup,
	 *  unless it failed, and a soft shield ends with it. */
	this._flag &= ~(FLAG_LOADING | FLAG_SUSPEND | FLAG_SOFT | (flag & FLAG_ERROR ? 0 : FLAG_SETUP));

	/** A finalizer that throws fails a run that settled without an
	 *  error; a failed run keeps its own. One of its own tree's
	 *  c.fatal() is seen by endRun. */
	if (flag & FLAG_FINALIZE) {
		err = endFinalize(this, err);
		flag |= this._flag & FLAG_ERROR;
	}
	/** The activation ends, failed or not: the duplicate deps that
	 *  reads across steps left are dropped, as a task's settle does. */
	if (this._flag & FLAG_LINKED) {
		settleDeps(this);
	}
	if (flag & FLAG_ERROR) {
		this._flag &= ~FLAG_ERROR;
		/** What no handler takes is thrown by the flush or transaction
		 *  the settle runs in, as a disposal's error is (raise), to
		 *  whoever started it: a settle at idle is a transaction of its
		 *  own, so it goes to whoever called resolve(), or to the
		 *  thenable's then(). */
		err = endRun(this, /** @type {Defect} */(err));
		if (err !== null) {
			collect(err);
		}
		/** Its own handler took it: a change that a soft shield held
		 *  back runs it again. A soft shield holds no disposal, so the
		 *  re-run is all that waited. */
		if (flag & FLAG_SOFT && this._flag & (FLAG_STALE | FLAG_PENDING)) {
			this._receive();
			flush();
		}
		return;
	}
	/** A change that arrived while a shield locked it is replayed when
	 *  the lock ends, and one that a soft shield held back when the run
	 *  settles. */
	if (flag & FLAG_SHIELD) {
		unshield(this);
	} else if (flag & FLAG_SOFT && this._flag & (FLAG_STALE | FLAG_PENDING)) {
		this._receive();
		flush();
	}
};

/**
 * Shields the current activation. A soft shield, the default: while
 * the run loads, its own re-run waits, and follows once it settles or
 * fails. Its disposal does not wait, nor does an owner that runs again,
 * which disposes it. With `true`, a shield: the run goes to completion.
 * Its re-run or disposal, and those of every owner above it, wait until
 * it ends; only dispose(true) ends it early. A task, which only produces
 * data, takes a soft shield either way, and a sync run has nothing to
 * hold back.
 * @this {AsyncReceiver | Context}
 * @param {boolean=} hard
 * @returns {void}
 */
function shield(hard) {
	if (DEV) {
		checkCurrent(this);
	}
	let node = nodeOf(this);
	let flag = node._flag;
	/** Outside an activation, from a context kept after its sync run
	 *  ended or after its disposal, there is nothing to shield. A tree
	 *  a c.fatal() ended is not locked again: its shields were ended,
	 *  and it is torn down at once. */
	if (!(flag & (FLAG_RUNNING | FLAG_LOADING)) || isKilled(node)) {
		return;
	}
	if (!hard || !(node._type & TYPE_OWNER)) {
		if (flag & FLAG_ASYNC) {
			node._flag = flag | FLAG_SOFT;
		}
		return;
	}
	/** The shield it has gives way to it. */
	freeLock(node);
	lock(/** @type {Effect} */(node));
}

EffectProto.shield = TaskContextProto.shield = SpawnContextProto.shield = shield;

/**
 * Returns this node's Fiber, allocating it into _fib on first use
 * (see Fiber). A sync node that never uses one keeps _fib null.
 * @this {AsyncReceiver}
 * @returns {IFiber}
 */
function _fiber() {
	let fiber = this._fib;
	if (fiber === null) {
		fiber = this._fib = new Fiber();
		/** A task's or a spawn's first run makes it (enterTask), before
		 *  a guard can move _time on: _time is the activation. A sync
		 *  node's has no step to keep. */
		fiber._run = this._time;
	}
	return fiber;
}

ComputeProto._fiber = EffectProto._fiber = _fiber;

/**
 * Returns the AbortController of this async activation, which is
 * aborted on re-run or dispose. Every call in one activation gets
 * the same controller, since they would all be aborted together.
 * A controller the user aborted is replaced with a fresh one.
 * @this {AsyncReceiver}
 * @returns {!AbortController}
 */
function controller() {
	if (DEV) {
		checkCurrent(this);
	}
	let node = liveOf(this);
	/** An ended run's is aborted. */
	if (node === null) {
		return aborted();
	}
	/** In its own cleanup, after teardown aborted it, or disposed. The
	 *  fiber of a disposed node is not reallocated. */
	if (node._flag & (FLAG_DISPOSED | FLAG_CLEANING)) {
		let ctrl = node._fib !== null ? node._fib._controller : null;
		/** One an abort listener asked for meanwhile is the next run's. */
		return ctrl === null || !ctrl.signal.aborted ? aborted() : ctrl;
	}
	let fiber = node._fiber();
	let ctrl = fiber._controller;
	if (ctrl === null || ctrl.signal.aborted) {
		ctrl = fiber._controller = new AbortController();
	}
	return ctrl;
}

ComputeProto.controller = EffectProto.controller = TaskContextProto.controller = SpawnContextProto.controller = controller;

/**
 * A new AbortController, aborted: what a run that has ended gets.
 * @returns {!AbortController}
 */
function aborted() {
	let ctrl = new AbortController();
	ctrl.abort();
	return ctrl;
}

/**
 * The activation's own time, its teardown's included, whether a re-run
 * or a disposal ends it: -1 once it has ended.
 * @this {TaskContext | SpawnContext}
 * @returns {number}
 */
TaskContextProto.version = SpawnContextProto.version = function () {
	return this._node === null ? -1 : this._node._fib._run;
};

/* Activation contexts: the `c` of a task's or a spawn's run. */

/**
 * Starts a task's activation: the context of the one before ends, if
 * its teardown has not ended it already, and the run gets a new one.
 * @param {Compute} node
 * @returns {TaskContext}
 */
function enterTask(node) {
	let fiber = node._fiber();
	if (fiber._ctx !== null) {
		fiber._ctx._node = null;
	}
	return (fiber._ctx = new TaskContext(node));
}

/**
 * Starts a spawn's activation, as enterTask() does a task's.
 * @param {Effect} node
 * @returns {SpawnContext}
 */
function enterSpawn(node) {
	let fiber = node._fiber();
	if (fiber._ctx !== null) {
		fiber._ctx._node = null;
	}
	return (fiber._ctx = new SpawnContext(node));
}

/**
 * The node of a task's or a spawn's context, as nodeOf(): the methods
 * only a context has read it here, where it has two shapes, not every
 * kind of node that liveOf() sees.
 * @param {Context} ctx
 * @returns {?}
 */
function ctxNode(ctx) {
	let node = ctx._node;
	if (node === null) {
		throw new Error(ENDED);
	}
	return node;
}

/*
 * The methods of a context call the node's own, on the node. Written
 * out one by one, not copied in a loop, so that a compiler that renames
 * properties sees each of them. Most throw ENDED once the activation
 * has ended. A few give what the caller wants of an ended run instead:
 * current() false, suspend() a wait that never resumes, controller()
 * an aborted controller, cleanup() and finalize() run their fn at once,
 * to close what the stale code opened, version() -1, and peek() reads
 * as it does anywhere.
 */

/**
 * Whether the run this context belongs to is still the node's current
 * one: false once the node has run again, a write took the place of its
 * load, or it was disposed. A listener checks it to stop early.
 * @this {Context}
 * @returns {boolean}
 */
TaskContextProto.current = SpawnContextProto.current = function () {
	return this._node !== null;
};

/**
 * @template T
 * @this {Context}
 * @param {Sender<T>} sender
 * @returns {T}
 */
TaskContextProto.get = SpawnContextProto.get = function (sender) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).get(sender);
};

/** Reads as peek() does anywhere, an ended context's too. */
TaskContextProto.peek = SpawnContextProto.peek = peek;

/* The methods a sync run calls too stay on the node, and its context
 * forwards them: on a node they read `this`, with no context to check. */

/**
 * @this {Context}
 * @param {number} flag
 * @returns {boolean}
 */
TaskContextProto.is = SpawnContextProto.is = function (flag) {
	return ctxNode(this).is(flag);
};

/**
 * @this {Context}
 * @returns {void}
 */
TaskContextProto.refresh = SpawnContextProto.refresh = function (node) {
	if (DEV) {
		checkCurrent(this);
	}
	ctxNode(this).refresh(node);
};

/**
 * @this {Context}
 * @param {(Sender | Array<Sender>)=} tasks
 * @returns {boolean}
 */
TaskContextProto.loading = SpawnContextProto.loading = function (tasks) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).loading(tasks);
};

/**
 * @this {Context}
 * @param {function(): void} fn
 * @returns {void}
 */
TaskContextProto.cleanup = SpawnContextProto.cleanup = function (fn) {
	if (DEV) {
		checkCurrent(this);
	}
	addHook(this._node, fn, 0);
};

/**
 * @this {Context}
 * @param {function(): void} fn
 * @returns {void}
 */
TaskContextProto.finalize = SpawnContextProto.finalize = function (fn) {
	if (DEV) {
		checkCurrent(this);
	}
	addHook(this._node, fn, FLAG_FINALIZE);
};

/**
 * @this {TaskContext}
 * @param {boolean=} eq
 * @returns {void}
 */
TaskContextProto.equal = function (eq) {
	if (DEV) {
		checkCurrent(this);
	}
	ctxNode(this).equal(eq);
};

/**
 * @this {TaskContext}
 * @param {*} val
 * @returns {Defect}
 */
TaskContextProto.refuse = function (val) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).refuse(val);
};

/**
 * @this {SpawnContext}
 * @param {function(Defect): void} fn
 * @returns {void}
 */
SpawnContextProto.recover = function (fn) {
	if (DEV) {
		checkCurrent(this);
	}
	ctxNode(this).recover(fn);
};

/**
 * @template T
 * @this {Context}
 * @param {Sender<T>} sender
 * @param {(function(T): T) | T} value
 * @returns {void}
 */
TaskContextProto.set = SpawnContextProto.set = function (sender, value) {
	if (DEV) {
		checkCurrent(this);
	}
	ctxNode(this).set(sender, value);
};

/**
 * @template T
 * @this {Context}
 * @param {Sender<T>} sender
 * @param {(function(T): void)=} fn
 * @returns {void}
 */
TaskContextProto.touch = SpawnContextProto.touch = function (sender, fn) {
	if (DEV) {
		checkCurrent(this);
	}
	ctxNode(this).touch(sender, fn);
};

/**
 * @this {SpawnContext}
 * @param {*} depOrFn
 * @param {*=} fnOrSeed
 * @param {*=} optsOrSeed
 * @param {number=} opts
 * @returns {Compute}
 */
SpawnContextProto.compute = function (depOrFn, fnOrSeed, optsOrSeed, opts) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).compute(depOrFn, fnOrSeed, optsOrSeed, opts);
};

/**
 * @this {SpawnContext}
 * @param {*} depOrFn
 * @param {*=} fnOrSeed
 * @param {*=} optsOrSeed
 * @param {number=} opts
 * @returns {Compute}
 */
SpawnContextProto.task = function (depOrFn, fnOrSeed, optsOrSeed, opts) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).task(depOrFn, fnOrSeed, optsOrSeed, opts);
};

/**
 * @this {SpawnContext}
 * @param {*} depOrFn
 * @param {*=} fnOrOpts
 * @param {*=} optsOrArgs
 * @param {*=} args
 * @returns {Effect}
 */
SpawnContextProto.effect = function (depOrFn, fnOrOpts, optsOrArgs, args) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).effect(depOrFn, fnOrOpts, optsOrArgs, args);
};

/**
 * @this {SpawnContext}
 * @param {*} depOrFn
 * @param {*=} fnOrOpts
 * @param {*=} optsOrArgs
 * @param {*=} args
 * @returns {Effect}
 */
SpawnContextProto.spawn = function (depOrFn, fnOrOpts, optsOrArgs, args) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).spawn(depOrFn, fnOrOpts, optsOrArgs, args);
};

/**
 * @template U, W, R
 * @this {SpawnContext}
 * @param {Sender<U>} dep
 * @param {function(U, W, R): R} fn
 * @param {W=} args
 * @returns {Subscribe}
 */
SpawnContextProto.subscribe = function (dep, fn, args) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).subscribe(dep, fn, args);
};

/**
 * c.signal(), c.root() and c.channel() through a task's or a spawn's
 * context: as every factory, they throw ENDED once its activation has
 * ended.
 * @this {TaskContext | SpawnContext}
 * @param {*} value
 * @returns {Signal}
 */
TaskContextProto.signal = SpawnContextProto.signal = function (value) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).signal(value);
};

/**
 * @this {TaskContext | SpawnContext}
 * @param {function(?): void} fn
 * @returns {?}
 */
TaskContextProto.root = SpawnContextProto.root = function (fn) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).root(fn);
};

/**
 * @this {TaskContext | SpawnContext}
 * @param {*} value
 * @returns {Compute}
 */
TaskContextProto.channel = SpawnContextProto.channel = function (value) {
	if (DEV) {
		checkCurrent(this);
	}
	return ctxNode(this).channel(value);
};

/** A post's context makes them as the global `c` does. */
PostProto.signal = ClockProto.signal;
PostProto.root = ClockProto.root;
PostProto.channel = channel;

/* Posts: writes to a channel that take time. */

/**
 * Starts a post to a channel: runs fn(c, arg) as a write that takes
 * time. A write is committed when the run that made it ends: for any
 * other run that is the tick, and for a post it is when the post
 * settles. The channel loads from the start of the post until it has
 * settled, and what the post writes to it is shown until then, on top of
 * its value. Settled, those writes are its value for good. If the post
 * fails, they are dropped, and the channel holds the error, as a failed
 * task does, until it is written again. What the post writes elsewhere
 * is a plain write. A throw in fn is thrown to the caller, as a throw in
 * an updater of c.set() is: its writes to the channel are dropped, and
 * the channel keeps no error. Its plain writes land, as in c.batch().
 *
 * A post ends with what its fn does:
 * - nothing: it settles in the tick it started in;
 * - c.suspend(request, onResolve, onReject): its steps run, and it ends
 *   with the last one (PostProto.suspend);
 * - a thenable it returns: it ends when that settles.
 * @this {Owner | Clock | Post}
 * @template A
 * @param {Compute} target - the channel
 * @param {function(Post, A): *} fn
 * @param {A=} arg
 * @returns {void}
 */
function post(target, fn, arg) {
	if (DEV) {
		checkCurrent(this);
	}
	let node = nodeOf(this);
	/** A disposed node's context has ended, as for c.set() (ended). */
	if (idle() && node._flag & FLAG_DISPOSED) {
		throw new Error(ENDED);
	}
	/** Anything but a live channel is no target: its writes are plain. */
	let live = target._fn === keepPrev && !(target._flag & (FLAG_DISPOSED | FLAG_DISPOSING));
	let posted = new Post(live ? target : null);
	if (DEV) {
		/** A post is in the tree of the context that made it. */
		devOwn(node, posted);
	}
	transact(runPost, posted, fn, arg);
}

/**
 * Runs a post's fn, inside the transaction that starts it: what it
 * writes lands when that tick commits, and its request is sent once
 * every write of the tick has landed.
 * @template A
 * @param {Post} node
 * @param {function(Post, A): *} fn
 * @param {A} arg
 * @returns {void}
 */
function runPost(node, fn, arg) {
	let target = node._target;
	/** Its place, taken before a post its fn makes takes one. The
	 *  channel loads when the tick's writes land, with the post's: a
	 *  channel loading already waits for its first write alone. */
	if (target !== null) {
		enterPost(node, target);
		if (!(target._flag & FLAG_LOADING)) {
			node._pending = NO_WRITES;
			later(landPost, node, null);
		}
	}
	let result;
	try {
		if (DEV) {
			result = devRun(node, fn, node, arg);
		} else {
			result = fn(node, arg);
		}
	} catch (err) {
		/** The caller's, as an updater's throw in c.set() is: what the
		 *  fn wrote never lands, its request is never sent, and the
		 *  channel never sees the post. */
		node._flag = FLAG_ERROR;
		node._send = REGRET;
		node._target = null;
		if (target !== null) {
			leavePost(node, target);
		}
		throw err;
	}
	/** What the fn pulled ran at this time (see commitCompute). */
	tick();
	let flag = (node._flag &= ~FLAG_RUNNING);
	let error = null;
	if (!(flag & FLAG_ERROR)) {
		if (isThenable(result)) {
			/** A request and a thenable give the post two ends. */
			if (flag & FLAG_SUSPEND) {
				node._flag = flag & ~FLAG_SUSPEND | FLAG_ERROR;
				error = twoEnds(/** @type {!IThenable<*>} */(result));
			} else {
				listen(/** @type {!IThenable<*>} */(result), finishPost, node);
				return;
			}
		} else if (flag & FLAG_SUSPEND) {
			/** Its request ends it. */
			return;
		}
	}
	later(settlePost, node, error);
}

/**
 * c.set() in a post. In its fn or a step, a write to its channel is
 * kept in the channel's log until the post settles (guess); any other
 * write is a plain one, queued for the tick, as any write is. A step's
 * writes land together when it returns. Outside them, as from a
 * listener while the post waits, or once it is over, its context writes
 * as from outside.
 * @this {Post}
 * @template T
 * @param {Sender<T>} sender
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
PostProto.set = function (sender, value) {
	if (DEV) {
		checkCurrent(this);
	}
	if (this._flag & FLAG_RUNNING && sender === this._target) {
		let writes = this._pending;
		if (writes === null) {
			this._pending = [value];
			later(landPost, this, null);
		} else if (writes === NO_WRITES) {
			this._pending = [value];
		} else {
			writes.push(value);
		}
	} else {
		clockSet(sender, value);
	}
};

/**
 * c.touch() in a post: queued for the tick, as a plain write is.
 * @this {Post}
 * @param {Sender} sender
 * @returns {void}
 */
PostProto.touch = function (sender) {
	if (DEV) {
		checkCurrent(this);
	}
	clockTouch(sender, void 0);
};

/**
 * The request of a post: request(resolve, reject), called when it is
 * the post's turn (canSend), so the posts to a channel send one at a
 * time, in the order they started. A thenable it returns is
 * adopted. Anything else is a request already sent, a thenable, or its
 * own answer, which is taken in the post's turn all the same. With
 * onResolve, the answer runs the post's next step (stepPost);
 * otherwise, it ends the post.
 * @this {Post}
 * @param {*} request
 * @param {(function(*): *)=} onResolve
 * @param {(function(*): *) | null=} onReject
 * @returns {void}
 */
PostProto.suspend = function (request, onResolve, onReject) {
	if (DEV) {
		checkCurrent(this);
	}
	let flag = this._flag;
	if (flag & FLAG_SUSPEND) {
		throw new Error(SUSPEND_TWICE);
	}
	if (!(flag & FLAG_RUNNING)) {
		throw new Error(INACTIVE);
	}
	this._flag = flag | FLAG_SUSPEND;
	this._send = request;
	this._resolve = onResolve === void 0 ? null : onResolve;
	this._reject = onReject === void 0 ? null : onReject;
	/** Behind what the step wrote. */
	later(sendPost, this, null);
};

/**
 * A post's number: posts send in this order.
 * @this {Post}
 * @returns {number}
 */
PostProto.version = function () {
	return this._time;
};

PostProto.peek = peek;

/**
 * c.batch(fn) in a post: fn(c) runs, and its writes land together, as
 * the step's do. Outside the post's run, it is a transaction of its own.
 * @template R
 * @this {Post}
 * @param {function(Post): R} fn
 * @returns {R}
 */
PostProto.batch = function (fn) {
	if (DEV) {
		checkCurrent(this);
	}
	return transact(fn, this);
};

/** A post is no node: it owns nothing, and has no owner. */
PostProto._type = 0;

ClockProto.post = PostProto.post = SpawnContextProto.post = post;

/**
 * Lands what a post wrote to its channel in one tick: each write enters
 * the channel's log, and the channel shows it. The first lands as the
 * tick that started the post commits, and starts the channel loading,
 * which its readers are told whatever the value. A post that failed
 * since writes nothing.
 * @param {Post} node
 * @returns {void}
 */
function landPost(node) {
	let writes = node._pending;
	node._pending = null;
	let target = node._target;
	/** A disposed channel drops its log. */
	if (writes === null || node._flag & FLAG_ERROR || target === null || target._pending === null) {
		return;
	}
	if (!(target._flag & FLAG_LOADING)) {
		target._flag |= FLAG_LOADING;
		target._ctime = now();
		notify(target, FLAG_STALE);
	}
	for (let i = 0; i < writes.length; i++) {
		guess(node, target, writes[i]);
	}
}

/**
 * Enters a post into its channel's log, in the order the posts started,
 * with no write yet, before its fn runs. The channel loads from the
 * tick's commit (landPost) until every post in the log has settled. An
 * error the channel holds stays: a post that starts is no write.
 * @param {Post} node
 * @param {Compute} target
 * @returns {void}
 */
function enterPost(node, target) {
	let log = target._pending;
	if (log === null) {
		let value = target._value;
		log = target._pending = [target._flag & FLAG_ERROR ? value._val : value];
	}
	log.push(node, keep);
}

/**
 * Takes a post whose fn threw back out of its channel's log: the
 * channel never saw it. A log it leaves empty ends.
 * @param {Post} node
 * @param {Compute} target
 * @returns {void}
 */
function leavePost(node, target) {
	let log = target._pending;
	for (let i = 1; i < log.length; i += 2) {
		if (log[i] === node) {
			log.splice(i, 2);
			break;
		}
	}
	if (log.length === 1) {
		target._pending = null;
	}
}

/**
 * Enters one write of a post into its channel's log, and shows it. A
 * post's writes stay together, in its place: a later one, such as the
 * server's answer, lands under the writes that other posts made since.
 * A write ends an error the channel holds.
 * @param {Post} node
 * @param {Compute} task
 * @param {*} write
 * @returns {void}
 */
function guess(node, task, write) {
	let log = task._pending;
	let failed = (task._flag & FLAG_ERROR) !== 0;
	if (failed) {
		task._value = task._value._val;
		task._flag &= ~FLAG_ERROR;
	}
	let i = log.length;
	while (log[i - 2] !== node) {
		i -= 2;
	}
	log.splice(i, 0, node, write);
	refold(task, log, failed);
}

/**
 * The value a log holds up to index `end`: its writes over its first
 * slot, in order. An updater that throws writes nothing from then on
 * (keep), and its error is thrown by the flush, once.
 * @param {Array} log
 * @param {number} end
 * @returns {*}
 */
function fold(log, end) {
	let value = log[0];
	for (let i = 1; i < end; i += 2) {
		let write = log[i + 1];
		if (typeof write !== "function") {
			value = write;
		} else {
			try {
				value = write(value);
			} catch (err) {
				log[i + 1] = keep;
				collect(err);
			}
		}
	}
	return value;
}

/**
 * The updater that changes nothing: it takes the place of one that
 * threw.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function keep(value) {
	return value;
}

/**
 * Shows what a channel's log holds now, and notifies if that changed. A
 * channel that holds an error keeps it, over the new value.
 * @param {Compute} task
 * @param {Array} log
 * @param {boolean} changed - notify whatever the value: an error ended
 * @returns {void}
 */
function refold(task, log, changed) {
	let value = fold(log, log.length);
	/** What the updaters pulled ran at this time (see commitCompute). */
	tick();
	if (task._flag & FLAG_ERROR) {
		task._value._val = value;
	} else if (changed || value !== task._value) {
		task._value = value;
		task._ctime = now();
		notify(task, FLAG_STALE);
	}
}

/**
 * Whether a post may send its request: it is the first post in its
 * channel's log that has not settled. The log keeps the posts in the
 * order they started, so the oldest one that waits can always send. Its
 * front is always that post: the settled writes before it have folded
 * into the first slot (settleLog), and a plain write only joins a log
 * behind a post.
 * @param {Post} node
 * @returns {boolean}
 */
function canSend(node) {
	let target = node._target;
	let log = target !== null ? target._pending : null;
	return log === null || log[1] === node;
}

/**
 * Sends a post's request if it is the post's turn: calls it with its
 * resolve and reject, and adopts a promise it returns. A request that
 * throws has failed. Otherwise the request waits in _send, until a post
 * before it settles (wakeLog). A post that failed sends nothing. What
 * the post wrote in the tick lands first: a request made before the
 * write waits behind it.
 * @param {Post} node
 * @returns {void}
 */
function sendPost(node) {
	if (node._pending !== null) {
		later(sendPost, node, null);
		return;
	}
	let request = node._send;
	if (request === REGRET || node._flag & FLAG_ERROR || !canSend(node)) {
		return;
	}
	node._send = REGRET;
	/** Answered once (listen): a request that calls back again, after
	 *  the step it ran made the next request, is not that one's answer.
	 *  A value answers itself. */
	if (typeof request === "function" || isThenable(request)) {
		listen(/** @type {?} */(request), answerPost, node);
	} else {
		deliverPost(node, request, false);
	}
}

/**
 * What a post's thenable or request answered (listen): a thenable a
 * run or a step returned ends the post, a request's answer goes to its
 * step.
 * @param {*} value
 * @param {boolean} failed
 * @param {Post} node
 * @returns {void}
 */
function finishPost(value, failed, node) {
	endPost(node, value, failed);
}

/**
 * @param {*} value
 * @param {boolean} failed
 * @param {Post} node
 * @returns {void}
 */
function answerPost(value, failed, node) {
	deliverPost(node, value, failed);
}

/**
 * What a post's request answered. With callbacks, it runs the post's
 * next step; otherwise it ends the post.
 * @param {Post} node
 * @param {*} value
 * @param {boolean} failed
 * @returns {void}
 */
function deliverPost(node, value, failed) {
	node._flag &= ~FLAG_SUSPEND;
	let onResolve = node._resolve;
	let fn = failed ? node._reject : onResolve;
	node._resolve = node._reject = null;
	if (onResolve === null) {
		endPost(node, value, failed);
	} else {
		transact(stepPost, node, fn, value, failed);
	}
}

/**
 * Runs a post's step: the callback its request's answer goes to. What it
 * writes lands when it returns, inside the transaction that runs it. A
 * request it makes is the post's next step; otherwise its return ends
 * the post, a thenable it returns once that settles, and its throw fails
 * it. A failure with no onReject fails it.
 * @param {Post} node
 * @param {Function | null} fn
 * @param {*} value
 * @param {boolean} failed
 * @returns {void}
 */
function stepPost(node, fn, value, failed) {
	if (fn === null) {
		endPost(node, value, true);
		return;
	}
	node._flag |= FLAG_RUNNING;
	let result;
	try {
		if (DEV) {
			result = devRun(node, fn, failed ? defect(value) : value);
		} else {
			result = fn(failed ? defect(value) : value);
		}
	} catch (err) {
		endPost(node, err, true);
		return;
	}
	let flag = (node._flag &= ~FLAG_RUNNING);
	if (isThenable(result)) {
		/** A request and a thenable give the step two ends. */
		if (flag & FLAG_SUSPEND) {
			node._flag = flag & ~FLAG_SUSPEND;
			endPost(node, twoEnds(result), true);
		} else {
			listen(result, finishPost, node);
		}
	} else if (!(flag & FLAG_SUSPEND)) {
		endPost(node, void 0, false);
	}
}

/**
 * Ends a post, with its error if it failed. The settle is queued behind
 * what the post's last step wrote, so those writes and the settle land
 * in one tick: a reader never sees the answer and the commit apart. The
 * post is over from here on: what its context writes after this is a
 * write from outside, even before the settle has drained.
 * @param {Post} node
 * @param {*} value
 * @param {boolean} failed
 * @returns {void}
 */
function endPost(node, value, failed) {
	let flag = node._flag & ~(FLAG_RUNNING | FLAG_SUSPEND);
	if (failed) {
		flag |= FLAG_ERROR;
	}
	node._flag = flag;
	later(settlePost, node, failed ? value : null);
	if (idle()) {
		flush();
	}
}

/**
 * Settles a post that ended, once the tick's writes have landed, and
 * takes it out of its channel's log: its writes stay, settled, or are
 * removed if it failed. A failure is the channel's error from then on,
 * over the value it shows, until it is written again: c.error() gives
 * it, and c.get() the value with the failed writes taken back. A log with nothing left ends: the
 * channel stops loading, which its readers are told whatever the value,
 * and its waiters resume. Otherwise its readers are told of the error,
 * and the posts the log held back may send. A request that still waited
 * is never sent.
 * @param {Post} node
 * @param {*} value - what it failed with, if it failed
 * @returns {void}
 */
function settlePost(node, value) {
	let flag = node._flag;
	let failed = (flag & FLAG_ERROR) !== 0;
	let target = node._target;
	let log = target !== null ? target._pending : null;
	node._flag = flag & FLAG_ERROR;
	node._send = REGRET;
	node._resolve = node._reject = node._target = null;
	if (log === null) {
		return;
	}
	settleLog(target, log, node, failed);
	/** UNWIND, from a c.fatal() in its fn or its request, is no error. */
	let error = failed && value !== UNWIND;
	if (error) {
		let prev = target._value;
		target._value = new Fault(failure(value), target._flag & FLAG_ERROR ? prev._val : prev);
		target._flag |= FLAG_ERROR;
	}
	/** What the updaters pulled while the log folded ran at this time:
	 *  the log ends after it. */
	tick();
	if (log.length === 1) {
		target._flag &= ~FLAG_LOADING;
		target._pending = null;
		target._ctime = now();
		settleTask(target, true);
		/** What its waiters pulled ran at this time. */
		tick();
	} else {
		if (error) {
			target._ctime = now();
			notify(target, FLAG_STALE);
		}
		/** The log starts at the first post that has not settled: only
		 *  it may send (canSend). The rest wake as they reach the front. */
		let front = /** @type {Post} */(log[1]);
		if (front._send !== REGRET) {
			later(sendPost, front, null);
		}
	}
}

/**
 * Settles the writes of one post in a channel's log. A failed post's
 * writes are removed, and the ones after them replayed, so a failure
 * takes back its own writes and nothing else. Otherwise they are marked
 * settled, and stay where they are.
 *
 * The settled writes at the front of the log then become the channel's
 * value for good: they fold into the first slot. The value the channel
 * shows does not change by that, so a write the server confirmed runs
 * no reader.
 * @param {Compute} task
 * @param {Array} log
 * @param {Post} node
 * @param {boolean} failed
 * @returns {void}
 */
function settleLog(task, log, node, failed) {
	let removed = false;
	for (let i = log.length - 2; i > 0; i -= 2) {
		if (log[i] === node) {
			if (failed) {
				log.splice(i, 2);
				removed = true;
			} else {
				log[i] = null;
			}
		}
	}
	if (removed) {
		refold(task, log, false);
	}
	let end = 1;
	while (end < log.length && log[end] === null) {
		end += 2;
	}
	if (end === log.length) {
		/** Nothing is left: the value shown is the value, and the log
		 *  ends (settlePost). */
		log.length = 1;
	} else if (end > 1) {
		/** Posts after the front that have written nothing yet: the value
		 *  shown is the front folded, and no updater runs again. */
		let rest = end;
		while (rest < log.length && log[rest + 1] === keep) {
			rest += 2;
		}
		let value = task._value;
		log[0] = rest < log.length ? fold(log, end) : task._flag & FLAG_ERROR ? value._val : value;
		log.splice(1, end - 1);
	}
}

/**
 * Lets the posts that a log held back try to send their requests, once a
 * post in the log has settled, or the log is gone. Only the oldest post
 * with an unsettled write there can send: every other one still waits
 * for it (canSend).
 * @param {Array} log
 * @returns {void}
 */
function wakeLog(log) {
	for (let i = 1; i < log.length; i += 2) {
		let node = /** @type {Post | null} */ (log[i]);
		if (node !== null && node._send !== REGRET) {
			later(sendPost, node, null);
		}
	}
}

/* Settling with an error. */

/**
 * Settles an async compute with an error, wrapped as PANIC unless anod
 * created it. The error goes to _settle as a refused value does: while
 * loading, FLAG_ERROR is the last run's error (startedLoading). A
 * callback that rejects while the fn still runs is held (settleIf), and
 * _update throws it once the fn has returned, as a throw in the body
 * would.
 * @this {Compute}
 * @param {*} err
 */
ComputeProto._error = function (err) {
	let flag = this._flag;
	/** A task that failed and loads again still holds the last run's
	 *  Fault: this failure keeps the value from before that one. */
	if (flag & FLAG_ERROR) {
		this._value = this._value._val;
	}
	this._flag = (flag & ~FLAG_ERROR) | FLAG_REFUSE;
	this._settle(defect(err));
};

/**
 * Settles an async effect with an error: it fails as its run would.
 * @this {Effect}
 * @param {*} err
 */
EffectProto._error = function (err) {
	this._flag |= FLAG_ERROR;
	this._settle(failure(err));
};

/* Waiting: c.suspend() of a thenable, a task, an array or a setup. */

/**
 * Waits on a thenable, a task, an array of them, or a setup, and runs
 * the run's next step with what it gives: c.suspend(source, onResolve,
 * onReject) works like `.then(onResolve, onReject)`, for the run that
 * made it alone. Routes by source:
 *
 * - A function: the setup, setup(resolve, reject). Without callbacks,
 *   its resolve or reject ends the run; with them, it is waited on as a
 *   thenable is (waitPromise).
 * - An array: waits on every item (suspendArray).
 * - A node: waits on a task (suspendTask).
 * - A thenable: waits on it (waitPromise).
 * - Anything else: is its own result, as a settled task is.
 *
 * Without callbacks, the run ends with what the source gives. A step
 * runs when what it waits on settles, inside a transaction: its writes
 * land when it returns.
 *
 * - Settled: the callback is held until the fn returns, and runs then,
 *   before the run ends: the code after c.suspend() runs first, as it
 *   does for a loading task. A task settles with what it returns.
 * - Loading: the step is the task's waiter (stepOf), and the node is
 *   loading until it runs. It runs synchronously when the task settles,
 *   after the task's subscribers are marked stale, and the node settles
 *   with what the callback returns (see relay). A task that settles
 *   while the fn still runs is held like a settled one.
 *
 * Any throw, with no onReject, fails the node. A re-run or dispose
 * before the task settles drops the waiter, so a stale callback never
 * runs. A callback continues the run (see runStep): a suspend made
 * inside it is the next step, and a thenable it returns is adopted.
 * @template T
 * @this {AsyncReceiver}
 * @param {IThenable<T> | Compute<T> | Array<Compute> | (function(Function, Function))} source
 * @param {(function(*): *)=} onResolve
 * @param {(function(*): *) | null=} onReject
 * @returns {void}
 */
function suspend(source, onResolve, onReject) {
	if (DEV) {
		checkCurrent(this);
	}
	/** A disposed node never resumes, whatever it waits on. A locked one
	 *  is held, not disposed, so it runs to its end. */
	let node = liveOf(this);
	if (node === null || node._flag & FLAG_DISPOSED) {
		return;
	}
	/** Only a task and a spawn wait: they have a fiber, which keeps
	 *  their activation (runOf). */
	if (!(node._flag & FLAG_ASYNC)) {
		throw new Error(SUSPEND_SYNC);
	}
	if (!isActive(node)) {
		throw new Error(INACTIVE);
	}
	/** A run waits on one thing at a time: the fn and each step may
	 *  suspend once. */
	if (node._flag & FLAG_SUSPEND) {
		throw new Error(SUSPEND_TWICE);
	}
	if (onResolve === void 0) {
		if (typeof source === "function") {
			suspendWith(node, source);
			return;
		}
		onResolve = keep;
	}
	if (onReject === void 0) {
		onReject = null;
	}
	let value = source;
	let failed = false;
	try {
		if (Array.isArray(source)) {
			value = suspendArray(node, /** @type {Array} */(source), onResolve, onReject);
		} else if (isNode(source)) {
			value = suspendTask(node, /** @type {Compute<T>} */(source), onResolve, onReject);
		} else if (typeof source === "function" || isThenable(source)) {
			waitPromise(node, /** @type {!IThenable<*>} */(source), onResolve, onReject);
			return;
		}
	} catch (err) {
		/** onReject takes any throw: a task's failure, and misuse, a task
		 *  that is disposed, the node itself or a cycle. */
		if (onReject === null) {
			throw err;
		}
		value = defect(err);
		failed = true;
	}
	if (value === REGRET) {
		return;
	}
	/** Settled: the callback still waits for the fn or the step's
	 *  callback to return, as it would for a loading task, so the code
	 *  after c.suspend() runs first either way. */
	node._flag |= FLAG_SUSPEND | FLAG_CALLBACK;
	hold(node, failed ? onReject : onResolve, value);
}

/**
 * Waits on a task, or any other node. Settled, it subscribes as a dep
 * and returns its value, or throws its Defect. Loading, it binds the node
 * to the task as its waiter (send), which resumes the wait when the
 * task settles (waiter), and returns REGRET. At settle time, the task
 * also subscribes the waiter as a dep for future reactive updates.
 * @template T
 * @param {AsyncReceiver} node
 * @param {Compute<T>} taskNode
 * @param {Function | undefined} onResolve
 * @param {Function | null | undefined} onReject
 * @returns {T} the value, or REGRET while it waits
 */
function suspendTask(node, taskNode, onResolve, onReject) {
	/** Fast-path: task is settled — track as dep and return value.
	 *  Mirrors c.get(): in the sync scope use version stamping so
	 *  patchDeps handles lifecycle; in async scope use link()
	 *  and let settleDeps deduplicate. */
	if (!pullTask(node, taskNode)) {
		if (node._flag & FLAG_LOADING) {
			/** A stable node tracks nothing new after its setup. */
			if (node._flag & (FLAG_TRACKING | FLAG_SETUP)) {
				link(node, taskNode);
			}
		} else {
			track(node, taskNode);
		}
		if (taskNode._flag & FLAG_ERROR) {
			throw taskNode._value._err;
		}
		return taskNode._value;
	}
	/** Staleness is handled by resetFiber: if the node re-runs, the
	 *  waiter is removed, and the wait never resumes. */
	waitOn(node, onResolve, onReject);
	send(node, taskNode);
	return REGRET;
}

/**
 * Waits on a thenable, or a setup(resolve, reject), with one fn(value,
 * failed, a, b, c, d) for both its ends: called once, however often it
 * calls back. A thenable it resolves with is adopted, and a then() or a
 * setup that throws rejects. A thenable a setup returns races its
 * resolve and reject: whichever answers first wins, so an async setup
 * that calls resolve() is not undone by the promise it returns. Nothing is queued: fn runs when the source
 * calls back. a to d are passed on, so that fn needs no closure.
 * @param {!IThenable<*> | function(function(*): void, function(*): void)} source
 * @param {function(*, boolean, ?, ?, ?, ?): void} fn
 * @param {*=} a
 * @param {*=} b
 * @param {*=} c
 * @param {*=} d
 * @returns {void}
 */
function listen(source, fn, a, b, c, d) {
	let done = false;
	let resolve = function (value) {
		if (!done) {
			done = true;
			if (isThenable(value)) {
				listen(value, fn, a, b, c, d);
			} else {
				fn(value, false, a, b, c, d);
			}
		}
	};
	let reject = function (err) {
		if (!done) {
			done = true;
			fn(err, true, a, b, c, d);
		}
	};
	try {
		if (typeof source === "function") {
			let result = source(resolve, reject);
			if (isThenable(result)) {
				result.then(resolve, reject);
			}
		} else {
			source.then(resolve, reject);
		}
	} catch (err) {
		reject(err);
	}
}

/**
 * Waits on an array of tasks, promises and plain values. Settled tasks
 * are collected synchronously. From the first loading one on, the wait
 * goes on (ArrayWait), and FLAG_BLOCKED keeps settleNotify from
 * subscribing the node as a waiter meanwhile. Once every task has
 * settled and the promises have resolved, or something fails, the
 * waiter subscribes to the tasks in one pass (linkArray), and the
 * wait resolves or rejects.
 *
 * The wait keeps its own copy: the tasks in their slots, a plain value
 * in its result already, and the thenables in a list of their own. A
 * thenable is not a dep: which one landed first, or which one rejected,
 * does not matter, only that they all resolved or one rejected.
 *
 * Settled, it returns the values, or throws the Defect of a task that
 * failed; waiting, REGRET, as suspendTask does.
 * @param {AsyncReceiver} node
 * @param {Array<Compute | IThenable<*> | *>} input
 * @param {Function | undefined} onResolve
 * @param {Function | null | undefined} onReject
 * @returns {Array} the values, or REGRET while it waits
 */
function suspendArray(node, input, onResolve, onReject) {
	let count = input.length;
	let fiber = node._fib;
	let wait = fiber._arr;
	if (wait === null) {
		wait = fiber._arr = new ArrayWait(node);
	}
	/** @type {Array<Compute | boolean | null>} */
	let tasks = wait._tasks;
	if (tasks === null || tasks.length !== count << 1) {
		tasks = wait._tasks = new Array(count << 1);
	}
	/** New each time: onResolve gets it, and may keep it. */
	let results = new Array(count);
	/** @type {Array<IThenable<*> | number> | null} */
	let promises = null;
	let i;
	for (i = 0; i < count; i++) {
		let item = input[i];
		tasks[(i << 1) + 1] = false;
		if (isNode(item)) {
			tasks[i << 1] = /** @type {Compute} */(item);
		} else {
			tasks[i << 1] = null;
			if (isThenable(item)) {
				if (promises === null) {
					promises = [];
				}
				promises.push(item, i);
			} else {
				results[i] = item;
			}
		}
	}
	/** Fast path: collect the tasks synchronously. A failing task
	 *  throws, after subscribing like a single task. */
	let sync = !(node._flag & FLAG_LOADING);
	let blocked;
	try {
		blocked = scanArray(node, tasks, results);
	} catch (error) {
		/** The thenables' outcome is dropped, a rejection too. */
		if (promises !== null) {
			for (i = 0; i < promises.length; i += 2) {
				quiet(/** @type {!IThenable<*>} */(promises[i]));
			}
		}
		linkArray(node, tasks, sync, true);
		clearTasks(tasks);
		throw error;
	}
	if (blocked === -1 && promises === null) {
		linkArray(node, tasks, sync, false);
		clearTasks(tasks);
		return results;
	}
	node._flag |= FLAG_BLOCKED;
	waitOn(node, onResolve, onReject);
	let seq = fiber._wseq;
	wait._results = results;
	wait._blocked = blocked;
	wait._left = promises === null ? 0 : promises.length >> 1;
	if (blocked !== -1 && !bindWait(wait, seq)) {
		/** A pull in the bind ended the wait: its thenables are let go. */
		for (i = 0; promises !== null && i < promises.length; i += 2) {
			quiet(/** @type {!IThenable<*>} */(promises[i]));
		}
		return REGRET;
	}
	for (i = 0; promises !== null && i < promises.length; i += 2) {
		listenSlot(wait, /** @type {!IThenable<*>} */(promises[i]), /** @type {number} */(promises[i + 1]), seq);
	}
	return REGRET;
}

/**
 * Lets go of the tasks of an array wait that ended: the array is kept
 * for the next, but a task it held must not outlive its use.
 * @param {Array<Compute | boolean | null>} tasks
 * @returns {void}
 */
function clearTasks(tasks) {
	for (let i = 0; i < tasks.length; i++) {
		tasks[i] = null;
	}
}

/**
 * Brings a task that `node` waits on up to date, and returns whether it
 * is loading. A task that is disposed, or the node itself, throws, and
 * so does a loading one that waits on the node: it would wait forever.
 * @param {AsyncReceiver} node
 * @param {Compute} task
 * @returns {boolean}
 */
function pullTask(node, task) {
	if (task._flag & FLAG_DISPOSED || task === node) {
		throw new Error(ILLEGAL_READ);
	}
	if (task._flag & (FLAG_STALE | FLAG_PENDING)) {
		pull(task);
	}
	if (!(task._flag & FLAG_LOADING)) {
		return false;
	}
	if (waitsOn(task, node)) {
		throw new Error(CYCLE);
	}
	return true;
}

/**
 * One scan of an array wait: collects the settled tasks into results,
 * in order, and stops at the first loading one. A task that rejected,
 * was disposed, is the node itself, or would close a wait cycle
 * throws. The slots of promises and plain values are null.
 * @param {AsyncReceiver} node
 * @param {Array<Compute | boolean | null>} tasks - [task, bound, ...] per slot
 * @param {Array} results
 * @returns {number} the index of the first loading task, or -1
 */
function scanArray(node, tasks, results) {
	let count = tasks.length >> 1;
	for (let i = 0; i < count; i++) {
		let task = /** @type {Compute | null} */(tasks[i << 1]);
		if (task === null) {
			continue;
		}
		if (pullTask(node, task)) {
			return i;
		}
		if (task._flag & FLAG_ERROR) {
			throw task._value._err;
		}
		results[i] = task._value;
	}
	return -1;
}

/**
 * The state of a node's array wait, kept on its fiber for the next
 * (_arr). It is a waiter of each task, settled ones too, while the wait
 * is live (a signal or a sync compute never loads, so it is only read):
 * a task with a waiter runs again as soon as its dep changes, so the
 * tasks reload side by side, and the disposal of any one rejects the
 * wait with the disposal's PANIC, as it rejects every waiter. A settle
 * of the task it is blocked on, or the promises resolving, rescans from
 * the start: a task that had settled may be loading again. Only a full
 * scan that finds nothing loading, once the promises have resolved,
 * resolves it, so the values are a consistent snapshot, as c.loading()
 * would see them. A task that rejected fails it, and so does a promise
 * that rejected, at once. A settle of a later task is picked up by that
 * scan. Either way the waiter leaves the tasks it still waits on, and
 * subscribes to them (linkArray).
 *
 * It is live while its node's _wseq is the number it started with: a
 * re-run, a disposal, a dropped step or its own end changes that, and
 * what answers later finds it over. A promise's reaction can't be taken
 * back: it checks. Neither can a pull in a scan or a bind, whose settle
 * may end the wait and start the next on the same object: each takes
 * the number when it starts, and checks it after (scanWait, bindWait).
 * @constructor
 * @param {AsyncReceiver} node
 */
function ArrayWait(node) {
	/** @type {AsyncReceiver} */
	this._node = node;
	/** @type {Array<Compute | boolean | null> | null} A pair per slot:
	 *  its task, null for a thenable or a plain value, and whether the
	 *  task has the node as a waiter. A task drops its waiters when it
	 *  settles or is disposed. */
	this._tasks = null;
	/** @type {Array | null} */
	this._results = null;
	/** @type {number} The first loading task, or -1. */
	this._blocked = -1;
	/** @type {number} The thenables that have not resolved yet. */
	this._left = 0;
}

/**
 * Ends an array wait: it leaves only its own waits, as the node may
 * wait on other things, a wait started before this one. A scan pulls a
 * task, whose settle may resume this wait and end it, inside the scan:
 * the outer scan then finds it over.
 * @param {ArrayWait} wait
 * @param {*} value
 * @param {boolean} isError
 * @param {boolean} failed - a task's failure ended it
 * @param {number} seq - the wait's number
 * @returns {void}
 */
function endWait(wait, value, isError, failed, seq) {
	let node = wait._node;
	if (!isWaiting(node, seq)) {
		return;
	}
	node._fib._wseq = 0;
	node._flag &= ~FLAG_BLOCKED;
	let tasks = /** @type {Array<Compute | boolean | null>} */(wait._tasks);
	for (let i = 1; i < tasks.length; i += 2) {
		if (tasks[i]) {
			tasks[i] = false;
			let task = /** @type {Compute} */(tasks[i - 1]);
			if (hasWaiters(task)) {
				removeWaiter(task, node);
			}
			clearRespond(node, task);
		}
	}
	linkArray(node, tasks, false, failed);
	clearTasks(tasks);
	wait._results = null;
	deliverWait(node, value, isError);
}

/**
 * Makes the node a waiter of each async task it is not one of yet, and
 * brings the tasks after the one it is blocked on up to date. A pull may
 * settle a task that ends the wait, and its callback may start the next
 * on the same object: the bind stops there.
 * @param {ArrayWait} wait
 * @param {number} seq - the wait's number
 * @returns {boolean} whether the wait is still live
 */
function bindWait(wait, seq) {
	let node = wait._node;
	let tasks = /** @type {Array<Compute | boolean | null>} */(wait._tasks);
	let blocked = wait._blocked << 1;
	for (let i = 0; i < tasks.length; i += 2) {
		let task = /** @type {Compute | null} */(tasks[i]);
		if (task === null) {
			continue;
		}
		if (i > blocked && task._flag & (FLAG_STALE | FLAG_PENDING)) {
			pull(task);
			if (!isWaiting(node, seq)) {
				return false;
			}
		}
		if (!tasks[i + 1] && task._flag & FLAG_ASYNC) {
			tasks[i + 1] = true;
			send(node, task);
		}
	}
	return true;
}

/**
 * Scans the wait again. A pull in the scan may settle a task that ends
 * the wait, and its callback may start the next on the same object: the
 * scan leaves that one alone.
 * @param {ArrayWait} wait
 * @param {number} seq - the wait's number
 * @returns {void}
 */
function scanWait(wait, seq) {
	let blocked;
	try {
		blocked = scanArray(wait._node, /** @type {Array<Compute | boolean | null>} */(wait._tasks), /** @type {Array} */(wait._results));
	} catch (error) {
		endWait(wait, error, true, true, seq);
		return;
	}
	if (!isWaiting(wait._node, seq)) {
		return;
	}
	wait._blocked = blocked;
	if (blocked !== -1) {
		bindWait(wait, seq);
	} else if (wait._left === 0) {
		endWait(wait, wait._results, false, false, seq);
	}
}

/**
 * A task of the wait settled, or was disposed, which rejects the wait
 * with its PANIC (wake). The task lists the node once for each slot it
 * is bound to (bindWait), so each of its wakes takes one slot. A settle
 * of any task but the one it is blocked on only binds that slot again:
 * the others are still bound, and a task with a waiter runs as soon as
 * its deps change, so the scan that the blocked one's settle starts
 * finds them up to date.
 * @param {ArrayWait} wait
 * @param {Compute} task
 * @param {*} value
 * @param {boolean} isError
 * @returns {void}
 */
function settleSlot(wait, task, value, isError) {
	let seq = wait._node._fib._wseq;
	let tasks = /** @type {Array<Compute | boolean | null>} */(wait._tasks);
	let slot = 0;
	while (slot < tasks.length && !(tasks[slot] === task && tasks[slot + 1])) {
		slot += 2;
	}
	tasks[slot + 1] = false;
	if (isError && task._flag & FLAG_DISPOSED) {
		endWait(wait, value, true, true, seq);
	} else if (wait._blocked !== -1 && tasks[(wait._blocked << 1) + 1]) {
		tasks[slot + 1] = true;
		send(wait._node, task);
	} else {
		scanWait(wait, seq);
	}
}

/**
 * Waits on the thenable for a slot of the wait. Reactions run at idle,
 * so they run in a transaction.
 * @param {ArrayWait} wait
 * @param {!IThenable<*>} thenable
 * @param {number} slot
 * @param {number} seq - the wait's number
 * @returns {void}
 */
function listenSlot(wait, thenable, slot, seq) {
	listen(thenable, answerSlot, wait, slot, seq);
}

/**
 * A thenable's answer for a slot of an array wait (listenSlot), if the
 * wait it was made for still is.
 * @param {*} value
 * @param {boolean} failed
 * @param {ArrayWait} wait
 * @param {number} slot
 * @param {number} seq
 * @returns {void}
 */
function answerSlot(value, failed, wait, slot, seq) {
	if (isWaiting(wait._node, seq)) {
		transact(fillSlot, wait, slot, value, failed, seq);
	}
}

/**
 * A thenable fills its slot, and the last one rescans. A rejection
 * fails the wait, and rules no task out: a thenable's failure says
 * nothing of the next run, which makes new ones, so a change of any
 * task re-runs the node.
 * @param {ArrayWait} wait
 * @param {number} slot
 * @param {*} value
 * @param {boolean} failed
 * @param {number} seq - the wait's number
 * @returns {void}
 */
function fillSlot(wait, slot, value, failed, seq) {
	if (failed) {
		endWait(wait, defect(value), true, false, seq);
	} else {
		/** @type {Array} */(wait._results)[slot] = value;
		if (--wait._left === 0) {
			scanWait(wait, seq);
		}
	}
}

/**
 * Subscribes an array waiter to every live task, so that it re-runs
 * when any of them changes, whether the wait resolved or failed. A
 * promise or a plain value is not a dep. A task that waits on it closed
 * a cycle, which the single-task form does not subscribe to either: the
 * two would re-run each other for good. So did a task left pending: its
 * check walked into the node's run. A task's failure is read as c.get()
 * calls are: in order, and a read that throws ends the reads. The scan
 * stopped at the first task not settled, the one that failed it, so the
 * tasks after it were never read and are not subscribed to. That task
 * holds its failure until it runs again, and the node hears of that, so
 * a later task's change would only fail the node again.
 * @param {AsyncReceiver} node
 * @param {Array<Compute | boolean | null>} tasks - [task, bound, ...] per slot
 * @param {boolean} sync - inside node's sync run: track like c.get()
 * @param {boolean} failed - a task's failure ended the wait
 */
function linkArray(node, tasks, sync, failed) {
	let count = tasks.length;
	for (let i = 0; i < count; i += 2) {
		let task = /** @type {Compute | null} */(tasks[i]);
		if (task === null) {
			continue;
		}
		let flag = task._flag;
		if (
			task._type & TYPE_SENDER &&
			!(flag & (FLAG_DISPOSED | FLAG_STALE | FLAG_PENDING) || (failed && flag & FLAG_LOADING)) &&
			task !== node &&
			!(flag & FLAG_LOADING && waitsOn(task, node))
		) {
			if (sync) {
				track(node, task);
			} else if (node._flag & (FLAG_TRACKING | FLAG_SETUP)) {
				link(node, task);
			}
		}
		if (failed && (flag & (FLAG_ERROR | FLAG_DISPOSED | FLAG_LOADING) || task === node)) {
			break;
		}
	}
}

/**
 * Waits on a thenable, or a setup, for a callback suspend, as a task's
 * waiter does (stepOf): the step gets its value, or its error, unless
 * the run that waits was re-run or disposed, or threw after the
 * suspend, which dropped it (dropStep clears FLAG_SUSPEND). The reaction
 * runs at idle, so it runs in a transaction, as a settle does.
 * @param {AsyncReceiver} node
 * @param {!IThenable<*> | function(function(*): void, function(*): void)} source
 * @param {Function} onResolve
 * @param {Function | null} onReject
 * @returns {void}
 */
function waitPromise(node, source, onResolve, onReject) {
	node._flag |= callbackFlags(node);
	listen(source, stepWait, node, runOf(node), onResolve, onReject);
}

/**
 * The reaction of waitPromise: runs the step, in a transaction, if the
 * run still waits on it.
 * @param {*} value
 * @param {boolean} isError
 * @param {AsyncReceiver} node
 * @param {number} time
 * @param {Function} onResolve
 * @param {Function | null} onReject
 * @returns {void}
 */
function stepWait(value, isError, node, time, onResolve, onReject) {
	if (node._flag & FLAG_SUSPEND && isLive(node, time)) {
		let fn = isError ? onReject : onResolve;
		transact(runDelivery, node, time, fn, fn !== null && isError ? defect(value) : value);
	}
}

ComputeProto.suspend = EffectProto.suspend = TaskContextProto.suspend = SpawnContextProto.suspend = suspend;

/**
 * c.suspend(setup): the callback form, setup(resolve, reject). Sets
 * FLAG_SUSPEND, so the run knows the node waits for a callback, not a
 * returned promise. A resolve or reject made before the node's fn
 * returns is held until it does (callbackFlags). Once per step.
 * @param {AsyncReceiver} node
 * @param {function(function(*): void, function(*): void)} setup
 * @returns {void}
 */
function suspendWith(node, setup) {
	node._flag |= callbackFlags(node);
	resolvePromise(node, setup, runOf(node));
}

/**
 * Flags for a callback suspend. Made while the fn runs, it sets
 * FLAG_CALLBACK, under which a delivery is held until the fn returns,
 * and the node becomes loading only then, so the rest of the fn reads
 * and tracks as any run does. Made in a step, the node is already
 * loading.
 * @param {Receiver} node
 * @returns {number}
 */
function callbackFlags(node) {
	return node._flag & FLAG_LOADING ? FLAG_SUSPEND : FLAG_SUSPEND | FLAG_CALLBACK;
}

/**
 * Whether `value` is a node: a signal or a receiver.
 * @param {*} value
 * @returns {boolean}
 */
function isNode(value) {
	return value !== null && typeof value === "object" && value._flag !== void 0;
}

/**
 * @param {*} value
 * @returns {boolean}
 */
function isThenable(value) {
	return value !== null && typeof value === "object" && typeof value.then === "function";
}

/* Settling an async activation, and resuming what waits on it. */

/**
 * Starts settling `node` from what its fn returned, if that is a
 * thenable: the node settles with what it gives. Returns false for any
 * other value, which the caller settles synchronously.
 * @template T
 * @param {AsyncReceiver} node
 * @param {*} value
 * @returns {boolean}
 */
function startAsync(node, value) {
	if (isThenable(value)) {
		node._flag |= FLAG_LOADING;
		resolvePromise(node, /** @type {!IThenable<*>} */(value), runOf(node));
		return true;
	}
	return false;
}

/**
 * A task that starts loading tells its readers: its value is
 * unchanged, but a reader of
 * c.loading() must run again to see it. The reader checking it, and
 * the others it marked pending, see the change time. Already loading,
 * its readers know. On a first run no reader has run before it, so the
 * stamp is no news to anyone. A task that failed keeps its failure while
 * it loads again, as it keeps an old value: c.get() throws the same
 * Defect and c.error() returns it. FLAG_ERROR on a loading task marks
 * the error as the last run's, which the settle replaces (a channel
 * never settles here).
 * @param {Compute} node
 * @param {number} flag the state before the run
 * @param {number} time
 * @returns {void}
 */
function startedLoading(node, flag, time) {
	if (flag & FLAG_ERROR) {
		node._flag |= FLAG_ERROR;
	}
	if (!(flag & FLAG_LOADING)) {
		node._ctime = time;
	}
}

/**
 * Whether the activation started at `time` is still the node's, and
 * the node is live: not disposed. A locked one is held, not disposed,
 * so it runs to its end.
 * @param {AsyncReceiver} node
 * @param {number} time
 * @returns {boolean}
 */
function isLive(node, time) {
	return runOf(node) === time && !(node._flag & FLAG_DISPOSED);
}

/**
 * Whether the activation started at `time` may still settle `node`. A
 * locked node always may, and so may a soft shield's. A disposed or
 * stale one may not, and neither
 * may one whose pending deps have changed: that one is marked stale, so
 * that its re-run takes over. A callback that settles while the fn
 * still runs settles the run in progress: an effect only clears the
 * flags that queued that run once its fn returns.
 * @param {AsyncReceiver} node
 * @param {number} time
 * @returns {boolean}
 */
function isCurrent(node, time) {
	if (!isLive(node, time)) {
		return false;
	}
	let flag = node._flag;
	/** Locked, settled by a callback in the fn, or a soft shield's run,
	 *  which settles stale and runs again after. Neither stale nor
	 *  pending, it is current without a check. */
	return (flag & (FLAG_SHIELD | FLAG_CALLBACK | FLAG_SOFT)) !== 0 || (flag & (FLAG_STALE | FLAG_PENDING)) === 0 || !isStale(node);
}

/**
 * Whether `node`'s run is stale: it is marked so, or a pending dep has
 * changed, which marks it. A swept node is stale only for a read to run
 * it again, which replaces the run in flight: until then, that run is
 * its own.
 * @param {AsyncReceiver} node
 * @returns {boolean}
 */
function isStale(node) {
	let flag = node._flag;
	if ((flag & (FLAG_STALE | FLAG_DISPOSING)) === FLAG_STALE) {
		return true;
	}
	if (flag & FLAG_PENDING && transact(needsUpdate, node)) {
		node._flag |= FLAG_STALE;
		return true;
	}
	return false;
}

/**
 * Settles, or fails, `node` with `value`, if the activation started at
 * `time` is still current.
 * @param {AsyncReceiver} node
 * @param {*} value
 * @param {number} time
 * @param {boolean} failed
 * @returns {void}
 */
function settleIf(node, value, time, failed) {
	if (isCurrent(node, time)) {
		/** Settled by its callback while the fn still runs: the run
		 *  takes it once the fn has returned (see hold). */
		if (isHolding(node)) {
			hold(node, failed ? null : void 0, value);
		} else if (failed) {
			node._error(value);
		} else {
			node._settle(value);
		}
	} else if (failed && value instanceof Defect && value.type === FATAL) {
		/** A FATAL that ended a step, after its c.fatal() disposed the
		 *  node: it has no other caller. */
		throw value;
	}
}

/**
 * Settles, or fails, `node` now when the engine is idle or the node's
 * own fn runs, and otherwise queues the settle for the drain.
 * @param {AsyncReceiver} node
 * @param {*} value
 * @param {number} time
 * @param {boolean} failed
 * @returns {void}
 */
function settleOrQueue(node, value, time, failed) {
	if (idle() || node._flag & FLAG_CALLBACK) {
		transact(settleIf, node, value, time, failed);
	} else {
		/** Once the tick's writes have landed, in order with the writes
		 *  to tasks: one made before the answer takes the load's place,
		 *  and the answer is dropped. */
		queueSettle(node, value, time, failed);
	}
}

/**
 * Queues a settle of `node`, for once the tick's writes have landed.
 * @param {AsyncReceiver} node
 * @param {*} value
 * @param {number} time
 * @param {boolean} failed
 * @returns {void}
 */
function queueSettle(node, value, time, failed) {
	later(settleIf, node, value, time, failed);
}

/**
 * Settles `node` with the outcome of a thenable, or of a setup
 * `source(resolve, reject)`, if the activation started at `time` is still
 * current then. It settles once (listen): a setup that throws, as a
 * promise's executor, rejects.
 * @template T
 * @param {AsyncReceiver} node
 * @param {IThenable<T> | function(function(T): void, function(*): void)} source
 * @param {number} time
 * @returns {void}
 */
function resolvePromise(node, source, time) {
	listen(/** @type {!IThenable<*> | function(function(*): void, function(*): void)} */(source), settlePromise, node, time, typeof source === "function");
}

/**
 * The reaction of resolvePromise.
 * @param {*} val
 * @param {boolean} failed
 * @param {AsyncReceiver} node
 * @param {number} time
 * @param {boolean} setup
 * @returns {void}
 */
function settlePromise(val, failed, node, time, setup) {
	/** A setup counts only while the node waits on it: a run that
	 *  threw after it no longer does (dropStep). */
	if (!setup || node._flag & FLAG_SUSPEND) {
		settleOrQueue(node, val, time, failed);
	}
}

/**
 * Four-pass settle notification. Detaches the node's waiters and resolves
 * them with its value or error, without triggering redundant stale
 * notifications on nodes that appear in both the sync subscriber list and
 * the async waiter list.
 *
 * Pass 1: Mark all sync subs with FLAG_VISIT.
 * Pass 2: Walk waiters — subscribe the unmarked ones, and unmark the
 *         ones that are sync subs too, so pass 3 skips them.
 * Pass 3: Unmark the subs, and inline notify the ones that were marked
 *         (not a waiter). The notify is skipped when quiet.
 * Pass 4: Call the waiters' callbacks. They run last, so a callback
 *         that reads the graph sees every subscriber marked stale,
 *         and the waiters are already detached, so a waiter added by
 *         a callback goes into a fresh list.
 *
 * The marks are flags, not stamps: a settle can happen inside another
 * node's run, and a subscriber's stamp may be one that run tracks with.
 * Nothing between pass 1 and pass 3 runs user code.
 *
 * A node walking an array wait (FLAG_BLOCKED) is neither subscribed
 * as a waiter nor woken as a sub: its walk rescans instead, and
 * subscribes to every task when it ends.
 * @param {Compute} node
 * @param {boolean} quiet - Only resolve the waiters, without marking
 *     subscribers stale (the value did not change).
 * @param {boolean=} rerun - The subscribers see the change through the
 *     run's _ctime, and re-run: a waiter that is one of them is not
 *     resumed, as its re-run takes over, unless it runs to the end.
 */
function settleNotify(node, quiet, rerun) {
	let fiber = node._fib;
	let wait1 = /** @type {AsyncReceiver} */(fiber._wait1);
	let waiters = fiber._waiters;
	let count = waiters === null ? 0 : waiters.length;
	let isError = (node._flag & FLAG_ERROR) !== 0;
	let value = isError ? node._value._err : node._value;
	fiber._wait1 = fiber._waiters = null;

	/** Pass 1: mark all sync subs. */
	let sub = node._sub1;
	if (sub !== null) {
		sub._flag |= FLAG_VISIT;
	}
	let subs = node._subs;
	if (subs !== null) {
		let count = subs.length;
		for (let i = 0; i < count; i += 2) {
			subs[i]._flag |= FLAG_VISIT;
		}
	}

	/** Pass 2: subscribe each waiter that is not a sync sub already,
	 *  and unmark the ones that are, so pass 3 does not notify them.
	 *  Each one's wait is taken now: one that a step re-runs before
	 *  pass 4 reaches it waits on something else by then. They go on
	 *  WSEQS, in order, from base. */
	let seq1 = waitOf(node, wait1, rerun);
	let base = WSEQ_TOP;
	if (waiters !== null) {
		WSEQS[WSEQ_TOP++] = seq1;
		for (let i = 0; i < count; i++) {
			WSEQS[WSEQ_TOP++] = waitOf(node, waiters[i], rerun);
		}
	}

	/** Pass 3: unmark, and notify the subs that are not waiters. A
	 *  waiter subscribed in pass 2 was never marked. */
	if (sub !== null) {
		notifyMarked(sub, quiet);
	}
	subs = node._subs;
	if (subs !== null) {
		let count = subs.length;
		for (let i = 0; i < count; i += 2) {
			notifyMarked(/** @type {Receiver} */(subs[i]), quiet);
		}
	}

	/** Pass 4: resume the waiters. At idle, a callback continues its
	 *  run as in the drain: what it writes is queued until it returns. */
	if (waiters === null) {
		transact(resume, wait1, seq1, node, value, isError);
	} else {
		transact(resumeWaiters, node, value, isError, wait1, waiters, base);
	}
}

/**
 * Pass 2 of settleNotify() for one waiter: returns its wait, or 0 if
 * its re-run takes over from the settle.
 * @param {Compute} node
 * @param {AsyncReceiver} waiter
 * @param {boolean=} rerun
 * @returns {number}
 */
function waitOf(node, waiter, rerun) {
	let seq = waiter._fib._wseq;
	if (waiter._flag & FLAG_VISIT) {
		waiter._flag &= ~FLAG_VISIT;
		if (
			rerun &&
			waiter._flag & (FLAG_STALE | FLAG_PENDING) &&
			!(waiter._flag & (FLAG_SHIELD | FLAG_DISPOSING))
		) {
			seq = 0;
		}
	} else if (waiter._flag & (FLAG_TRACKING | FLAG_SETUP) && !(waiter._flag & FLAG_BLOCKED)) {
		link(waiter, node);
	}
	clearRespond(waiter, node);
	return seq;
}

/**
 * Pass 4 of settleNotify(): resumes each waiter whose wait is still the
 * one pass 2 took. One whose resumption throws, such as a flush a
 * reader fails, does not keep the rest from resuming: its error is
 * collected, for the flush or the transaction it runs in to throw.
 * @param {Compute} node
 * @param {*} value
 * @param {boolean} isError
 * @param {AsyncReceiver} wait1
 * @param {Array<AsyncReceiver> | null} waiters
 * @param {number} base - where their waits start on WSEQS
 * @returns {void}
 */
function resumeWaiters(node, value, isError, wait1, waiters, base) {
	resume(wait1, WSEQS[base], node, value, isError);
	for (let i = 0; waiters !== null && i < waiters.length; i++) {
		resume(waiters[i], WSEQS[base + 1 + i], node, value, isError);
	}
	/** A settle a waiter makes pushes above, and pops back to here. */
	WSEQ_TOP = base;
}

/**
 * @param {AsyncReceiver} waiter
 * @param {number} seq
 * @param {Compute} node
 * @param {*} value
 * @param {boolean} isError
 * @returns {void}
 */
function resume(waiter, seq, node, value, isError) {
	if (isWaiting(waiter, seq)) {
		try {
			wake(waiter, node, value, isError);
		} catch (err) {
			/** Each waiter's settle may flush, and throw its own. */
			collect(err);
		}
	}
}

/**
 * Pass 3 of settleNotify() for one sub: unmarks it, and unless quiet,
 * marks it stale and wakes it. An unmarked sub is a waiter, which pass
 * 4 resumes instead: an array-waiting sub (FLAG_BLOCKED) whose re-scan
 * reads the value among them. One still marked does not wait on the
 * node, so it is woken, blocked or not.
 * @param {Receiver} sub
 * @param {boolean} quiet
 * @returns {void}
 */
function notifyMarked(sub, quiet) {
	let flags = sub._flag;
	if (flags & FLAG_VISIT) {
		sub._flag = flags & ~FLAG_VISIT;
		if (!quiet) {
			sub._flag |= FLAG_STALE;
			if (!(flags & (FLAG_PENDING | FLAG_STALE | FLAG_DISPOSED | FLAG_SHIELD | FLAG_DISPOSING))) {
				sub._receive(NOTIFY_DEPTH);
			}
		}
	}
}

/**
 * Sweeps an async node's deps when its activation settles: drops the
 * duplicate deps that reads across waits leave in _deps.
 * Seen senders are marked with FLAG_VISIT, not stamped: a settle can
 * happen inside another node's run (a callback suspend resolved from
 * its fn), and a sender's stamp may be one that run tracks with. Every
 * marked sender ends up in _dep1 or _deps, and unmarkDeps() clears
 * them all; nothing in between runs user code.
 * @param {AsyncReceiver} node
 * @returns {void}
 */
function settleDeps(node) {
	let dep1 = node._dep1;
	let deps = node._deps;
	node._flag &= ~FLAG_LINKED;

	/** Mark dep1. */
	if (dep1 !== null) {
		dep1._flag |= FLAG_VISIT;
	}

	/** Dedup scan of _deps — remove duplicates via swap-with-last.
	 *  Walks back to front, so the pair swapped in is already seen. */
	if (deps !== null) {
		for (let i = deps.length - 2; i >= 0; i -= 2) {
			let dep = /** @type {Sender} */ (deps[i]);
			if (dep._flag & FLAG_VISIT) {
				removeDep(deps, i);
			} else {
				dep._flag |= FLAG_VISIT;
			}
		}
	}

	unmarkDeps(node);
}

/**
 * Clears the FLAG_VISIT marks settleDeps() put on the senders of
 * `node`. Every sender it marks is one of the node's deps.
 * @param {Receiver} node
 * @returns {void}
 */
function unmarkDeps(node) {
	let dep1 = node._dep1;
	if (dep1 !== null) {
		dep1._flag &= ~FLAG_VISIT;
	}
	let deps = node._deps;
	if (deps !== null) {
		let count = deps.length;
		for (let i = 0; i < count; i += 2) {
			deps[i]._flag &= ~FLAG_VISIT;
		}
	}
}

/* Callback steps: deliveries held while a fn runs, and their steps. */

/**
 * True while a delivery to the node must be held: a callback suspend
 * was made in its fn, which has not returned yet.
 * @param {Receiver} node
 * @returns {boolean}
 */
function isHolding(node) {
	return (node._flag & (FLAG_CALLBACK | FLAG_SUSPEND)) === (FLAG_CALLBACK | FLAG_SUSPEND);
}

/**
 * Holds a delivery until the node's fn returns. A node holds at most
 * one: each suspend delivers once, and an earlier one held wins.
 * @param {AsyncReceiver} node
 * @param {Function | null | undefined} fn
 * @param {*} value
 * @returns {void}
 */
function hold(node, fn, value) {
	let fiber = node._fib;
	if (fiber._step === REGRET) {
		fiber._step = fn;
		fiber._arg = value;
	}
}

/**
 * Drops the node's held delivery, if any: its fn or a step's callback
 * threw (see dropStep, runStart, flushEffects), or it was disposed
 * while the fn ran.
 * @param {AsyncReceiver} node
 * @returns {void}
 */
function unhold(node) {
	let fiber = node._fib;
	fiber._step = REGRET;
	fiber._arg = null;
}

/**
 * Resumes a waiter with what a task it waits on settled to: its array
 * wait (settleSlot), or its single wait (deliverWait). The caller has
 * checked that the wait is the one that waited on the task.
 * @param {AsyncReceiver} waiter
 * @param {Compute} task
 * @param {*} value
 * @param {boolean} isError
 * @returns {void}
 */
function wake(waiter, task, value, isError) {
	if (waiter._flag & FLAG_BLOCKED) {
		if (isAwake(waiter)) {
			settleSlot(/** @type {ArrayWait} */(waiter._fib._arr), task, value, isError);
		}
	} else {
		deliverWait(waiter, value, isError);
	}
}

/**
 * Whether a waiter may still resume: a disposed node never does, nor
 * one in a tree a c.fatal() ended. A locked one is held, not disposed,
 * so it runs to the end.
 * @param {AsyncReceiver} waiter
 * @returns {boolean}
 */
function isAwake(waiter) {
	return !(waiter._flag & FLAG_DISPOSED) && !isKilled(waiter);
}

/**
 * Starts the node's wait with c.suspend(source, onResolve, onReject) on
 * a task or an array that is loading, which works like
 * `.then(onResolve, onReject)`. It continues the run that made the
 * suspend, and only that one (deliverWait). The node waits on a
 * callback from here on (callbackFlags).
 * @param {AsyncReceiver} node
 * @param {Function | undefined} onResolve
 * @param {Function | null | undefined} onReject
 * @returns {void}
 */
function waitOn(node, onResolve, onReject) {
	let fiber = node._fib;
	/** No delivery is held while a run waits: one suspend at a time. */
	fiber._step = onResolve;
	fiber._arg = onReject;
	fiber._wseq = ++WAITS;
	node._flag |= callbackFlags(node);
}

/**
 * Ends the node's wait with its outcome: onReject gets a Defect.
 * @param {AsyncReceiver} node
 * @param {*} value
 * @param {boolean} isError
 * @returns {void}
 */
function deliverWait(node, value, isError) {
	let fiber = node._fib;
	let fn = isError ? fiber._arg : fiber._step;
	fiber._step = REGRET;
	fiber._arg = null;
	fiber._wseq = 0;
	if (isAwake(node)) {
		runDelivery(node, fiber._run, /** @type {Function | null} */(fn), fn !== null && isError ? defect(value) : value);
	}
}

/**
 * Hands a step its delivery, through its fiber's _step: an earlier one held
 * already wins. One made while the node's fn or a step's callback still
 * runs stays held until it returns. Otherwise the callback runs now
 * (relay).
 * @param {AsyncReceiver} node
 * @param {number} time
 * @param {Function | null | undefined} fn
 * @param {*} value
 * @returns {void}
 */
function runDelivery(node, time, fn, value) {
	hold(node, fn, value);
	if (!isHolding(node)) {
		if (guarding()) {
			queueGuardStep(node, time);
		} else {
			relay(node, time);
		}
	}
}

/**
 * Resumes a node waiting through c.suspend(task, onResolve, onReject)
 * with the delivery held for it: the node settles with what the
 * callback returns, or fails with what it throws. An error with no
 * onReject fails the node.
 * @param {AsyncReceiver} node
 * @param {number} time
 * @returns {void}
 */
function relay(node, time) {
	/** A dep that changed in this settle made the run stale, as for a
	 *  promise (settleIf): its re-run takes over, and the step never
	 *  pairs an older read with the new value, nor reports its error. */
	if (!isCurrent(node, time)) {
		/** Only this activation's delivery: a disposed node has no fiber,
		 *  and a re-run's may hold or wait on its own. */
		if (isLive(node, time)) {
			unhold(node);
		}
		return;
	}
	let result;
	let failed = false;
	try {
		result = runStep(node, queuedWork());
	} catch (err) {
		dropStep(node);
		result = err;
		failed = true;
	}
	node._flag &= ~FLAG_CALLBACK;
	/** A dep that changed meanwhile made the run stale, as for a
	 *  promise (settleIf): its re-run takes over, and the step's result
	 *  or error is dropped. The step's own writes land first, in the
	 *  same tick. */
	if (failed || result !== REGRET) {
		if (senderCount() > 0) {
			queueSettle(node, result, time, failed);
		} else {
			settleIf(node, result, time, failed);
		}
	}
}

/**
 * Finishes an effect's run that made a callback suspend, once its fn
 * has returned, as _update does for a task. A rejection, or a throw
 * from a callback, fails the run as a throw in the body does: the
 * creator or c.recover() gets it.
 * @param {Effect} node
 * @param {number} base - what was queued when its fn started
 * @returns {void}
 */
function settleHeldEffect(node, base) {
	let held;
	try {
		held = runStep(node, base);
	} catch (err) {
		dropStep(node);
		node._flag &= ~(FLAG_LOADING | FLAG_SUSPEND | FLAG_CALLBACK | FLAG_SOFT);
		throw err;
	}
	node._flag &= ~FLAG_CALLBACK;
	if (held !== REGRET) {
		node._settle();
	}
}

/**
 * Runs the node's held delivery: a callback suspend's
 * callback, and the steps it continues with, until the run settles or
 * waits. The callback runs loading, with FLAG_CALLBACK set, so that a
 * suspend made in it is held like one made in the fn. Then:
 *
 * - It suspended again: the new suspend is the run's next step, and the
 *   callback's return value is ignored. A step that has settled runs
 *   here, in a loop rather than recursively, so a long chain of settled
 *   steps runs in constant stack. One that is loading resumes the run
 *   through relay() when it settles.
 * - It returned a thenable: the run settles with what that gives, as
 *   when the fn returns one.
 * - Otherwise, the run settles with what it returned.
 *
 * A step's writes land before the next step runs: if the fn or a step
 * queued any, a settled next step waits behind them (stepLater), and
 * runs if its run is still current then. One that queued nothing goes
 * straight on.
 *
 * A held entry with no callback settles the run with its value, or
 * fails it, with a null one. The caller clears FLAG_CALLBACK, and
 * settles the node with the result, or fails it with what this throws.
 * @param {AsyncReceiver} node
 * @param {number} base - what was queued before the fn or step ran
 * @returns {*} the result, or REGRET while the run waits
 */
function runStep(node, base) {
	let fiber = node._fib;
	let time = fiber._run;
	/** A run that waits holds its wait's steps, not a delivery. */
	while (fiber._wseq === 0 && fiber._step !== REGRET) {
		let fn = /** @type {Function | null | undefined} */(fiber._step);
		/** A callback waits behind the writes queued before it, and stays
		 *  held meanwhile. */
		if (fn !== void 0 && fn !== null && queuedWork() !== base) {
			queueStep(node, time);
			return REGRET;
		}
		let value = fiber._arg;
		fiber._step = REGRET;
		fiber._arg = null;
		if (fn === void 0) {
			node._flag &= ~FLAG_SUSPEND;
			return value;
		}
		if (fn === null) {
			node._flag &= ~FLAG_SUSPEND;
			throw value;
		}
		node._flag = (node._flag & ~FLAG_SUSPEND) | FLAG_LOADING | FLAG_CALLBACK;
		/** The callback runs in a transaction: a re-run or a disposal it
		 *  makes waits until it returns, so its run is still live then.
		 *  It is the innermost run while it runs (devRun). */
		if (DEV) {
			value = devRun(node, fn, value);
		} else {
			value = fn(value);
		}
		/** No next step: the callback made no suspend. */
		if (!isHolding(node)) {
			return startAsync(node, value) ? REGRET : value;
		}
		/** Callbacks and a promise give the step two ends: it fails, as
		 *  the fn's run does. The promise is let go, settled or not. */
		if (isThenable(value)) {
			throw twoEnds(value);
		}
	}
	return REGRET;
}

/**
 * What a run, or a step, queued so far: writes, disposals, and what
 * waits for them. Only grows while a fn or a step runs.
 * @returns {number}
 */
function queuedWork() {
	return pendingWork() + LATER_COUNT;
}

/**
 * Runs a drained queue of steps, pairs [node, time, ...]: each whose run
 * is still live and suspended, with the delivery held for it. A step
 * that is over leaves the fiber alone: a re-run or a disposal cleared
 * it, and a new activation may hold its own. What the steps queue goes
 * to the other queue, and the drained one is the spare after (runSteps).
 * @param {Array<AsyncReceiver | number>} steps
 * @param {number} count
 * @returns {void}
 */
function drainSteps(steps, count) {
	for (let i = 0; i < count; i += 2) {
		let node = /** @type {AsyncReceiver} */(steps[i]);
		let time = /** @type {number} */(steps[i + 1]);
		steps[i] = null;
		if (isLive(node, time) && node._flag & FLAG_SUSPEND) {
			try {
				relay(node, time);
			} catch (err) {
				collect(err);
			}
		}
	}
}

/**
 * The error of a run, a step or a post that suspended with callbacks
 * and also returned a promise: it has two ends, and fails. The promise
 * is let go, settled or not, with handlers, so that a rejection is not
 * unhandled.
 * @param {!IThenable<*>} promise
 * @returns {Error}
 */
function twoEnds(promise) {
	quiet(promise);
	return new Error(SUSPEND_ASYNC);
}

/**
 * Lets a thenable go, settled or not: a rejection is no unhandled one.
 * @param {!IThenable<*>} thenable
 * @returns {void}
 */
function quiet(thenable) {
	try {
		thenable.then(NOOP, NOOP);
	} catch (err) { }
}

/**
 * Drops what a step that threw had started: a delivery held for it, and
 * its waits on the senders of its next step.
 * @param {AsyncReceiver} node
 * @returns {void}
 */
function dropStep(node) {
	unhold(node);
	if (node._fib !== null) {
		clearFiber(node._fib, node);
	}
	node._flag &= ~(FLAG_SUSPEND | FLAG_BLOCKED);
}

/* Fibers: who waits on whom. */

/**
 * Ends the previous activation's async state before a re-run: aborts
 * its controller, drops its deferred reads and the copies its steps
 * linked (settleDeps), and unbinds its waits,
 * abandoning an array wait (FLAG_BLOCKED) and a callback's step with
 * them. Used by a re-run, and by the disposal of a task or spawn.
 * @param {AsyncReceiver} node
 * @returns {void}
 */
function resetFiber(node) {
	let fiber = node._fib;
	/** A run that loaded may have linked a dep twice, and never settled
	 *  to drop the copy: the re-run's sweep counts each read once. */
	if (node._flag & FLAG_LINKED) {
		settleDeps(node);
	}
	/** Kept, aborted, for the cleanups that run next: controller()
	 *  replaces it in the next run. */
	if (fiber._controller !== null) {
		abortCtrl(node);
	}
	clearFiber(fiber, node);
	node._flag &= ~FLAG_BLOCKED;
}

/**
 * Aborts the controller of the node's run, if it has one: for a re-run
 * or a disposal (resetFiber), and for a lazy task's run that went
 * stale while loading. That run's answer is dropped anyway; its
 * cleanups and finalizers wait for the re-run or the disposal, which
 * keep their order, and find the controller aborted already. An abort
 * listener sees it aborted too: controller() gives it a new one. Both
 * callers pass a node that has run, so it has a fiber.
 * @param {AsyncReceiver} node
 * @returns {void}
 */
function abortCtrl(node) {
	let ctrl = node._fib._controller;
	if (ctrl !== null && !ctrl.signal.aborted) {
		let flag = node._flag;
		node._flag = flag | FLAG_CLEANING;
		ctrl.abort();
		node._flag &= flag | ~FLAG_CLEANING;
	}
}

/**
 * Creates a two-way binding between a waiter and a task. Stores the
 * task in the waiter's responds list and the waiter in the task's
 * waiters, which resume it once the task settles (resumeWaiters).
 * @param {AsyncReceiver} waiter
 * @param {Compute} task
 * @returns {void}
 */
function send(waiter, task) {
	let waiterCh = waiter._fiber();
	let responderCh = task._fiber();
	if (responderCh._wait1 === null) {
		responderCh._wait1 = waiter;
	} else if (responderCh._waiters === null) {
		responderCh._waiters = [waiter];
	} else {
		responderCh._waiters.push(waiter);
	}
	if (waiterCh._res1 === null) {
		waiterCh._res1 = task;
	} else if (waiterCh._responds === null) {
		waiterCh._responds = [task];
	} else {
		waiterCh._responds.push(task);
	}
}

/**
 * Whether `task` waits on `node`, directly or through the tasks it
 * waits on. Waiting on `task` from `node` would then close a cycle that
 * never settles. Only a node that others wait on can be
 * reached, so any other, a spawn always, costs one check. Every wait
 * is checked here before it is bound, so the waits form no cycle of
 * their own and the walk ends; FLAG_VISIT skips a task reached twice.
 * A task reached past the first is one a waiter is listed in, so it
 * has a fiber. WALK is the walk's queue, and then what it unmarks: the
 * walk runs no code of anyone's, so it never nests.
 * @param {Compute} task
 * @param {AsyncReceiver} node
 * @returns {boolean}
 */
function waitsOn(task, node) {
	let fiber = task._fib;
	if (
		!hasWaiters(node) ||
		fiber === null ||
		(fiber._res1 === null && fiber._responds === null)
	) {
		return false;
	}
	let found = false;
	let list = WALK;
	let count = 1;
	list[0] = task;
	for (let i = 0; i < count; i++) {
		let next = /** @type {ICompute} */(list[i]);
		if (next === node) {
			found = true;
			break;
		}
		if (next._flag & FLAG_VISIT) {
			continue;
		}
		next._flag |= FLAG_VISIT;
		let res = next._fib._res1;
		if (res !== null) {
			list[count++] = res;
		}
		let responds = next._fib._responds;
		if (responds !== null) {
			for (let j = 0; j < responds.length; j++) {
				list[count++] = responds[j];
			}
		}
	}
	for (let i = 0; i < count; i++) {
		/** @type {ICompute} */(list[i])._flag &= ~FLAG_VISIT;
		list[i] = null;
	}
	return found;
}

/**
 * Removes one entry of a waiter from a responder's waiters: _wait1
 * takes the last of _waiters when it goes, and an entry in _waiters
 * the last one's place. _waiters is nulled once empty.
 * @param {AsyncSender} responder
 * @param {AsyncReceiver} waiter
 * @returns {void}
 */
function removeWaiter(responder, waiter) {
	let fiber = responder._fib;
	let waiters = fiber._waiters;
	if (fiber._wait1 === waiter) {
		fiber._wait1 = waiters === null ? null : /** @type {AsyncReceiver} */(waiters.pop());
	} else if (waiters !== null) {
		for (let i = 0; i < waiters.length; i++) {
			if (waiters[i] === waiter) {
				let last = /** @type {AsyncReceiver} */(waiters.pop());
				if (i < waiters.length) {
					waiters[i] = last;
				}
				break;
			}
		}
	}
	if (waiters !== null && waiters.length === 0) {
		fiber._waiters = null;
	}
}

/**
 * Removes this waiter from all responders it's waiting on.
 * @param {IFiber} fiber
 * @param {AsyncReceiver} waiter
 * @returns {void}
 */
function clearFiber(fiber, waiter) {
	/** Its wait ends: what answers it later finds it over, and its steps
	 *  go with it. A held delivery goes too: a re-run, a disposal and a
	 *  dropped step drop it anyway. */
	fiber._wseq = 0;
	fiber._step = REGRET;
	fiber._arg = null;
	let res = fiber._res1;
	if (res !== null) {
		fiber._res1 = null;
		removeWaiter(res, waiter);
	}
	let responds = fiber._responds;
	if (responds !== null) {
		fiber._responds = null;
		for (let i = 0; i < responds.length; i++) {
			removeWaiter(responds[i], waiter);
		}
	}
}

/**
 * Clears an waiter's back-reference to a responder: _res1, or its
 * entry in _responds, which the last entry takes the place of. Nothing
 * depends on their order, and a run that waits again and again in one
 * activation leaves no holes behind.
 * @param {AsyncReceiver} waiter
 * @param {Compute} responder
 */
function clearRespond(waiter, responder) {
	let waiterCh = waiter._fib;
	if (waiterCh._res1 === responder) {
		waiterCh._res1 = null;
	} else if (waiterCh._responds !== null) {
		unlist(waiterCh._responds, responder);
	}
}

/**
 * Rejects every waiter of a responder that is being disposed. The list
 * is detached and every waiter's link back to the responder cleared
 * first, so nothing a reject does can reach the list. The rejections
 * are steps (later): every dispose runs inside a flush or a
 * transaction, whose flush delivers them once the disposal has
 * finished. Each carries the waiter's wait, so a waiter that waits on
 * something else by then never sees it.
 * @param {Compute} responder
 * @param {Resolver} responderCh
 * @param {Defect} error
 * @returns {void}
 */
function rejectWaiters(responder, responderCh, error) {
	let waiters = responderCh._waiters;
	rejectLater(/** @type {AsyncReceiver} */(responderCh._wait1), error, responder, -1);
	responderCh._wait1 = responderCh._waiters = null;
	for (let i = 0; waiters !== null && i < waiters.length; i++) {
		rejectLater(waiters[i], error, responder, -1);
	}
}

/**
 * Queues one rejection of rejectWaiters() (seq -1), and delivers it
 * once the teardown that queued it has finished: a waiter whose wait
 * has ended since never sees it, and one disposed since doesn't wake.
 * @param {AsyncReceiver} waiter
 * @param {Defect} error
 * @param {Compute} task
 * @param {number} seq - the waiter's wait, or -1 to queue it
 * @returns {void}
 */
function rejectLater(waiter, error, task, seq) {
	if (seq === -1) {
		clearRespond(waiter, task);
		later(rejectLater, waiter, error, task, waiter._fib._wseq);
	} else if (isWaiting(waiter, seq)) {
		wake(waiter, task, error, true);
	}
}

/**
 * Whether the waiter's wait is still `seq`: a disposal drops its fiber.
 * @param {AsyncReceiver} waiter
 * @param {number} seq
 * @returns {boolean}
 */
function isWaiting(waiter, seq) {
	let fiber = waiter._fib;
	return seq !== 0 && fiber !== null && fiber._wseq === seq;
}

/**
 * @this {Context}
 * @param {Disposer=} node
 * @param {boolean=} force
 * @returns {void}
 */
TaskContextProto.dispose = SpawnContextProto.dispose = function (node, force) {
	if (DEV) {
		checkCurrent(this);
	}
	ctxNode(this).dispose(node, force);
};

/* Shields: c.shield(). */

/**
 * Ends the shield of `node`'s activation, which has completed. A node on the path that is left unlocked is
 * freed, and what it deferred is replayed. Does nothing if the node has
 * no lock of its own.
 * @param {Effect | Subscribe} node
 * @returns {void}
 */
function unshield(node) {
	if (freeLock(node)) {
		replay(node);
	}
}

/**
 * Locks `node` and every owner above it. The walk stops at a root,
 * which has no owner, or at the global `c`, which is no owner.
 * @param {Owner} node
 * @returns {void}
 */
function lockPath(node) {
	for (let next = node; next !== null && isOwner(next); next = next._owner) {
		next._flag |= FLAG_SHIELD;
	}
}

/**
 * Shields `node`: locks the path from it up.
 * @param {Effect} node
 * @returns {void}
 */
function lock(node) {
	LOCKS.push(node);
	lockPath(node);
}

/**
 * Takes the shield at `i` off LOCKS, and off its path. The caller locks
 * again what the others lock (lockAll).
 * @param {number} i
 * @returns {void}
 */
function unlock(i) {
	unlockPath(LOCKS.splice(i, 1)[0]);
}

/**
 * Takes `node`'s shield off, if it has one.
 * @param {Owner | Receiver} node
 * @returns {boolean} whether it had one
 */
function freeLock(node) {
	let i = LOCKS.indexOf(/** @type {Effect} */(node));
	if (i === -1) {
		return false;
	}
	unlock(i);
	lockAll();
	return true;
}

/**
 * Unlocks `node` and every owner above it.
 * @param {Owner | null} node
 * @returns {void}
 */
function unlockPath(node) {
	for (let next = node; next !== null && isOwner(next); next = next._owner) {
		next._flag &= ~FLAG_SHIELD;
	}
}

/**
 * Locks again what the shields that remain lock: off the path just
 * unlocked, that changes nothing. Only a few are ever active.
 * @returns {void}
 */
function lockAll() {
	for (let i = 0; i < LOCKS.length; i++) {
		lockPath(LOCKS[i]);
	}
}

/**
 * Replays what the released shields deferred, on the path from `node`
 * up. The nodes they freed are the bottom of the path, as an owner
 * stays locked while any shield below it is active. The topmost freed
 * node whose disposal waited is torn down, children first. Every freed
 * node above that with a deferred re-run or check is queued: an owner
 * that turns out unchanged leaves its children's to run. Unless an
 * owner further up still waits to be disposed: then its subtree stays
 * swept, and the re-runs are dropped.
 * @param {Owner | Receiver | null} node
 * @returns {void}
 */
function replay(node) {
	/** @type {Owner | Receiver | null} */
	let held = null;
	/** Under an owner that still waits to be disposed, the subtree is
	 *  swept, children made meanwhile too: the re-runs are dropped. A
	 *  locked node's owners are all locked, so the freed ones come
	 *  first. */
	let swept = false;
	let free = true;
	let next = node;
	for (; next !== null && isOwner(next); next = next._owner) {
		let flag = next._flag;
		if (flag & FLAG_SHIELD) {
			free = false;
		}
		if (flag & FLAG_HELD) {
			if (!free) {
				swept = true;
				break;
			}
			held = next;
		}
	}
	next = node;
	if (held !== null) {
		next = held._owner;
		disposeHeld(held);
	}
	if (!swept) {
		let queued = false;
		for (; next !== null && isOwner(next) && !(next._flag & FLAG_SHIELD); next = next._owner) {
			if (next._flag & (FLAG_STALE | FLAG_PENDING)) {
				/** @type {Effect} */(next)._receive();
				queued = true;
			}
		}
		if (queued) {
			flush();
		}
	}
}

/**
 * Tears down a node whose disposal waited for its shields. Its owner
 * may live on, so the node leaves the owner's children: the owner's own
 * teardown must not dispose it a second time. What the teardown throws
 * goes up the owners above it.
 * @param {Disposer} node
 * @returns {void}
 */
function disposeHeld(node) {
	let owner = node._owner;
	/** Read first: the teardown clears the flags. */
	let failed = (node._flag & FLAG_FAILED) !== 0;
	let error;
	try {
		error = node._dispose();
	} finally {
		if (owner !== null && isOwner(owner)) {
			purge(owner);
		}
	}
	/** A failed node's handlers were asked about its run's error: its
	 *  teardown's goes to the caller, after it, as endRun() sends it. */
	if (failed) {
		suppress(error);
	} else if (error !== null) {
		raise(owner, error);
	}
}

/**
 * Ends every shield under `node`, its own included: each is counted
 * off, so `node` is unlocked, and a disposal that waited under it is
 * marked for its teardown to take.
 * @param {Owner} node
 * @returns {void}
 */
function endShields(node) {
	for (let i = LOCKS.length - 1; i >= 0; i--) {
		let next = /** @type {Owner | null} */(LOCKS[i]);
		while (next !== null && next !== node) {
			next = next._owner;
		}
		if (next === node) {
			unlock(i);
		}
	}
	lockAll();
}

/**
 * The queue of waitsOn()'s walk, which runs no code of anyone's, so
 * never nests. Kept empty between walks.
 * @type {Array<ICompute>}
 */
var WALK = [];

/* The hooks the engine calls: the async halves of its runs, disposals
 * and drains. */

/**
 * The async end of a task's run, called by Compute._update with the
 * run's result. Callbacks and a promise give the run two ends: it fails,
 * as a throw in the fn does, and the promise is let go, settled or not.
 * What a callback delivered while the fn ran ends the run, and the fn's
 * return value is ignored: a callback runs now, links its reads as it
 * makes them, and the steps it continues with run too (runStep).
 * @param {Compute} node
 * @param {*} value
 * @param {number} state The flags after the run.
 * @param {number} flag The flags before the run.
 * @param {number} time
 * @param {number} base The work queued when the run began (queuedWork).
 * @returns {*} The run's value, or REGRET when it is loading from here on.
 */
function runTask(node, value, state, flag, time, base) {
	if (state & FLAG_CALLBACK && isThenable(value)) {
		value = failRun(node, twoEnds(/** @type {!IThenable<*>} */(value)));
		state = node._flag;
	}
	if (state & FLAG_CALLBACK) {
		try {
			value = runStep(node, base);
		} catch (err) {
			value = failRun(node, err);
		}
		/** Nothing delivered yet, or a step waits: loading from here on.
		 *  Like the promise path, the settle that ends loading notifies
		 *  even if it resolves to the seed. */
		if (value === REGRET) {
			node._flag = (node._flag | FLAG_LOADING) & ~FLAG_CALLBACK;
			startedLoading(node, flag, time);
			return REGRET;
		}
		/** The run never started loading: runStep marked it loading only
		 *  for the steps, so it ends as a sync run does. The steps link as
		 *  they read, and may link a dep twice: settleDeps drops the copy. */
		node._flag &= ~(FLAG_LOADING | FLAG_CALLBACK | FLAG_SOFT);
		if (node._flag & FLAG_LINKED) {
			settleDeps(node);
		}
	} else if (startAsync(node, value)) {
		startedLoading(node, flag, time);
		return REGRET;
	}
	return value;
}

/**
 * The async end of a spawn's run, called by Effect._update with the
 * run's result. Callbacks and a promise give the run two ends: it fails,
 * as a throw in the fn does (abortRun).
 * @param {Effect} node
 * @param {*} value
 * @param {number} flag The flags after the run.
 * @param {number} base The work queued when the run began (queuedWork).
 * @returns {boolean} Whether the run is loading from here on.
 */
function runSpawn(node, value, flag, base) {
	if (flag & FLAG_CALLBACK) {
		if (isThenable(value)) {
			throw twoEnds(/** @type {!IThenable<*>} */(value));
		}
		/** Loading from here on, until the callback delivers. */
		node._flag = (flag | FLAG_LOADING) & ~FLAG_CALLBACK;
		settleHeldEffect(node, base);
		return true;
	}
	return startAsync(node, value);
}

/**
 * A disposed task's fiber: its activation is dropped, and the nodes that
 * wait on it are rejected.
 * @param {Compute} node
 * @returns {void}
 */
function dropFiber(node) {
	resetFiber(node);
	let fiber = node._fib;
	if (fiber._wait1 !== null) {
		rejectWaiters(node, fiber, new Defect(new Error("Awaited task was disposed"), PANIC));
	}
}

/**
 * A forced disposal of a shielded owner (forceDispose): its shields end,
 * it is disposed now, and an owner above that this frees replays its own
 * deferred request.
 * @param {Owner} node
 * @returns {void}
 */
function forceShield(node) {
	let owner = node._owner;
	endShields(node);
	disposeHeld(node);
	if (owner !== null) {
		replay(owner);
	}
}

/* The context methods that a task's and a spawn's context share with
 * the nodes. */
TaskContextProto.batch = SpawnContextProto.batch = ClockProto.batch;
TaskContextProto.guard = SpawnContextProto.guard = ComputeProto.guard;
TaskContextProto.error = SpawnContextProto.error = ClockProto.error;
SpawnContextProto.fatal = EffectProto.fatal;

install({
	_writeTask: writeTask,
	_drainSteps: drainSteps,
	_resetFiber: resetFiber,
	_queuedWork: queuedWork,
	_enterTask: enterTask,
	_enterSpawn: enterSpawn,
	_runTask: runTask,
	_runSpawn: runSpawn,
	_settleNotify: settleNotify,
	_dropFiber: dropFiber,
	_wakeLog: wakeLog,
	_unshield: unshield,
	_forceShield: forceShield,
	_dropStep: dropStep,
	_endShields: endShields,
	_freeLock: freeLock,
	_replay: replay,
	_abortCtrl: abortCtrl
});

export {};
