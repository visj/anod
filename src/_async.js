/**
 * The async runtime: tasks, spawns, channels, suspend, posts and
 * shields. It installs itself into the engine (_core.js) when it loads,
 * and adds its methods to the engine's prototypes. The engine calls into
 * it only behind flags that this module alone sets.
 */
import {
	FLAG_ASYNC,
	FLAG_BLOCKED,
	FLAG_CALLBACK,
	FLAG_CLEANING,
	FLAG_DISPOSED,
	FLAG_ERROR,
	FLAG_EQUAL,
	FLAG_DEFER,
	FLAG_REVOKE,
	FLAG_LINKED,
	FLAG_LOADING,
	FLAG_MUTABLE,
	FLAG_PENDING,
	FLAG_REJECT,
	FLAG_RUNNING,
	FLAG_SCHEDULED,
	FLAG_SETUP,
	FLAG_SOFT,
	FLAG_STALE,
	FLAG_SUSPEND,
	FLAG_TRACKING,
	FLAG_VISIT,
	PANIC,
	TYPE_SENDER
} from "./_flags.js";
import { DEV, checkCurrent, devOwn, devRun, devWritable } from "./_dev.js";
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
	IEffect,
	ISubscribe,
	AsyncSender,
	AsyncReceiver,
	IArrayWait,
	Husk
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
	addHook,
	clearHooks,
	clockSet,
	clockTouch,
	collect,
	defect,
	endDefers,
	endRun,
	failRun,
	failed,
	failure,
	flush,
	flushing,
	hasWaiters,
	idle,
	install,
	isActive,
	keepPrev,
	link,
	loadingChanged,
	makeCompute,
	makeEffect,
	needsUpdate,
	notify,
	now,
	peek,
	pendingWork,
	postSettle,
	pull,
	queueCompute,
	queueLate,
	queueStep,
	removeDep,
	runOf,
	tick,
	track,
	transact,
	unlist
} = CORE;

/**
 * Thrown when the callback form of suspend() follows another suspend()
 * in the same activation.
 * @const {string}
 */
var SUSPEND_TWICE = "Cannot call suspend() on a node that is already suspended";

/**
 * What a run, a step or a post fails with when it suspends and returns
 * a thenable too: it would have two ends.
 * @const {string}
 */
var SUSPEND_ASYNC = "Cannot both suspend() and return a thenable";

/**
 * What a task's fn or step fails with when it suspends and returns a
 * value too: its step settles the run, so the value has no meaning. At
 * run time c.suspend() returns undefined, so returning the step, or
 * nothing, is how a run that suspends ends.
 * @const {string}
 */
var SUSPEND_VALUE = "Cannot both suspend() and return a value";

/**
 * Thrown by suspend() in a compute or an effect: only a task and a spawn
 * wait, the callback form included.
 * @const {string}
 */
var SUSPEND_SYNC = "Cannot suspend() in a compute or an effect: use a task or a spawn";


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
 * @const @type {!Array<number>}
 */
var WSEQS = [];

/** @type {number} */
var WSEQ_TOP = 0;

/**
 * The async state of a task or spawn, held in its _fib field. Created
 * by fiberOf() on first use: every run of a task or spawn makes one,
 * for its context (enterTask).
 * A channel, which never runs, needs one only for its waiters: its post
 * log is in its _log.
 * @constructor
 * @implements {IFiber}
 */
function Fiber() {
	/** @type {ICompute | null} The first task the node waits on: a run
	 *  usually waits on one at a time, which then allocates nothing. */
	this._res1 = null;
	/** @type {Array<!ICompute> | null} The tasks it waits on besides _res1. */
	this._responds = null;
	/** @type {AsyncReceiver | null} The first node that waits on this
	 *  task: one usually does, which then allocates nothing. */
	this._wait1 = null;
	/** @type {Array<!AsyncReceiver> | null} The nodes that wait on it besides _wait1. */
	this._waiters = null;
	/**
	 * @type {number} The node's own wait, while it has one: a number no
	 *  other wait gets (WAITS), 0 once it has ended. A run waits on one
	 *  thing at a time, so this is all a task needs to know of a waiter:
	 *  a settle takes it when it detaches its waiters, and resumes one
	 *  only if its wait is still the same (resumeWaiters).
	 */
	this._wseq = 0;
	/** @type {IArrayWait | null} The state of its array waits, kept for the next. */
	this._arr = null;
	/** @type {number} The node's activation, as runOf() reads it: the time its run started, or a write took its place. */
	this._run = 0;
	if (DEV) {
		/** @type {Context | null} The current activation's context, in
		 *  the development build only: production has no contexts. */
		this._ctx = null;
	}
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
	/** @type {Defect | null} What c.reject() gave in the fn or the step
	 *  that runs, until it returns and the run fails with it (rejectRun). */
	this._err = null;
}

/**
 * The `c` of one activation of a task, in the development build only.
 * Its methods are the node's, and call them on the node while the
 * activation lasts. Once it has ended, when the node runs again, a write
 * takes the place of its load, or the node is disposed, `_node` is null,
 * and the context throws ENDED: a listener that kept it is told, at its
 * next use of it. Its teardown still has it: a cleanup may write through
 * it. In production, and for a sync compute or effect in both, `c` is
 * the node itself.
 * @constructor
 * @implements {Context}
 * @implements {anod.TaskReader}
 * @param {!ICompute} node
 */
function TaskContext(node) {
	/** @type {ICompute | null} Null once the activation has ended. */
	this._node = node;
}

/**
 * The `c` of one activation of a spawn, as TaskContext is a task's.
 * @constructor
 * @implements {Context}
 * @implements {anod.SpawnReader}
 * @param {!IEffect} node
 */
function SpawnContext(node) {
	/** @type {IEffect | null} Null once the activation has ended. */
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
 * @param {ICompute | null} target - the channel
 */
function Post(target) {
	/**
	 * @type {number} FLAG_RUNNING while the fn or a step runs,
	 *  FLAG_SUSPEND while its request is open, and FLAG_ERROR once it has
	 *  failed: its settle is handed the error.
	 */
	this._flag = FLAG_RUNNING;
	/**
	 * @type {ICompute | null} The channel it posts to: what it writes there
	 *  is shown until it settles, and its failure is the channel's error.
	 *  Null once it has settled, or if it has none.
	 */
	this._target = target;
	/** @type {number} Its place among the posts: they send in this order. */
	this._time = ++POSTS;
	/** @type {Array<*> | null} What it wrote to its channel this tick, until it commits them. */
	this._pending = null;
	/** @type {*} Its request, until its turn to send it: REGRET when it
	 *  has none, as null is a value to send. */
	this._send = REGRET;
	/** @type {Function | null} The request's onResolve step, if any. */
	this._resolve = null;
	/** @type {Function | null} */
	this._reject = null;
}

var PostProto = Post.prototype;

ComputeProto._readAsync = EffectProto._readAsync = _readAsync;

/**
 * c.task(fn) and c.task(dep, fn).
 * @this {!Owner}
 * @param {?} depOrFn
 * @param {?=} fnOrSeed
 * @param {?=} optsOrSeed
 * @param {?=} opts
 * @returns {!ICompute}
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
 * @this {!Object}
 * @template T
 * @param {T} value
 * @returns {!ICompute<T>}
 */
function channel(value) {
	if (DEV) {
		checkCurrent(this);
	}
	let node = new Compute(keepPrev, FLAG_ASYNC, null, value);
	if (DEV) {
		devWritable(node);
	}
	/** It never runs: no owner, no deps, and its fn keeps the value. */
	node._flag = FLAG_ASYNC;
	return node;
}

/** Root and Effect inherit it from Clock; a compute's context has it too. */
ClockProto.channel = ComputeProto.channel = channel;

/**
 * @this {!Owner}
 * @param {?} depOrFn
 * @param {?=} fnOrOpts
 * @param {?=} optsOrArgs
 * @param {?=} args
 * @returns {!IEffect}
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
 * @this {!Receiver}
 * @param {!Sender<T>} sender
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
 * Each write lands in the order it was made among the tick's writes,
 * plain and async: a signal's, a touch, a post's place and its writes,
 * a settle (postSettle). What it sets off that runs user code, a
 * superseded load's cleanups and the waiters it resumes, runs once
 * every write has landed (queueStep). An updater is kept, and
 * runs when its write lands, on the value the task holds then: not at
 * the call, as a signal's does. While posts hold writes in a channel's
 * log, a write to it goes into the log as it is, and is replayed with
 * them, so it is applied over the server's answer to a post, not over
 * the post's guess.
 * @template T
 * @param {!ICompute<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function writeTask(node, value) {
	postSettle(node, commitTask, value);
	if (idle()) {
		flush();
	}
}

/**
 * @param {!AsyncReceiver} node
 * @param {!Array<?>} args - [value, time, failed]
 * @returns {void}
 */
function settleArgs(node, args) {
	settleIf(node, args[0], args[1], args[2]);
}

/**
 * Lands one write to a task, in its place among the tick's writes. It
 * replaces an error. A load in flight started before the write, so the
 * write takes its place (supersede), and the task's waiters resume with
 * the value (settleTask). On a channel that holds the writes of posts,
 * the write joins their order, settled already: it shows at once, and is
 * the channel's value for good once the posts before it have settled.
 * @template T
 * @param {!ICompute<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function commitTask(node, value) {
	let flag = node._flag;
	if (flag & FLAG_DISPOSED) {
		return;
	}
	let log = node._log;
	if (node._fn === keepPrev && log !== null) {
		log.push(null, value);
		let i = log.length - 2;
		refold(node, log, false);
		/** A write ends an error the channel holds; an updater that threw
		 *  wrote nothing, and leaves it (endFault). */
		if (flag & FLAG_ERROR && log[i + 1] !== keep) {
			endFault(node);
		}
		return;
	}
	/** An updater, on the value the task holds: one that throws writes
	 *  nothing. It may have disposed the task. */
	if (typeof value === "function") {
		let current = node._value;
		value = value(current instanceof Fault ? /** @type {!Fault} */(current)._val : current);
		flag = node._flag;
		if (flag & FLAG_DISPOSED) {
			return;
		}
	}
	let loading = (flag & FLAG_LOADING) !== 0;
	/** Its readers' value dates from before the load it ends. */
	let since = loading ? runOf(node) : Infinity;
	if (loading) {
		supersede(node);
		flag = node._flag;
	}
	node._flag = flag & ~FLAG_ERROR;
	/** A load the write ends is a change of loading, told to the readers
	 *  of c.loading(); the value is a change only if it is another. */
	let changed = (flag & FLAG_ERROR) !== 0 || node._value !== value;
	if (changed) {
		node._value = value;
		node._ctime = now();
	}
	if (loading) {
		loadingChanged(node);
	}
	settleTask(node, changed, since);
}

