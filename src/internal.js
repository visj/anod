import {
	Context,
	Disposer,
	Factory,
	Owner,
	Sender,
	Receiver,
	Resolver,
	ICompute,
	IEffect,
	AsyncSender,
	AsyncReceiver,
	AsyncDisposer,
	IAction
} from "./types.js";

/* Sender flags (bits 0-6) — readable on any Sender (Signal or Compute). */
/** A dep changed: the node must run again. */
const FLAG_STALE = 1 << 0;
/** A compute upstream may have changed: the deps must be checked. */
const FLAG_PENDING = 1 << 1;
/** The sender has writes in the queue (write, writeCompute): a
 *  signal's or a compute's in its _pending, until the tick commits them
 *  (commit, commitCompute). LATER carries it while its steps wait. */
const FLAG_SCHEDULED = 1 << 2;
/** On an owner, which is never written to: the dispose drain took a
 *  child of it down, and compacts its _owned (purge). */
const FLAG_PURGE = FLAG_SCHEDULED;
/** Torn down. A node whose disposal waits for its shields is FLAG_HELD
 *  until its teardown runs. */
const FLAG_DISPOSED = 1 << 3;
/** The value is a Defect: reading it throws. */
const FLAG_ERROR = 1 << 4;
/** The new value counts as changed, whatever it is. On a signal it is
 *  the creation option equal = false, so every write notifies; on a
 *  compute, c.equal(false) sets it for one run. */
const FLAG_MUTABLE = 1 << 5;
/** On a receiver: its fn runs now. A sender read while it runs is read
 *  by its own run, through others: a cycle. See isActive(). */
const FLAG_RUNNING = 1 << 6;

/* Bits 7 and up. Most belong to receivers (Compute, Effect, Action).
 * The owners (Root, Effect) carry PURGE, HELD, SHIELD and RECOVER, any
 * owned node DISPOSING, and FLAG_VISIT goes on any node. A post's flags
 * are a few of a task's (see Post). A bit that only one kind of node
 * carries is shared with one only another kind carries. */
/** On a task that failed and loads again: the error is the last run's,
 *  kept until the settle replaces it. */
const FLAG_REJECTED = 1 << 7;
/** In the first run of an unbound node: reads go to DSTACK, and are
 *  sliced into _deps when the fn returns. A bound node is created with
 *  its dep, single and stable, and never sets up. */
const FLAG_SETUP = 1 << 8;
/** Waiting on async work: the value is the previous one until the node
 *  settles. */
const FLAG_LOADING = 1 << 9;
/** On a task whose channel holds the writes of posts that have not
 *  settled (its _log): it is loading, and does not run until they have.
 *  The bit is LAZY's, which is read at creation alone and not kept. */
const FLAG_POSTED = 1 << 10;
/** The node registers the deps it reads. Set on a new node unless it is
 *  STABLE or bound: those register deps in setup alone (FLAG_SETUP). A
 *  disposing node is not tracking. */
const FLAG_TRACKING = 1 << 11;
/** On an owner whose _hooks holds a recover handler: a single fn is
 *  one. See Hooks. */
const FLAG_RECOVER = 1 << 12;
/** A shielded owner's disposal is held until its shields end. */
const FLAG_HELD = 1 << 13;
/** On a compute, which has no shields: c.equal() in this run, the new
 *  value counts as unchanged. c.equal(false) sets FLAG_MUTABLE instead. */
const FLAG_EQUAL = FLAG_HELD;
/** A task or spawn: a promise or async iterable that its fn returns is
 *  awaited, and settles it. */
const FLAG_ASYNC = 1 << 14;
/** Created with a dep: _dep1 is that dep, and its value is the fn's
 *  first argument. */
const FLAG_BOUND = 1 << 15;
/** Others wait on it: its channel's _waiters resolve when it settles. */
const FLAG_WAITER = 1 << 16;
/** Its cleanups, finalizers, or the abort before them, run now:
 *  controller() gives the aborted controller. */
const FLAG_CLEANING = 1 << 17;
/** Walking an array await (waitArray): settleNotify neither subscribes
 *  it as a waiter nor wakes it as one: its walk rescans instead. */
const FLAG_BLOCKED = 1 << 18;
/** Locked, by a shield or a step's hold, its own or one below it: its
 *  re-run and its disposal wait until the lock ends (LOCKS). */
const FLAG_SHIELD = 1 << 19;
/** c.suspend() was called in this activation. With the callback form,
 *  the callback settles it. */
const FLAG_SUSPEND = 1 << 20;
/** On a task or an effect whose guarded await let its continuation
 *  through, until that step ends (holdStep). Its owners, and an effect
 *  itself, are locked meanwhile. */
const FLAG_HOLD = 1 << 21;
/** Has _dep1 and no _deps, so a pull checks it with checkSingle. */
const FLAG_SINGLE = 1 << 22;
/** Creation option: a compute re-runs in the flush when notified,
 *  instead of waiting for a read. */
const FLAG_EAGER = 1 << 23;
/** On a task or a spawn that called c.shield() without `true`: a soft
 *  shield. While its run loads, its own re-run waits, and follows when
 *  the run settles or fails. Unlike a shield (FLAG_SHIELD), it locks no
 *  owner, and holds no disposal. */
const FLAG_SOFT = 1 << 24;
/** Swept, its teardown pending: the node holds no links and links
 *  nothing again (sweep). A bound node keeps _dep1 to read it, unlinked.
 *  A swept compute runs at most once more, if it had no valid value.
 *  Its teardown leaves its deps alone. */
const FLAG_DISPOSING = 1 << 25;
/** On a node whose _hooks holds a finalizer: a single fn is one, and
 *  the run's end runs them (clearFinalize). See Hooks. */
const FLAG_FINALIZE = 1 << 26;
/** A callback suspend was made while the fn, or a step's callback, still
 *  runs: a delivery is held in HELD until it returns. */
const FLAG_CALLBACK = 1 << 27;
/** c.refuse() was called in an async activation. It becomes FLAG_ERROR
 *  when the activation settles, so readers never see the error flag next
 *  to the previous value. */
const FLAG_REFUSE = 1 << 28;
/** On an owner, which has no c.refuse(): its run failed and its
 *  disposal waits for a child's shield. No handler is asked about its
 *  teardown's error then either, as endRun() asks none now. */
const FLAG_FAILED = FLAG_REFUSE;
/* What a node is, fixed by its class: `_type` on the prototype. */
/** Keeps an _owned list: a Root or an Effect, not the global `c` or an
 *  Action. See isOwner(). */
const TYPE_OWNER = 1;
/** Has subscribers: a Signal or a Compute. */
const TYPE_SENDER = 2;
/** Reads deps: a Compute, an Effect or an Action. */
const TYPE_RECEIVER = 4;

/** A scratch mark, set and cleared within one call that runs no user
 *  code: checkCycle and awaits() mark the nodes they walk, and the
 *  settle passes (settleNotify,
 *  settleDeps) mark the nodes they dedupe. Any node can carry it, a
 *  plain signal too. It is the last bit: 1 << 30 is outside V8's
 *  31-bit Smi range under pointer compression. */
const FLAG_VISIT = 1 << 29;

/** A Defect's type, in order of severity: `type >= PANIC` is a panic or
 *  worse. */
const REFUSE = 1;
const PANIC = 2;
const FATAL = 4;

/* Creation options, passed in a factory's opts. A node's options are
 * fixed once it is created. */
/** A compute waits for its first read before it runs, and a bound
 *  effect for its dep's first change. Read at creation alone: its bit
 *  is FLAG_POSTED in a node's flags. */
const LAZY = 1 << 10;
/** Clears FLAG_TRACKING: a new node takes its options flipped onto the
 *  default (creation XORs them in), so the deps are fixed after setup. */
const STABLE = FLAG_TRACKING;
const EAGER = FLAG_EAGER;

/* States, read with is(). */
const DISPOSED = FLAG_DISPOSED;
const LOADING = FLAG_LOADING;
const ERROR = FLAG_ERROR;
const TRACKING = FLAG_TRACKING;

/** The bits is() answers for. Every other bit reads as unset. */
const PUBLIC = EAGER | TRACKING | DISPOSED | LOADING | ERROR;

/** The creation options by name, as the public API has them:
 *  `Mode.Lazy | Mode.Stable`. The engine reads the bits. */
var Mode = { Lazy: LAZY, Stable: STABLE, Eager: EAGER };

/** The states is() answers for by name: `is(Status.Loading)`. */
var Status = { Disposed: DISPOSED, Loading: LOADING, Error: ERROR };

/**
 * A thenable that silently swallows .then() callbacks. When an async
 * node is disposed or re-run mid-flight, `await c.suspend(promise)`
 * resolves to REGRET — the awaiter calls `.then()` on it, which does
 * nothing, so the continuation never resumes and the closure is GC'd.
 * Chaining on it (then, catch, finally) gives REGRET back, so a chained
 * await stops too. Typed unknown: it stands in for any await's result.
 * @const {?}
 */
var REGRET = { then: regret, catch: regret, finally: regret };

/**
 * The promise of an await without callbacks that waits, from the
 * waiter() that made it until suspend() returns it.
 * @type {Promise | null}
 */
var PROMISE = null;

/**
 * An already resolved promise: settled() chains its guard to it, so
 * the await of a settled failure allocates no promise of its own.
 * @const
 */
var RESOLVED = Promise.resolve();

/**
 * @returns {!Object}
 */
function regret() {
	return REGRET;
}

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
 * await would wait on itself through other tasks (awaits).
 * @const
 */
var CYCLE = "Cycle detected";

/**
 * Thrown when a node's context reads, waits or suspends outside its
 * activation: kept after its run ended, or before it started (a cleanup).
 * It may still write and create nodes. Thrown too by a cleanup or a
 * finalizer registered on a disposed node, as after a plain await: the
 * body goes on as dead code, and stops there.
 * @const
 */
var INACTIVE = "Cannot use a context outside its run";

/**
 * Thrown by the context of a task's or a spawn's activation that has
 * ended: its node ran again, a write took the place of its load, or it
 * was disposed. Code that kept the context, a continuation or a
 * listener, stops at its next use of it. See TaskContext.
 * @const
 */
var ENDED = "Cannot use the context of a run that has ended";

/**
 * Thrown when the callback form of suspend() follows another suspend()
 * in the same activation.
 * @const
 */
var SUSPEND_TWICE = "Cannot call suspend() on a node that is already suspended";

/**
 * Thrown when a fn that suspended with callbacks returns a promise: an
 * async fn, or one returning a promise. The run would have two ends.
 * @const
 */
var SUSPEND_ASYNC = "Cannot suspend() with callbacks in an async fn";

/**
 * Thrown by suspend() in a compute or an effect: only a task and a spawn
 * wait, the callback form included.
 * @const
 */
var SUSPEND_SYNC = "Cannot suspend() in a compute or an effect: use a task or a spawn";
var FINALLY_YIELD = "A generator's finally can't yield";

/* Engine state: the transaction, the drain and the clock. */

/**
 * False while a batch, a flush, a root's fn or a top-level run is
 * active. A write then queues, and the active transaction flushes it.
 * A step after an await runs at idle, and its context queues its writes
 * itself (contextSet).
 * @type {boolean}
 */
var IDLE = true;

/** Whether flush() is draining the queues. A nested flush() leaves the work to it. */
var FLUSHING = false;

/**
 * Whether a step after an await queued writes that have not landed yet
 * (see holdTick).
 * @type {boolean}
 */
var TICKING = false;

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
 * does SEED += 2 and STAMP = SEED. A dynamic run first stamps its
 * existing deps STAMP - 1 (sweepDeps). A read then tags its sender
 * with STAMP: a sender found at STAMP - 1 is a reused dep, counted in
 * REUSED, and any other is new. patchDeps reconciles the deps if the
 * counts differ. STAMP is restored when the run returns; SEED only
 * grows.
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
 * @type {Array<Compute>}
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
 * drain calls UPDATES[i](SENDERS[i], PAYLOADS[i]) for each entry,
 * then clears them back to null. Entries are writes to signals and
 * computes, what posts wrote and their settles, and the settles queued
 * by postSettle. Sized to the longest queued burst the session has seen.
 * @const @type {Array<Sender>}
 */
var SENDERS = [];
/** @const @type {Array} */
var PAYLOADS = [];
/** @const @type {Array<Function | null>} */
var UPDATES = [];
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

/** @const @type {Array<Action>} Actions have a queue of their own, so
 *  its drain only ever sees one shape. */
var ACTIONS = [];

var ACTION_COUNT = 0;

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
 * committed, as pairs [node, time, ...]. They run once the writer is
 * released (unguard), as an await resumed by those writes does: their
 * writes are a change from elsewhere, which reaches the writer, and the
 * writer's own step is not taken for a stale run's.
 * @type {Array<AsyncReceiver | number>}
 */
var GUARD_STEPS = [];

/* Engine state: callback suspends and shields. */

/**
 * The deliveries of callback suspends, as triples [node, fn, value, ...],
 * one per node at most: the first wins. fn is undefined to settle with
 * value, null to fail with it, or a step's callback to call with it.
 * Every delivery passes through here (runDelivery). One made while the
 * node's fn or a step's callback runs stays until that returns, and
 * _update or the step takes it (runStep); any other is taken at once
 * (relay). A throw, a re-run or a disposal drops it.
 * @const @type {Array<Receiver | Function | null | undefined | *>}
 */
var HELD = [];


/**
 * The locks on owner paths, [node, start, time] each: an effect's
 * shield, and the hold of a step a guard let through. An owner is
 * FLAG_SHIELD while a lock starts at it or below it: lock() sets the
 * flag up the path, and a lock that ends clears its path and sets
 * again what the others lock (lockAll). A shield locks its effect, and
 * lasts until the activation ends; its time is -1. A hold locks an
 * effect, or a task's owners, until the step ends (endStep): a re-run
 * or a disposal waits for it to run. A task's own re-run waits through
 * FLAG_HOLD. Only a few are ever active.
 * @const @type {Array<Array<*>>}
 */
var LOCKS = [];

/**
 * How many posts have started: a post's number is its _time.
 * @type {number}
 */
var POSTS = 0;

/**
 * What waits for the tick's writes to land, as [fn, node, payload]
 * triples, run in order as fn(node, payload): a write to a task, every
 * step of a post (its writes, its request, its settle), and a queued
 * settle of a task or spawn. These run user code, a request, an
 * updater, a waiter's callback, a recover handler, which must see the
 * whole tick, not the writes that happened to be queued before it. One
 * entry on the write queue stands for all of them (LATER, runLater).
 * @const @type {Array}
 */
var LATERS = [];

/** Whether runLater runs a step now: a step queued meanwhile is queued
 *  by a step. */
var STEPPING = false;

/**
 * How many steps were queued by steps since LATERS was last empty. A
 * step that queues another, which queues another, without end, is
 * stopped as a cycle when it passes 100000 (runLater). Steps that a
 * batch or an effect queues don't count: a batch may hold any number.
 * @type {number}
 */
var CHAIN = 0;

/* Engine state: errors on their way out of anod. */

/**
 * The outermost owner of each tree a c.fatal() ended since the last
 * flush ended, for isKilled(), each followed by its FATAL, for root()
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

/* Node classes, and what their prototypes share. */

/**
 * An error in the signal graph: a value that failed a compute, effect
 * or task, tagged REFUSE, PANIC or FATAL. A Defect keeps its identity
 * as it travels through reads, awaits and owner chains, so a caught
 * Defect passes on unchanged. Anything else was thrown by user code and
 * is wrapped as PANIC, exactly once. It holds any value: a stack is only
 * there if what it holds has one.
 *
 * A node's Defect is single: `inner` is null. Where errors leave anod
 * (see throwCollected), several are joined into one Defect for the main
 * error, whose `inner` holds the others, each single.
 * @constructor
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
 */
function Clock() { }
/** @type {number} */
Clock.prototype._flag = 0;
/** @type {number} */
Clock.prototype._type = 0;
/** @type {number} */
Clock.prototype._level = -1;
/** @type {Channel | null} */
Clock.prototype._chan = null;
/** @type {Owner | null} */
Clock.prototype._owner = null;

/** Global unowned context for top-level node creation. */
var c = new Clock();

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

/**
 * @constructor
 * @extends {Clock}
 * @implements {Owner}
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
 * @template T
 * @constructor
 * @implements {Sender<T>}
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
	/** @type {T | undefined} The value its queued writes leave, while FLAG_SCHEDULED. */
	this._pending = void 0;
}

/**
 * @constructor
 * @template T, U
 * @param {(function(U, T): T) | (function(T): T)} fn
 * @param {number} flag - FLAG_ASYNC, the setup or bound flags, and the options
 * @param {Sender<U> | null} dep1
 * @param {T=} seed
 * @implements {ICompute<T>}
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
	/** @type {T | undefined} The value its queued writes leave, while FLAG_SCHEDULED. */
	this._pending = void 0;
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
	/** @type {Channel | null} */
	this._chan = null;
	/** @type {Owner | null} The owner that adopted it (addOwned), or null. */
	this._owner = null;
}

/**
 * @constructor
 * @template U, W
 * @param {number} flag - FLAG_ASYNC, the setup or bound flags, and the options
 * @param {(function(U,W): void) | (function(W): void)} fn
 * @param {Sender<U> | null} dep1
 * @param {Owner | null} owner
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
	this._owner = owner;
	/** @type {Channel | null} */
	this._chan = null;
	/** @type {W | undefined} */
	this._args = args;
}

/**
 * The slimmest receiver, made by c.on(): bound to one dep at creation,
 * it calls its fn with the dep's value and its args when the dep
 * changes, and nothing else. It tracks no reads and has no context,
 * hooks, children or channel. It keeps its owner, which disposes it and
 * recovers its errors.
 * @constructor
 * @template U, W
 * @param {function(U, W): void} fn
 * @param {Sender<U>} dep1
 * @param {Owner | Clock} owner
 * @param {W=} args
 * @implements {IAction}
 */