/**
 * Tells the readers and the waiters of a task that it holds a value
 * now, after a write or once its log has ended. A task that is stale or
 * pending settles nothing, as nowhere else: it runs again, and its
 * waiters wait for that run. A pending one is run too, without the
 * check: a check that finds no change would leave its waiters waiting.
 * @param {!ICompute} task
 * @param {boolean} changed - whether its readers are told
 * @param {number} since - see settleNotify
 * @returns {void}
 */
function settleTask(task, changed, since) {
	let flag = task._flag;
	if (flag & (FLAG_STALE | FLAG_PENDING)) {
		task._flag = flag | FLAG_STALE;
		if (changed) {
			notify(task, FLAG_STALE);
		}
		task._receive(NOTIFY_DEPTH);
	} else if (hasWaiters(task)) {
		settleNotify(task, !changed, false, since);
	} else if (changed) {
		notify(task, FLAG_STALE);
	}
}

/**
 * Ends the activation of a task that is in flight, for a write that
 * takes its place: its waits are dropped, its revoke hooks, deferred fns
 * and cleanups run, and a new activation number makes
 * what it delivers later stale. The task's own waiters stay.
 * @param {!ICompute} node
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
	/** The activation ends now, in the write's place among the tick's
	 *  writes; its hooks are user code, and run once every write has
	 *  landed, as a reaction (clearHusk), so they see the whole tick.
	 *  Its context ends after them, as a re-run's does, and the node's
	 *  next activation gets a new one meanwhile. A task has no recover
	 *  handlers: the husk takes all its hooks. */
	if (node._hooks !== null) {
		/** A task owns no children: _owned is the prototype's null, and
		 *  stays so, as writing it would give the node a new shape. */
		let husk = /** @type {!Husk} */ ({ _flag: node._flag & (FLAG_DEFER | FLAG_REVOKE), _hooks: node._hooks, _owned: null, _node: node, _run: runOf(node) });
		node._hooks = null;
		node._flag &= ~(FLAG_DEFER | FLAG_REVOKE);
		if (DEV) {
			/** The husk ends the context after the hooks it takes. */
			let fiber = node._fib;
			husk._ctx = fiber !== null ? fiber._ctx : null;
			if (fiber !== null) {
				fiber._ctx = null;
			}
		}
		queueStep(clearHusk, husk);
	} else if (DEV) {
		CORE.endContext(node);
	}
	node._flag &= ~(FLAG_LOADING | FLAG_SOFT | FLAG_REJECT);
	/** The cleanups ran at this time, and the activation it replaces may
	 *  have started at it. */
	let time = (node._time = tick());
	if (node._fib !== null) {
		node._fib._run = time;
	}
}

/**
 * Runs the hooks of an activation a write took the place of, and tears
 * down what it owned (supersede).
 * @param {!Husk} husk - their hooks, kinds and children, off the node
 * @returns {void}
 */
function clearHusk(husk) {
	/** Its hooks get its own run's number from c.version(), as a re-run's
	 *  cleanups do, though the node has a new one by now. */
	let fiber = husk._node._fib;
	let run = 0;
	if (fiber !== null) {
		run = fiber._run;
		fiber._run = husk._run;
	}
	let error = clearHooks(husk);
	if (fiber !== null && husk._node._fib === fiber) {
		fiber._run = run;
	}
	if (DEV && husk._ctx !== null) {
		husk._ctx._node = null;
	}
	if (error !== null) {
		collect(error);
	}
}

/**
 * Settles an async compute. Clears loading, resolves waiters, notifies
 * subscribers, and re-runs if a change arrived while a soft shield held
 * the run. It only settles a loading run: its end is a change of
 * loading, which the readers of c.loading() always hear. The value is
 * a change as a sync result's is, so c.equal() has its say there.
 * Handles both value and error: when FLAG_REJECT is set, by c.reject()
 * or by _error(), the value is treated as an error. FLAG_ERROR before
 * the call is the last run's error, which the settle replaces.
 * @template T
 * @this {!ICompute}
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
	let failed = (flag & FLAG_ERROR) !== 0;
	if (failed) {
		last = last._val;
		flag &= ~FLAG_ERROR;
	}
	if (flag & FLAG_REJECT) {
		flag = (flag | FLAG_ERROR) & ~FLAG_REJECT;
	}
	/** The activation ends: a stable task's first one ends its setup,
	 *  unless it failed, and a soft shield ends with it. */
	this._flag = flag & ~(FLAG_LOADING | FLAG_SOFT | (flag & FLAG_ERROR ? 0 : FLAG_SETUP));

	if (flag & (FLAG_DEFER | FLAG_REVOKE)) {
		value = endDefers(this, value);
		flag |= this._flag & FLAG_ERROR;
	}

	/** Only a loading run settles here: its end is a change of loading,
	 *  for the readers of c.loading(). The value is a change if it fails
	 *  or ends a failure, or as for a sync result: another value, unless
	 *  c.equal() says it is the same, or the same one c.equal(false)
	 *  says changed. */
	let changed = failed || (flag & FLAG_ERROR) !== 0 || (value !== last ? !(flag & FLAG_EQUAL) : (flag & FLAG_MUTABLE) !== 0);
	this._value = flag & FLAG_ERROR ? new Fault(/** @type {!Defect} */(value), last) : value;

	/** Outside a drain, the flush() below starts the pass at TIME + 1.
	 *  Inside one (a queued settle), that flush() returns at once, and
	 *  the readers re-run in the current pass, at TIME. */
	let stamp = flushing() ? now() : now() + 1;
	if (changed) {
		this._ctime = stamp;
	}
	loadingChanged(this);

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
		settleNotify(this, !changed, false, time);
	} else if (changed) {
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

	/** The held re-run, once its readers have seen the settle: at
	 *  idle, after the flush above; in a drain, where that flush
	 *  returned at once, after the drain (queueLate). */
	if (stale) {
		if (flushing()) {
			queueLate(rerunSoft, this, time);
		} else {
			rerunSoft(this, time);
			flush();
		}
	}
};

/**
 * A soft-shielded task's held re-run (_settle). It is queued, as a fn
 * must never run while idle, and its readers are told, as by _receive:
 * they see it start loading again. Unless it was disposed, or a reader
 * ran it again already.
 * @param {!ICompute} node
 * @param {number} time - the run that settled
 * @returns {void}
 */
function rerunSoft(node, time) {
	if (isLive(node, time)) {
		node._flag |= FLAG_STALE;
		queueCompute(node);
		notify(node, FLAG_PENDING);
	}
}

/**
 * Settles an async effect. Clears loading, checks deferred deps, and
 * re-runs if a soft shield held a change back. When FLAG_ERROR is set before calling, treats
 * the value as an error: attempts recovery, disposes if
 * unrecoverable.
 * @this {!IEffect}
 * @param {*=} err
 */
EffectProto._settle = function (err) {
	let flag = this._flag;
	/** The activation ends: a stable spawn's first one ends its setup,
	 *  unless it failed, and a soft shield ends with it. */
	this._flag &= ~(FLAG_LOADING | FLAG_SUSPEND | FLAG_SOFT | (flag & FLAG_ERROR ? 0 : FLAG_SETUP));

	/** A deferred fn that throws fails a run that settled without an
	 *  error; a failed run keeps its own. */
	if (flag & (FLAG_DEFER | FLAG_REVOKE)) {
		err = endDefers(this, err);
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
		 *  the settle runs in, as a disposal's error is (escalate), to
		 *  whoever started it: a settle at idle is a transaction of its
		 *  own, so it goes to whoever called resolve(), or to the
		 *  thenable's then(). */
		err = endRun(this, /** @type {!Defect} */(err));
		if (err !== null) {
			collect(err);
		}
	}
	/** A change that a soft shield held back runs it again now, after a
	 *  failure its own handler took too. A disposed node has no flags
	 *  left to run it. */
	if (flag & FLAG_SOFT && this._flag & (FLAG_STALE | FLAG_PENDING)) {
		this._receive();
		flush();
	}
};

/**
 * Shields the current activation: while the run loads, its own re-run
 * waits, and follows once it settles or fails. Its disposal does not
 * wait, nor does an owner that runs again, which disposes it. A sync
 * run has nothing to hold back.
 * @this {!AsyncReceiver | !Context}
 * @returns {void}
 */
function shield() {
	if (DEV) {
		checkCurrent(this);
	}
	let node = DEV ? CORE.nodeOf(this) : this;
	let flag = node._flag;
	/** Outside an activation, from a context kept after its sync run
	 *  ended or after its disposal, there is nothing to shield. */
	if (flag & (FLAG_RUNNING | FLAG_LOADING) && flag & FLAG_ASYNC) {
		node._flag = flag | FLAG_SOFT;
	}
}

ComputeProto.shield = EffectProto.shield = shield;

/**
 * Registers a revoke hook on the node's activation: it runs if a re-run
 * or a disposal ends the activation before it settles, or the run of a
 * lazy task goes stale while it loads, before the deferred fns and the
 * cleanups. An activation that settles drops its revoke hooks unrun.
 * Registered once the activation has settled, fn can never run, and is
 * dropped. Disposed, or in a teardown, fn runs at once (addHook).
 * @this {!AsyncReceiver}
 * @param {function(): void} fn
 * @returns {void}
 */
function revoke(fn) {
	if (DEV) {
		checkCurrent(this);
	}
	if (this._flag & (FLAG_RUNNING | FLAG_LOADING | FLAG_DISPOSED | FLAG_CLEANING)) {
		addHook(this, fn, FLAG_REVOKE);
	}
}

ComputeProto.revoke = EffectProto.revoke = revoke;

/**
 * Returns the node's Fiber, allocating it into _fib on first use (see
 * Fiber). A sync node that never uses one keeps _fib null.
 * @param {!AsyncReceiver} node
 * @returns {!IFiber}
 */
function fiberOf(node) {
	let fiber = node._fib;
	if (fiber === null) {
		fiber = node._fib = new Fiber();
		/** A task's or a spawn's first run makes it (enterTask): _time
		 *  is the activation. */
		fiber._run = node._time;
	}
	return fiber;
}

/* Activation contexts: the `c` of a task's or a spawn's run. */

/**
 * Starts a task's activation, and gives the `c` of its run: the node
 * itself, or in the development build a new context, which ends the
 * one before if its teardown has not ended it already.
 * @param {!ICompute} node
 * @returns {!TaskContext | !ICompute}
 */
function enterTask(node) {
	let fiber = fiberOf(node);
	if (DEV) {
		if (fiber._ctx !== null) {
			fiber._ctx._node = null;
		}
		return (fiber._ctx = new TaskContext(node));
	}
	return node;
}

/**
 * Starts a spawn's activation, as enterTask() does a task's.
 * @param {!IEffect} node
 * @returns {!SpawnContext | !IEffect}
 */
function enterSpawn(node) {
	let fiber = fiberOf(node);
	if (DEV) {
		if (fiber._ctx !== null) {
			fiber._ctx._node = null;
		}
		return (fiber._ctx = new SpawnContext(node));
	}
	return node;
}

/**
 * The node of a task's or a spawn's context, as nodeOf(): the methods
 * only a context has read it here, where it has two shapes, not every
 * kind of node that liveOf() sees.
 * @param {!Context} ctx
 * @returns {!anod.TaskReader | !anod.SpawnReader}
 */
function ctxNode(ctx) {
	let node = ctx._node;
	if (node === null) {
		throw new Error(ENDED);
	}
	return /** @type {!anod.TaskReader | !anod.SpawnReader} */(node);
}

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
 * @this {!Owner | !Post}
 * @template A
 * @param {!ICompute} target - the channel
 * @param {function(!Post, A): *} fn
 * @param {A=} arg
 * @returns {void}
 */