function Action(fn, dep1, owner, args) {
	/** @type {number} */
	this._flag = FLAG_BOUND | FLAG_SINGLE;
	/** @type {(function(U, W): void) | null} */
	this._fn = fn;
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

/**
 * The async state of a task or spawn, held in its _chan field. Created
 * by _channel() on first use: every run of a task or spawn makes one,
 * for its context (enterTask), and so does a sync node's controller().
 * @constructor
 * @implements {Resolver}
 */
function Channel() {
	/** @type {Compute | null} The first task the node waits on: a run
	 *  usually waits on one at a time, which then allocates nothing. */
	this._res1 = null;
	/** @type {Array<Compute> | null} The tasks it waits on besides _res1. */
	this._responds = null;
	/** @type {Array<AsyncReceiver | function(*, boolean): void> | null} The nodes waiting on this task, in pairs: [awaiter, fn(value, isError)]. */
	this._waiters = null;
	/** @type {AbortController | null} */
	this._controller = null;
	/** @type {number} The activation whose returned async iterable is still open, or -1. */
	this._stream = -1;
	/** @type {number} The node's activation, as runOf() reads it: the time its run started, or a write took its place. */
	this._run = 0;
	/**
	 * @type {Array | null} On a task that posts have written to: the
	 *  value it holds for good, then a [post, write] pair for each write
	 *  not yet part of it, in order. The post is null once it has settled.
	 */
	this._log = null;
	/** @type {Context | null} The current activation's context. */
	this._ctx = null;
}

/**
 * The `c` of one activation of a task. Its methods are the node's, and
 * call them on the node while the activation lasts. Once it has ended,
 * when the node runs again, a write takes the place of its load, or the
 * node is disposed, `_node` is null, and the context throws ENDED: a
 * continuation or a listener that kept it cannot reach the node's next
 * activation. Its teardown still has it: a cleanup may write through it.
 * Only a task and a spawn get one. A sync compute or effect gets the
 * node itself, as nothing of its run outlives it but its cleanups.
 * @constructor
 * @implements {Context}
 * @param {Compute} node
 * @param {number} run
 */
function TaskContext(node, run) {
	/** @type {Compute | null} Null once the activation has ended. */
	this._node = node;
	/** @type {number} The activation's time: what c.version() gives. */
	this._run = run;
}

/**
 * The `c` of one activation of a spawn, as TaskContext is a task's.
 * @constructor
 * @implements {Context}
 * @param {Effect} node
 * @param {number} run
 */
function SpawnContext(node, run) {
	/** @type {Effect | null} Null once the activation has ended. */
	this._node = node;
	/** @type {number} The activation's time: what c.version() gives. */
	this._run = run;
}

/**
 * One post: a run of c.post(fn, arg), and the context its fn gets. What
 * it writes to a task is shown at once, and is the task's value for good
 * once the post settles, or is dropped if it fails. A post runs to
 * completion: nothing re-runs or disposes it.
 * @constructor
 * @param {Owner | null} owner - whose recover handlers take its failure
 */
function Post(owner) {
	/**
	 * @type {number} FLAG_RUNNING while the fn runs, FLAG_LOADING while
	 *  it waits, FLAG_SUSPEND while its request is open, FLAG_ASYNC if the
	 *  fn returned a promise, which ends it then, and FLAG_ERROR once it
	 *  has failed, with the error in _value.
	 */
	this._flag = FLAG_RUNNING;
	/** @type {*} What it failed with. */
	this._value = void 0;
	/** @type {Owner | null} */
	this._owner = owner;
	/** @type {number} Its place among the posts: they send in this order. */
	this._time = ++POSTS;
	/** @type {Array<Compute> | null} The tasks whose logs hold its writes. */
	this._tasks = null;
	/** @type {Array | null} [task, write] pairs written this tick, until it commits them. */
	this._pending = null;
	/** @type {Function | null} Its request, until its turn to send it. */
	this._send = null;
	/** @type {Function | null} Settle the promise suspend() gave for the request. */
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

/** The prototypes, which the methods are assigned to. @const */
var RootProto = Root.prototype;
var SignalProto = Signal.prototype;
var ComputeProto = Compute.prototype;
var EffectProto = Effect.prototype;
var ActionProto = Action.prototype;
var PostProto = Post.prototype;
var ClockProto = Clock.prototype;
var TaskContextProto = TaskContext.prototype;
var SpawnContextProto = SpawnContext.prototype;


RootProto._type = TYPE_OWNER;
SignalProto._type = TYPE_SENDER;
ComputeProto._type = TYPE_SENDER | TYPE_RECEIVER;
EffectProto._type = TYPE_OWNER | TYPE_RECEIVER;
ActionProto._type = TYPE_RECEIVER;

/** Every node answers _chan: these never have a channel. */
SignalProto._chan = ActionProto._chan = null;

SignalProto._ctime = 0;

/**
 * Read on disposal to find the owner to compact. An owned compute
 * keeps no reference back to its owner. It owns nothing either:
 * sweepTree() walks it as a leaf.
 */
ComputeProto._owned = null;

/**
 * The Effect fields an Action does not have, for the shared paths
 * that read them: its links, a failed run and recovery.
 */
ActionProto._deps = ActionProto._owned = ActionProto._hooks = null;

/**
 * Classifies what an async run rejected with, for _error(): a value
 * for a compute, a failed run for an effect.
 */
ComputeProto._wrap = defect;
EffectProto._wrap = failure;

/**
 * Never called on a signal: every call site tests a flag a signal
 * never has. They stay because removing them measurably slows the
 * compute-heavy benchmarks (Kairo diamond and triangle, about 10%).
 */
SignalProto._refresh =
	SignalProto._update = NOOP;

// Receiver#_read — internal dep tracking, called from c.get(), c.error() and track()
ComputeProto._read = EffectProto._read = _read;

ComputeProto._readAsync = EffectProto._readAsync = _readAsync;

/* Factories: signal(), root(), and those on every owner. */

/**
 * Creates a signal. A write notifies when the value is not `===` the
 * current one. For an object changed in place, c.touch(s, fn) changes
 * it and notifies.
 * @template T
 * @param {T} value
 * @returns {Signal<T>}
 */
function signal(value) {
	return new Signal(value);
}

/**
 * The fn of a task made from a value, c.task(value): it never loads, so
 * a run keeps the value the writes left.
 * @template T
 * @param {Compute<T>} c
 * @param {T} prev
 * @returns {T}
 */
function keepPrev(c, prev) {
	return prev;
}

/**
 * @param {function(Root): void} fn
 * @returns {Root}
 */
function root(fn) {
	let node = new Root();
	startRoot(node, fn);
	return node;
}

/**
 * Creates a compute, or a task when async is FLAG_ASYNC.
 * Unbound: compute(fn, seed?, opts?)
 * Bound:   compute(dep, fn, seed?, opts?)
 * @template T, U
 * @param {Owner} owner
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
		node = new Compute(/** @type {!Function} */(fnOrSeed), async | FLAG_BOUND | FLAG_SINGLE | (opts & EAGER), depOrFn, optsOrSeed);
	}
	own(owner, node);
	if (!(opts & LAZY)) {
		pull(node);
	}
	return node;
}

/**
 * Creates an effect, or a spawn when async is FLAG_ASYNC.
 * Unbound: effect(fn, opts?, args?)
 * Bound:   effect(dep, fn, opts?, args?)
 * @template U, W
 * @param {Owner} owner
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
		node = new Effect(async | FLAG_BOUND | FLAG_SINGLE, /** @type {!Function} */(fnOrOpts), depOrFn, owner, args);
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

/** @this {Owner} */
function compute(depOrFn, fnOrSeed, optsOrSeed, opts) {
	return makeCompute(this, 0, depOrFn, fnOrSeed, optsOrSeed, opts);
}

/**
 * c.task(fn) and c.task(dep, fn). Given no fn, c.task(value) is a value
 * that changes only by writes: a post's write is shown on top of it
 * until the post settles, and is dropped if the post fails. It is owned
 * as any task is; on the global `c`, it has no owner and no deps, and is
 * collected like a signal.
 * @this {Owner}
 */
function task(depOrFn, fnOrSeed, optsOrSeed, opts) {
	if (typeof depOrFn !== "function" && typeof fnOrSeed !== "function") {
		return makeCompute(this, FLAG_ASYNC, keepPrev, depOrFn);
	}
	return makeCompute(this, FLAG_ASYNC, depOrFn, fnOrSeed, optsOrSeed, opts);
}

/** @this {Owner} */
function effect(depOrFn, fnOrOpts, optsOrArgs, args) {
	return makeEffect(this, 0, depOrFn, fnOrOpts, optsOrArgs, args);
}

/** @this {Owner} */
function spawn(depOrFn, fnOrOpts, optsOrArgs, args) {
	return makeEffect(this, FLAG_ASYNC, depOrFn, fnOrOpts, optsOrArgs, args);
}

/**
 * Creates an action: it calls fn(value, args) with the dep's value
 * now, and again each time the dep changes. Its owner disposes it, and
 * its errors go to its owner's recover handlers.
 * @this {Owner | Clock}
 * @template U, W
 * @param {Sender<U>} dep
 * @param {function(U, W): void} fn
 * @param {W=} args
 * @returns {Action<U, W>}
 */
function on(dep, fn, args) {
	let node = new Action(fn, dep, this, args);
	own(this, node);
	startEffect(node);
	return node;
}

/** Install factory methods on Clock, which Root inherits, and Effect */
EffectProto.compute = ClockProto.compute = compute;
EffectProto.task = ClockProto.task = task;
EffectProto.effect = ClockProto.effect = effect;
EffectProto.spawn = ClockProto.spawn = spawn;
EffectProto.on = ClockProto.on = on;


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
	let flag = this._flag;
	let state = sender._flag;
	/** A sender that runs is read by its own run, through others. */
	if (state & (FLAG_DISPOSED | FLAG_RUNNING) || sender === /** @type {Sender} */(this)) {
		throw new Error(state & FLAG_DISPOSED || sender === /** @type {Sender} */(this) ? ILLEGAL_READ : CYCLE);
	}
	if ((flag & (FLAG_RUNNING | FLAG_LOADING | FLAG_TRACKING)) !== (FLAG_RUNNING | FLAG_TRACKING)) {
		if (!(flag & FLAG_RUNNING)) {
			/** After the run: in an async continuation or a stream, as an
			 *  await reads. Outside the activation, there is none. */
			if (!isActive(this)) {
				throw new Error(INACTIVE);
			}
			return this._readAsync(sender);
		}
		/** Stable after setup: nothing to track, and a stable run never
		 *  stamps, so skip the stamp compare that would always miss. */
		if (!(flag & FLAG_SETUP)) {
			if (state & (FLAG_STALE | FLAG_PENDING)) {
				sender._refresh();
				state = sender._flag;
			}
			if (state & FLAG_ERROR) {
				throw sender._value._err;
			}
			return sender._value;
		}
	}
	/** Sync path: version-tagged dep tracking with VSTACK restore. */
	let version = STAMP;
	if (sender._stamp === version) {
		/** Already read this run: an errored sender throws on every read. */
		if (state & FLAG_ERROR) {
			throw sender._value._err;
		}
		return sender._value;
	}
	if (state & (FLAG_STALE | FLAG_PENDING)) {
		sender._refresh();
	}
	let stamp = sender._stamp;
	sender._stamp = version;
	if (stamp === version - 1) {
		REUSED++;
	} else {
		this._read(sender, stamp);
	}
	if (sender._flag & FLAG_ERROR) {
		throw sender._value._err;
	}
	return sender._value;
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
		this._flag &= ~FLAG_SINGLE;
	} else {
		this._deps.push(sender, 0);
	}
}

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
		subscribe(this, sender);
	}
	if (sender._flag & FLAG_ERROR) {
		throw sender._value._err;
	}
	return sender._value;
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
 * Links sender to receiver outside receiver's sync run (reads after
 * an await, settled waiters). Like _read, a second
 * dependency clears FLAG_SINGLE.
 * @param {Receiver} receiver
 * @param {Sender} sender
 */
function subscribe(receiver, sender) {
	if (receiver._dep1 === null) {
		receiver._dep1 = sender;
		receiver._dep1slot = connect(sender, receiver, -1);
	} else {
		let deps = receiver._deps;
		if (deps === null) {
			receiver._deps = [sender, connect(sender, receiver, 0)];
			receiver._flag &= ~FLAG_SINGLE;
		} else {
			let depslot = deps.length;
			deps.push(sender, connect(sender, receiver, depslot));
		}
	}
}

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
	node._flag &= ~FLAG_SINGLE;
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
		if (node._dep1 !== null) {
			node._flag |= FLAG_SINGLE;
		} else {
			node._flag &= ~FLAG_SINGLE;
		}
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

	/** Trim or null out, update FLAG_SINGLE */
	if (tail === 0) {
		node._deps = null;
		if (node._dep1 !== null) {
			node._flag |= FLAG_SINGLE;
		}
	} else {
		node._flag &= ~FLAG_SINGLE;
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
 * Stamps a receiver's existing deps with `stamp` (the run's STAMP - 1)
 * before a dynamic run, saving any stamp above FENCE to VSTACK. A dep
 * that the run reads again is then counted in REUSED.
 * @param {number} stamp
 * @param {Sender | null} dep1
 * @param {Array<Sender> | null} deps
 * @returns {number} the number of deps
 */
function sweepDeps(stamp, dep1, deps) {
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
		dep1._stamp = stamp;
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
			dep._stamp = stamp;
		}
		depCount += count >> 1;
	}
	VCOUNT = vcount;
	return depCount;
}

/**
 * Whether any dep the node has read in its current run is loading:
 * c.loading() with no argument. The reads already subscribed, so this
 * only scans. In the sync part of a first run, the deps read so far
 * are _dep1 and the run's DSTACK slice; in a dynamic re-run, the deps
 * stamped with its version, since the others may be dropped after it.
 * A stable node reads the same deps every run, and after an await the
 * deps are linked as they are read, so then every dep counts.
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
 * Marks every subscriber of `node` with `flag`, and wakes (_receive)
 * the ones that were neither pending nor stale already. Disposed,
 * swept and locked subscribers are marked but not woken; _receive
 * tests these too.
 * @param {Sender} node
 * @param {number} flag
 */
function notify(node, flag) {
	let sub = node._sub1;
	if (sub !== null) {
		let flags = sub._flag;
		sub._flag |= flag;
		if (!(flags & (FLAG_PENDING | FLAG_STALE | FLAG_DISPOSED | FLAG_SHIELD | FLAG_DISPOSING))) {
			sub._receive();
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
				sub._receive();
			}
		}
	}
}

/**
 * Checks if any dep of a receiver actually changed since it
 * last ran. Pulls stale compute deps to ensure they're current. A
 * check made outside any run, such as a stream's next value or a
 * guarded await's step, runs it through transact(): pulling the deps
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
 * checkRun for a FLAG_SINGLE node: brings its one dep up to date, then
 * re-runs the node if that dep changed, or clears its flags. It
 * recurses along single-dep chains. It cannot loop forever: a cycle
 * that a change can reach has a node with two deps, which goes to
 * checkRun, and checkRun detects cycles.
 * @param {Receiver} node
 * @returns {void}
 */