function post(target, fn, arg) {
	if (DEV) {
		checkCurrent(this);
	}
	let node = DEV ? CORE.nodeOf(this) : this;
	/** A disposed node's context has ended, as for c.set() (ended). */
	if (idle() && node._flag & FLAG_DISPOSED) {
		throw new Error(ENDED);
	}
	/** Anything but a live channel is no target: its writes are plain. */
	let live = target._fn === keepPrev && !(target._flag & FLAG_DISPOSED);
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
 * @param {!Post} node
 * @param {function(!Post, A): *} fn
 * @param {A} arg
 * @returns {void}
 */
function runPost(node, fn, arg) {
	let target = node._target;
	/** Its place in the log is taken when the tick lands, in the order
	 *  the writes were made: after a plain write made before it, and
	 *  before a post its fn makes (enterPost). */
	if (target !== null) {
		postSettle(node, enterPost, null);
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
	postSettle(node, settlePost, error);
}

/**
 * c.set() in a post. In its fn or a step, a write to its channel is
 * kept in the channel's log until the post settles (guess); any other
 * write is a plain one, queued for the tick, as any write is. A step's
 * writes land together when it returns. Outside them, as from a
 * listener while the post waits, or once it is over, its context writes
 * as from outside.
 * @this {!Post}
 * @template T
 * @param {!Sender<T>} sender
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
			postSettle(this, landPost, null);
		} else {
			writes.push(value);
		}
	} else {
		clockSet(sender, value);
	}
};

/**
 * c.touch() in a post: queued for the tick, as a plain write is.
 * @this {!Post}
 * @param {!Sender} sender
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
 * @this {!Post}
 * @param {*} request
 * @param {(function(*): *)=} onResolve
 * @param {(function(!Defect): *) | null=} onReject
 * @returns {void}
 */
PostProto.suspend = function (request, onResolve, onReject) {
	if (DEV) {
		checkCurrent(this);
	}
	let flag = this._flag;
	if (flag & FLAG_SUSPEND || !(flag & FLAG_RUNNING)) {
		quietAll(request);
		throw new Error(flag & FLAG_SUSPEND ? SUSPEND_TWICE : INACTIVE);
	}
	this._flag = flag | FLAG_SUSPEND;
	this._send = request;
	/** A thenable is a request sent already, which may reject while the
	 *  post waits for its turn: it gets a handler now, so that the
	 *  rejection isn't unhandled before its turn takes it. */
	if (isThenable(request)) {
		quiet(/** @type {!IThenable<*>} */(request));
	}
	this._resolve = onResolve === void 0 ? null : onResolve;
	this._reject = onReject === void 0 ? null : onReject;
	/** Once what the step wrote has landed. */
	queueStep(sendPost, this);
};

/**
 * A post's number: posts send in this order.
 * @this {!Post}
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
 * @this {!Post}
 * @param {function(!Post): R} fn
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

ClockProto.post = PostProto.post = post;

/**
 * Lands what a post wrote to its channel in one tick: each write enters
 * the channel's log, and the channel shows it. The first lands as the
 * tick that started the post commits, and starts the channel loading,
 * which its readers are told whatever the value. A post that failed
 * since writes nothing.
 * @param {!Post} node
 * @returns {void}
 */
function landPost(node) {
	let writes = node._pending;
	node._pending = null;
	let target = node._target;
	/** A disposed channel drops its log. */
	if (writes === null || node._flag & FLAG_ERROR || target === null || target._log === null) {
		return;
	}
	for (let i = 0; i < writes.length; i++) {
		guess(node, target, writes[i]);
	}
}

/**
 * Enters a post into its channel's log, in the order the writes were
 * made, as the tick that started it lands, before the writes its fn
 * made land (landPost). The channel loads from then until every post
 * in the log has settled, which its readers are told whatever the
 * value. An error the channel holds stays: a post that starts is no
 * write. A post whose fn threw has no target, and never enters.
 * @param {!Post} node
 * @returns {void}
 */
function enterPost(node) {
	let target = node._target;
	if (target === null || target._flag & FLAG_DISPOSED) {
		return;
	}
	let log = target._log;
	if (log === null) {
		let value = target._value;
		log = target._log = [target._flag & FLAG_ERROR ? /** @type {!Fault} */(value)._val : value];
	}
	log.push(node, keep);
	if (!(target._flag & FLAG_LOADING)) {
		target._flag |= FLAG_LOADING;
		loadingChanged(target);
	}
}

/**
 * Enters one write of a post into its channel's log, and shows it. A
 * post's writes stay together, in its place: a later one, such as the
 * server's answer, lands under the writes that other posts made since.
 * A write ends an error the channel holds.
 * @param {!Post} node
 * @param {!ICompute} task
 * @param {*} write
 * @returns {void}
 */
function guess(node, task, write) {
	let log = task._log;
	let i = log.length;
	while (log[i - 2] !== node) {
		i -= 2;
	}
	log.splice(i, 0, node, write);
	refold(task, log, false);
	if (task._flag & FLAG_ERROR && log[i + 1] !== keep) {
		endFault(task);
	}
}

/**
 * Ends the error a channel holds, for a write that wrote something: the
 * value it shows is its own again, and its readers are told. An updater
 * that threw wrote nothing (keep), and leaves the error in place, posts
 * in flight or none.
 * @param {!ICompute} task
 * @returns {void}
 */
function endFault(task) {
	task._value = /** @type {!Fault} */(task._value)._val;
	task._flag &= ~FLAG_ERROR;
	task._ctime = now();
	notify(task, FLAG_STALE);
}

/**
 * The value a log holds up to index `end`: its writes over its first
 * slot, in order. An updater that throws writes nothing from then on
 * (keep), and its error is thrown by the flush, once.
 * @param {!Array<*>} log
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
 * @param {!ICompute} task
 * @param {!Array<*>} log
 * @param {boolean} changed - notify whatever the value: an error ended
 * @returns {void}
 */
function refold(task, log, changed) {
	let value = fold(log, log.length);
	/** What the updaters pulled ran at this time (see commitCompute). */
	tick();
	if (task._flag & FLAG_ERROR) {
		/** @type {!Fault} */(task._value)._val = value;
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
 * @param {!Post} node
 * @returns {boolean}
 */
function canSend(node) {
	let target = node._target;
	let log = target !== null ? target._log : null;
	return log === null || log[1] === node;
}

/**
 * Sends a post's request if it is the post's turn: calls it with its
 * resolve and reject, and adopts a promise it returns. A request that
 * throws has failed. Otherwise the request waits in _send, until a post
 * before it settles (wakeLog). A post that failed sends nothing. What
 * the post wrote in the tick lands first: a request made before the
 * write waits behind it.
 * @param {!Post} node
 * @returns {void}
 */
function sendPost(node) {
	if (node._pending !== null) {
		queueStep(sendPost, node);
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
 * @param {!Post} node
 * @returns {void}
 */
function finishPost(value, failed, node) {
	endPost(node, value, failed);
}

/**
 * @param {*} value
 * @param {boolean} failed
 * @param {!Post} node
 * @returns {void}
 */
function answerPost(value, failed, node) {
	deliverPost(node, value, failed);
}

/**
 * What a post's request answered. With callbacks, it runs the post's
 * next step; otherwise it ends the post.
 * @param {!Post} node
 * @param {*} value
 * @param {boolean} failed
 * @returns {void}
 */
function deliverPost(node, value, failed) {
	node._flag &= ~FLAG_SUSPEND;
	let onResolve = node._resolve;
	let fn = failed ? node._reject : onResolve;
	node._resolve = node._reject = null;
	/** No callback for this answer, onResolve's or onReject's: it ends
	 *  the post. */
	if (fn === null) {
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
 * @param {!Post} node
 * @param {!Function} fn
 * @param {*} value
 * @param {boolean} failed
 * @returns {void}
 */
function stepPost(node, fn, value, failed) {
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
 * @param {!Post} node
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
	postSettle(node, settlePost, failed ? value : null);
	if (idle()) {
		flush();
	}
}

/**
 * Settles a post that ended, in its place among the tick's writes, after
 * what its last step wrote, and
 * takes it out of its channel's log: its writes stay, settled, or are
 * removed if it failed. A failure is the channel's error from then on,
 * over the value it shows, until it is written again: c.error() gives
 * it, and c.get() the value with the failed writes taken back. A log with nothing left ends: the
 * channel stops loading, which its readers are told whatever the value,
 * and its waiters resume. Otherwise its readers are told of the error,
 * and the posts the log held back may send. A request that still waited
 * is never sent.
 * @param {!Post} node
 * @param {*} value - what it failed with, if it failed
 * @returns {void}
 */
function settlePost(node, value) {
	let flag = node._flag;
	let failed = (flag & FLAG_ERROR) !== 0;
	let target = node._target;
	let log = target !== null ? target._log : null;
	node._flag = flag & FLAG_ERROR;
	node._send = REGRET;
	node._resolve = node._reject = node._target = null;
	if (log === null) {
		return;
	}
	let shown = target._value;
	settleLog(target, log, node, failed);
	if (failed) {
		let prev = target._value;
		target._value = new Fault(failure(value), target._flag & FLAG_ERROR ? /** @type {!Fault} */(prev)._val : prev);
		target._flag |= FLAG_ERROR;
	}
	/** What the updaters pulled while the log folded ran at this time:
	 *  the log ends after it. */
	tick();
	if (log.length === 1) {
		target._flag &= ~FLAG_LOADING;
		target._log = null;
		/** The log's end is a change of loading; a confirm that keeps
		 *  the value its guess showed changes no value. */
		let changed = failed || target._value !== shown;
		if (changed) {
			target._ctime = now();
		}
		loadingChanged(target);
		settleTask(target, changed, Infinity);
		/** What its waiters pulled ran at this time. */
		tick();
	} else {
		if (failed) {
			target._ctime = now();
			notify(target, FLAG_STALE);
		}
		/** The log starts at the first post that has not settled: only
		 *  it may send (canSend). The rest wake as they reach the front. */
		let front = /** @type {!Post} */(log[1]);
		if (front._send !== REGRET) {
			queueStep(sendPost, front);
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
 * @param {!ICompute} task
 * @param {!Array<*>} log
 * @param {!Post} node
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
		log[0] = rest < log.length ? fold(log, end) : task._flag & FLAG_ERROR ? /** @type {!Fault} */(value)._val : value;
		log.splice(1, end - 1);
	}
}

/**
 * Lets the posts that a channel's log held back try to send their
 * requests, once the log is gone with its disposed channel: nothing is
 * left for them to wait behind. While the log lives, a post that
 * settles wakes the one at its front instead (settlePost).
 * @param {!Array<*>} log
 * @returns {void}
 */
function wakeLog(log) {
	for (let i = 1; i < log.length; i += 2) {
		let node = /** @type {Post | null} */ (log[i]);
		if (node !== null && node._send !== REGRET) {
			queueStep(sendPost, node);
		}
	}
}

/* Settling with an error. */

/**
 * Settles an async compute with an error, wrapped as PANIC unless anod
 * created it. The error goes to _settle as a rejected value does: while
 * loading, FLAG_ERROR is the last run's error (startedLoading). A
 * callback that rejects while the fn still runs is held (settleIf), and
 * _update throws it once the fn has returned, as a throw in the body
 * would.
 * @this {!ICompute}
 * @param {*} err
 */
ComputeProto._error = function (err) {
	let flag = this._flag;
	/** A task that failed and loads again still holds the last run's
	 *  Fault: this failure keeps the value from before that one. */
	if (flag & FLAG_ERROR) {
		this._value = /** @type {!Fault} */(this._value)._val;
	}
	this._flag = (flag & ~FLAG_ERROR) | FLAG_REJECT;
	this._settle(defect(err));
};

/**
 * Settles an async effect with an error: it fails as its run would.
 * @this {!IEffect}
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
 * @this {!AsyncReceiver}
 * @param {!IThenable<T> | !ICompute<T> | !Array<!ICompute> | (function(!Function, !Function): ?)} source
 * @param {(function(*): *)=} onResolve
 * @param {(function(!Defect): *) | null=} onReject
 * @returns {void}
 */
function suspend(source, onResolve, onReject) {
	if (DEV) {
		checkCurrent(this);
	}
	/** A disposed node never resumes, whatever it waits on. A promise
	 *  it was given gets a handler, so that its rejection isn't
	 *  unhandled. A context that has ended, in the development build,
	 *  throws then, as its other methods do. */
	let node = DEV ? CORE.liveOf(this) : this;
	if ((DEV && node === null) || node._flag & FLAG_DISPOSED) {
		quietAll(source);
		if (DEV && node === null) {
			throw new Error(ENDED);
		}
		return;
	}
	/** Only a task and a spawn wait: they have a fiber, which keeps
	 *  their activation (runOf). */
	if (!(node._flag & FLAG_ASYNC)) {
		quietAll(source);
		throw new Error(SUSPEND_SYNC);
	}
	/** From outside the run, as a listener that kept `c`: the promise
	 *  is let go too. */
	if (!isActive(node)) {
		quietAll(source);
		throw new Error(INACTIVE);
	}
	/** A run waits on one thing at a time: the fn and each step may
	 *  suspend once. */
	if (node._flag & FLAG_SUSPEND) {
		quietAll(source);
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
	/** @type {*} The source, then what the wait gave, or a Defect. */
	let value = source;
	let failed = false;
	try {
		/** A node by class, as the builds rename _flag: a plain object
		 *  with a short key is a plain value. A task first, the usual
		 *  wait; then a thenable, which would miss both classes; a
		 *  signal, which never loads, last. An effect or a spawn holds
		 *  no value, and is a plain value here. */
		if (Array.isArray(source)) {
			value = suspendArray(node, /** @type {!Array<*>} */(source), onResolve, onReject);
		} else if (source instanceof Compute) {
			value = suspendTask(node, /** @type {!ICompute<T>} */(source), onResolve, onReject);
		} else if (typeof source === "function" || isThenable(source)) {
			waitPromise(node, /** @type {!IThenable<*>} */(source), onResolve, onReject);
			return;
		} else if (source instanceof Signal) {
			value = suspendTask(node, /** @type {!ICompute<T>} */(source), onResolve, onReject);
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
 * @param {!AsyncReceiver} node
 * @param {!ICompute<T>} taskNode
 * @param {!Function | undefined} onResolve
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
			throw /** @type {!Fault} */(taskNode._value)._err;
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
 * @param {!IThenable<*> | function(function(*): void, function(*): void): ?} source
 * @template A, B, C, D
 * @param {function(*, boolean, A, B, C, D): void} fn - it may take fewer
 * @param {A=} a
 * @param {B=} b
 * @param {C=} c
 * @param {D=} d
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
 * @param {!AsyncReceiver} node
 * @param {!Array<!ICompute | !IThenable<*> | *>} input
 * @param {!Function | undefined} onResolve
 * @param {Function | null | undefined} onReject
 * @returns {!Array<*>} the values, or REGRET while it waits
 */
function suspendArray(node, input, onResolve, onReject) {
	let count = input.length;
	let fiber = node._fib;
	let wait = fiber._arr;
	if (wait === null) {
		wait = fiber._arr = new ArrayWait(node);
	}
	/** @type {Array<ICompute | boolean | null> | null} */
	let tasks = wait._tasks;
	if (tasks === null || tasks.length !== count << 1) {
		tasks = wait._tasks = new Array(count << 1);
	}
	/** New each time: onResolve gets it, and may keep it. */
	let results = new Array(count);
	/** @type {Array<!IThenable<*> | number> | null} */
	let promises = null;
	let i;
	for (i = 0; i < count; i++) {
		let item = input[i];
		tasks[(i << 1) + 1] = false;
		/** In suspend()'s order: a task, a thenable, a signal. */
		if (item instanceof Compute) {
			tasks[i << 1] = /** @type {!ICompute} */(item);
		} else if (isThenable(item)) {
			tasks[i << 1] = null;
			if (promises === null) {
				promises = [];
			}
			promises.push(item, i);
		} else if (item instanceof Signal) {
			tasks[i << 1] = /** @type {!ICompute} */(item);
		} else {
			tasks[i << 1] = null;
			results[i] = item;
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
	/** Bound even when only thenables block it: a member's disposal
	 *  ends it, and a member whose dep changes reloads now. */
	if (!bindWait(wait, seq)) {
		/** A pull in the bind ended the wait: its thenables are let go. */
		for (i = 0; promises !== null && i < promises.length; i += 2) {
			quiet(/** @type {!IThenable<*>} */(promises[i]));
		}
		return /** @type {?} */(REGRET);
	}
	for (i = 0; promises !== null && i < promises.length; i += 2) {
		listenSlot(wait, /** @type {!IThenable<*>} */(promises[i]), /** @type {number} */(promises[i + 1]), seq);
	}
	return /** @type {?} */(REGRET);
}

/**
 * Lets go of the tasks of an array wait that ended: the array is kept
 * for the next, but a task it held must not outlive its use.
 * @param {!Array<ICompute | boolean | null>} tasks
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
 * @param {!AsyncReceiver} node
 * @param {!ICompute} task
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
 * @param {!AsyncReceiver} node
 * @param {!Array<ICompute | boolean | null>} tasks - [task, bound, ...] per slot
 * @param {!Array<*>} results
 * @returns {number} the index of the first loading task, or -1
 */
function scanArray(node, tasks, results) {
	let count = tasks.length >> 1;
	for (let i = 0; i < count; i++) {
		let task = /** @type {ICompute | null} */(tasks[i << 1]);
		if (task === null) {
			continue;
		}
		/** Disposed while bound, its rejection is on its way: the scan
		 *  waits for it, as a single waiter gets it. */
		if (task._flag & FLAG_DISPOSED && tasks[(i << 1) + 1]) {
			return i;
		}
		if (pullTask(node, task)) {
			return i;
		}
		if (task._flag & FLAG_ERROR) {
			throw /** @type {!Fault} */(task._value)._err;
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
 * @implements {IArrayWait}
 * @param {!AsyncReceiver} node
 */
function ArrayWait(node) {
	/** @type {!AsyncReceiver} */
	this._node = node;
	/** @type {Array<ICompute | boolean | null> | null} A pair per slot:
	 *  its task, null for a thenable or a plain value, and whether the
	 *  task has the node as a waiter. A task drops its waiters when it
	 *  settles or is disposed. */
	this._tasks = null;
	/** @type {Array<*> | null} */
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
 * @param {!IArrayWait} wait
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
	let tasks = /** @type {!Array<ICompute | boolean | null>} */(wait._tasks);
	for (let i = 1; i < tasks.length; i += 2) {
		if (tasks[i]) {
			tasks[i] = false;
			let task = /** @type {!ICompute} */(tasks[i - 1]);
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
 * @param {!IArrayWait} wait
 * @param {number} seq - the wait's number
 * @returns {boolean} whether the wait is still live
 */
function bindWait(wait, seq) {
	let node = wait._node;
	let tasks = /** @type {!Array<ICompute | boolean | null>} */(wait._tasks);
	let blocked = wait._blocked << 1;
	for (let i = 0; i < tasks.length; i += 2) {
		let task = /** @type {ICompute | null} */(tasks[i]);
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
			/** A member after the blocked one that waits on the node
			 *  closes a cycle now, as a single suspend's would. */
			if (i > blocked && task._flag & FLAG_LOADING && waitsOn(task, node)) {
				endWait(wait, defect(new Error(CYCLE)), true, true, seq);
				return false;
			}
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
 * @param {!IArrayWait} wait
 * @param {number} seq - the wait's number
 * @returns {void}
 */
function scanWait(wait, seq) {
	let blocked;
	try {
		blocked = scanArray(wait._node, /** @type {!Array<ICompute | boolean | null>} */(wait._tasks), /** @type {!Array<*>} */(wait._results));
	} catch (error) {
		endWait(wait, error, true, true, seq);
		return;
	}
	if (!isWaiting(wait._node, seq)) {
		return;
	}
	wait._blocked = blocked;
	if (blocked === -1 && wait._left === 0) {
		endWait(wait, wait._results, false, false, seq);
	} else {
		bindWait(wait, seq);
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
 * @param {!IArrayWait} wait
 * @param {!ICompute} task
 * @param {*} value
 * @param {boolean} isError
 * @returns {void}
 */
function settleSlot(wait, task, value, isError) {
	let seq = wait._node._fib._wseq;
	let tasks = /** @type {!Array<ICompute | boolean | null>} */(wait._tasks);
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
		/** The scan, which takes the snapshot, waits for the tick's other
		 *  writes, which may change or reload a task. */
		queueStep(scanStep, wait, seq);
	}
}

/**
 * The scan of an array wait that a member's settle set off (settleSlot),
 * once the tick's writes have landed: if the wait still is.
 * @param {!IArrayWait} wait
 * @param {number} seq - the wait's number
 * @returns {void}
 */
function scanStep(wait, seq) {
	if (isWaiting(wait._node, seq)) {
		scanWait(wait, seq);
	}
}

/**
 * Waits on the thenable for a slot of the wait. Reactions run at idle,
 * so they run in a transaction.
 * @param {!IArrayWait} wait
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
 * @param {!IArrayWait} wait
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
 * @param {!IArrayWait} wait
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
		/** @type {!Array<*>} */(wait._results)[slot] = value;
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
 * @param {!AsyncReceiver} node
 * @param {!Array<ICompute | boolean | null>} tasks - [task, bound, ...] per slot
 * @param {boolean} sync - inside node's sync run: track like c.get()
 * @param {boolean} failed - a task's failure ended the wait
 */
function linkArray(node, tasks, sync, failed) {
	let count = tasks.length;
	for (let i = 0; i < count; i += 2) {
		let task = /** @type {ICompute | null} */(tasks[i]);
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
 * @param {!AsyncReceiver} node
 * @param {!IThenable<*> | function(function(*): void, function(*): void): ?} source
 * @param {!Function} onResolve
 * @param {Function | null} onReject
 * @returns {void}
 */
function waitPromise(node, source, onResolve, onReject) {
	node._flag |= callbackFlags(node);
	listen(source, stepWait, node, runOf(node), onResolve, onReject);
}

/**
 * The reaction of waitPromise: runs the step, in a transaction, if the
 * run still waits on it. At idle, the step runs at once (relayNow):
 * nothing is queued before it, so that is where the queue would run it,
 * without a flush to get there. A thenable that calls back while anod
 * is busy queues it (runDelivery).
 * @param {*} value
 * @param {boolean} isError
 * @param {!AsyncReceiver} node
 * @param {number} time
 * @param {!Function} onResolve
 * @param {Function | null} onReject
 * @returns {void}
 */
function stepWait(value, isError, node, time, onResolve, onReject) {
	if (node._flag & FLAG_SUSPEND && isLive(node, time)) {
		let fn = isError ? onReject : onResolve;
		transact(idle() ? relayNow : runDelivery, node, time, fn, fn !== null && isError ? defect(value) : value);
	}
}

/**
 * runDelivery for a step whose thenable settled at idle: the outermost
 * transaction, with nothing queued. The callback runs now; what it
 * writes, and the waiters its settle resumes, are queued, as anod is
 * busy from here on, so nothing nests in it.
 * @param {!AsyncReceiver} node
 * @param {number} time
 * @param {Function | null | undefined} fn
 * @param {*} value
 * @returns {void}
 */
function relayNow(node, time, fn, value) {
	hold(node, fn, value);
	if (!isHolding(node)) {
		relay(node, time);
	}
}

ComputeProto.suspend = EffectProto.suspend = suspend;

/**
 * c.suspend(setup): the callback form, setup(resolve, reject). Sets
 * FLAG_SUSPEND, so the run knows the node waits for a callback, not a
 * returned promise. A resolve or reject made before the node's fn
 * returns is held until it does (callbackFlags). Once per step.
 * @param {!AsyncReceiver} node
 * @param {function(function(*): void, function(*): void): ?} setup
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
 * @param {!Receiver} node
 * @returns {number}
 */
function callbackFlags(node) {
	return node._flag & FLAG_LOADING ? FLAG_SUSPEND : FLAG_SUSPEND | FLAG_CALLBACK;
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
 * @param {!AsyncReceiver} node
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
 * A task that starts loading tells the readers of c.loading()
 * (loadingChanged): its value is unchanged, so no other reader runs.
 * Already loading, its readers know. A task that failed keeps its failure while
 * it loads again, as it keeps an old value: c.get() throws the same
 * Defect and c.error() returns it. FLAG_ERROR on a loading task marks
 * the error as the last run's, which the settle replaces (a channel
 * never settles here).
 * @param {!ICompute} node
 * @param {number} flag the state before the run
 * @returns {void}
 */
function startedLoading(node, flag) {
	if (flag & FLAG_ERROR) {
		node._flag |= FLAG_ERROR;
	}
	if (!(flag & FLAG_LOADING)) {
		loadingChanged(node);
	}
}

/**
 * Whether the activation started at `time` is still the node's, and
 * the node is live: not disposed.
 * @param {!AsyncReceiver} node
 * @param {number} time
 * @returns {boolean}
 */
function isLive(node, time) {
	return runOf(node) === time && !(node._flag & FLAG_DISPOSED);
}

/**
 * Whether the activation started at `time` may still settle `node`. A
 * soft shield's node always may. A disposed or stale one may not, and
 * neither may one whose pending deps have changed: that one is marked stale, so
 * that its re-run takes over. A callback that settles while the fn
 * still runs settles the run in progress: an effect only clears the
 * flags that queued that run once its fn returns.
 * @param {!AsyncReceiver} node
 * @param {number} time
 * @returns {boolean}
 */
function isCurrent(node, time) {
	if (!isLive(node, time)) {
		return false;
	}
	let flag = node._flag;
	/** Settled by a callback in the fn, or a soft shield's run, which
	 *  settles stale and runs again after. Neither stale nor pending, it
	 *  is current without a check. */
	return (flag & (FLAG_CALLBACK | FLAG_SOFT)) !== 0 || (flag & (FLAG_STALE | FLAG_PENDING)) === 0 || !isStale(node);
}

/**
 * Whether `node`'s run is stale: it is marked so, or a pending dep has
 * changed, which marks it.
 * @param {!AsyncReceiver} node
 * @returns {boolean}
 */
function isStale(node) {
	let flag = node._flag;
	if (flag & FLAG_STALE) {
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
 * @param {!AsyncReceiver} node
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
	}
}

/**
 * Settles, or fails, `node` now when the engine is idle or the node's
 * own fn runs, and otherwise queues the settle for the drain.
 * @param {!AsyncReceiver} node
 * @param {*} value
 * @param {number} time
 * @param {boolean} failed
 * @returns {void}
 */
function settleOrQueue(node, value, time, failed) {
	if (idle() || node._flag & FLAG_CALLBACK) {
		transact(settleIf, node, value, time, failed);
	} else {
		/** In its place among the tick's writes: a task write made
		 *  before the answer takes the load's place, and the answer is
		 *  dropped. */
		queueSettle(node, value, time, failed);
	}
}

/**
 * Queues a settle of `node` on the write queue, behind the writes made
 * before it.
 * @param {!AsyncReceiver} node
 * @param {*} value
 * @param {number} time
 * @param {boolean} failed
 * @returns {void}
 */
function queueSettle(node, value, time, failed) {
	postSettle(node, settleArgs, [value, time, failed]);
}

/**
 * Settles `node` with the outcome of a thenable, or of a setup
 * `source(resolve, reject)`, if the activation started at `time` is still
 * current then. It settles once (listen): a setup that throws, as a
 * promise's executor, rejects.
 * @template T
 * @param {!AsyncReceiver} node
 * @param {!IThenable<T> | function(function(T): void, function(*): void): ?} source
 * @param {number} time
 * @returns {void}
 */
function resolvePromise(node, source, time) {
	listen(/** @type {!IThenable<*> | function(function(*): void, function(*): void): ?} */(source), settlePromise, node, time, typeof source === "function");
}

/**
 * The reaction of resolvePromise.
 * @param {*} val
 * @param {boolean} failed
 * @param {!AsyncReceiver} node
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
 * @param {!ICompute} node
 * @param {boolean} quiet - Only resolve the waiters, without marking
 *     subscribers stale (the value did not change).
 * @param {boolean=} rerun - The subscribers see the change through the
 *     run's _ctime, and re-run: a waiter that is one of them is not
 *     resumed, as its re-run takes over, unless it runs to the end.
 * @param {number=} since - When the value its readers may hold dates
 *     from: the start of the load that settles, or Infinity if it
 *     wasn't loading. A waiter that also reads it, from a run older than
 *     that, is told of the change as a reader: it read an older value.
 */
function settleNotify(node, quiet, rerun, since) {
	let fiber = node._fib;
	let wait1 = /** @type {!AsyncReceiver} */(fiber._wait1);
	let waiters = fiber._waiters;
	let count = waiters === null ? 0 : waiters.length;
	let isError = (node._flag & FLAG_ERROR) !== 0;
	let value = isError ? /** @type {!Fault} */(node._value)._err : node._value;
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
	let seq1 = waitOf(node, wait1, rerun, since);
	let base = WSEQ_TOP;
	if (waiters !== null) {
		WSEQS[WSEQ_TOP++] = seq1;
		for (let i = 0; i < count; i++) {
			WSEQS[WSEQ_TOP++] = waitOf(node, waiters[i], rerun, since);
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
			notifyMarked(/** @type {!Receiver} */(subs[i]), quiet);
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
 * @param {!ICompute} node
 * @param {!AsyncReceiver} waiter
 * @param {boolean=} rerun
 * @param {number=} since - see settleNotify: a reader whose run is older
 *     stays marked, and pass 3 tells it of the change
 * @returns {number}
 */
function waitOf(node, waiter, rerun, since) {
	let seq = waiter._fib._wseq;
	if (since !== void 0 && waiter._flag & FLAG_VISIT && runOf(waiter) < since) {
		/** Marked still: pass 3 notifies it. */
	} else if (waiter._flag & FLAG_VISIT) {
		waiter._flag &= ~FLAG_VISIT;
		/** A soft shield's run goes on, and runs again after: its re-run
		 *  doesn't take over the settle. */
		if (rerun && waiter._flag & (FLAG_STALE | FLAG_PENDING) && !(waiter._flag & FLAG_SOFT)) {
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
 * @param {!ICompute} node
 * @param {*} value
 * @param {boolean} isError
 * @param {!AsyncReceiver} wait1
 * @param {Array<!AsyncReceiver> | null} waiters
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
 * @param {!AsyncReceiver} waiter
 * @param {number} seq
 * @param {!ICompute} node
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
 * @param {!Receiver} sub
 * @param {boolean} quiet
 * @returns {void}
 */
function notifyMarked(sub, quiet) {
	let flags = sub._flag;
	if (flags & FLAG_VISIT) {
		sub._flag = flags & ~FLAG_VISIT;
		if (!quiet) {
			sub._flag |= FLAG_STALE;
			if (!(flags & (FLAG_PENDING | FLAG_STALE | FLAG_DISPOSED))) {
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
 * @param {!AsyncReceiver} node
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
			let dep = /** @type {!Sender} */ (deps[i]);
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
 * @param {!Receiver} node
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
 * @param {!Receiver} node
 * @returns {boolean}
 */
function isHolding(node) {
	return (node._flag & (FLAG_CALLBACK | FLAG_SUSPEND)) === (FLAG_CALLBACK | FLAG_SUSPEND);
}

/**
 * Holds a delivery until the node's fn returns. A node holds at most
 * one: each suspend delivers once, and an earlier one held wins.
 * @param {!AsyncReceiver} node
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
 * @param {!AsyncReceiver} node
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
 * @param {!AsyncReceiver} waiter
 * @param {!ICompute} task
 * @param {*} value
 * @param {boolean} isError
 * @returns {void}
 */
function wake(waiter, task, value, isError) {
	if (waiter._flag & FLAG_BLOCKED) {
		/** A disposed waiter never resumes. */
		if (!(waiter._flag & FLAG_DISPOSED)) {
			settleSlot(/** @type {!IArrayWait} */(waiter._fib._arr), task, value, isError);
		}
	} else {
		deliverWait(waiter, value, isError);
	}
}

/**
 * Starts the node's wait with c.suspend(source, onResolve, onReject) on
 * a task or an array that is loading, which works like
 * `.then(onResolve, onReject)`. It continues the run that made the
 * suspend, and only that one (deliverWait). The node waits on a
 * callback from here on (callbackFlags).
 * @param {!AsyncReceiver} node
 * @param {!Function | undefined} onResolve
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
 * @param {!AsyncReceiver} node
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
	if (!(node._flag & FLAG_DISPOSED)) {
		runDelivery(node, fiber._run, /** @type {Function | null} */(fn), fn !== null && isError ? defect(value) : value);
	}
}

/**
 * Hands a step its delivery, through its fiber's _step: an earlier one held
 * already wins. One made while the node's fn or a step's callback still
 * runs stays held until it returns. Otherwise the callback is queued
 * (relayStep), and runs in the flush's write phase, before any compute
 * or effect: a reader sees the settle and what the callback writes in
 * one run. Never nested in the settle, so a chain of waiters takes no
 * stack.
 * @param {!AsyncReceiver} node
 * @param {number} time
 * @param {Function | null | undefined} fn
 * @param {*} value
 * @returns {void}
 */
function runDelivery(node, time, fn, value) {
	hold(node, fn, value);
	if (!isHolding(node)) {
		queueStep(relayStep, node, time);
	}
}

/**
 * Resumes a node waiting through c.suspend(task, onResolve, onReject)
 * with the delivery held for it: the node settles with what the
 * callback returns, or fails with what it throws. An error with no
 * onReject fails the node.
 * @param {!AsyncReceiver} node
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
		result = runStep(node, pendingWork());
	} catch (err) {
		dropStep(node);
		result = err;
		failed = true;
	}
	node._flag &= ~FLAG_CALLBACK;
	/** The run settles now, before the step's own writes land, as the
	 *  fn's run does with what it returns or throws: what the last step
	 *  returns settles the run, and a write that makes it stale asks for
	 *  the re-run that follows. */
	if (failed || result !== REGRET) {
		settleIf(node, result, time, failed);
	}
}

/**
 * Finishes an effect's run that made a callback suspend, once its fn
 * has returned, as _update does for a task. A rejection, or a throw
 * from a callback, fails the run as a throw in the body does: the
 * creator or c.recover() gets it.
 * @param {!IEffect} node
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
 * queued any, a settled next step waits behind them (queueStep), and
 * runs if its run is still current then. One that queued nothing goes
 * straight on.
 *
 * A held entry with no callback settles the run with its value, or
 * fails it, with a null one. The caller clears FLAG_CALLBACK, and
 * settles the node with the result, or fails it with what this throws.
 * @param {!AsyncReceiver} node
 * @param {number} base - what was queued before the fn or step ran
 * @returns {*} the result, or REGRET while the run waits
 */
function runStep(node, base) {
	let fiber = node._fib;
	let time = fiber._run;
	/** A run that waits holds its wait's steps, not a delivery. */
	while (fiber._wseq === 0 && fiber._step !== REGRET) {
		let fn = /** @type {Function | null | undefined} */(fiber._step);
		/** A callback waits behind the writes queued before it, and
		 *  their effects, and stays held meanwhile (queueLate). */
		if (fn !== void 0 && fn !== null && pendingWork() !== base) {
			queueLate(relayStep, node, time);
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
		if (node._flag & FLAG_REJECT) {
			return rejectRun(node, value);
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
		/** A task's step that suspends again ends with its next step,
		 *  as the fn does. A spawn's return is ignored either way. */
		if (value !== void 0 && node._type & TYPE_SENDER) {
			throw new Error(SUSPEND_VALUE);
		}
	}
	return REGRET;
}

/**
 * Ends a task's run that c.reject() was called in, once its fn or the
 * step that rejected has returned: the run fails with the Defect, and
 * what it returned is dropped, as are the wait it made and a delivery
 * held for it. A thenable it returned is let go, quietly. FLAG_REJECT
 * stays for the caller, which settles the run with the Defect as an
 * error: _update or _settle.
 * @param {!AsyncReceiver} node
 * @param {*} value - what the fn or the step returned
 * @returns {!Defect}
 */
function rejectRun(node, value) {
	let fiber = /** @type {!IFiber} */(node._fib);
	let err = /** @type {!Defect} */(fiber._err);
	fiber._err = null;
	if (node._flag & (FLAG_CALLBACK | FLAG_SUSPEND)) {
		dropStep(node);
		node._flag &= ~FLAG_CALLBACK;
	}
	quietAll(value);
	return err;
}

/**
 * The flush's first stop as a cycle. The writes the dead pass made are
 * dropped, a task's as a signal's; the work already in flight finishes
 * once: a post's place, writes and settle, and a queued settle, moved
 * to the front of the write queue, in order, to land once the rest is
 * emptied: it returns how many. Without them, a post or a run would stay
 * loading for good, and a channel's later posts with it. Each ends
 * once, so they can't loop on their own. A step the stop cut off, which
 * may be the cycle itself, fails with it (failStep); the other
 * reactions stay queued.
 * @param {!Array<*>} senders
 * @param {!Array<!Function>} updates
 * @param {!Array<*>} payloads
 * @param {number} count
 * @param {!Array<?>} steps
 * @param {number} stepCount
 * @returns {number}
 */
function cutOff(senders, updates, payloads, count, steps, stepCount) {
	let kept = 0;
	for (let i = 0; i < count; i++) {
		let fn = updates[i];
		if (fn === enterPost || fn === landPost || fn === settlePost || fn === settleArgs) {
			senders[kept] = senders[i];
			updates[kept] = fn;
			payloads[kept++] = payloads[i];
		}
	}
	for (let i = 0; i < stepCount; i += 5) {
		if (steps[i] === relayStep) {
			steps[i] = failStep;
		}
	}
	return kept;
}

/**
 * Fails a run whose step a runaway stop cut off, with the cycle, if it
 * is still live and suspended (cutOff).
 * @param {!AsyncReceiver} node
 * @param {number} time
 * @returns {void}
 */
function failStep(node, time) {
	if (isLive(node, time) && node._flag & FLAG_SUSPEND) {
		dropStep(node);
		settleIf(node, new Error(CYCLE), time, true);
	}
}

/**
 * A waiter's step that a settle resumed (STEPS), or that waited behind
 * its run's writes (LATE): it runs if its run is still live and
 * suspended. One that is over leaves the fiber alone: a re-run or a
 * disposal cleared it, and a new activation may hold its own.
 * @param {!AsyncReceiver} node
 * @param {number} time
 * @returns {void}
 */
function relayStep(node, time) {
	if (isLive(node, time) && node._flag & FLAG_SUSPEND) {
		relay(node, time);
	}
}

/**
 * The error of a run, a step or a post that suspended with callbacks
 * and also returned a promise: it has two ends, and fails. The promise
 * is let go, settled or not, with handlers, so that a rejection is not
 * unhandled.
 * @param {!IThenable<*>} promise
 * @returns {!Error}
 */
function twoEnds(promise) {
	quiet(promise);
	return new Error(SUSPEND_ASYNC);
}

/**
 * Lets go of what a suspend that never waits was given: a thenable, or
 * each thenable of an array, settled or not.
 * @param {*} source
 * @returns {void}
 */
function quietAll(source) {
	if (Array.isArray(source)) {
		for (let i = 0; i < source.length; i++) {
			if (isThenable(source[i])) {
				quiet(source[i]);
			}
		}
	} else if (isThenable(source)) {
		quiet(/** @type {!IThenable<*>} */(source));
	}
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
 * @param {!AsyncReceiver} node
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
 * Ends the previous activation's async state before a re-run: drops
 * its deferred reads and the copies its steps linked (settleDeps), and
 * unbinds its waits,
 * abandoning an array wait (FLAG_BLOCKED) and a callback's step with
 * them. Used by a re-run, and by the disposal of a task or spawn.
 * @param {!AsyncReceiver} node
 * @returns {void}
 */
function resetFiber(node) {
	let fiber = node._fib;
	/** A run that loaded may have linked a dep twice, and never settled
	 *  to drop the copy: the re-run's sweep counts each read once. */
	if (node._flag & FLAG_LINKED) {
		settleDeps(node);
	}
	clearFiber(/** @type {!IFiber} */(fiber), node);
	node._flag &= ~FLAG_BLOCKED;
}

/**
 * Creates a two-way binding between a waiter and a task. Stores the
 * task in the waiter's responds list and the waiter in the task's
 * waiters, which resume it once the task settles (resumeWaiters).
 * @param {!AsyncReceiver} waiter
 * @param {!ICompute} task
 * @returns {void}
 */
function send(waiter, task) {
	let waiterCh = fiberOf(waiter);
	let responderCh = fiberOf(task);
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
 * @param {!ICompute} task
 * @param {!AsyncReceiver} node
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
		let next = /** @type {!ICompute} */(list[i]);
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
		/** @type {!ICompute} */(list[i])._flag &= ~FLAG_VISIT;
		list[i] = null;
	}
	return found;
}

/**
 * Removes one entry of a waiter from a responder's waiters: _wait1
 * takes the last of _waiters when it goes, and an entry in _waiters
 * the last one's place. _waiters is nulled once empty.
 * @param {!AsyncSender} responder
 * @param {!AsyncReceiver} waiter
 * @returns {void}
 */
function removeWaiter(responder, waiter) {
	let fiber = responder._fib;
	let waiters = fiber._waiters;
	if (fiber._wait1 === waiter) {
		fiber._wait1 = waiters === null ? null : /** @type {!AsyncReceiver} */(waiters.pop());
	} else if (waiters !== null) {
		for (let i = 0; i < waiters.length; i++) {
			if (waiters[i] === waiter) {
				let last = /** @type {!AsyncReceiver} */(waiters.pop());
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
 * @param {!IFiber} fiber
 * @param {!AsyncReceiver} waiter
 * @returns {void}
 */
function clearFiber(fiber, waiter) {
	/** Its wait ends: what answers it later finds it over, and its steps
	 *  go with it. A held delivery goes too: a re-run, a disposal and a
	 *  dropped step drop it anyway. */
	fiber._wseq = 0;
	fiber._step = REGRET;
	fiber._arg = null;
	fiber._err = null;
	/** An ended array wait lets go of its tasks and results. */
	let arr = fiber._arr;
	if (arr !== null && arr._results !== null) {
		clearTasks(/** @type {!Array<ICompute | boolean | null>} */(arr._tasks));
		arr._results = null;
	}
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
 * @param {!AsyncReceiver} waiter
 * @param {!ICompute} responder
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
 * are reactions (queueStep): every dispose runs inside a flush or a
 * transaction, whose flush delivers them once the disposal has
 * finished. Each carries the waiter's wait, so a waiter that waits on
 * something else by then never sees it.
 * @param {!ICompute} responder
 * @param {!Resolver} responderCh
 * @param {!Defect} error
 * @returns {void}
 */
function rejectWaiters(responder, responderCh, error) {
	let waiters = responderCh._waiters;
	rejectLater(/** @type {!AsyncReceiver} */(responderCh._wait1), error, responder, -1);
	responderCh._wait1 = responderCh._waiters = null;
	for (let i = 0; waiters !== null && i < waiters.length; i++) {
		rejectLater(waiters[i], error, responder, -1);
	}
}

/**
 * Queues one rejection of rejectWaiters() (seq -1), and delivers it
 * once the teardown that queued it has finished: a waiter whose wait
 * has ended since never sees it, and one disposed since doesn't wake.
 * @param {!AsyncReceiver} waiter
 * @param {!Defect} error
 * @param {!ICompute} task
 * @param {number} seq - the waiter's wait, or -1 to queue it
 * @returns {void}
 */
function rejectLater(waiter, error, task, seq) {
	if (seq === -1) {
		clearRespond(waiter, task);
		queueStep(rejectLater, waiter, error, task, waiter._fib._wseq);
	} else if (isWaiting(waiter, seq)) {
		wake(waiter, task, error, true);
	}
}

/**
 * Whether the waiter's wait is still `seq`: a disposal drops its fiber.
 * @param {!AsyncReceiver} waiter
 * @param {number} seq
 * @returns {boolean}
 */
function isWaiting(waiter, seq) {
	let fiber = waiter._fib;
	return seq !== 0 && fiber !== null && fiber._wseq === seq;
}

/**
 * The queue of waitsOn()'s walk, which runs no code of anyone's, so
 * never nests. Kept empty between walks.
 * @type {!Array<ICompute | null>}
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
 * @param {!ICompute} node
 * @param {*} value
 * @param {number} state The flags after the run.
 * @param {number} flag The flags before the run.
 * @param {number} time
 * @param {number} base The work queued when the run began (pendingWork).
 * @returns {*} The run's value, or REGRET when it is loading from here on.
 */
function runTask(node, value, state, flag, time, base) {
	/** A run that rejected ends now, as one that settled at once: its
	 *  wait and a promise it returned are let go. */
	if (state & FLAG_REJECT) {
		return rejectRun(node, value);
	}
	/** A run that suspended ends with its step: what the fn returns is
	 *  the step, undefined at run time, or nothing. */
	if (state & FLAG_CALLBACK && value !== void 0) {
		value = failRun(node, isThenable(value) ? twoEnds(/** @type {!IThenable<*>} */(value)) : new Error(SUSPEND_VALUE));
		state = node._flag;
	}
	if (state & FLAG_CALLBACK) {
		try {
			value = runStep(node, base);
		} catch (err) {
			value = failRun(node, err);
		}
		/** Nothing delivered yet, or a step waits: loading from here on.
		 *  Like the promise path, the settle that ends loading tells the
		 *  readers of c.loading() even if it resolves to the seed; the
		 *  value's readers hear it only if the value changed. */
		if (value === REGRET) {
			node._flag = (node._flag | FLAG_LOADING) & ~FLAG_CALLBACK;
			startedLoading(node, flag);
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
		startedLoading(node, flag);
		return REGRET;
	}
	return value;
}

/**
 * The async end of a spawn's run, called by Effect._update with the
 * run's result. Callbacks and a promise give the run two ends: it fails,
 * as a throw in the fn does (abortRun).
 * @param {!IEffect} node
 * @param {*} value
 * @param {number} flag The flags after the run.
 * @param {number} base The work queued when the run began (pendingWork).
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
 * @param {!ICompute} node
 * @returns {void}
 */
function dropFiber(node) {
	resetFiber(node);
	let fiber = node._fib;
	if (fiber._wait1 !== null) {
		rejectWaiters(node, fiber, new Defect(new Error("Awaited task was disposed"), PANIC));
	}
}

/*
 * The contexts of the development build. There, a task and a spawn get a
 * new `c` for each run (enterTask, enterSpawn), whose methods call the
 * node's own, on the node, while the run lasts. Once it has ended, every
 * method but peek() and version() throws ENDED: code that kept the old
 * `c`, such as a listener nobody removed, is a bug, reported where it
 * uses it. Production has no contexts: a task's or a spawn's `c` is the
 * node itself, as a compute's or an effect's is, and the code that kept
 * it checks c.version() to know it is stale.
 *
 * Written out one by one, not copied in a loop, so that a compiler that
 * renames properties sees each of them.
 */
if (DEV) {
	var TaskContextProto = TaskContext.prototype;
	var SpawnContextProto = SpawnContext.prototype;

	TaskContextProto.shield = SpawnContextProto.shield = shield;

	/**
	 * Ended, a context throws ENDED, as for every method but peek() and
	 * version(): stale code that registers a hook is a bug, which the
	 * development build reports, where production runs the hook in the
	 * node's current activation.
	 * @this {!Context}
	 * @param {function(): void} fn
	 * @returns {void}
	 */
	TaskContextProto.revoke = SpawnContextProto.revoke = function (fn) {
		checkCurrent(this);
		ctxNode(this).revoke(fn);
	};

	/**
	 * The activation's own time, its teardown's included, whether a re-run
	 * or a disposal ends it: -1 once it has ended.
	 * @this {!TaskContext | !SpawnContext}
	 * @returns {number}
	 */
	TaskContextProto.version = SpawnContextProto.version = function () {
		return this._node === null ? -1 : this._node._fib._run;
	};

	/**
	 * @template T
	 * @this {!Context}
	 * @param {!Sender<T>} sender
	 * @returns {T}
	 */
	TaskContextProto.get = SpawnContextProto.get = function (sender) {
		checkCurrent(this);
		return ctxNode(this).get(sender);
	};

	/** Reads as peek() does anywhere, an ended context's too. */
	TaskContextProto.peek = SpawnContextProto.peek = peek;

	/**
	 * @this {!Context}
	 * @param {number} flag
	 * @returns {boolean}
	 */
	TaskContextProto.is = SpawnContextProto.is = function (flag) {
		return ctxNode(this).is(flag);
	};

	/**
	 * @this {!Context}
	 * @returns {void}
	 */
	TaskContextProto.refresh = SpawnContextProto.refresh = function (node) {
		checkCurrent(this);
		ctxNode(this).refresh(node);
	};

	/**
	 * @this {!Context}
	 * @param {(!Sender | !Array<!Sender>)=} tasks
	 * @returns {boolean}
	 */
	TaskContextProto.loading = SpawnContextProto.loading = function (tasks) {
		checkCurrent(this);
		return ctxNode(this).loading(tasks);
	};

	/**
	 * @this {!Context}
	 * @param {function(): void} fn
	 * @returns {void}
	 */
	TaskContextProto.cleanup = SpawnContextProto.cleanup = function (fn) {
		checkCurrent(this);
		ctxNode(this).cleanup(fn);
	};

	/**
	 * @this {!Context}
	 * @param {function(): void} fn
	 * @returns {void}
	 */
	TaskContextProto.defer = SpawnContextProto.defer = function (fn) {
		checkCurrent(this);
		ctxNode(this).defer(fn);
	};

	/**
	 * @this {!TaskContext}
	 * @param {boolean=} eq
	 * @returns {void}
	 */
	TaskContextProto.equal = function (eq) {
		checkCurrent(this);
		ctxNode(this).equal(eq);
	};

	/**
	 * @this {!TaskContext}
	 * @param {*} val
	 * @returns {void}
	 */
	TaskContextProto.reject = function (val) {
		checkCurrent(this);
		ctxNode(this).reject(val);
	};

	/**
	 * @this {!SpawnContext}
	 * @param {function(!anod.Defect): void} fn
	 * @returns {void}
	 */
	SpawnContextProto.recover = function (fn) {
		checkCurrent(this);
		ctxNode(this).recover(fn);
	};

	/**
	 * @template T
	 * @this {!Context}
	 * @param {!Sender<T>} sender
	 * @param {(function(T): T) | T} value
	 * @returns {void}
	 */
	TaskContextProto.set = SpawnContextProto.set = function (sender, value) {
		checkCurrent(this);
		ctxNode(this).set(sender, value);
	};

	/**
	 * @template T
	 * @this {!Context}
	 * @param {!Sender<T>} sender
	 * @param {(function(T): void)=} fn
	 * @returns {void}
	 */
	TaskContextProto.touch = SpawnContextProto.touch = function (sender, fn) {
		checkCurrent(this);
		ctxNode(this).touch(sender, fn);
	};

	/**
	 * @this {!SpawnContext}
	 * @param {*} depOrFn
	 * @param {*=} fnOrSeed
	 * @param {*=} optsOrSeed
	 * @param {number=} opts
	 * @returns {!anod.Compute<?>}
	 */
	SpawnContextProto.compute = function (depOrFn, fnOrSeed, optsOrSeed, opts) {
		checkCurrent(this);
		return ctxNode(this).compute(depOrFn, fnOrSeed, optsOrSeed, opts);
	};

	/**
	 * @this {!SpawnContext}
	 * @param {*} depOrFn
	 * @param {*=} fnOrSeed
	 * @param {*=} optsOrSeed
	 * @param {number=} opts
	 * @returns {!anod.Compute<?>}
	 */
	SpawnContextProto.task = function (depOrFn, fnOrSeed, optsOrSeed, opts) {
		checkCurrent(this);
		return ctxNode(this).task(depOrFn, fnOrSeed, optsOrSeed, opts);
	};

	/**
	 * @this {!SpawnContext}
	 * @param {*} depOrFn
	 * @param {*=} fnOrSeed
	 * @param {*=} optsOrSeed
	 * @param {number=} opts
	 * @returns {!anod.Compute<?>}
	 */
	SpawnContextProto.draft = function (depOrFn, fnOrSeed, optsOrSeed, opts) {
		checkCurrent(this);
		return ctxNode(this).draft(depOrFn, fnOrSeed, optsOrSeed, opts);
	};

	/**
	 * @this {!SpawnContext}
	 * @param {*} depOrFn
	 * @param {*=} fnOrOpts
	 * @param {*=} optsOrArgs
	 * @param {*=} args
	 * @returns {!anod.Effect}
	 */
	SpawnContextProto.effect = function (depOrFn, fnOrOpts, optsOrArgs, args) {
		checkCurrent(this);
		return ctxNode(this).effect(depOrFn, fnOrOpts, optsOrArgs, args);
	};

	/**
	 * @this {!SpawnContext}
	 * @param {*} depOrFn
	 * @param {*=} fnOrOpts
	 * @param {*=} optsOrArgs
	 * @param {*=} args
	 * @returns {!anod.Effect}
	 */
	SpawnContextProto.spawn = function (depOrFn, fnOrOpts, optsOrArgs, args) {
		checkCurrent(this);
		return ctxNode(this).spawn(depOrFn, fnOrOpts, optsOrArgs, args);
	};

	/**
	 * @template U, W, R
	 * @this {!SpawnContext}
	 * @param {!Sender<U>} dep
	 * @param {function(U, W, R): R} fn
	 * @param {W=} args
	 * @returns {!anod.Subscribe}
	 */
	SpawnContextProto.subscribe = function (dep, fn, args) {
		checkCurrent(this);
		return ctxNode(this).subscribe(dep, fn, args);
	};

	/**
	 * c.signal(), c.root() and c.channel() through a task's or a spawn's
	 * context: as every factory, they throw ENDED once its activation has
	 * ended.
	 * @this {!TaskContext | !SpawnContext}
	 * @template T
	 * @param {T} value
	 * @returns {!anod.Signal<T>}
	 */
	TaskContextProto.signal = SpawnContextProto.signal = function (value) {
		checkCurrent(this);
		return ctxNode(this).signal(value);
	};

	/**
	 * @this {!TaskContext | !SpawnContext}
	 * @param {function(?): void} fn
	 * @returns {?}
	 */
	TaskContextProto.root = SpawnContextProto.root = function (fn) {
		checkCurrent(this);
		return ctxNode(this).root(fn);
	};

	/**
	 * @this {!TaskContext | !SpawnContext}
	 * @template T
	 * @param {T} value
	 * @returns {!anod.Compute<T>}
	 */
	TaskContextProto.channel = SpawnContextProto.channel = function (value) {
		checkCurrent(this);
		return ctxNode(this).channel(value);
	};

	SpawnContextProto.post = post;

	TaskContextProto.suspend = SpawnContextProto.suspend = suspend;

	/**
	 * @this {!Context}
	 * @param {!Disposer=} node
	 * @returns {void}
	 */
	TaskContextProto.dispose = SpawnContextProto.dispose = function (node) {
		checkCurrent(this);
		ctxNode(this).dispose(node);
	};

	TaskContextProto.batch = SpawnContextProto.batch = ClockProto.batch;

	TaskContextProto.error = SpawnContextProto.error = ClockProto.error;
}

install({
	_writeTask: writeTask,
	_cutOff: cutOff,
	_resetFiber: resetFiber,
	_enterTask: enterTask,
	_enterSpawn: enterSpawn,
	_runTask: runTask,
	_runSpawn: runSpawn,
	_settleNotify: settleNotify,
	_dropFiber: dropFiber,
	_wakeLog: wakeLog,
	_dropStep: dropStep
});

export {};