function checkSingle(node) {
	let dep = node._dep1;
	let flag = dep._flag;
	if (flag & FLAG_STALE) {
		dep._update();
	} else if (flag & FLAG_PENDING) {
		if (flag & FLAG_SINGLE) {
			checkSingle(/** @type {Receiver} */(dep));
		} else {
			checkRun(/** @type {Receiver} */(dep));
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
		node._receive();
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
 * @param {(Compute | Effect | Action)=} node
 * @returns {void}
 */
function contextRefresh(node) {
	inStep(IDLE && isStep(this), refreshNode, node !== void 0 ? node : this, void 0);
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
	if (node._type & TYPE_RECEIVER) {
		runOrPost(node, null, markStale);
	}
}

ClockProto.refresh = RootProto.refresh = ComputeProto.refresh = EffectProto.refresh = contextRefresh;

/* Writes: c.set(), c.touch(), and the write queue. */

/**
 * A write to a signal. Outside any run, with no write queued for it,
 * it is a tick of its own: the value is stored, and its readers run
 * before it returns. Otherwise it is queued for the next tick: the
 * value goes to _pending, and the tick commits it. An updater runs at
 * once, on the value the writes queued before it leave, so two updaters
 * in one tick both count, and one that throws throws to the writer,
 * having written nothing. A write at idle to a signal a step's write is
 * queued for lands now, with it.
 * @template T
 * @param {Signal<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function write(node, value) {
	let flag = node._flag;
	if (flag & FLAG_SCHEDULED) {
		node._pending = resolveValue(node._pending, value);
		if (IDLE) {
			flush();
		}
		return;
	}
	value = resolveValue(node._value, value);
	if (IDLE) {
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
		node._flag = flag | FLAG_SCHEDULED;
		node._pending = value;
		postSettle(node, null, commit);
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
 * Drain handler for a signal's queued writes: stores what they left,
 * and notifies if it changed. The signal takes writes for the next tick
 * from here on. _pending is cleared: a write at idle sets only _value,
 * and would leave it holding a value the signal no longer has.
 * @template T
 * @param {Signal<T>} node
 * @returns {void}
 */
function commit(node) {
	let value = node._pending;
	node._pending = void 0;
	node._flag &= ~FLAG_SCHEDULED;
	if (node._value !== value) {
		node._value = value;
		notify(node, FLAG_STALE);
	}
}

/**
 * A write to a compute. It overrides the value the fn derived, until a
 * dep changes: the fn then runs again, with the written value as prev.
 * The value waits in _pending for the tick to commit it, as a signal's
 * does, and outside any run the write is a tick of its own. An updater
 * runs at once, on the value the writes queued before it leave. A
 * disposed node takes no writes. A task, and a compute that waits on a
 * callback, have rules of their own (writeTask).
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
		writeTask(node, value);
		return;
	}
	if (flag & (FLAG_STALE | FLAG_PENDING) && !(flag & (FLAG_SCHEDULED | FLAG_RUNNING))) {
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
		/** Its run, or the flush after it, may have disposed it. */
		flag = node._flag;
		if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
			return;
		}
	}
	if (typeof value === "function") {
		let current = flag & FLAG_SCHEDULED ? node._pending : node._value;
		/** A failed compute, or one that runs after it failed, holds a
		 *  Fault: the updater gets the value it had before. */
		value = value(current instanceof Fault ? current._val : current);
		/** The updater may have written or disposed it: its write was
		 *  first. */
		flag = node._flag;
		if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
			return;
		}
	}
	node._pending = value;
	if (!(flag & FLAG_SCHEDULED)) {
		/** Outside any run, with nothing queued, it is committed as a
		 *  tick of its own, and never enters the write queue: the drain
		 *  then reads signals alone, as it does in a program that writes
		 *  no computes. With a step's writes queued, it lands behind
		 *  them, in the order the writes were made. */
		if (IDLE && SENDER_COUNT === 0) {
			transact(commitCompute, node);
			return;
		}
		node._flag = flag | FLAG_SCHEDULED;
		postSettle(node, null, commitCompute);
	}
	if (IDLE) {
		flush();
	}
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
 * the call, as a signal's does. While posts hold writes in the task's
 * log it goes into the log as it is, and is replayed with them, so it
 * is applied over the server's answer to a post, not over the post's
 * guess.
 * @template T
 * @param {Compute<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function writeTask(node, value) {
	later(commitTask, node, value);
	if (IDLE) {
		flush();
	}
}

/**
 * Queues fn(node, payload) to run once the tick's writes have landed
 * (LATERS). LATER carries FLAG_SCHEDULED while it is on the write
 * queue, and the drain clears it with the queue. So when a drain is
 * stopped as a cycle, the steps it left behind are not lost: a post's
 * settle among them would leave its tasks loading for good. They run
 * with the next step that is queued, before it.
 * @param {function(?, ?): void} fn
 * @param {AsyncReceiver | Post} node
 * @param {*} payload
 * @returns {void}
 */
function later(fn, node, payload) {
	if (STEPPING) {
		CHAIN++;
	}
	LATERS.push(fn, node, payload);
	if (!(LATER._flag & FLAG_SCHEDULED)) {
		LATER._flag |= FLAG_SCHEDULED;
		postSettle(LATER, null, runLater);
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
	if (SENDERS[SENDER_COUNT - 1] !== node) {
		postSettle(node, null, runLater);
		return;
	}
	let laters = LATERS;
	let i = 0;
	while (i < laters.length) {
		STEPPING = true;
		try {
			laters[i](laters[i + 1], laters[i + 2]);
		} catch (err) {
			collect(err);
		}
		STEPPING = false;
		TIME++;
		i += 3;
		if (CHAIN > 1e5) {
			laters.length = i = CHAIN = 0;
			collect(new Error(CYCLE));
		} else if (SENDERS[SENDER_COUNT - 1] !== node) {
			break;
		}
	}
	if (i < laters.length) {
		laters.splice(0, i);
		postSettle(node, null, runLater);
	} else {
		laters.length = 0;
		CHAIN = 0;
		node._flag &= ~FLAG_SCHEDULED;
	}
}

/**
 * Drain handler for a write to a compute: stores what its queued writes
 * left, and tells its readers if that changed. It runs no fn: a dep
 * that changed in the same tick left the node stale, and its run then
 * takes the written value as prev. The write replaces an error.
 * @template T
 * @param {Compute<T>} node
 * @returns {void}
 */
function commitCompute(node) {
	let flag = (node._flag &= ~FLAG_SCHEDULED);
	let value = node._pending;
	node._pending = void 0;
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
 * Lands one write to a task, once the tick's other writes have. It
 * replaces an error. A load in flight started before the write, so the
 * write takes its place (supersede), and the task's waiters resume with
 * the value (settleTask). On a task that holds the writes of posts, the
 * write joins their order, settled already: it shows at once, and is
 * the task's value for good once the posts before it have settled.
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
	if (flag & FLAG_POSTED) {
		let log = node._chan._log;
		log.push(null, value);
		refold(node, log);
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
	let chan = node._chan;
	let loading = (flag & FLAG_LOADING) !== 0 || (chan !== null && chan._stream === chan._run);
	if (loading) {
		supersede(node);
		flag = node._flag;
	}
	node._flag = flag & ~(FLAG_ERROR | FLAG_REJECTED);
	let changed = loading || (flag & FLAG_ERROR) !== 0 || node._value !== value;
	if (changed) {
		node._value = value;
		node._ctime = TIME;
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
		task._receive();
	} else if (flag & FLAG_WAITER) {
		settleNotify(task, !changed);
	} else if (changed) {
		notify(task, FLAG_STALE);
	}
}

/**
 * Ends the activation of a task that is in flight, for a write that
 * takes its place: the controller is aborted, its waits are dropped,
 * its finalizers and cleanups run, which close a stream, and a new
 * activation number makes what it delivers later stale. The task's own
 * waiters stay. A continuation that a guard let through just before
 * goes on as dead code, and stops at its next suspend.
 * @param {Compute} node
 * @returns {void}
 */
function supersede(node) {
	let chan = node._chan;
	if (chan !== null) {
		resetChannel(node);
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
	node._flag &= ~(FLAG_LOADING | FLAG_HOLD | FLAG_SOFT | FLAG_REFUSE);
	/** The cleanups ran at this time, and the activation it replaces may
	 *  have started at it. */
	let time = (node._time = ++TIME);
	if (node._chan !== null) {
		node._chan._run = time;
	}
}

/**
 * Batch-drain handler for c.touch(). No value write: every one notifies,
 * as every changing write does.
 * @template T
 * @param {Sender<T>} node
 */
function poke(node) {
	notify(node, FLAG_STALE);
}

/**
 * Queues `fn(node, payload)` on the write queue, which the drain
 * runs in order: a write (write, writeCompute, which mark it
 * FLAG_SCHEDULED), a c.touch(), a refresh(), or a settle made while the
 * engine is busy, such as a callback resolved from inside another
 * node's fn. Each brings its own handler, so the drain loop does not
 * branch. A queued settle leaves the node loading until the drain
 * settles it, so a run in progress never sees the graph change under
 * it. A settle made while the node's own fn runs (FLAG_CALLBACK) is
 * held by the node instead.
 * @param {Sender | Disposer} node
 * @param {*} payload
 * @param {Function} fn
 * @returns {void}
 */
function postSettle(node, payload, fn) {
	let index = SENDER_COUNT++;
	SENDERS[index] = /** @type {Sender} */(node);
	PAYLOADS[index] = payload;
	UPDATES[index] = fn;
}

/**
 * Runs fn(node, payload) now, at idle, as a transaction, or queues it
 * for the running drain (postSettle).
 * @param {Sender | Disposer} node
 * @param {*} payload
 * @param {function(?, ?): void} fn
 * @returns {void}
 */
function runOrPost(node, payload, fn) {
	if (IDLE) {
		transact(fn, node, payload);
	} else {
		postSettle(node, payload, fn);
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
 * changes the value. A run or a transaction queues it. Given fn, it
 * changes the value first: fn gets what a read would now, the writes
 * queued for it included, and what it returns is ignored.
 * @template T
 * @param {Sender<T>} sender
 * @param {(function(T): void)=} fn
 * @returns {void}
 */
function clockTouch(sender, fn) {
	if (sender._flag & FLAG_DISPOSED) {
		throw new Error(ILLEGAL_READ);
	}
	if (typeof fn === "function") {
		fn(sender._flag & FLAG_SCHEDULED ? sender._pending : sender._peek());
		/** fn may have disposed it. */
		if (sender._flag & FLAG_DISPOSED) {
			return;
		}
	}
	if (IDLE) {
		notify(sender, FLAG_STALE);
		flush();
	} else {
		postSettle(sender, null, poke);
	}
}

/**
 * c.touch() on a node's context: queued as c.set() is (contextSet).
 * @throws
 * @template T
 * @this {Receiver}
 * @param {Sender<T>} sender
 * @param {(function(T): void)=} fn
 * @returns {void}
 */
function contextTouch(sender, fn) {
	inStep(IDLE && isStep(this), clockTouch, sender, fn);
}

/**
 * Calls fn(a, b). In a step, its writes are queued, and land when the
 * step ends.
 * @template R
 * @param {boolean} step
 * @param {function(?, ?): R} fn
 * @param {*} a
 * @param {*} b
 * @returns {R}
 */
function inStep(step, fn, a, b) {
	if (step) {
		IDLE = false;
		try {
			return fn(a, b);
		} finally {
			IDLE = true;
			holdTick();
		}
	}
	return fn(a, b);
}

/**
 * Opens a step's run for a call through a task's or a spawn's context
 * that may start a transaction of its own: a pull, a creation, a post.
 * At idle, a transaction lands what is queued when it ends, and the
 * step's writes would land with it, in the middle of the step. Inside,
 * they wait for the step to end, as its c.set() does (inStep). Returns
 * whether it opened one, for leave().
 * @param {?} node
 * @returns {boolean}
 */
function enter(node) {
	if (IDLE && node !== null && !(node._flag & FLAG_DISPOSED) && isStep(node)) {
		IDLE = false;
		return true;
	}
	return false;
}

/**
 * Closes what enter() opened.
 * @param {boolean} open
 * @returns {void}
 */
function leave(open) {
	if (open) {
		IDLE = true;
		holdTick();
	}
}

/**
 * At idle, whether a write through the node's context belongs to a step
 * of its run, after an await: it is queued, and lands when the step
 * ends. Parked at a suspend, the run has no step open: a write from its
 * listener is one from outside. In a step's callback, a callback
 * suspend sets the bit while the step still runs. A disposed node's
 * context has ended: from outside a run, it throws.
 * @throws
 * @param {Receiver} node
 * @returns {boolean}
 */
function isStep(node) {
	let flag = node._flag;
	/** A tree a c.fatal() ended is torn down at the tick's end: a
	 *  continuation it let through before can't write past it. */
	if (flag & FLAG_DISPOSED || (flag & FLAG_DISPOSING && isKilled(node))) {
		throw new Error(ENDED);
	}
	return (flag & (FLAG_SUSPEND | FLAG_CALLBACK)) !== FLAG_SUSPEND && isActive(node);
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
 * c.set() on a node's context. In a run, the write is queued, as any
 * is. After an await, the continuation's step is a tick of its own: the
 * write is queued, and lands when the step ends (endTick). Outside
 * its run, as from an event handler, it is a write from outside, and so
 * is one made while the run waits at a suspend.
 * @throws
 * @template T
 * @this {Receiver}
 * @param {Sender<T>} sender
 * @param {(function(T): T) | T} value
 * @returns {void}
 */
function contextSet(sender, value) {
	if (IDLE && isStep(this)) {
		IDLE = false;
		try {
			clockSet(sender, value);
		} finally {
			IDLE = true;
		}
		holdTick();
	} else {
		clockSet(sender, value);
	}
}

/**
 * Makes sure a step's queued writes land, if nothing else lands them
 * first: its next suspend or its settle does (endTick), and otherwise a
 * microtask does. That one waits a second microtask, so that the settle
 * of a step that writes and then returns, a reaction queued after it,
 * goes first and takes the writes with it.
 * @returns {void}
 */
function holdTick() {
	if (!TICKING) {
		TICKING = true;
		RESOLVED.then(nextTick);
	}
}

/** @returns {void} */
function nextTick() {
	RESOLVED.then(endTick);
}

/**
 * Lands what a step queued, if a step queued anything that has not
 * landed yet. Its errors go to the owners of the nodes that failed, and
 * what none takes is an unhandled rejection: never to the step, which
 * wrote nothing wrong.
 * @returns {void}
 */
function endTick() {
	if (TICKING) {
		TICKING = false;
		if (IDLE && queued()) {
			try {
				flush();
			} catch (err) {
				RESOLVED.then(function () {
				throw err;
			});
			}
		}
	}
}

ClockProto.set = clockSet;
/** A root's context writes as the global `c` does, until the root is
 *  disposed: from outside a run, it has ended then, and throws (isStep:
 *  a root has no run of its own). During the disposal, its cleanups
 *  still write through it. */
RootProto.set = ComputeProto.set = EffectProto.set = contextSet;
ClockProto.touch = ComputeProto.touch = EffectProto.touch = contextTouch;

/**
 * c.batch(fn) on a node's context: fn(ctx) runs, and its writes land
 * together. In a run, or in a step after an await, they do already, so
 * fn just runs: a step's writes land when it ends. From outside, as in
 * a listener, it is a transaction of its own. Returns what fn returns.
 * @throws
 * @template R
 * @param {Receiver} node
 * @param {!Object} ctx - the node, or its task's or spawn's context
 * @param {function(?): R} fn
 * @returns {R}
 */
function batchOn(node, ctx, fn) {
	return inStep(IDLE && isStep(node), transact, fn, ctx);
}

/**
 * @template R
 * @this {Receiver}
 * @param {function(Receiver): R} fn
 * @returns {R}
 */
/** The global `c` and a live root have no step: a transaction. */
ClockProto.batch = ComputeProto.batch = EffectProto.batch = TaskContextProto.batch = SpawnContextProto.batch = function (fn) {
	return batchOn(nodeOf(this), this, fn);
};

/**
 * c.guard(fn): writes that never run their writer again. fn runs when
 * the flush the writer ran in has drained, and the writes it makes land
 * together. While they commit, the writer is marked stale, which the
 * walk skips, so a change they make never reaches it: not by the
 * senders it reads, and not by the computes over them. A change from
 * anywhere else does, and it then runs again and reads its own writes.
 * A guard made at idle lands at once, and one made in a step when the
 * step's tick ends, as a write does.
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
		if (isStep(node)) {
			holdTick();
		} else {
			flush();
		}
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
	let fns = [];
	let rest = 0;
	for (let i = 0; i < count; i += 4) {
		if (GUARDS[i] === node) {
			fns.push(GUARDS[i + 1], GUARDS[i + 2], GUARDS[i + 3]);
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
	for (let i = 0; i < fns.length; i += 3) {
		let ctx = fns[i];
		if (
			!(node._flag & FLAG_DISPOSED) &&
			(ctx === node ? node._time === fns[i + 2] : ctx._node === node)
		) {
			try {
				fns[i + 1](ctx);
			} catch (err) {
				/** UNWIND, from a c.fatal() in fn, is no error. */
				if (err !== UNWIND) {
					raise(node._owner, failure(err));
				}
			}
		}
	}
	/** A disposal's cleanups write once the flush runs: they are fn's too. */
	if (SENDER_COUNT + DISPOSER_COUNT > 0 && !(node._flag & (FLAG_STALE | FLAG_PENDING | FLAG_DISPOSED))) {
		node._flag |= FLAG_STALE;
	} else {
		GUARD = null;
		/** A task fn pulled may have settled and resumed a step. */
		if (GUARD_STEPS.length > 0) {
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
 * it either. The activation stays as it was, on its channel (runOf).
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
	if (GUARD_STEPS.length > 0) {
		runGuardSteps();
	}
}

/**
 * Runs the callback steps that the guarded writes resumed (GUARD_STEPS),
 * now that the writer is released. Each still checks that its run is
 * current (relay). Their writes land in the same drain. A step's error
 * goes to its node, in relay, so the loop needs no catch of its own.
 * @returns {void}
 */
function runGuardSteps() {
	let steps = GUARD_STEPS;
	GUARD_STEPS = [];
	for (let i = 0; i < steps.length; i += 2) {
		relay(/** @type {AsyncReceiver} */(steps[i]), /** @type {number} */(steps[i + 1]));
	}
}

/**
 * @this {Receiver}
 * @param {function(Receiver): void} fn
 * @returns {void}
 */
ComputeProto.guard = EffectProto.guard = TaskContextProto.guard = SpawnContextProto.guard = function (fn) {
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

ClockProto.peek = ComputeProto.peek = EffectProto.peek = peek;

/** On the global `c` and a root, which track nothing, c.get() is
 *  c.peek(): code that takes a context reads through c.get() whichever
 *  it is given. */
ClockProto.get = peek;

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
	return this._flag & FLAG_ERROR ? this._value._err : this._value;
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
	return node._flag & FLAG_ERROR ? node._value._err : node._value;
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
	} else if (flag & FLAG_SINGLE) {
		checkSingle(this);
	} else {
		checkRun(this);
	}
};

/**
 * Moves a re-run's stamps on, once the previous run's teardown is done:
 * its cleanups, which still belong to it, read its version, not the new
 * run's.
 * @param {Receiver} node
 * @param {number} time
 * @returns {void}
 */
function stamp(node, time) {
	node._time = time;
	if (node._chan !== null) {
		node._chan._run = time;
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
	/** A task held for its step does not re-run: its flags stay, and
	 *  the step's end replays the change. Neither does one that holds
	 *  the writes of posts, until they have settled (settlePost), nor a
	 *  soft shield's while its run loads: the settle runs it again. */
	if (flag & (FLAG_HOLD | FLAG_POSTED | FLAG_SOFT) && flag & (FLAG_HOLD | FLAG_POSTED | FLAG_LOADING)) {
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
				FLAG_REJECTED |
				FLAG_SOFT
			)) |
		FLAG_RUNNING;

	/** Reset channel state from previous activation. Handles both
	 *  async nodes and sync nodes using controller().
	 *  The controller is aborted before the cleanups run. */
	if (this._chan !== null) {
		resetChannel(this);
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
	stamp(this, time);
	if (value !== null) {
		this._flag |= FLAG_ERROR;
	} else if (!(flag & (FLAG_TRACKING | FLAG_SETUP))) {
		try {
			let ctx = flag & FLAG_ASYNC ? enterTask(this) : this;
			if (flag & FLAG_BOUND) {
				let dep = this._dep1;
				if (dep._flag & (FLAG_STALE | FLAG_PENDING)) {
					dep._refresh();
				}
				if (dep._flag & (FLAG_ERROR | FLAG_DISPOSED | FLAG_RUNNING)) {
					throw boundError(this, dep);
				}
				value = this._fn(dep._value, ctx, prev);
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
		if (flag & FLAG_SETUP) {
			if (this._dep1 !== null || this._deps !== null) {
				restartSetup(this);
			}
			dbase = DBASE;
			DBASE = DCOUNT;
		} else {
			reused = REUSED;
			REUSED = 0;
			depCount = sweepDeps(version - 1, this._dep1, this._deps);
			depsLen = this._deps !== null ? this._deps.length : 0;
		}

		/** A stable node that throws in setup stays in setup: its deps are
		 *  those of its first run that completes. */
		let threw = false;
		try {
			value = this._fn(flag & FLAG_ASYNC ? enterTask(this) : this, prev);
		} catch (error) {
			value = failRun(this, error);
			threw = true;
		}

		if (flag & FLAG_SETUP) {
			if (DCOUNT > DBASE) {
				let stack = DSTACK;
				let deps = (this._deps = stack.slice(DBASE, DCOUNT));
				for (let i = DBASE; i < DCOUNT; i++) {
					stack[i] = null;
				}
				for (let i = 0; i < deps.length; i += 2) {
					deps[i + 1] = connect(/** @type {Sender} */(deps[i]), this, i);
				}
				DCOUNT = DBASE;
			} else if (this._dep1 !== null) {
				this._flag |= FLAG_SINGLE;
			}
			DBASE = dbase;
			if (!threw || flag & FLAG_TRACKING) {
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
		 *  after an await too: it stays in setup until that settles. */
		if ((flag & (FLAG_TRACKING | FLAG_SETUP)) === FLAG_SETUP && !(state & FLAG_DISPOSING)) {
			state = this._flag |= FLAG_SETUP;
		}
		/** A generator: its steps run as callback steps. */
		if ((state & (FLAG_ASYNC | FLAG_CALLBACK)) === FLAG_ASYNC && startGen(this, value)) {
			state = this._flag;
		}
		/** Callbacks and a promise give the run two ends: it fails, as a
		 *  throw in the fn does. The promise is let go, settled or not. */
		if (state & FLAG_CALLBACK && isThenable(value)) {
			value = failRun(this, twoEnds(value));
			state = this._flag;
		}
		if (state & FLAG_CALLBACK) {
			/** What a callback delivered while the fn ran ends the run,
			 *  and the fn's return value is ignored. A callback runs now,
			 *  so that its reads link like reads after an await, and the
			 *  steps it continues with run too (see runStep). */
			try {
				value = runStep(this);
			} catch (err) {
				value = failRun(this, err);
			}
			/** Nothing delivered yet, or a step waits: loading from here
			 *  on. Like the promise path, the settle that ends loading
			 *  notifies even if it resolves to the seed. */
			if (value === REGRET) {
				this._flag = (this._flag | FLAG_LOADING) & ~FLAG_CALLBACK;
				startedLoading(this, flag, time);
				return;
			}
			/** The run never started loading: runStep marked it loading
			 *  only for the steps, so it ends as a sync run does. The
			 *  steps read as after an await, so a dep the fn read too is
			 *  linked twice: settleDeps drops the copy. */
			this._flag &= ~(FLAG_LOADING | FLAG_CALLBACK | FLAG_SOFT);
			if (this._deps !== null) {
				settleDeps(this);
			}
		} else if (state & FLAG_ASYNC && startAsync(this, value, time)) {
			startedLoading(this, flag, time);
			return;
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
		if (flag & FLAG_LOADING || this._flag & FLAG_WAITER) {
			this._value = this._flag & FLAG_ERROR ? new Fault(/** @type {Defect} */(value), prev) : value;
			this._ctime = time;
			if (this._flag & FLAG_WAITER) {
				settleNotify(this, true, true);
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
 * Settles an async compute. Clears loading, resolves waiters, notifies
 * subscribers, and re-runs if a change arrived while a soft shield held
 * the run. Settling always completes the activation;
 * only the subscriber notification depends on the value having
 * changed, which c.equal() decides as in the sync tail of _update.
 * Handles both value and error: when FLAG_ERROR is set before
 * calling, or the activation called c.refuse(), the value is
 * treated as an error.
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
	if (flag & FLAG_REJECTED) {
		last = last._val;
		flag &= ~(FLAG_ERROR | FLAG_REJECTED);
	}
	if (flag & FLAG_REFUSE) {
		flag = (flag | FLAG_ERROR) & ~FLAG_REFUSE;
	}
	/** The activation ends: a stable task's first one ends its setup,
	 *  unless it failed, and a held step and a soft shield end with it. */
	this._flag = flag & ~(FLAG_LOADING | FLAG_HOLD | FLAG_SOFT | (flag & FLAG_ERROR ? 0 : FLAG_SETUP));

	if (flag & FLAG_FINALIZE) {
		value = endFinalize(this, value);
		flag |= this._flag & FLAG_ERROR;
	}

	/** A new value is stored even when c.equal(true) says it is no
	 *  change, as in the sync tail. A settle that ends loading is a
	 *  change whatever the value: its readers were told it started
	 *  (startedLoading), and a reader of c.loading() must see it end. */
	let changed =
		flag & (FLAG_ERROR | FLAG_LOADING)
			? true
			: value !== this._value
				? !(flag & FLAG_EQUAL)
				: !!(flag & FLAG_MUTABLE);
	this._value = flag & FLAG_ERROR ? new Fault(/** @type {Defect} */(value), last) : value;

	/** Outside a drain, the flush() below starts the pass at TIME + 1.
	 *  Inside one (a queued settle), that flush() returns at once, and
	 *  the readers re-run in the current pass, at TIME. */
	if (changed) {
		this._ctime = FLUSHING ? TIME : TIME + 1;
	}

	/** A callback step that ends the run settles it here too: its
	 *  steps read as after an await, and may link a dep twice. */
	if (this._deps !== null) {
		settleDeps(this);
	}
	/** A change that a soft shield held back: the run still lands,
	 *  failed or not, and its readers see it as they would any settle.
	 *  The re-run follows, below. */
	let stale = flag & FLAG_SOFT ? isStale(this) : false;
	if (stale) {
		this._flag &= ~(FLAG_STALE | FLAG_PENDING);
	}

	if (this._flag & FLAG_WAITER) {
		settleNotify(this, !changed);
	} else if (changed) {
		notify(this, FLAG_STALE);
	}
	if (changed) {
		try {
			flush();
		} catch (err) {
			if (!stale) {
				throw err;
			}
			/** The re-run below still happens: its flush throws this. */
			collect(err);
		}
	}

	/** The held re-run. It is queued and flushed, as a fn must never
	 *  run while idle, and its readers are told, as by _receive: they
	 *  see it start loading again. Unless the flush disposed it, or a
	 *  reader ran it again already. */
	if (stale) {
		if (runOf(this) === time && !(this._flag & FLAG_DISPOSED)) {
			this._flag |= FLAG_STALE;
			COMPUTES[COMPUTE_COUNT++] = this;
			notify(this, FLAG_PENDING);
		}
		flush();
	}
};

/**
 * Compute notification handler: marks its subscribers PENDING, so
 * they only re-run if its value turns out to change. An eager compute,
 * or one that others await (FLAG_WAITER), is also queued on COMPUTES
 * to re-run in the flush rather than on its next read. In-flight
 * async work is left alone: the notice may resolve to no change, so
 * it is only torn down when the node actually re-runs (_update) or is
 * disposed. A swept or disposed compute is never woken.
 * @this {Compute}
 * @returns {void}
 */
ComputeProto._receive = function () {
	let flag = this._flag;
	if (
		!(
			flag &
			(FLAG_EAGER |
				FLAG_WAITER |
				FLAG_LOADING |
				FLAG_DISPOSING |
				FLAG_DISPOSED)
		)
	) {
		notify(this, FLAG_PENDING);
	} else if (flag & (FLAG_DISPOSING | FLAG_DISPOSED)) {
		return;
	} else {
		/** A loading task that nothing pulls stays lazy, but a dep that
		 *  changed ends its run, whose answer is dropped: the drain aborts
		 *  its request (abortCtrl). A pending notice may still resolve
		 *  to no change, so it is left alone. */
		if (flag & (FLAG_EAGER | FLAG_WAITER | FLAG_STALE)) {
			COMPUTES[COMPUTE_COUNT++] = this;
		}
		notify(this, FLAG_PENDING);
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
	if (this._chan !== null) {
		resetChannel(this);
		/** Reject any nodes awaiting this task. */
		let chan = this._chan;
		if (chan._waiters !== null) {
			rejectWaiters(this, chan, new Defect(new Error("Awaited task was disposed"), PANIC));
		}
		/** Its log goes with it: the posts that waited for one of its
		 *  writes to settle no longer do. */
		if (chan._log !== null) {
			let log = chan._log;
			chan._log = null;
			wakeLog(log);
		}
	}
	let error = this._hooks !== null ? clearHooks(this) : null;
	endContext(this);
	this._fn = this._value = this._pending = this._chan = this._owner = null;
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
	this._flag |= this._flag & FLAG_ASYNC ? FLAG_REFUSE : FLAG_ERROR;
	return val instanceof Defect ? val : new Defect(val, REFUSE);
};

/* Effects, spawns and actions. */

/**
 * @this {Effect}
 */
EffectProto._update = function () {
	let time = TIME;
	let flag = this._flag;
	/** A locked or held node does not re-run: its flags stay, and the
	 *  shield's release or the step's end replays the change. Neither
	 *  does a soft shield's while its run loads: the settle replays it. */
	if (flag & (FLAG_SHIELD | FLAG_HOLD | FLAG_SOFT) && flag & (FLAG_SHIELD | FLAG_HOLD | FLAG_LOADING)) {
		return;
	}
	/** Tear down the previous activation's channel: its controller is
	 *  aborted whether the activation is in flight or has completed,
	 *  as a compute's is. Done here rather than in _receive, so a
	 *  pending notice that resolves to no change leaves its waiters
	 *  and controller alone. */
	if (this._chan !== null) {
		resetChannel(this);
		this._flag &= ~FLAG_SOFT;
	}

	if (flag & FLAG_LOADING) {
		this._flag &= ~(FLAG_LOADING | FLAG_SUSPEND);
		/** The run it replaces never settled, so the duplicate links
		 *  its reads across awaits left are dropped here: the sweep
		 *  below stamps senders, and keeps every link to one read
		 *  again. */
		settleDeps(this);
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

	if (!(flag & (FLAG_TRACKING | FLAG_SETUP))) {
		try {
			let ctx = flag & FLAG_ASYNC ? enterSpawn(this) : this;
			if (flag & FLAG_BOUND) {
				let dep = this._dep1;
				if (dep._flag & (FLAG_STALE | FLAG_PENDING)) {
					dep._refresh();
				}
				if (dep._flag & (FLAG_ERROR | FLAG_DISPOSED | FLAG_RUNNING)) {
					throw boundError(this, dep);
				}
				value = this._fn(dep._value, ctx, args);
			} else {
				value = this._fn(ctx, args);
			}
		} finally {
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
			depCount = sweepDeps(version - 1, this._dep1, deps);
			depsLen = deps !== null ? deps.length : 0;
		}

		/** A stable node that throws in setup stays in setup, as a compute
		 *  does. */
		let threw = true;
		try {
			value = this._fn(flag & FLAG_ASYNC ? enterSpawn(this) : this, args);
			threw = false;
		} finally {
			if (flag & FLAG_SETUP) {
				if (DCOUNT > DBASE) {
					let stack = DSTACK;
					let deps = (this._deps = stack.slice(DBASE, DCOUNT));
					for (let i = DBASE; i < DCOUNT; i++) {
						stack[i] = null;
					}
					for (let i = 0; i < deps.length; i += 2) {
						deps[i + 1] = connect(/** @type {Sender} */(deps[i]), this, i);
					}
					DCOUNT = DBASE;
				} else if (this._dep1 !== null) {
					this._flag |= FLAG_SINGLE;
				}
				DBASE = dbase;
				/** A stable spawn tracks the reads of its whole first
				 *  activation, after an await too: it stays in setup until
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
		/** A generator: its steps run as callback steps. */
		if ((flag & (FLAG_ASYNC | FLAG_CALLBACK)) === FLAG_ASYNC && startGen(this, value)) {
			flag = this._flag;
		}
		if (flag & FLAG_CALLBACK) {
			/** Callbacks and a promise give the run two ends: it fails, as
			 *  a throw in the fn does (abortRun). */
			if (isThenable(value)) {
				throw twoEnds(/** @type {!IThenable<*>} */(value));
			}
			/** Loading from here on, until the callback delivers. */
			this._flag = (flag | FLAG_LOADING) & ~FLAG_CALLBACK;
			settleHeldEffect(this);
			return;
		}
		if (flag & FLAG_ASYNC && startAsync(this, value, time)) {
			return;
		}
		/** The run ends here: a suspend it made, of a settled task or
		 *  a promise it never awaited, ends with it, and so does a soft
		 *  shield: nothing could ask for a re-run while it ran. */
		this._flag &= ~(FLAG_SETUP | FLAG_SUSPEND | FLAG_SOFT);
		if (this._flag & FLAG_FINALIZE) {
			unwrap(clearFinalize(this));
		}
		/** It ends here, and so does its shield. A node locked only
		 *  by a shield below it keeps the lock. */
		if (flag & FLAG_SHIELD) {
			unshield(this);
		}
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
	 *  unless it failed, and a held step and a soft shield end with it. */
	this._flag &= ~(FLAG_LOADING | FLAG_SUSPEND | FLAG_HOLD | FLAG_SOFT | (flag & FLAG_ERROR ? 0 : FLAG_SETUP));
	/** A step a guarded await let through failed after the node was
	 *  disposed in the window, a disposal that waited for the step: its
	 *  owners wait no longer once its lock ends. The run is stale, so its
	 *  error goes to its own handlers, as a catch in the continuation
	 *  would take it, and no further. */
	let orphan = (flag & (FLAG_ERROR | FLAG_HOLD | FLAG_HELD)) === (FLAG_ERROR | FLAG_HOLD | FLAG_HELD);

	/** A finalizer that throws fails a run that settled without an
	 *  error; a failed run keeps its own. One of its own tree's
	 *  c.fatal() is seen by endRun. */
	if (flag & FLAG_FINALIZE) {
		err = endFinalize(this, err);
		flag |= this._flag & FLAG_ERROR;
	}
	/** The activation ends, failed or not: the duplicate deps that
	 *  reads across awaits left are dropped, as a task's settle does. */
	if (this._deps !== null) {
		settleDeps(this);
	}
	if (flag & FLAG_ERROR) {
		this._flag &= ~FLAG_ERROR;
		if (orphan) {
			/** Its own lock still holds what waited: that is replayed
			 *  as the lock comes off (releaseHold). */
			checkRecover(this, /** @type {Defect} */(err), false);
			flush();
			return;
		}
		/** What no handler takes is thrown by the flush or transaction
		 *  the settle runs in, as a disposal's error is (raise), to
		 *  whoever started it: a settle at idle is a transaction of its
		 *  own, so it goes to whoever called resolve(), or into the
		 *  promise chain. */
		err = endRun(this, /** @type {Defect} */(err));
		if (err !== null) {
			collect(err);
		}
		/** Its own handler took it: a change that a soft shield held
		 *  back runs it again. What waited for its step was replayed as
		 *  its lock ended (endRun). */
		if (flag & FLAG_SOFT && this._flag & (FLAG_STALE | FLAG_PENDING)) {
			replayHold(this);
			flush();
		}
		return;
	}
	/** A change that arrived while locked, by a shield or the hold of
	 *  a step, is replayed when the lock ends, and one that a soft
	 *  shield held back when the run settles. */
	if (flag & FLAG_SHIELD) {
		unshield(this);
	} else if (flag & FLAG_SOFT && this._flag & (FLAG_STALE | FLAG_PENDING)) {
		replayHold(this);
		flush();
	}
};

/**
 * @this {Effect}
 * @returns {void}
 */
EffectProto._receive = function () {
	let flag = this._flag;
	if (flag & (FLAG_SHIELD | FLAG_HOLD | FLAG_DISPOSING | FLAG_DISPOSED)) {
		return;
	}
	if (this._owned === null) {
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
	if (this._flag & (FLAG_SHIELD | FLAG_HOLD)) {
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
	if (this._chan !== null) {
		resetChannel(this);
	}
	let error = clearRun(this);
	this._fn =
		this._args =
		this._chan =
		this._owned =
		this._owner =
		null;
	return error;
};

/**
 * An action's run: its dep, brought up to date, gives fn its value.
 * There is nothing to tear down before it, and it tracks nothing.
 * @this {Action}
 */
ActionProto._update = function () {
	let dep = this._dep1;
	this._time = TIME;
	if (dep._flag & (FLAG_STALE | FLAG_PENDING)) {
		dep._refresh();
	}
	this._flag &= ~(FLAG_STALE | FLAG_PENDING);
	if (dep._flag & (FLAG_ERROR | FLAG_DISPOSED | FLAG_RUNNING)) {
		throw boundError(this, dep);
	}
	this._fn(dep._value, this._args);
};

/**
 * @this {Action}
 * @returns {void}
 */
ActionProto._receive = function () {
	if (!(this._flag & (FLAG_DISPOSING | FLAG_DISPOSED))) {
		ACTIONS[ACTION_COUNT++] = this;
	}
};

/**
 * @this {Action}
 * @returns {null} no error: an action has no teardown of its own
 */
ActionProto._dispose = function () {
	let flag = this._flag;
	this._flag = FLAG_DISPOSED;
	dropDeps(this, flag);
	this._fn = this._args = this._owner = null;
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

SignalProto.is = RootProto.is = ComputeProto.is = EffectProto.is = ActionProto.is = is;

/**
 * Whether `node`'s body runs: its fn now, an async continuation while it
 * is loading, or the async iterable its fn returned, which goes on after
 * the first yield. Its context may read and suspend only then.
 * @param {Receiver} node
 * @returns {boolean}
 */
function isActive(node) {
	let flag = node._flag;
	/** A task that is loading for the writes of posts has no run. */
	return (flag & FLAG_RUNNING) !== 0 || (flag & (FLAG_LOADING | FLAG_POSTED)) === FLAG_LOADING ||
		(node._chan !== null && node._chan._stream === node._chan._run);
}

/**
 * Registers a cleanup fn on this owner, in its hooks (see Hooks).
 * @this {Owner}
 * @param {function(): void} fn
 * @returns {void}
 */
function cleanup(fn) {
	addHook(this, fn, 0);
}

/**
 * Adds a cleanup or a finalizer to the node's hooks. Disposed, in its
 * teardown, on a re-run too, or a context that ended, its hooks have
 * run or run now: one added then, in a hook of the teardown or in dead
 * code after a plain await, runs at once, and what it throws goes to
 * the caller. It never joins the next run.
 * @param {Owner | Receiver | null} node
 * @param {function(): void} fn
 * @param {number} kind - 0 for a cleanup, or FLAG_FINALIZE
 * @returns {void}
 */
function addHook(node, fn, kind) {
	if (node === null || node._flag & (FLAG_DISPOSED | FLAG_CLEANING)) {
		fn();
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
	addHook(this, fn, FLAG_FINALIZE);
}

/** finalize on Effect and Compute: a task's run ends as a spawn's does. */
EffectProto.finalize = ComputeProto.finalize = finalize;

/**
 * Ends this owner's tree: no handler is asked, and nothing in it runs
 * again from now. The tick's flush disposes it and throws a FATAL:
 * outside anod, that is now, so the caller gets the FATAL. Otherwise
 * UNWIND is thrown, to stop the code that runs, and the tree is torn
 * down when the tick ends: once the run, the root's fn or the step
 * after an await is done. Given a Defect, it escalates its error.
 * @this {Owner}
 * @param {*} val
 * @returns {void}
 */
EffectProto.fatal = RootProto.fatal = SpawnContextProto.fatal = function (val) {
	let node = nodeOf(this);
	killTree(node, val instanceof Defect ? val.error : val);
	/** After an await, the tree is torn down when the step ends. */
	if (IDLE) {
		if (node._type & TYPE_RECEIVER && isActive(/** @type {Receiver} */(node))) {
			holdTick();
		} else {
			flush();
		}
	}
	throw UNWIND;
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
	/** A hold of its own, or the shield it has, gives way to it. */
	node._flag &= ~FLAG_HOLD;
	freeLock(node);
	lock(node, node, -1);
}

EffectProto.shield = TaskContextProto.shield = SpawnContextProto.shield = shield;

/**
 * Returns this node's Channel, allocating it into _chan on first use
 * (see Channel). A sync node that never uses one keeps _chan null.
 * @this {AsyncReceiver}
 * @returns {Channel}
 */
function _channel() {
	let channel = this._chan;
	if (channel === null) {
		channel = this._chan = new Channel();
		/** A task's or a spawn's first run makes it (enterTask), before
		 *  a guard can move _time on: _time is the activation. A sync
		 *  node's has no continuation to keep. */
		channel._run = this._time;
	}
	return channel;
}

ComputeProto._channel = EffectProto._channel = _channel;

/**
 * Returns the AbortController of this async activation, which is
 * aborted on re-run or dispose. Every call in one activation gets
 * the same controller, since they would all be aborted together.
 * A controller the user aborted is replaced with a fresh one.
 * @this {AsyncReceiver}
 * @returns {AbortController}
 */
function controller() {
	let node = liveOf(this);
	/** An ended run's is aborted. */
	if (node === null) {
		return aborted();
	}
	/** In its own cleanup, after teardown aborted it, or disposed. The
	 *  channel of a disposed node is not reallocated. */
	if (node._flag & (FLAG_DISPOSED | FLAG_CLEANING)) {
		let ctrl = node._chan !== null ? node._chan._controller : null;
		/** One an abort listener asked for meanwhile is the next run's. */
		return ctrl === null || !ctrl.signal.aborted ? aborted() : ctrl;
	}
	let channel = node._channel();
	let ctrl = channel._controller;
	if (ctrl === null || ctrl.signal.aborted) {
		ctrl = channel._controller = new AbortController();
	}
	return ctrl;
}

ComputeProto.controller = EffectProto.controller = TaskContextProto.controller = SpawnContextProto.controller = controller;

/**
 * A new AbortController, aborted: what a run that has ended gets.
 * @returns {AbortController}
 */
function aborted() {
	let ctrl = new AbortController();
	ctrl.abort();
	return ctrl;
}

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
	if (tasks === void 0) {
		return depsLoading(this);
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
 * reactively.
 *
 * Usage: `let err = c.error(task); if (err) handleError(err);`
 * @this {AsyncReceiver}
 * @param {Sender} sender
 * @returns {{ error: *, type: number } | null}
 */
function errorOf(sender) {
	try {
		this.get(sender);
	} catch (err) {
		/** The sender's own error is the answer. Misuse throws on. */
		if (sender._flag & FLAG_ERROR && err === sender._value._err) {
			return err;
		}
		throw err;
	}
	return null;
}

ComputeProto.loading = EffectProto.loading = loadingOf;
ComputeProto.error = EffectProto.error = TaskContextProto.error = SpawnContextProto.error = errorOf;

/**
 * Returns the current activation's sequence number. It grows with
 * each re-run (it is the time of the flush that started the run), and
 * with a write that takes the place of a load. Useful for manual
 * staleness detection across async boundaries. A disposed node's is
 * -1, which matches no activation: a body that checks its version
 * after an await bails out, as it does after a re-run.
 * @this {Receiver}
 * @returns {number}
 */
ComputeProto.version = EffectProto.version = function () {
	return this._flag & FLAG_DISPOSED ? -1 : runOf(this);
};

/**
 * The activation's own time, its teardown's included, whether a re-run
 * or a disposal ends it: -1 once it has ended.
 * @this {TaskContext | SpawnContext}
 * @returns {number}
 */
TaskContextProto.version = SpawnContextProto.version = function () {
	return this._node === null ? -1 : this._run;
};

/* Activation contexts: the `c` of a task's or a spawn's run. */

/**
 * Starts a task's activation: the context of the one before ends, if
 * its teardown has not ended it already, and the run gets a new one.
 * @param {Compute} node
 * @returns {TaskContext}
 */
function enterTask(node) {
	let chan = node._channel();
	if (chan._ctx !== null) {
		chan._ctx._node = null;
	}
	return (chan._ctx = new TaskContext(node, chan._run));
}

/**
 * Starts a spawn's activation, as enterTask() does a task's.
 * @param {Effect} node
 * @returns {SpawnContext}
 */
function enterSpawn(node) {
	let chan = node._channel();
	if (chan._ctx !== null) {
		chan._ctx._node = null;
	}
	return (chan._ctx = new SpawnContext(node, chan._run));
}

/**
 * Ends the context of the node's activation, if it has one. Called once
 * its teardown is done, so that its cleanups may still use it, and when
 * a run fails before its fn gets a new one.
 * @param {Receiver | Owner} node
 * @returns {void}
 */
function endContext(node) {
	let chan = node._chan;
	if (chan !== null && chan._ctx !== null) {
		chan._ctx._node = null;
		chan._ctx = null;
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

/*
 * The methods of a context call the node's own, on the node. Written
 * out one by one, not copied in a loop, so that a compiler that renames
 * properties sees each of them. Most throw ENDED once the activation
 * has ended. A few give what the caller wants of an ended run instead:
 * current() false, suspend() an await that never resumes, controller()
 * an aborted controller, cleanup() and finalize() run their fn at once,
 * to close what the stale code opened, version() -1, and peek() reads
 * as it does anywhere.
 */

/**
 * Whether the run this context belongs to is still the node's current
 * one: false once the node has run again, a write took the place of its
 * load, or it was disposed. A body checks it after an await to stop
 * early.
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
	let node = nodeOf(this);
	let open = enter(node);
	try {
		return node.get(sender);
	} finally {
		leave(open);
	}
};

/**
 * Reads as peek() does anywhere, an ended context's too; in a step, a
 * pull doesn't land the step's writes (enter).
 * @template T
 * @this {Context}
 * @param {Sender<T>} sender
 * @returns {T}
 */
TaskContextProto.peek = SpawnContextProto.peek = function (sender) {
	let open = enter(this._node);
	try {
		return sender._peek();
	} finally {
		leave(open);
	}
};

/* The methods a sync run calls too stay on the node, and its context
 * forwards them: on a node they read `this`, with no context to check. */

/**
 * @this {Context}
 * @param {number} flag
 * @returns {boolean}
 */
TaskContextProto.is = SpawnContextProto.is = function (flag) {
	return nodeOf(this).is(flag);
};

/**
 * @this {Context}
 * @returns {void}
 */
TaskContextProto.refresh = SpawnContextProto.refresh = function (node) {
	nodeOf(this).refresh(node);
};

/**
 * @this {Context}
 * @param {(Sender | Array<Sender>)=} tasks
 * @returns {boolean}
 */
TaskContextProto.loading = SpawnContextProto.loading = function (tasks) {
	let node = nodeOf(this);
	let open = enter(node);
	try {
		return node.loading(tasks);
	} finally {
		leave(open);
	}
};

/**
 * @this {Context}
 * @param {function(): void} fn
 * @returns {void}
 */
TaskContextProto.cleanup = SpawnContextProto.cleanup = function (fn) {
	addHook(this._node, fn, 0);
};

/**
 * @this {Context}
 * @param {function(): void} fn
 * @returns {void}
 */
TaskContextProto.finalize = SpawnContextProto.finalize = function (fn) {
	addHook(this._node, fn, FLAG_FINALIZE);
};

/**
 * @this {TaskContext}
 * @param {boolean=} eq
 * @returns {void}
 */
TaskContextProto.equal = function (eq) {
	nodeOf(this).equal(eq);
};

/**
 * @this {TaskContext}
 * @param {*} val
 * @returns {Defect}
 */
TaskContextProto.refuse = function (val) {
	return nodeOf(this).refuse(val);
};

/**
 * @this {SpawnContext}
 * @param {function(Defect): void} fn
 * @returns {void}
 */
SpawnContextProto.recover = function (fn) {
	nodeOf(this).recover(fn);
};

/**
 * @template T
 * @this {Context}
 * @param {Sender<T>} sender
 * @param {(function(T): T) | T} value
 * @returns {void}
 */
TaskContextProto.set = SpawnContextProto.set = function (sender, value) {
	nodeOf(this).set(sender, value);
};

/**
 * @template T
 * @this {Context}
 * @param {Sender<T>} sender
 * @param {(function(T): void)=} fn
 * @returns {void}
 */
TaskContextProto.touch = SpawnContextProto.touch = function (sender, fn) {
	nodeOf(this).touch(sender, fn);
};

/**
 * One iterable for every c.wait(): generators never interleave, and
 * yield* asks it for its iterator and takes the first result in one go,
 * so a wait allocates nothing. The first next() after [Symbol.iterator]
 * yields the input; the next one gives back what was sent in, done. A
 * throw() rethrows into the generator, at the yield*.
 */
var WAIT = {
	_input: null,
	_fresh: false,
	/** @type {{ done: boolean, value: * }} */
	_result: { done: false, value: void 0 },
	/** @param {*} value */
	next: function (value) {
		let result = WAIT._result;
		result.done = !WAIT._fresh;
		result.value = WAIT._fresh ? WAIT._input : value;
		WAIT._fresh = false;
		WAIT._input = null;
		return result;
	},
	/** @param {*} err */
	throw: function (err) {
		throw err;
	}
};
WAIT[Symbol.iterator] = function () {
	WAIT._fresh = true;
	return WAIT;
};

/**
 * For a generator run in TypeScript, which gives every bare yield one
 * type: `yield* c.wait(x)` yields x, and evaluates to what it gives, as
 * `yield x` does, typed by x.
 * @this {Context}
 * @param {*} input
 * @returns {!Object}
 */
TaskContextProto.wait = SpawnContextProto.wait = function (input) {
	WAIT._input = input;
	return WAIT;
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
	let node = nodeOf(this);
	let open = enter(node);
	try {
		return node.compute(depOrFn, fnOrSeed, optsOrSeed, opts);
	} finally {
		leave(open);
	}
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
	let node = nodeOf(this);
	let open = enter(node);
	try {
		return node.task(depOrFn, fnOrSeed, optsOrSeed, opts);
	} finally {
		leave(open);
	}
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
	let node = nodeOf(this);
	let open = enter(node);
	try {
		return node.effect(depOrFn, fnOrOpts, optsOrArgs, args);
	} finally {
		leave(open);
	}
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
	let node = nodeOf(this);
	let open = enter(node);
	try {
		return node.spawn(depOrFn, fnOrOpts, optsOrArgs, args);
	} finally {
		leave(open);
	}
};

/**
 * @template U, W
 * @this {SpawnContext}
 * @param {Sender<U>} dep
 * @param {function(U, W): void} fn
 * @param {W=} args
 * @returns {Action}
 */
SpawnContextProto.on = function (dep, fn, args) {
	let node = nodeOf(this);
	let open = enter(node);
	try {
		return node.on(dep, fn, args);
	} finally {
		leave(open);
	}
};

/* Posts: writes that take time. */

/**
 * Starts a post: runs fn(c, arg) as a write that takes time. A write is
 * committed when the run that made it ends: for any other run that is
 * the tick, and for a post it is when the post settles. Until then what
 * it writes to a task is shown, on top of the task's value; when the
 * post settles, its writes are the task's value for good, and if it
 * fails they are dropped, and the error goes to the handlers of the
 * owner that posted, or is thrown by the flush.
 *
 * A post ends with what its fn does:
 * - nothing: it settles in the tick it started in;
 * - c.suspend(request): it ends when the request does (PostProto.suspend);
 * - a promise it returns, as an async fn does: it ends when that settles.
 * @this {Owner | Clock | Post}
 * @template A
 * @param {function(Post, A): *} fn
 * @param {A=} arg
 * @returns {void}
 */
function post(fn, arg) {
	let node = nodeOf(this);
	/** A disposed node's context has ended, as for c.set() (isStep). */
	if (IDLE && node._flag & FLAG_DISPOSED) {
		throw new Error(ENDED);
	}
	/** Through a spawn's context, in a step: the post joins its tick. */
	let open = this !== node && enter(node);
	try {
		transact(runPost, new Post(/** @type {Owner | null} */(node._type & TYPE_OWNER ? node : node._owner)), fn, arg);
	} finally {
		leave(open);
	}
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
	let result;
	try {
		result = fn(node, arg);
	} catch (err) {
		node._flag |= FLAG_ERROR;
		node._value = err;
	}
	/** What the fn pulled ran at this time (see commitCompute). */
	TIME++;
	let flag = (node._flag &= ~FLAG_RUNNING);
	if (!(flag & FLAG_ERROR)) {
		if (isThenable(result)) {
			node._flag = flag | FLAG_ASYNC | FLAG_LOADING;
			result.then(
				function () {
					endPost(node, void 0, false);
				},
				function (err) {
					endPost(node, err, true);
				}
			);
			return;
		}
		/** Its request ends it. */
		if (flag & FLAG_SUSPEND) {
			return;
		}
	}
	later(settlePost, node, null);
}

/**
 * c.set() in a post. A write to a task is kept in its log until the
 * post settles (guess); any other write is a plain one. In the fn it is
 * queued for the tick, as any write is; after an await or in a callback,
 * the step's writes land together when it ends. Once the post is over,
 * its context writes as from outside.
 * @this {Post}
 * @template T
 * @param {Sender<T>} sender
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
PostProto.set = function (sender, value) {
	if (!(this._flag & (FLAG_RUNNING | FLAG_LOADING))) {
		clockSet(sender, value);
		return;
	}
	let idle = IDLE;
	IDLE = false;
	try {
		/** A signal is never async: this is a task that is alive. */
		if ((sender._flag & (FLAG_ASYNC | FLAG_DISPOSED | FLAG_DISPOSING)) === FLAG_ASYNC) {
			if (this._pending === null) {
				this._pending = [sender, value];
				later(landPost, this, null);
			} else {
				this._pending.push(sender, value);
			}
		} else {
			clockSet(sender, value);
		}
	} finally {
		IDLE = idle;
	}
	if (idle) {
		holdTick();
	}
};

/**
 * c.touch() in a post: queued for the tick, as a plain write is.
 * @this {Post}
 * @param {Sender} sender
 * @returns {void}
 */
PostProto.touch = function (sender) {
	inStep(IDLE && (this._flag & (FLAG_RUNNING | FLAG_LOADING)) !== 0, clockTouch, sender, void 0);
};

/**
 * The request of a post: fn(resolve, reject), called when it is the
 * post's turn (canSend), so posts that write the same task send one at
 * a time, in the order they started. A promise the fn returns is
 * adopted. In a fn that returned no promise, the request's outcome ends
 * the post; otherwise it settles the promise this returns, for the fn
 * to await. Anything but a function is returned as it is: a promise is
 * a request already sent, which nothing can order.
 * @this {Post}
 * @param {*} request
 * @returns {*}
 */
PostProto.suspend = function (request, onResolve, onReject) {
	let callbacks = onResolve !== void 0;
	if (typeof request !== "function") {
		if (!callbacks || !isThenable(request)) {
			return request;
		}
		/** Already sent: its answer is taken in the post's turn. */
		let sent = request;
		request = function () {
			return sent;
		};
	}
	let flag = this._flag;
	if (flag & FLAG_SUSPEND) {
		throw new Error(SUSPEND_TWICE);
	}
	if (!(flag & (FLAG_RUNNING | FLAG_LOADING))) {
		throw new Error(INACTIVE);
	}
	this._flag = flag | FLAG_SUSPEND | FLAG_LOADING;
	this._send = request;
	let node = this;
	let promise;
	if (callbacks) {
		/** The answer runs the post's next step (stepPost). */
		this._flag |= FLAG_CALLBACK;
		this._resolve = onResolve;
		this._reject = onReject === void 0 ? null : onReject;
	} else {
		promise = new Promise(function (resolve, reject) {
			node._resolve = resolve;
			node._reject = reject;
		});
	}
	/** Behind what the step wrote: its turn is taken on those tasks too.
	 *  The step ends here, as a node's does at its suspend: what the
	 *  flush throws is not the post's error (endTick). */
	later(sendPost, this, null);
	if (IDLE) {
		TICKING = true;
		endTick();
	}
	return promise;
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
	return inStep(IDLE && (this._flag & (FLAG_RUNNING | FLAG_LOADING)) !== 0, transact, fn, this);
};

/** A post is no node: it owns nothing, and posts for its owner. */
PostProto._type = 0;

ClockProto.post = EffectProto.post = PostProto.post = SpawnContextProto.post = post;

/**
 * Lands what a post wrote to tasks in one tick: each write enters its
 * task's log, and the tasks show them. A post that failed since writes
 * nothing.
 * @param {Post} node
 * @returns {void}
 */
function landPost(node) {
	let writes = node._pending;
	node._pending = null;
	if (writes === null || node._flag & FLAG_ERROR) {
		return;
	}
	let count = writes.length;
	for (let i = 0; i < count; i += 2) {
		let task = /** @type {Compute} */ (writes[i]);
		if (!(task._flag & (FLAG_DISPOSED | FLAG_DISPOSING))) {
			guess(node, task, writes[i + 1]);
		}
	}
}

/**
 * Enters one write of a post into a task's log, and shows it. The
 * first write to a task opens its log over the value it has: the task
 * is loading from then on, and does not run until every post has
 * settled (FLAG_POSTED). A load in flight could carry the value from
 * before the post or from after it, and nothing can tell which, so it
 * is dropped, and the task runs again once the log is empty (settlePost).
 * So does a task that had failed.
 *
 * A post's writes to a task stay together, in the place of its first:
 * a later one, such as the server's answer, lands under the writes
 * that other posts made since.
 * @param {Post} node
 * @param {Compute} task
 * @param {*} write
 * @returns {void}
 */
function guess(node, task, write) {
	let chan = task._channel();
	let log = chan._log;
	if (log === null) {
		let flag = task._flag;
		if (flag & FLAG_LOADING || chan._stream === chan._run) {
			supersede(task);
			flag = task._flag | FLAG_STALE;
		}
		/** A failed task shows the value it had before, and loads again
		 *  afterwards, as one whose load was dropped. */
		if (flag & FLAG_ERROR) {
			task._value = task._value._val;
			flag |= FLAG_STALE;
		}
		task._flag = (flag & ~(FLAG_ERROR | FLAG_REJECTED)) | FLAG_LOADING | FLAG_POSTED;
		log = chan._log = [task._value];
		/** It starts loading: its readers are told, whatever the value. */
		task._ctime = TIME;
		notify(task, FLAG_STALE);
	}
	let i = log.length;
	while (i > 1 && log[i - 2] !== node) {
		i -= 2;
	}
	if (i === 1) {
		if (node._tasks === null) {
			node._tasks = [task];
		} else {
			node._tasks.push(task);
		}
		log.push(node, write);
	} else {
		log.splice(i, 0, node, write);
	}
	refold(task, log);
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
 * Shows what a task's log holds now, and notifies if that changed.
 * @param {Compute} task
 * @param {Array} log
 * @returns {void}
 */
function refold(task, log) {
	let value = fold(log, log.length);
	/** What the updaters pulled ran at this time (see commitCompute). */
	TIME++;
	if (value !== task._value) {
		task._value = value;
		task._ctime = TIME;
		notify(task, FLAG_STALE);
	}
}

/**
 * Whether a post may send its request: no post that started before it
 * has an unsettled write in a log it writes to. The posts have one
 * order, so the oldest one that waits can always send.
 * @param {Post} node
 * @returns {boolean}
 */
function canSend(node) {
	let tasks = node._tasks;
	if (tasks !== null) {
		let time = node._time;
		for (let i = 0; i < tasks.length; i++) {
			let chan = tasks[i]._chan;
			let log = chan !== null ? chan._log : null;
			if (log !== null) {
				for (let j = 1; j < log.length; j += 2) {
					let other = log[j];
					if (other !== null && other._time < time) {
						return false;
					}
				}
			}
		}
	}
	return true;
}

/**
 * Sends a post's request if it is the post's turn: calls it with its
 * resolve and reject, and adopts a promise it returns. A request that
 * throws has failed. Otherwise the request waits in _send, until a post
 * before it settles (wakeLog). A post that failed sends nothing. What
 * the post wrote in the tick lands first, in its place, so its turn is
 * taken on those tasks too: a request made before the write waits
 * behind it.
 * @param {Post} node
 * @returns {void}
 */
function sendPost(node) {
	if (node._pending !== null) {
		later(sendPost, node, null);
		return;
	}
	let request = node._send;
	if (request === null || node._flag & FLAG_ERROR || !canSend(node)) {
		return;
	}
	node._send = null;
	let resolve = function (value) {
		deliverPost(node, value, false);
	};
	let reject = function (err) {
		deliverPost(node, err, true);
	};
	try {
		let result = request(resolve, reject);
		if (isThenable(result)) {
			result.then(resolve, reject);
		}
	} catch (err) {
		reject(err);
	}
}

/**
 * What a post's request delivered, once. If the fn returned a promise,
 * the fn goes on from its await of the request, and ends the post
 * itself; otherwise the request ends the post.
 * @param {Post} node
 * @param {*} value
 * @param {boolean} failed
 * @returns {void}
 */
function deliverPost(node, value, failed) {
	let flag = node._flag;
	if (!(flag & FLAG_SUSPEND)) {
		return;
	}
	node._flag = flag & ~(FLAG_SUSPEND | FLAG_CALLBACK);
	let settle = failed ? node._reject : node._resolve;
	node._resolve = node._reject = null;
	if (flag & FLAG_CALLBACK) {
		transact(stepPost, node, settle, value, failed);
	} else if (flag & FLAG_ASYNC) {
		settle(value);
	} else {
		endPost(node, value, failed);
	}
}

/**
 * Runs a post's step: the callback its request's answer goes to. What it
 * writes lands when it returns, inside the transaction that runs it. A
 * request it makes is the post's next step; otherwise its return ends
 * the post, and its throw fails it. A failure with no onReject fails it.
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
	try {
		fn(failed ? defect(value) : value);
	} catch (err) {
		endPost(node, err, true);
		return;
	}
	node._flag &= ~FLAG_RUNNING;
	if (!(node._flag & FLAG_SUSPEND)) {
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
	let flag = node._flag & ~(FLAG_RUNNING | FLAG_LOADING | FLAG_SUSPEND);
	if (failed) {
		flag |= FLAG_ERROR;
		node._value = value;
	}
	node._flag = flag;
	later(settlePost, node, null);
	if (IDLE) {
		flush();
	}
}

/**
 * Settles a post that ended, once the tick's writes have landed. Its
 * writes are settled in each log (settleLog): kept, or removed if it
 * failed. A request that still waited is never sent. The error of a
 * failed post goes to the handlers of the owner that posted, and the
 * flush throws what none takes. An owner disposed meanwhile has no
 * handlers left, and no owner above it: the flush throws the error.
 * @param {Post} node
 * @returns {void}
 */
function settlePost(node) {
	let flag = node._flag;
	let failed = (flag & FLAG_ERROR) !== 0;
	let tasks = node._tasks;
	node._flag = flag & FLAG_ERROR;
	node._tasks = node._send = node._resolve = node._reject = null;
	if (tasks !== null) {
		let count = tasks.length;
		for (let i = 0; i < count; i++) {
			let chan = tasks[i]._chan;
			if (chan !== null && chan._log !== null) {
				settleLog(tasks[i], chan._log, node, failed);
			}
		}
		/** What the updaters pulled while the logs folded ran at this
		 *  time: the logs end after it. */
		TIME++;
		/** Once every log is settled: what a waiter's callback or the
		 *  next request reads then is the post's writes all kept, or all
		 *  taken back. A log with nothing left ends: the task stops
		 *  loading, which its readers are told whatever the value, and
		 *  its waiters resume, or it runs again (settleTask). A task
		 *  further on still holds its run until its own turn here, so a
		 *  waiter on both waits for it. */
		for (let i = 0; i < count; i++) {
			let task = tasks[i];
			let chan = task._chan;
			let log = chan !== null ? chan._log : null;
			if (log !== null) {
				if (log.length === 1) {
					task._flag &= ~(FLAG_POSTED | FLAG_LOADING | FLAG_SOFT);
					chan._log = null;
					task._ctime = TIME;
					settleTask(task, true);
					/** What its waiters pulled ran at this time. */
					TIME++;
				} else {
					wakeLog(log);
				}
			}
		}
	}
	/** UNWIND, from a c.fatal() in its fn or its request, is no error. */
	if (failed && node._value !== UNWIND) {
		raise(node._owner, failure(node._value));
	}
}

/**
 * Settles the writes of one post in a task's log. A failed post's
 * writes are removed, and the ones after them replayed, so a failure
 * takes back its own writes and nothing else. Otherwise they are marked
 * settled, and stay where they are.
 *
 * The settled writes at the front of the log then become the task's
 * value for good: they fold into the first slot. The value the task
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
		refold(task, log);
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
		log[0] = fold(log, end);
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
		if (node !== null && node._send !== null) {
			later(sendPost, node, null);
		}
	}
}

/* Settling with an error. */

/**
 * Settles an async compute or effect with an error. Wraps as PANIC
 * unless anod created it, sets FLAG_ERROR, and delegates to _settle. A
 * callback that rejects while the fn still runs is held (settleIf), and
 * _update throws it once the fn has returned, as a throw in the body
 * would. An effect fails as its run would (see _wrap).
 * @this {Compute | Effect}
 * @param {*} err
 */
ComputeProto._error = EffectProto._error = function (err) {
	let flag = this._flag;
	/** A task that failed and loads again still holds the last run's
	 *  Fault: this failure keeps the value from before that one. */
	if (flag & FLAG_REJECTED) {
		this._value = this._value._val;
	}
	this._flag = (flag & ~FLAG_REJECTED) | FLAG_ERROR;
	this._settle(this._wrap(err));
};

/* Awaiting: c.suspend() of a promise, a task, an array or a callback. */

/**
 * Awaits a promise, a task, an array of them, or a callback source.
 * Routes by input:
 *
 * - A function, without callbacks: the callback constructor, settled by
 *   its resolve or reject.
 * - An array: a concurrent await (suspendArray).
 * - A node: a task await (suspendTask).
 * - A thenable: adopted, or with callbacks, waited on (waitPromise).
 * - Anything else: returned as it is, as `await value` would.
 *
 * Without callbacks, the result is always a guarded promise
 * (guardAwait): a run disposed or re-run before the await resumes
 * never resumes.
 *
 * With callbacks, c.suspend(task, onResolve, onReject) works like
 * `.then(onResolve, onReject)` without the Promise:
 *
 * - Settled: the callback is held until the fn returns, and runs
 *   then, before the run ends: the code after c.suspend() runs first,
 *   as it does for a loading task. Its reads link like reads after an
 *   await. A task settles with what it returns.
 * - Loading: the step is the task's waiter (stepOf), and the node is
 *   loading until it runs. It runs synchronously when the task settles,
 *   after the task's subscribers are marked stale, and the node settles
 *   with what the callback returns (see relay). A task that settles
 *   while the fn still runs is held like a settled one.
 *
 * Any throw, with no onReject, fails the node, as a throwing await
 * would. A re-run or dispose before the task settles drops the waiter,
 * so a stale callback never runs. A callback continues the run (see
 * runStep): a suspend made inside it is the next step, and a promise it
 * returns is adopted.
 * @template T
 * @this {AsyncReceiver}
 * @param {IThenable<T> | Compute<T> | Array<Compute> | (function(Function, Function))} promiseOrTask
 * @param {(function(*): *)=} onResolve
 * @param {(function(*): *) | null=} onReject
 * @returns {T | Array<T> | Promise<T | Array<T>> | void}
 */
function suspend(promiseOrTask, onResolve, onReject) {
	/** A disposed node never resumes, whatever it waits on: a
	 *  continuation still running after its disposal stops at its
	 *  next suspend. A locked one runs to its end. */
	let node = liveOf(this);
	/** An ended run never resumes, as a stale await does not. */
	if (node === null || (node._flag & (FLAG_DISPOSED | FLAG_SHIELD)) === FLAG_DISPOSED) {
		return REGRET;
	}
	/** Only a task and a spawn wait: they have a channel, which keeps
	 *  their activation (runOf). */
	if (!(node._flag & FLAG_ASYNC)) {
		throw new Error(SUSPEND_SYNC);
	}
	/** The step after an await ends here: what it queued lands first. A
	 *  run that re-ran or was disposed in that tick takes no further step. */
	if (TICKING && IDLE) {
		let time = runOf(node);
		endTick();
		if (runOf(node) !== time || (node._flag & (FLAG_DISPOSED | FLAG_SHIELD)) === FLAG_DISPOSED) {
			return REGRET;
		}
	}
	/** The step a guarded await let through ends here. If a re-run or
	 *  a disposal waited for it, the stale run takes no further step. */
	if (node._flag & FLAG_HOLD && endStep(node)) {
		return REGRET;
	}
	if (!isActive(node)) {
		throw new Error(INACTIVE);
	}
	let flag = node._flag;
	let callbacks = onResolve !== void 0;
	if (callbacks) {
		/** Throws after another suspend in node run or step, of any form,
		 *  or after an await: only the fn and a step's callback may
		 *  suspend with callbacks, once. */
		if (flag & FLAG_SUSPEND) {
			throw new Error(SUSPEND_TWICE);
		}
		if ((flag & (FLAG_LOADING | FLAG_CALLBACK)) === FLAG_LOADING) {
			throw new Error(SUSPEND_ASYNC);
		}
		if (onReject === void 0) {
			onReject = null;
		}
	} else {
		if (typeof promiseOrTask === "function") {
			/** After an await, the run already ends with the fn's promise. */
			if ((flag & (FLAG_LOADING | FLAG_CALLBACK)) === FLAG_LOADING) {
				throw new Error(SUSPEND_ASYNC);
			}
			suspendWith(node, promiseOrTask);
			return;
		}
		/** A node waits on one thing at a time: a suspend made before the
		 *  previous one resumed throws, of any form, in a step's callback
		 *  too. The guard that lets an await resume clears the bit
		 *  (holdStep). In a callback, it waits as after an await: the
		 *  promise the callback returns is adopted, not held (runStep). */
		if (flag & FLAG_SUSPEND) {
			throw new Error(SUSPEND_TWICE);
		}
		node._flag = (flag | FLAG_SUSPEND) & ~FLAG_CALLBACK;
	}
	let array = Array.isArray(promiseOrTask);
	let tasks = array || isNode(promiseOrTask);
	let value = promiseOrTask;
	let failed = false;
	try {
		if (array) {
			value = suspendArray(node, /** @type {Array} */(promiseOrTask), onResolve, onReject);
		} else if (tasks) {
			value = suspendTask(node, /** @type {Compute<T>} */(promiseOrTask), onResolve, onReject);
		} else if (callbacks && isThenable(promiseOrTask)) {
			/** A promise with callbacks is waited on through a reaction.
			 *  Any other value is its own result, as `await value` is: a
			 *  promise without them is adopted (settled). */
			waitPromise(node, /** @type {!IThenable<*>} */(promiseOrTask), stepOf(node, onResolve, onReject));
			value = REGRET;
		}
	} catch (err) {
		/** With callbacks, onReject takes any throw. Without, a task's
		 *  failure is the await's result, and misuse, a task that is
		 *  disposed, the node itself or a cycle, throws now. */
		if (callbacks ? onReject === null : !(err instanceof Defect)) {
			throw err;
		}
		value = callbacks ? defect(err) : err;
		failed = true;
	}
	/** It waits: on the step with callbacks, or on the promise. */
	if (value === REGRET) {
		value = PROMISE;
		PROMISE = null;
		return callbacks ? void 0 : value;
	}
	if (!callbacks) {
		return settled(node, value, failed);
	}
	/** Settled: the callback still waits for the fn or the step's
	 *  callback to return, as it would for a loading task, so the code
	 *  after c.suspend() runs first either way. */
	node._flag |= FLAG_SUSPEND | FLAG_CALLBACK;
	hold(node, failed ? onReject : onResolve, value);
}

/**
 * Awaits a task, or any other node. Settled, it subscribes as a dep and
 * returns its value, or throws its Defect. Loading, it binds the node
 * to the task as its waiter (send), which resumes the await when the
 * task settles (waiter), and returns REGRET. At settle time, the task
 * also subscribes the awaiter as a dep for future reactive updates.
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
	 *  patchDeps handles lifecycle; in async scope use subscribe()
	 *  and let settleDeps deduplicate. */
	if (!pullTask(node, taskNode)) {
		if (node._flag & FLAG_LOADING) {
			/** A stable node tracks nothing new after its setup. */
			if (node._flag & (FLAG_TRACKING | FLAG_SETUP)) {
				subscribe(node, taskNode);
			}
		} else {
			track(node, taskNode);
		}
		if (taskNode._flag & FLAG_ERROR) {
			throw taskNode._value._err;
		}
		return taskNode._value;
	}
	/** Staleness is handled by resetChannel: if the node re-runs, the
	 *  waiter is removed, and the await never resumes. */
	send(node, taskNode, waiter(node, onResolve, onReject));
	return REGRET;
}

/**
 * The fn(value, isError) that resumes an await that waits, for what it
 * waits on to call once that settles. With callbacks, it is the step
 * that runs them (stepOf). Otherwise, it settles a promise, guarded
 * (guardAwait), which PROMISE holds for the suspend to return.
 * @param {AsyncReceiver} node
 * @param {Function | undefined} onResolve
 * @param {Function | null | undefined} onReject
 * @returns {function(*, boolean): void}
 */
function waiter(node, onResolve, onReject) {
	if (onResolve !== void 0) {
		return stepOf(node, onResolve, onReject);
	}
	/** @type {function(*, boolean): void} */
	let fn;
	PROMISE = guardAwait(node, new Promise(function (resolve, reject) {
		fn = function (value, isError) {
			if (isError) {
				reject(value);
			} else {
				resolve(value);
			}
		};
	}));
	return fn;
}

/**
 * What an await without callbacks of something already settled
 * returns: a guarded promise, as for one that is loading. A run
 * re-run or disposed before the await resumes never resumes, and
 * c.suspend(x) is always a promise, never sometimes the value.
 * @param {AsyncReceiver} node
 * @param {*} value
 * @param {boolean} failed - value is the error to reject with
 * @returns {Promise}
 */
function settled(node, value, failed) {
	/** A thenable is adopted, and guarded once it settles. A Defect is
	 *  thrown as it is. */
	return guardAwait(node, failed ? Promise.reject(value) : Promise.resolve(value));
}

/**
 * Guards every promise c.suspend() returns: of a promise, a task, an
 * array or a settled value. A node can be disposed or re-run after
 * what it waits on settled and before the await resumes, one microtask
 * later. The guard runs at that point, and resolves to REGRET instead,
 * so the await never resumes. One it lets through holds a task or an
 * effect for the step (holdStep). A rejection reaches the await as a
 * Defect, as it does through an array or onReject; a task's Defect
 * passes through as the same object.
 * @template T
 * @param {AsyncReceiver} node
 * @param {Promise<T>} promise
 * @returns {Promise<T>}
 */
function guardAwait(node, promise) {
	let time = runOf(node);
	return onSettle(promise, function (value, isError) {
		if (!holdStep(node, time)) {
			return REGRET;
		}
		if (isError) {
			throw defect(value);
		}
		return value;
	});
}

/**
 * Reacts to a promise with one fn(value, isError), for both its ends.
 * @param {?} promise - a thenable
 * @param {function(*, boolean): *} fn
 * @returns {?}
 */
function onSettle(promise, fn) {
	return promise.then(
		function (value) {
			return fn(value, false);
		},
		function (err) {
			return fn(err, true);
		}
	);
}

/**
 * Awaits an array of tasks, promises and plain values. Settled tasks
 * are collected synchronously. From the first loading one on, the
 * await waits (waitArray), and FLAG_BLOCKED keeps settleNotify from
 * subscribing the awaiter as a waiter meanwhile. Once every task has
 * settled and the promises have resolved, or something fails, the
 * awaiter subscribes to the tasks in one pass (subscribeArray), and the
 * await resolves or rejects.
 *
 * The await keeps its own copy: the tasks in their slots, a plain value
 * in its result already, and the promises in one Promise.all. A promise
 * is not a dep: which one landed first, or which one rejected, does not
 * matter, only that they all resolved or one rejected.
 *
 * Settled, it returns the values, or throws the Defect of a task that
 * failed; waiting, REGRET, as suspendTask does.
 * @param {AsyncReceiver} node
 * @param {Array<Compute | IThenable | *>} input
 * @param {Function | undefined} onResolve
 * @param {Function | null | undefined} onReject
 * @returns {Array} the values, or REGRET while it waits
 */
function suspendArray(node, input, onResolve, onReject) {
	let count = input.length;
	let i;
	/** @type {Array<Compute | null>} */
	let tasks = new Array(count);
	let results = new Array(count);
	/** @type {Array<IThenable> | null} */
	let promises = null;
	/** @type {Array<number> | null} */
	let slots = null;
	for (i = 0; i < count; i++) {
		let item = input[i];
		if (isNode(item)) {
			tasks[i] = /** @type {Compute} */(item);
		} else {
			tasks[i] = null;
			if (isThenable(item)) {
				if (promises === null) {
					promises = [];
					slots = [];
				}
				promises.push(item);
				slots.push(i);
			} else {
				results[i] = item;
			}
		}
	}
	let all = promises === null ? null : Promise.all(promises);
	/** Fast path: collect the tasks synchronously. A failing task
	 *  throws, after subscribing like a single task. */
	let sync = !(node._flag & FLAG_LOADING);
	let blocked;
	try {
		blocked = scanArray(node, tasks, results);
	} catch (error) {
		/** The promises' outcome is dropped, a rejection too. */
		if (all !== null) {
			all.then(void 0, NOOP);
		}
		subscribeArray(node, tasks, sync, true);
		throw error;
	}
	if (blocked === -1 && all === null) {
		subscribeArray(node, tasks, sync, false);
		return results;
	}
	node._flag |= FLAG_BLOCKED;
	waitArray(node, tasks, results, blocked, all, slots, waiter(node, onResolve, onReject));
	return REGRET;
}

/**
 * Brings a task that `node` awaits up to date, and returns whether it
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
	if (awaits(task, node)) {
		throw new Error(CYCLE);
	}
	return true;
}

/**
 * One scan of an array await: collects the settled tasks into results,
 * in order, and stops at the first loading one. A task that rejected,
 * was disposed, is the node itself, or would close an await cycle
 * throws. The slots of promises and plain values are null.
 * @param {AsyncReceiver} node
 * @param {Array<Compute | null>} tasks
 * @param {Array} results
 * @returns {number} the index of the first loading task, or -1
 */
function scanArray(node, tasks, results) {
	let count = tasks.length;
	for (let i = 0; i < count; i++) {
		let task = tasks[i];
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
 * Waits on the tasks of an array await, and on its promises. It is a
 * waiter of each task, settled ones too, while the await is live (a
 * signal or a sync compute never loads, so it is only read): a
 * task with a waiter runs again as soon as its dep changes, so the
 * tasks reload side by side, and the disposal of any one rejects the
 * await with the disposal's PANIC, as it rejects every waiter. A
 * settle of the task it is blocked on, or the promises resolving,
 * rescans from the start: a task that had settled may be loading again.
 * Only a full scan that finds nothing loading, once the promises have
 * resolved, resolves it, so the values are a consistent snapshot, as
 * c.loading() would see them. A task that rejected fails it, and so
 * does a promise that rejected, at once. A settle of a later task is
 * picked up by that scan. Either way the awaiter leaves the tasks it
 * still waits on, and subscribes to them (subscribeArray).
 *
 * A promise's reaction can't be taken back: it checks that this await
 * is still the node's, in the same activation, when it runs. A re-run,
 * a disposal or a dropped step ends the await (FLAG_BLOCKED).
 * @param {AsyncReceiver} node
 * @param {Array<Compute | null>} tasks
 * @param {Array} results
 * @param {number} blocked
 * @param {Promise<Array> | null} all
 * @param {Array<number> | null} slots
 * @param {function(*, boolean): void} fn - resumes the await
 * @returns {void}
 */
function waitArray(node, tasks, results, blocked, all, slots, fn) {
	let count = tasks.length;
	let time = runOf(node);
	/** bound[i]: the waiter of task i, while it is one. A task drops its
	 *  waiters when it settles or is disposed, and calls it. */
	let bound = new Array(count);
	let done = false;
	/** Leaves only its own waits: the node may wait on other things,
	 *  an await started before this one, or another array. */
	let end = function (value, isError, failed) {
		done = true;
		node._flag &= ~FLAG_BLOCKED;
		for (let i = 0; i < count; i++) {
			if (bound[i]) {
				let task = tasks[i];
				if (task._flag & FLAG_WAITER) {
					removeWaiter(task, node, bound[i]);
				}
				clearRespond(node, task);
			}
		}
		subscribeArray(node, tasks, false, failed);
		deliver(node, fn, value, isError);
	};
	let bind = function () {
		for (let i = 0; i < count; i++) {
			let task = tasks[i];
			if (task === null) {
				continue;
			}
			if (i > blocked && task._flag & (FLAG_STALE | FLAG_PENDING)) {
				pull(task);
			}
			if (!bound[i] && task._flag & FLAG_ASYNC) {
				send(node, task, bound[i] = settleOf(i));
			}
		}
	};
	let scan = function () {
		try {
			blocked = scanArray(node, tasks, results);
		} catch (error) {
			end(error, true, true);
			return;
		}
		if (blocked !== -1) {
			bind();
		} else if (all === null) {
			end(results, false, false);
		}
	};
	/** Task i settled, or was disposed, which rejects the await with its
	 *  PANIC. A settle of any task but the one it is blocked on only
	 *  binds it again. */
	let settleOf = function (i) {
		return function (value, isError) {
			if (done) {
				return;
			}
			bound[i] = null;
			if (isError && tasks[i]._flag & FLAG_DISPOSED) {
				end(value, true, true);
				return;
			}
			if (blocked !== -1 && bound[blocked]) {
				bind();
				return;
			}
			scan();
		};
	};
	/** The promises fill their slots and rescan. A rejection fails the
	 *  await, and rules no task out: a promise's failure says nothing of
	 *  the next run, which makes new ones, so a change of any task re-runs
	 *  the node. Reactions run at idle, so they run in a transaction. */
	let onValues = function (values) {
		for (let k = 0; k < slots.length; k++) {
			results[slots[k]] = values[k];
		}
		all = null;
		scan();
	};
	if (all !== null) {
		onSettle(all, function (value, isError) {
			if (!done && isLive(node, time) && node._flag & FLAG_BLOCKED) {
				if (isError) {
					transact(end, defect(value), true, false);
				} else {
					transact(onValues, value);
				}
			}
		});
	}
	if (blocked !== -1) {
		bind();
	}
}

/**
 * Subscribes an array awaiter to every live task, so that it re-runs
 * when any of them changes, whether the await resolved or failed. A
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
 * @param {Array<Compute | null>} tasks
 * @param {boolean} sync - inside node's sync run: track like c.get()
 * @param {boolean} failed - a task's failure ended the await
 */
function subscribeArray(node, tasks, sync, failed) {
	let count = tasks.length;
	for (let i = 0; i < count; i++) {
		let task = tasks[i];
		if (task === null) {
			continue;
		}
		let flag = task._flag;
		if (
			task._type & TYPE_SENDER &&
			!(flag & (FLAG_DISPOSED | FLAG_STALE | FLAG_PENDING) || (failed && flag & FLAG_LOADING)) &&
			task !== node &&
			!(flag & FLAG_LOADING && awaits(task, node))
		) {
			if (sync) {
				track(node, task);
			} else if (node._flag & (FLAG_TRACKING | FLAG_SETUP)) {
				subscribe(node, task);
			}
		}
		if (failed && (flag & (FLAG_ERROR | FLAG_DISPOSED | FLAG_LOADING) || task === node)) {
			break;
		}
	}
}

/**
 * Waits on a promise for a callback suspend, as a task's waiter does:
 * the step gets its value, or its error, unless the run that waits was
 * re-run or disposed (stepOf), or threw after the suspend, which
 * dropped it (dropStep clears FLAG_SUSPEND). The reaction runs at idle,
 * so it runs in a transaction, as a settle does.
 * @param {AsyncReceiver} node
 * @param {!IThenable<*>} promise
 * @param {function(*, boolean): void} step
 * @returns {void}
 */
function waitPromise(node, promise, step) {
	/** A thenable that calls back again is answered once, as by await. */
	let done = false;
	onSettle(promise, function (value, isError) {
		if (!done) {
			done = true;
			if (node._flag & FLAG_SUSPEND) {
				transact(step, value, isError);
			}
		}
	});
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
	if (node._flag & FLAG_SUSPEND) {
		throw new Error(SUSPEND_TWICE);
	}
	node._flag |= callbackFlags(node);
	resolvePromise(node, setup, runOf(node));
}

/**
 * Flags for a callback suspend. Made while the fn runs, it sets
 * FLAG_CALLBACK, under which a delivery is held until the fn returns,
 * and the node becomes loading only then, so the rest of the fn reads
 * and tracks as any run does. Made after the run, in a continuation,
 * the node is already loading.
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
 * Starts settling `node` from what its fn returned, if that is async: a
 * thenable resolves as a promise, an async iterable is consumed value by
 * value. Returns false for any other value, which the caller settles
 * synchronously.
 * @template T
 * @param {AsyncReceiver} node
 * @param {*} value
 * @param {number} time
 * @returns {boolean}
 */
function startAsync(node, value, time) {
	/** A value task (c.task(value)) holds what it is given, a promise or
	 *  a stream too: only writes change it. */
	if (value !== null && typeof value === "object" && node._fn !== keepPrev) {
		if (typeof value.then === "function") {
			node._flag |= FLAG_LOADING;
			resolvePromise(node, /** @type {!IThenable<*>} */(value), time);
			return true;
		}
		if (typeof value[Symbol.asyncIterator] === "function") {
			node._flag |= FLAG_LOADING;
			/** Its body goes on after the first yield ends loading. */
			node._channel()._stream = time;
			/** A re-run, a disposal or a write that takes the run's place
			 *  closes it at once, after the abort, as a cleanup: not when
			 *  it next yields, which an idle feed may never do. */
			hook(node, resolveIterator(node, /** @type {!AsyncIterable<*>} */(value), time), 0);
			return true;
		}
	}
	return false;
}

/**
 * Whether what a fn returned is a generator: it has next() and throw(),
 * and is a sync iterable. An async generator is not, and keeps the
 * stream path (startAsync).
 * @param {*} value
 * @returns {boolean}
 */
function isGenerator(value) {
	return (
		value !== null &&
		typeof value === "object" &&
		typeof value.next === "function" &&
		typeof value.throw === "function" &&
		typeof value[Symbol.iterator] === "function"
	);
}

/**
 * Drives the generator a task's or a spawn's fn returned: each value it
 * yields is suspended on with callbacks, as c.suspend(x, onResolve,
 * onReject) would be, and the callbacks send the result back in, with
 * next(), or throw it in, with throw(), so a try/catch around a yield
 * takes it. Each step is a callback step (runStep): it runs only while
 * the run is current, a settled value continues in runStep's loop, and
 * what the generator returns settles the run. The first step is held
 * for the run's tail to take, as a callback suspend made in the fn is,
 * so the body reads as after an await. A re-run or a disposal returns
 * the generator, as a cleanup: its finally blocks run. Registered before
 * the body starts, it runs after the cleanups the body adds.
 * @param {AsyncReceiver} node
 * @param {*} gen
 * @returns {boolean} whether it was a generator
 */
function startGen(node, gen) {
	if (!isGenerator(gen) || node._fn === keepPrev) {
		return false;
	}
	let it = /** @type {!Generator} */(gen);
	/** Whether the generator has ended. A teardown never lands while a
	 *  step runs: a step runs in a run or a transaction, which queue it
	 *  until the step returns. So the cleanup finds it waiting or done. */
	let done = false;
	/** @param {*} value @param {boolean} isError */
	let step = function (value, isError) {
		let result;
		try {
			result = isError ? it.throw(value) : it.next(value);
		} catch (err) {
			done = true;
			throw err;
		}
		if (result.done) {
			done = true;
			return result.value;
		}
		let input = result.value;
		/** `yield c.wait(x)`, the star forgotten, yields what it would. */
		if (input === WAIT) {
			input = WAIT._input;
			WAIT._input = null;
		}
		/** @type {Compute} */(node).suspend(input, resume, fail);
	};
	/** @param {*} value */
	let resume = function (value) {
		return step(value, false);
	};
	/** @param {*} err */
	let fail = function (err) {
		return step(err, true);
	};
	hook(node, function () {
		if (!done) {
			done = true;
			/** A finally that yields is cut off there, as a for-of's
			 *  break cuts it off: reported, as a cleanup's throw is. */
			if (!it.return(void 0).done) {
				throw new Error(FINALLY_YIELD);
			}
		}
	}, 0);
	node._flag |= FLAG_SUSPEND | FLAG_CALLBACK;
	hold(node, resume, void 0);
	return true;
}

/**
 * A task that starts loading tells its readers: its value is
 * unchanged, but a reader of
 * c.loading() must run again to see it. The reader checking it, and
 * the others it marked pending, see the change time. Already loading,
 * its readers know. On a first run no reader has run before it, so the
 * stamp is no news to anyone. A task that failed keeps its failure while
 * it loads again, as it keeps an old value: c.get() throws the same
 * Defect and c.error() returns it. FLAG_REJECTED marks the error as
 * the last run's, which the settle replaces.
 * @param {Compute} node
 * @param {number} flag the state before the run
 * @param {number} time
 * @returns {void}
 */
function startedLoading(node, flag, time) {
	if (flag & FLAG_ERROR) {
		node._flag |= FLAG_ERROR | FLAG_REJECTED;
	}
	if (!(flag & FLAG_LOADING)) {
		node._ctime = time;
	}
}

/**
 * Whether the activation started at `time` is still the node's, and
 * the node is live: not disposed, or locked to run to its end.
 * @param {AsyncReceiver} node
 * @param {number} time
 * @returns {boolean}
 */
function isLive(node, time) {
	return runOf(node) === time && (node._flag & (FLAG_DISPOSED | FLAG_SHIELD)) !== FLAG_DISPOSED;
}

/**
 * The node's activation: the time its run started, or a write took its
 * run's place. A continuation records it, and steps only while it is
 * the same. _time is that too until a guard moves it on (unguard): it
 * is what the node has seen its deps up to. Only a task and a spawn
 * wait, and each has a channel from its first run (enterTask): a node
 * without one has no continuation, and _time serves.
 * @param {Owner | Receiver} node
 * @returns {number}
 */
function runOf(node) {
	let chan = node._chan;
	return chan !== null ? chan._run : node._time;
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
	/** Locked, held for its step, or settled by a callback in the fn. */
	if (flag & (FLAG_SHIELD | FLAG_CALLBACK)) {
		return true;
	}
	/** An effect's settle ends its step (_settle). A task's ends here:
	 *  a re-run that waited for it drops the step's result. */
	if (flag & FLAG_HOLD) {
		return node._type & TYPE_OWNER ? true : !endStep(node);
	}
	/** A soft shield's run settles stale, and runs again after. */
	return (flag & FLAG_SOFT) !== 0 || !isStale(node);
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
		/** Thrown into a continuation that did not catch it, after its
		 *  c.fatal() disposed it: it has no other caller. */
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
	if (IDLE ? SENDER_COUNT === 0 : node._flag & FLAG_CALLBACK) {
		transact(settleIf, node, value, time, failed);
	} else {
		/** Once the tick's writes have landed, in order with the writes
		 *  to tasks: one made before the answer takes the load's place,
		 *  and the answer is dropped. At idle, those are a step's writes:
		 *  they land in the same tick, before the settle, so a write that
		 *  re-runs the node drops its result. */
		queueSettle(node, value, time, failed);
		if (IDLE) {
			flush();
		}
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
	later(settleLater, node, { _value: value, _time: time, _failed: failed });
}

/**
 * Delivers a queued resolve or reject, once the tick's writes have
 * landed (later).
 * @param {AsyncReceiver} node
 * @param {{ _value: *, _time: number, _failed: boolean }} payload
 * @returns {void}
 */
function settleLater(node, payload) {
	settleIf(node, payload._value, payload._time, payload._failed);
}

/**
 * Settles `node` with the outcome of a promise, or of the callback form
 * `source(resolve, reject)`, if the activation started at `time` is still
 * current then. Like a promise, it settles once: after the first call,
 * later calls to resolve or reject are ignored.
 * @template T
 * @param {AsyncReceiver} node
 * @param {IThenable<T> | function(function(T): void, function(*): void)} source
 * @param {number} time
 * @returns {void}
 */
function resolvePromise(node, source, time) {
	/** The callback form counts only while the node waits on it: a run
	 *  that threw after it no longer does (dropStep). */
	let done = false;
	let setup = typeof source === "function";
	/** Settles with what an adopted promise gave, if the node still waits
	 *  on the callback form then. */
	let adopted = function (val, failed) {
		if (node._flag & FLAG_SUSPEND) {
			settleOrQueue(node, val, time, failed);
		}
	};
	let settle = function (val, failed) {
		if (!done && (!setup || node._flag & FLAG_SUSPEND)) {
			done = true;
			/** The callback form's resolve adopts a promise, as a promise's
			 *  does: the node settles with what it gives. */
			if (setup && !failed && isThenable(val)) {
				onSettle(Promise.resolve(val), adopted);
			} else {
				settleOrQueue(node, val, time, failed);
			}
		}
	};
	if (setup) {
		/** @type {Function} */(source)(
			function (val) {
				settle(val, false);
			},
			function (err) {
				settle(err, true);
			}
		);
	} else {
		/** Adopted all the way, and a then() that throws rejects. */
		onSettle(Promise.resolve(source), settle);
	}
}

/**
 * Settles `node` with each value of an async iterable, while the
 * activation started at `time` is current. Once it is not, the iterator
 * is closed. One whose [Symbol.asyncIterator]() or next() throws, as a
 * locked ReadableStream's does, or whose next() gives no promise, fails
 * the node as a rejected next() would.
 * @template T
 * @param {AsyncReceiver} node
 * @param {AsyncIterable<T>} iterable
 * @param {number} time
 * @returns {function(): void} what closes the iterator, at most once,
 *     unless it has ended
 */
function resolveIterator(node, iterable, time) {
	/** @type {AsyncIterator<T> | undefined} */
	let iterator;
	let closed = false;

	/** The run it belonged to is over, and so are its errors: a return()
	 *  that throws or rejects is let go. */
	let close = function () {
		if (!closed && iterator !== void 0) {
			closed = true;
			try {
				if (typeof iterator.return === "function") {
					let done = iterator.return();
					if (isThenable(done)) {
						done.then(NOOP, NOOP);
					}
				}
			} catch (err) { }
		}
	};

	/** @param {IteratorResult<T>} result */
	let onNext = function (result) {
		if (!isCurrent(node, time)) {
			endStream(node, time);
			close();
			return;
		}

		let value = result.value;
		if (result.done) {
			closed = true;
			endStream(node, time);
			/** A finished iterator settles with its return value. If it
			 *  returned nothing, the last yield already settled the node; if
			 *  it never yielded, it settles to its current value (the seed or
			 *  previous). A task reloading after a failure has none to keep. */
			if (value === void 0) {
				if (!(node._flag & FLAG_LOADING)) {
					return;
				}
				if (!(node._flag & FLAG_REJECTED)) {
					value = /** @type {Compute} */(node)._value;
				}
			}
		} else {
			/** Requested before the settle, whose flush can throw, so that a
			 *  throwing reader does not stop the iteration. */
			next();
		}
		settleOrQueue(node, value, time, false);
	};

	/** @param {*} err */
	let onError = function (err) {
		closed = true;
		endStream(node, time);
		settleOrQueue(node, err, time, true);
	};

	/** A throw is taken as a rejected next(), a microtask later: the
	 *  first time, the run that returned the iterable has not ended yet. */
	let next = function () {
		try {
			if (iterator === void 0) {
				iterator = iterable[Symbol.asyncIterator]();
			}
			iterator.next().then(onNext, onError);
		} catch (err) {
			Promise.reject(err).catch(onError);
		}
	};

	next();
	return close;
}

/**
 * The stream of the activation started at `time` has ended: its body
 * no longer runs (see isActive).
 * @param {AsyncReceiver} node
 * @param {number} time
 * @returns {void}
 */
function endStream(node, time) {
	let chan = node._chan;
	if (chan !== null && chan._stream === time) {
		chan._stream = -1;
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
 * A node walking an array await (FLAG_BLOCKED) is neither subscribed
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
	let chan = node._chan;
	let waiters = /** @type {Array<AsyncReceiver | Function>} */(chan._waiters);
	let waiterCount = waiters.length;
	let isError = (node._flag & FLAG_ERROR) !== 0;
	let value = isError ? node._value._err : node._value;
	chan._waiters = null;
	node._flag &= ~FLAG_WAITER;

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
	 *  and unmark the ones that are, so pass 3 does not notify them. */
	for (let i = 0; i < waiterCount; i += 2) {
		let awaiter = /** @type {AsyncReceiver} */(waiters[i]);
		if (awaiter._flag & FLAG_VISIT) {
			awaiter._flag &= ~FLAG_VISIT;
			if (
				rerun &&
				awaiter._flag & (FLAG_STALE | FLAG_PENDING) &&
				!(awaiter._flag & (FLAG_SHIELD | FLAG_DISPOSING))
			) {
				waiters[i] = null;
			}
		} else if (awaiter._flag & (FLAG_TRACKING | FLAG_SETUP) && !(awaiter._flag & FLAG_BLOCKED)) {
			subscribe(awaiter, node);
		}
		clearRespond(awaiter, node);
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
	transact(resumeWaiters, waiters, waiterCount, value, isError);
}

/**
 * Pass 4 of settleNotify(): resumes each waiter left in the list. One
 * whose resumption throws, such as a flush a reader fails, does not
 * keep the rest from resuming: its error is collected, for the flush or
 * the transaction it runs in to throw.
 * @param {Array<AsyncReceiver | Function | null>} waiters
 * @param {number} count
 * @param {*} value
 * @param {boolean} isError
 * @returns {void}
 */
function resumeWaiters(waiters, count, value, isError) {
	for (let i = 0; i < count; i += 2) {
		if (waiters[i] !== null) {
			try {
				deliver(
					/** @type {AsyncReceiver} */(waiters[i]),
					/** @type {Function} */(waiters[i + 1]),
					value,
					isError
				);
			} catch (err) {
				/** Each waiter's settle may flush, and throw its own. */
				collect(err);
			}
		}
	}
}

/**
 * Pass 3 of settleNotify() for one sub: unmarks it, and unless quiet,
 * marks it stale and wakes it. An unmarked sub is a waiter, which pass
 * 4 resumes instead: an array-awaiting sub (FLAG_BLOCKED) whose re-scan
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
				sub._receive();
			}
		}
	}
}

/**
 * Sweeps an async node's deps when its activation settles: drops the
 * duplicate deps that reads across awaits leave in _deps.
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
 * one: each suspend delivers once.
 * @param {Receiver} node
 * @param {Function | null | undefined} fn
 * @param {*} value
 * @returns {void}
 */
function hold(node, fn, value) {
	HELD.push(node, fn, value);
}

/**
 * Finds the node's held delivery. Nested runs push above it, and they
 * have all returned by the time the node's fn does, but an outer node
 * resolved from inside this run can sit above it.
 * @param {Receiver} node
 * @returns {number} the index of the entry, or -1
 */
function findHeld(node) {
	for (let i = HELD.length - 3; i >= 0; i -= 3) {
		if (HELD[i] === node) {
			return i;
		}
	}
	return -1;
}

/**
 * Removes the entry at index i, keeping the order of the others. It is
 * nearly always the top one. Moved down by hand and popped, as splice()
 * would allocate an array of what it removed.
 * @param {number} i
 * @returns {void}
 */
function dropHeld(i) {
	let count = HELD.length - 3;
	for (; i < count; i++) {
		HELD[i] = HELD[i + 3];
	}
	HELD.pop();
	HELD.pop();
	HELD.pop();
}

/**
 * Drops the node's held delivery, if any: its fn or a step's callback
 * threw (see dropStep, runStart, flushEffects), or it was disposed
 * while the fn ran.
 * @param {Receiver} node
 * @returns {void}
 */
function unhold(node) {
	let i = findHeld(node);
	if (i >= 0) {
		dropHeld(i);
	}
}

/**
 * Hands a settled value to one waiter's callback, unless the waiter
 * has been disposed. The callback gets whether it is the error, as the
 * waiter of a callback suspend takes both (stepOf).
 * @param {AsyncReceiver} awaiter
 * @param {Function} fn
 * @param {*} value
 * @param {boolean} isError
 * @returns {void}
 */
function deliver(awaiter, fn, value, isError) {
	/** A disposed node never resumes, nor one in a tree a c.fatal()
	 *  ended. A locked one runs to the end. */
	if ((awaiter._flag & (FLAG_DISPOSED | FLAG_SHIELD)) !== FLAG_DISPOSED && !isKilled(awaiter)) {
		fn(value, isError);
	}
}

/**
 * The waiter of c.suspend(task, onResolve, onReject) on a task that is
 * loading, which works like `.then(onResolve, onReject)`. It continues
 * the run that made the suspend, and only that one (runDelivery).
 * onReject gets a Defect. The node waits on a callback from here on
 * (callbackFlags).
 * @param {AsyncReceiver} node
 * @param {Function | undefined} onResolve
 * @param {Function | null | undefined} onReject
 * @returns {function(*, boolean): void}
 */
function stepOf(node, onResolve, onReject) {
	let time = runOf(node);
	node._flag |= callbackFlags(node);
	return function (value, isError) {
		let fn = isError ? onReject : onResolve;
		if (isLive(node, time)) {
			runDelivery(node, time, fn, fn !== null && isError ? defect(value) : value);
		}
	};
}

/**
 * Hands a step its delivery, through HELD: an earlier delivery held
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
		if (GUARD !== null) {
			GUARD_STEPS.push(node, time);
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
		unhold(node);
		return;
	}
	let result;
	let failed = false;
	try {
		result = runStep(node);
	} catch (err) {
		/** A step whose activation was replaced or disposed while it
		 *  ran owns nothing: its error is dropped, as a stale await's.
		 *  (A step that returns is checked by runStep.) */
		if (!isLive(node, time)) {
			return;
		}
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
		if (SENDER_COUNT > 0) {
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
 * @returns {void}
 */
function settleHeldEffect(node) {
	let held;
	try {
		held = runStep(node);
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
 * - It returned a promise or an async iterable: the run settles with
 *   what that gives, as when the fn returns one.
 * - Otherwise, the run settles with what it returned.
 *
 * A held entry with no callback settles the run with its value, or
 * fails it, with a null one. The caller clears FLAG_CALLBACK, and
 * settles the node with the result, or fails it with what this throws.
 * @param {AsyncReceiver} node
 * @returns {*} the result, or REGRET while the run waits
 */
function runStep(node) {
	let time = runOf(node);
	/** @type {number} */
	let i;
	while ((i = findHeld(node)) >= 0) {
		let fn = /** @type {Function | null | undefined} */(HELD[i + 1]);
		let value = HELD[i + 2];
		dropHeld(i);
		node._flag &= ~FLAG_SUSPEND;
		if (fn === void 0) {
			return value;
		}
		if (fn === null) {
			throw value;
		}
		node._flag |= FLAG_LOADING | FLAG_CALLBACK;
		value = fn(value);
		/** Re-run or disposed while the callback ran: the steps after it
		 *  are dropped, and what it held for the next one with them. */
		if (!isLive(node, time)) {
			unhold(node);
			return REGRET;
		}
		/** No next step with callbacks: a suspend without them, made in
		 *  the callback, clears FLAG_CALLBACK, and it waits as an await. */
		if (!isHolding(node)) {
			return startAsync(node, value, time) ? REGRET : value;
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
 * The error of a run, or a load or save, that suspended with callbacks
 * and also returned a promise: it has two ends, and fails. The promise
 * is let go, settled or not, with handlers, so that a rejection is not
 * unhandled.
 * @param {!IThenable<*>} promise
 * @returns {Error}
 */
function twoEnds(promise) {
	promise.then(NOOP, NOOP);
	return new Error(SUSPEND_ASYNC);
}

/**
 * Drops what a step that threw had started: a delivery held for it, and
 * its waits on the senders of its next step.
 * @param {AsyncReceiver} node
 * @returns {void}
 */
function dropStep(node) {
	unhold(node);
	if (node._chan !== null) {
		clearChannel(node._chan, node);
	}
	node._flag &= ~(FLAG_SUSPEND | FLAG_BLOCKED);
}

/* Channels: who waits on whom. */

/**
 * Ends the previous activation's async state before a re-run: aborts
 * its controller, drops its deferred reads, and unbinds its waits,
 * abandoning an array await (FLAG_BLOCKED) and a callback's step with
 * them. Used by a re-run, and by the disposal of a task or spawn.
 * @param {AsyncReceiver} node
 * @returns {void}
 */
function resetChannel(node) {
	let chan = node._chan;
	/** Kept, aborted, for the cleanups that run next: controller()
	 *  replaces it in the next run. */
	abortCtrl(node);
	chan._stream = -1;
	clearChannel(chan, node);
	node._flag &= ~FLAG_BLOCKED;
}

/**
 * Aborts the controller of the node's run, if it has one: for a re-run
 * or a disposal (resetChannel), and for a lazy task's run that went
 * stale while loading. That run's answer is dropped anyway; its
 * cleanups and finalizers wait for the re-run or the disposal, which
 * keep their order, and find the controller aborted already. An abort
 * listener sees it aborted too: controller() gives it a new one. Both
 * callers pass a node that has run, so it has a channel.
 * @param {AsyncReceiver} node
 * @returns {void}
 */
function abortCtrl(node) {
	let ctrl = node._chan._controller;
	if (ctrl !== null && !ctrl.signal.aborted) {
		let flag = node._flag;
		node._flag = flag | FLAG_CLEANING;
		ctrl.abort();
		node._flag &= flag | ~FLAG_CLEANING;
	}
}

/**
 * Creates a two-way channel binding between an awaiter and a task.
 * Stores the task in the awaiter's responds list and the awaiter
 * in the task's waiters list.
 * The task calls fn(value, isError) once it settles (deliver).
 * @param {AsyncReceiver} awaiter
 * @param {Compute} task
 * @param {function(*, boolean): void} fn
 * @returns {void}
 */
function send(awaiter, task, fn) {
	let awaiterCh = awaiter._channel();
	let responderCh = task._channel();
	if (responderCh._waiters === null) {
		responderCh._waiters = [awaiter, fn];
	} else {
		responderCh._waiters.push(awaiter, fn);
	}
	task._flag |= FLAG_WAITER;
	if (awaiterCh._res1 === null) {
		awaiterCh._res1 = task;
	} else if (awaiterCh._responds === null) {
		awaiterCh._responds = [task];
	} else {
		awaiterCh._responds.push(task);
	}
}

/**
 * Whether `task` waits on `node`, directly or through the tasks it
 * waits on. Awaiting `task` from `node` would then close a cycle that
 * never settles. Only a node that others wait on (FLAG_WAITER) can be
 * reached, so any other, a spawn always, costs one check. Every wait
 * is checked here before it is bound, so the waits form no cycle of
 * their own and the walk ends; FLAG_VISIT skips a task reached twice.
 * A task reached past the first is one a waiter is listed in, so it
 * has a channel. The list is the walk's queue, and then what it unmarks.
 * @param {Compute} task
 * @param {AsyncReceiver} node
 * @returns {boolean}
 */
function awaits(task, node) {
	let chan = task._chan;
	if (
		!(node._flag & FLAG_WAITER) ||
		chan === null ||
		(chan._res1 === null && chan._responds === null)
	) {
		return false;
	}
	let found = false;
	/** @type {Array<Compute>} */
	let list = [task];
	for (let i = 0; i < list.length; i++) {
		let next = list[i];
		if (next === node) {
			found = true;
			break;
		}
		if (next._flag & FLAG_VISIT) {
			continue;
		}
		next._flag |= FLAG_VISIT;
		let res = next._chan._res1;
		if (res !== null) {
			list.push(res);
		}
		let responds = next._chan._responds;
		if (responds !== null) {
			for (let j = 0; j < responds.length; j++) {
				list.push(/** @type {Compute} */(responds[j]));
			}
		}
	}
	for (let i = 0; i < list.length; i++) {
		list[i]._flag &= ~FLAG_VISIT;
	}
	return found;
}

/**
 * Removes a single awaiter from a responder's _waiters array.
 * Linear scan for identity match, then 2-stride swap-with-last.
 * Clears FLAG_WAITER on the responder when the last waiter is removed.
 * @param {AsyncSender} responder
 * @param {AsyncReceiver} awaiter
 * @param {Function=} fn - only the entry with this fn
 * @returns {void}
 */
function removeWaiter(responder, awaiter, fn) {
	let responderCh = responder._chan;
	let waiters = responderCh._waiters;
	let count = waiters.length;
	for (let i = 0; i < count; i += 2) {
		if (waiters[i] !== awaiter || (fn !== void 0 && waiters[i + 1] !== fn)) {
			continue;
		}
		let lastFn = waiters.pop();
		let lastAwaiter = waiters.pop();
		if (i < waiters.length) {
			waiters[i] = lastAwaiter;
			waiters[i + 1] = lastFn;
		}
		break;
	}
	if (waiters.length === 0) {
		responderCh._waiters = null;
		responder._flag &= ~FLAG_WAITER;
	}
}

/**
 * Removes this awaiter from all responders it's waiting on.
 * @param {Channel} channel
 * @param {AsyncReceiver} awaiter
 * @returns {void}
 */
function clearChannel(channel, awaiter) {
	let res = channel._res1;
	if (res !== null) {
		channel._res1 = null;
		removeWaiter(res, awaiter);
	}
	let responds = channel._responds;
	if (responds !== null) {
		channel._responds = null;
		for (let i = 0; i < responds.length; i++) {
			removeWaiter(responds[i], awaiter);
		}
	}
}

/**
 * Clears an awaiter's back-reference to a responder: _res1, or its
 * entry in _responds, which the last entry takes the place of. Nothing
 * depends on their order, and a run that awaits again and again in one
 * activation leaves no holes behind.
 * @param {AsyncReceiver} awaiter
 * @param {Compute} responder
 */
function clearRespond(awaiter, responder) {
	let awaiterCh = awaiter._chan;
	if (awaiterCh._res1 === responder) {
		awaiterCh._res1 = null;
	} else if (awaiterCh._responds !== null) {
		unlist(awaiterCh._responds, responder);
	}
}

/**
 * Rejects every waiter of a responder that is being disposed. The list
 * is detached and every waiter's link back to the responder cleared
 * first, so nothing a reject does can reach the list. The rejections
 * are queued on the write queue: every dispose runs inside a flush or a
 * transaction, whose flush delivers them once the disposal has
 * finished. Each
 * carries the waiter's activation, so a waiter that re-ran before the
 * delivery never sees it.
 * @param {Compute} responder
 * @param {Resolver} responderCh
 * @param {Defect} error
 * @returns {void}
 */
function rejectWaiters(responder, responderCh, error) {
	let waiters = responderCh._waiters;
	let count = waiters.length;
	responderCh._waiters = null;
	responder._flag &= ~FLAG_WAITER;
	for (let i = 0; i < count; i += 2) {
		clearRespond(/** @type {AsyncReceiver} */(waiters[i]), responder);
		postSettle(/** @type {AsyncReceiver} */(waiters[i]), { _value: error, _fn: waiters[i + 1], _time: runOf(/** @type {AsyncReceiver} */(waiters[i])) }, rejectLater);
	}
}

/**
 * Delivers one rejection queued by rejectWaiters(), once the teardown
 * that queued it has finished: the drain skips a waiter that it
 * disposed, and one that ran again since never sees it.
 * @param {AsyncReceiver} awaiter
 * @param {{ _value: Defect, _fn: Function, _time: number }} payload
 * @returns {void}
 */
function rejectLater(awaiter, payload) {
	if (runOf(awaiter) === payload._time) {
		deliver(awaiter, payload._fn, payload._value, true);
	}
}

/* Ownership and teardown. */

/**
 * Shared across Root/Compute/Effect/Action. Queues onto DISPOSES, and
 * when idle runs the drain for it at once: writes and disposes made by
 * cleanups join the same transaction and flush once the whole subtree is
 * disposed, so nothing being torn down re-runs. An effect's live owner
 * then drops it from `_owned`. A locked node waits for the shields under
 * it; `force` ends them and disposes it now, also after a plain
 * dispose() it is waiting on. The promise resolves once the node is
 * torn down: at once, once the running drain has disposed it, or once
 * the locks it waits for end. It never rejects: a teardown's error goes
 * where it goes without it.
 * @param {Disposer} node
 * @param {boolean=} force
 * @returns {Promise<void>}
 */
function disposeNode(node, force) {
	if (force === true) {
		/** A hold or a shield anywhere under it locks it. Inside a run or
		 *  a transaction, it is scheduled as any disposal is: the node
		 *  that asked may be in the subtree, and finishes its run first. */
		runOrPost(node, null, forceDispose);
	} else if (!(node._flag & FLAG_DISPOSED)) {
		DISPOSES[DISPOSER_COUNT++] = node;
		if (IDLE) {
			flush();
		}
	}
	/** Not gone yet: the drain takes it after the current work, a hop
	 *  away, and a node that waits for its locks then has a cleanup
	 *  that resolves, or runs it at once if gone (addHook). */
	return node._flag & FLAG_DISPOSED ? RESOLVED : RESOLVED.then(function () {
		return new Promise(function (resolve) {
			addHook(/** @type {Owner | Receiver} */(node), resolve, 0);
		});
	});
}

/**
 * c.dispose(node, force): disposes the node (disposeNode). In a step, it
 * takes effect when the step ends, with the step's writes, as c.set()
 * does; through an ended context, it throws. Without a node, a node's
 * context disposes its own.
 * @this {Receiver}
 * @param {Disposer=} node
 * @param {boolean=} force
 * @returns {Promise<void>}
 */
function contextDispose(node, force) {
	return inStep(IDLE && isStep(this), disposeNode, node !== void 0 ? node : this, force);
}

/**
 * The global `c` has no node of its own, and no step.
 * @this {Receiver}
 * @param {Disposer=} node
 * @param {boolean=} force
 * @returns {Promise<void>}
 */
ClockProto.dispose = function (node, force) {
	return node !== void 0 ? disposeNode(node, force) : RESOLVED;
};
RootProto.dispose = ComputeProto.dispose = EffectProto.dispose = contextDispose;

/**
 * @this {Context}
 * @param {Disposer=} node
 * @param {boolean=} force
 * @returns {Promise<void>}
 */
TaskContextProto.dispose = SpawnContextProto.dispose = function (node, force) {
	return nodeOf(this).dispose(node, force);
};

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
 * Appends `child` to `owner._owned`, lazily allocating the array, and
 * points the child back at it: a compute learns its owner here, an
 * effect has it already. Set here rather than in the constructor or
 * own(): there, the store cost creating computes up to 17% (measured
 * 2026-11-26), even where it never ran.
 * @param {Owner} owner
 * @param {Receiver} child
 * @returns {void}
 */
function addOwned(owner, child) {
	child._owner = owner;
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
		error = firstAt(error, callHooks(list, 0), mark);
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
	return callHooks(/** @type {!Function | !Array} */(takeHooks(node, FLAG_FINALIZE)), FLAG_FINALIZE);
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
 * @param {Owner | Receiver} node
 * @returns {void}
 */
function sweepTree(node) {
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
			let count = owned.length;
			for (let i = 0; i < count; i++) {
				sweepTree(owned[i]);
			}
		}
	}
}

/**
 * Disposes a receiver in part: unlinks it from its deps, and clears its
 * tracking, so nothing links it again. An
 * effect or action loses its stale bits, so a queued run is skipped. A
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

/* Shields: c.shield(), and the holds of a guarded await's step. */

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
 * Holds a task or an effect whose guarded await just let its
 * continuation through, until that step ends: at the continuation's
 * next suspend (endStep), or at the run's settle. Between the guard and
 * the continuation, jobs already queued run, and a re-run or a disposal
 * of the node one of them causes would let the old run's continuation
 * resume stale, or link its reads into the new run. So the hold locks
 * the path above, as a shield does: from an effect itself, from a
 * task's owner. A re-run or a disposal there waits, and runs when the
 * step ends: at its next suspend, its settle, or at the latest when its
 * first stretch has run (releaseHold). A task's own re-run waits on
 * FLAG_HOLD; its disposal is not held: its continuation stops at its
 * next suspend. A run that has ended is not held, nor one with a shield
 * of its own, which waits anyway. A run re-run or disposed since `time`
 * never resumes.
 * @param {AsyncReceiver} node
 * @param {number} time - the activation that awaited
 * @returns {boolean} Whether the step runs.
 */
function holdStep(node, time) {
	if (!isLive(node, time)) {
		return false;
	}
	let flag = node._flag;
	/** A task gone stale with no reader to run it again: its run was
	 *  dropped, its controller aborted, and it never resumes. A soft
	 *  shield's run goes on. */
	if ((flag & (FLAG_STALE | FLAG_DISPOSING | FLAG_SHIELD | FLAG_SOFT)) === FLAG_STALE && !(node._type & TYPE_OWNER)) {
		return false;
	}
	/** The await resumes: the node may suspend again. */
	node._flag = flag & ~FLAG_SUSPEND;
	if (flag & FLAG_LOADING && !(flag & FLAG_SHIELD && lockOf(node) !== -1)) {
		node._flag |= FLAG_HOLD;
		let hold = lock(node, /** @type {Owner | null} */(node._type & TYPE_OWNER ? node : node._owner), time);
		/** The continuation runs a hop after the guard. A step that ends
		 *  the run, by returning or throwing, settles a hop later, a
		 *  reaction it queues, and the release follows, as holdTick
		 *  waits. */
		RESOLVED.then().then().then(function () {
			releaseHold(hold);
		});
	}
	return true;
}

/**
 * Ends a hold whose continuation has had its turn: it has run its first
 * stretch, up to a raw await. A step still held ends (endStep). One
 * that ended otherwise, by its run's settle or a write that replaced
 * it, has its lock taken off, and what waited for it is replayed.
 * @param {Array<*>} hold
 * @returns {void}
 */
function releaseHold(hold) {
	/** A step's writes are pending: they land with its settle when its
	 *  tick ends, and the release follows, so that the owners run again
	 *  on the step's whole change. */
	if (TICKING) {
		RESOLVED.then(function () {
			releaseHold(hold);
		});
		return;
	}
	let i = LOCKS.indexOf(hold);
	if (i !== -1) {
		let node = /** @type {AsyncReceiver} */(hold[0]);
		if (node._flag & FLAG_HOLD && runOf(node) === hold[2]) {
			transact(endStep, node, void 0);
		} else {
			let start = unlock(i);
			lockAll();
			transact(replay, start, void 0);
		}
	}
}

/**
 * Ends the step `node` was held for, at its next suspend, at a task's
 * settle, or at its release. Whether a re-run or a disposal waited for
 * it, of the node or an owner: then the
 * suspend gives REGRET, so the stale run takes no further step, a
 * task's settle is dropped, and what waited is scheduled after the job,
 * so that the old run's code before its await finishes first. An effect
 * swept by an owner's disposal that waits for a shield goes no further
 * either. A swept task's run stays its own until a read replaces it.
 * @param {AsyncReceiver} node
 * @returns {boolean} Whether the run is stale.
 */
function endStep(node) {
	node._flag &= ~FLAG_HOLD;
	/** Its first stretch is over: the lock comes off. An effect's starts
	 *  at itself, so the walk asks it too. A task's own re-run is asked
	 *  apart, and a swept task's run stays its own until a read
	 *  replaces it. */
	let start = freeLock(node);
	let task = !(node._type & TYPE_OWNER);
	/** A soft shield's own re-run waits for its settle: only an owner
	 *  above, or its disposal, ends the run. */
	let soft = node._flag & FLAG_SOFT;
	let stale = task && !soft && isStale(node);
	let moved = soft && !task
		? (node._flag & (FLAG_HELD | FLAG_DISPOSING)) !== 0 || ownersMoved(node._owner)
		: ownersMoved(start);
	if (stale || start !== null) {
		RESOLVED.then(function () {
			transact(replayStep, stale ? node : null, start);
		});
	}
	return stale || (moved && !(task && node._flag & FLAG_DISPOSING));
}

/**
 * Whether an owner on the path from `node` up runs again or is torn
 * down, which ends the held run: one marked so while it was locked, or
 * one whose pending check finds a change.
 * @param {Owner | null} node
 * @returns {boolean}
 */
function ownersMoved(node) {
	for (let next = node; next !== null && isOwner(next); next = next._owner) {
		let flag = next._flag;
		if (flag & (FLAG_STALE | FLAG_HELD | FLAG_DISPOSING)) {
			return true;
		}
		if (flag & FLAG_PENDING && transact(needsUpdate, next)) {
			next._flag |= FLAG_STALE;
			return true;
		}
	}
	return false;
}

/**
 * Runs what waited for a held step, after the job: a task's re-run,
 * and what its owners deferred (replay).
 * @param {Compute | null} task - a held task gone stale
 * @param {Owner | null} start - where its lock started
 * @returns {void}
 */
function replayStep(task, start) {
	if (task !== null) {
		replayHold(task);
	}
	if (start !== null) {
		replay(start);
	}
}

/**
 * Runs what waited for a held step: the node's disposal, or its re-run.
 * A shield of its own, or one below it, replays what it defers itself.
 * A task tells its readers again, as _receive does: they checked it
 * while it was held, and saw no change.
 * @param {Compute | Effect} node
 * @returns {void}
 */
function replayHold(node) {
	let flag = node._flag;
	if (flag & (FLAG_DISPOSED | FLAG_SHIELD)) {
		return;
	}
	if (!(node._type & TYPE_OWNER)) {
		if (flag & FLAG_STALE) {
			node._receive();
		}
	} else if (flag & FLAG_HELD) {
		disposeHeld(node);
	} else if (flag & (FLAG_STALE | FLAG_PENDING)) {
		node._receive();
	}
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
 * Ends the lock of `node`'s activation, which has completed: its shield
 * or the hold of its step. A node on the path that is left unlocked is
 * freed, and what it deferred is replayed. Does nothing if the node has
 * no lock of its own.
 * @param {Effect | Action} node
 * @returns {void}
 */
function unshield(node) {
	if (freeLock(node) !== null) {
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
 * Locks the path from `start` up for `node`.
 * @param {AsyncReceiver | Action} node
 * @param {Owner | null} start
 * @param {number} time - the activation a hold is for, or -1
 * @returns {Array<*>} the lock
 */
function lock(node, start, time) {
	let entry = [node, start, time];
	LOCKS.push(entry);
	lockPath(start);
	return entry;
}

/**
 * Where `node`'s lock is in LOCKS, or -1.
 * @param {AsyncReceiver | Action} node
 * @returns {number}
 */
function lockOf(node) {
	for (let i = 0; i < LOCKS.length; i++) {
		if (LOCKS[i][0] === node) {
			return i;
		}
	}
	return -1;
}

/**
 * Takes the lock at `i` off LOCKS, and off its path. The caller locks
 * again what the others lock (lockAll).
 * @param {number} i
 * @returns {Owner | null} where it started
 */
function unlock(i) {
	let start = /** @type {Owner | null} */(LOCKS.splice(i, 1)[0][1]);
	unlockPath(start);
	return start;
}

/**
 * Takes `node`'s lock off, if it has one.
 * @param {AsyncReceiver | Action} node
 * @returns {Owner | null} where it started, or null if it had none
 */
function freeLock(node) {
	let i = lockOf(node);
	if (i === -1) {
		return null;
	}
	let start = unlock(i);
	lockAll();
	return start;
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
 * Locks again what the shields and the holds that remain hold: off the
 * path just unlocked, that changes nothing. Only a few are ever active.
 * @returns {void}
 */
function lockAll() {
	for (let i = 0; i < LOCKS.length; i++) {
		lockPath(/** @type {Owner | null} */(LOCKS[i][1]));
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
		let owner = node._owner;
		endShields(node);
		disposeHeld(node);
		if (owner !== null) {
			replay(owner);
		}
	} else if (!(node._flag & FLAG_DISPOSED)) {
		DISPOSES[DISPOSER_COUNT++] = node;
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
		let next = LOCKS[i][1];
		while (next !== null && next !== node) {
			next = next._owner;
		}
		if (next === node) {
			/** @type {AsyncReceiver} */(LOCKS[i][0])._flag &= ~FLAG_HOLD;
			unlock(i);
		}
	}
	lockAll();
}

/* Errors: classifying, collecting, recovering. */

/**
 * The error a bound node fails with, without calling its fn, when its
 * dep is errored, disposed or running. An errored dep passes its own
 * Defect on; a running one is a cycle.
 * A disposed dep fails it as c.get() of it would, so the fn never runs
 * with the dep's null. A disposed node's subscriber lists only hold
 * links made after its disposal, such as the bound factory's own, so
 * they are dropped. The run fails before its fn: the last one's context
 * ends. Kept out of _update, where it would only add bytecode.
 * @param {Receiver} node
 * @param {Sender} dep
 * @returns {Defect}
 */
function boundError(node, dep) {
	endContext(node);
	/** A running dep is a cycle, as c.get() reads it. */
	if (dep._flag & FLAG_RUNNING) {
		return defect(new Error(CYCLE));
	}
	if (dep._flag & FLAG_DISPOSED) {
		clearSubs(dep);
		return defect(new Error(ILLEGAL_READ));
	}
	return dep._value._err;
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
		dropStep(node);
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
					(single ? list : list[i])(error);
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
		endShields(top);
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
 * at the global `c`.
 * @param {Owner | Action | Receiver} node
 * @returns {boolean}
 */
function isKilled(node) {
	if (KILLED.length !== 0) {
		for (let next = node; next !== null; next = next._owner) {
			if (KILLED.indexOf(next) !== -1) {
				return true;
			}
		}
	}
	return false;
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
 * @param {Effect | Action} node
 * @param {*} error
 * @param {number} mask
 * @returns {Defect | null} what endRun() returns
 */
function abortRun(node, error, mask) {
	if (node._flag & FLAG_CALLBACK) {
		dropStep(/** @type {Effect} */(node));
	}
	node._flag &= ~(mask | FLAG_SUSPEND | FLAG_CALLBACK | FLAG_SOFT);
	if (node._flag & FLAG_FINALIZE) {
		suppress(clearFinalize(node));
	}
	return endRun(node, failure(error));
}

/**
 * Ends an effect's or action's failed run. Its own recover handlers are
 * asked first: one that takes the error keeps it alive. Otherwise its
 * owners' are asked, and it is disposed; the teardown's own error is
 * suppressed, as the run's comes first. The shield ends either way: a locked effect's
 * disposal waits for it, which a throwing teardown does not skip.
 *
 * An error that runStart rethrew from one of node's own children has
 * been declined by node and its owners already, so they are not asked
 * again: only a handler node registered since then is.
 * @param {Effect | Action} node
 * @param {Defect} error
 * @returns {Defect | null} the error, if no handler took it
 */
function endRun(node, error) {
	let rethrown = declined(node, error);
	/** Once: its owners are still looked up below. */
	if (rethrown) {
		UNHANDLED[0] = null;
	}
	/** A c.fatal() cut the run short. */
	let unwind = error.error === UNWIND;
	/** Its tree is ended by a c.fatal(): no handler is asked, and the
	 *  flush disposes it. */
	if (isKilled(node)) {
		if (!unwind) {
			suppress(error);
		}
		return null;
	}
	/** Another tree's c.fatal() only cut the run short, synchronously
	 *  or before its first await: it ends, and so does its shield. */
	let err = unwind ? null : checkRecover(node, error, rethrown);
	if (err === null) {
		if (node._flag & FLAG_SHIELD) {
			unshield(node);
		}
		return null;
	}
	/** One its own handler threw instead is new to its owners. */
	error = bubble(node._owner, err, rethrown && err === error);
	/** Its own shield ends first, so that its disposal does not wait for
	 *  it, and the teardown's error is suppressed here. */
	let owner = node._owner;
	let shielded = freeLock(node) !== null;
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
				replay(owner);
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
 * tree down then, and root() throws the FATAL. A root created inside a
 * running node stays in its transaction, and the dependency fence is
 * kept. If `fn` or its tick throws, the caller never gets the root
 * back, so it is disposed, and the error is thrown first.
 * @param {Root} root
 * @param {function(Root): void} fn
 * @returns {void}
 */
function startRoot(root, fn) {
	if (!IDLE) {
		try {
			fn(root);
		} catch (error) {
			/** Its tree is marked for disposal, which the running flush
			 *  takes, and the creator goes on. */
			if (error !== UNWIND) {
				disposeNode(root);
				throw error;
			}
			/** A c.fatal() ended its own tree: root() throws the FATAL to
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
		fn(root);
	} catch (error) {
		if (error !== UNWIND) {
			collect(error);
			DISPOSES[DISPOSER_COUNT++] = root;
		}
	} finally {
		IDLE = true;
	}
	/** The tick's flush throws an error no handler took: root() throws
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
 * @param {Action | Effect} node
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
 * creator's endRun for that run does not ask them again, even after an
 * await.
 * UNWIND is rethrown when it ended the effect's own tree: the code that
 * created it is the tree's too, and unwinds; the flush throws a FATAL.
 * One of another tree only ended the effect's run.
 * @param {Effect | Action} node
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
		/** Its own tree ended: the code that created it unwinds too. */
		if (error === UNWIND && isKilled(creator)) {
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
 * Drains the action queue: an action runs if its dep changed. One that
 * throws goes to its owners' handlers, and is disposed.
 * @param {number} count
 * @returns {void}
 */
function flushActions(count) {
	for (let i = 0; i < count; i++) {
		let node = ACTIONS[i];
		ACTIONS[i] = null;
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
					SENDERS[i] = PAYLOADS[i] = UPDATES[i] = null;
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
					/** A lazy task whose run went stale while loading: only
					 *  its request is aborted, and it waits for a read. A
					 *  soft shield's run goes on. */
					if ((node._flag & (FLAG_EAGER | FLAG_WAITER | FLAG_LOADING | FLAG_STALE | FLAG_SOFT)) === (FLAG_LOADING | FLAG_STALE)) {
						abortCtrl(node);
						continue;
					}
					try {
						if (
							node._flag & FLAG_STALE ||
							(node._flag & FLAG_PENDING && needsUpdate(node))
						) {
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
				/** Counts the effects scoped again while the levels drain. */
				SCOPE_COUNT = 0;
				let levels = LEVELS.length;
				for (let i = 0; i < levels; i++) {
					let count = LEVELS[i];
					flushEffects(SCOPES[i], count);
					LEVELS[i] = LEVELS[i] > count ? requeue(SCOPES[i], count, LEVELS[i]) : 0;
				}
			}
			if (RECEIVER_COUNT > 0) {
				let count = RECEIVER_COUNT;
				flushEffects(RECEIVERS, count);
				RECEIVER_COUNT = RECEIVER_COUNT > count ? requeue(RECEIVERS, count, RECEIVER_COUNT) : 0;
			}
			if (ACTION_COUNT > 0) {
				let count = ACTION_COUNT;
				flushActions(count);
				ACTION_COUNT = ACTION_COUNT > count ? requeue(ACTIONS, count, ACTION_COUNT) : 0;
			}
			if (cycle++ >= 1e5) {
				collect(new Error(CYCLE));
				for (let i = 0; i < SENDER_COUNT; i++) {
					SENDERS[i]._flag &= ~FLAG_SCHEDULED;
				}
				/** The slots let go of what they held: a dispose loop the guard
				 *  stopped leaves nodes past its count. */
				SENDERS.length = PAYLOADS.length = UPDATES.length = DISPOSES.length =
					COMPUTES.length = RECEIVERS.length = ACTIONS.length = 0;
				for (let i = 0; i < LEVELS.length; i++) {
					LEVELS[i] = 0;
					SCOPES[i].length = 0;
				}
				DISPOSER_COUNT = SENDER_COUNT = COMPUTE_COUNT = SCOPE_COUNT = RECEIVER_COUNT = ACTION_COUNT = 0;
				GUARDS.length = GUARD_COUNT = GUARD_STEPS.length = 0;
				if (GUARD !== null) {
					GUARD._flag &= ~(FLAG_STALE | FLAG_PENDING);
					GUARD = null;
				}
				break;
			}
		} while (
			SENDER_COUNT > 0 ||
			DISPOSER_COUNT > 0 ||
			COMPUTE_COUNT > 0 ||
			SCOPE_COUNT > 0 ||
			RECEIVER_COUNT > 0 ||
			ACTION_COUNT > 0
		);
		/** Drained. A writer whose guard fns only disposed, with no
		 *  write after, is released here; else the next writer's guards
		 *  land, and the drain goes on with their writes. */
		if (GUARD !== null) {
			unguard();
		} else if (GUARD_COUNT > 0) {
			landGuard();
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
 * @returns {*} what fn returned
 */
function transact(fn, a, b, c, d) {
	if (!IDLE) {
		return fn(a, b, c, d);
	}
	IDLE = false;
	FENCE = SEED;
	/** A new time: a node it pulls changes after its readers last ran. */
	TIME++;
	let result;
	try {
		result = fn(a, b, c, d);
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
 * Brings a stale or pending sender up to date. At idle, from an async
 * continuation, its fn runs in a transaction, as c.peek() runs it: what it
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
 * rejections, queued nodes, a resume()'s included, or an error to throw.
 * @returns {boolean}
 */
function queued() {
	return (
		ERRORS.length !== 0 ||
		GUARD_COUNT > 0 ||
		SENDER_COUNT > 0 ||
		DISPOSER_COUNT > 0 ||
		COMPUTE_COUNT > 0 ||
		SCOPE_COUNT > 0 ||
		RECEIVER_COUNT > 0 ||
		ACTION_COUNT > 0
	);
}

export {
	FLAG_STALE,
	FLAG_PENDING,
	FLAG_SCHEDULED,
	FLAG_DISPOSED,
	FLAG_ERROR,
	FLAG_MUTABLE,
	FLAG_SETUP,
	FLAG_TRACKING,
	FLAG_ASYNC,
	FLAG_BOUND,
	FLAG_SHIELD,
	FLAG_SINGLE,
	FLAG_DISPOSING,
	TYPE_OWNER,
	TYPE_SENDER,
	TYPE_RECEIVER,
	FLAG_VISIT,
	Defect,
	Mode,
	Status,
	TRACKING,
	c,

	Clock,
	Root,
	Signal,
	Compute,
	Effect,
	Action,
	Channel,

	connect,
	addOwned,
	startRoot,
	pull as startCompute,
	startEffect,

	signal,
	root,
	flush
};
