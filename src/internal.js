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
	ISubscribe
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
/** The value is a Fault: reading it throws its Defect. A channel's read
 *  gives the value with the failed writes taken back instead. */
const FLAG_ERROR = 1 << 4;
/** On a compute alone, set by c.equal(false) for one run: the new value
 *  counts as changed, whatever it is. Nothing sets it on a signal. */
const FLAG_MUTABLE = 1 << 5;
/** On a receiver: its fn runs now. A sender read while it runs is read
 *  by its own run, through others: a cycle. See isActive(). */
const FLAG_RUNNING = 1 << 6;

/* Bits 7 and up. Most belong to receivers (Compute, Effect, Subscribe).
 * The owners (Root, Effect) carry PURGE, HELD, SHIELD and RECOVER, any
 * owned node DISPOSING, and FLAG_VISIT goes on any node. A post's flags
 * are a few of a task's (see Post). A bit that only one kind of node
 * carries is shared with one only another kind carries. Bit 16 is
 * free; 10 is LAZY's, read at creation alone. */
/** link() added a sender past the part of _deps it looks through: _deps
 *  may hold a copy, which settleDeps() drops when the activation ends.
 *  Otherwise it holds none, and the settle skips the sweep. A bit left
 *  over costs one sweep that finds nothing. */
const FLAG_LINKED = 1 << 7;
/** In the first run of an unbound node: reads go to DSTACK, and are
 *  sliced into _deps when the fn returns. A bound node is created with
 *  its dep, single and stable, and never sets up. */
const FLAG_SETUP = 1 << 8;
/** Waiting on async work: the value is the previous one until the node
 *  settles. */
const FLAG_LOADING = 1 << 9;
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
/** A task or spawn: it may suspend, and a thenable its fn returns is
 *  waited on, and settles it. */
const FLAG_ASYNC = 1 << 14;
/** Created with a dep: _dep1 is that dep, and its value is the fn's
 *  first argument. */
const FLAG_BOUND = 1 << 15;
/** Its cleanups, finalizers, or the abort before them, run now:
 *  controller() gives the aborted controller. */
const FLAG_CLEANING = 1 << 17;
/** Walking an array wait (waitArray): settleNotify neither subscribes
 *  it as a waiter nor wakes it as one: its walk rescans instead. */
const FLAG_BLOCKED = 1 << 18;
/** Locked, by a shield, its own or one below it: its re-run and its
 *  disposal wait until the lock ends (LOCKS). */
const FLAG_SHIELD = 1 << 19;
/** c.suspend() was called in this activation. With the callback form,
 *  the callback settles it. */
const FLAG_SUSPEND = 1 << 20;
/** A dynamic compute whose last cursor run missed: its runs sweep and
 *  track by stamp, until one keeps the deps it had (see leaveCursor). */
const FLAG_SHUFFLE = 1 << 21;
/** A dynamic compute's run whose reads have so far matched its last
 *  run's deps, in order: it tracks by moving CURSOR, and stamps
 *  nothing until its first miss. */
const FLAG_CURSOR = 1 << 22;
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
 *  runs: a delivery is held in its fiber's _step until it returns. */
const FLAG_CALLBACK = 1 << 27;
/** c.refuse() was called in an async activation, or a task's run
 *  failed (_error). It becomes FLAG_ERROR when the activation settles, so
 *  readers never see the error flag next to the previous value. */
const FLAG_REFUSE = 1 << 28;
/** On an owner, which has no c.refuse(): its run failed and its
 *  disposal waits for a child's shield. No handler is asked about its
 *  teardown's error then either, as endRun() asks none now. */
const FLAG_FAILED = FLAG_REFUSE;
/* What a node is, fixed by its class: `_type` on the prototype. */
/** Keeps an _owned list: a Root or an Effect, not the global `c` or an
 *  Subscribe. See isOwner(). */
const TYPE_OWNER = 1;
/** Has subscribers: a Signal or a Compute. */
const TYPE_SENDER = 2;
/** Reads deps: a Compute, an Effect or an Subscribe. */
const TYPE_RECEIVER = 4;

/** A scratch mark, set and cleared within one call that runs no user
 *  code: checkCycle and waitsOn() mark the nodes they walk, and the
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
 *  effect for its dep's first change. Read at creation alone: its bit is
 *  free in a node's flags. */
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
 * The write queue: two parallel arrays that share SENDER_COUNT. The
 * drain calls UPDATES[i](SENDERS[i]) for each entry, then clears them
 * back to null. Entries are writes to signals and computes, c.touch()
 * and refresh() marks, and LATER, which runs the steps (later). Sized to the longest queued burst the session has seen.
 * @const @type {Array<Sender>}
 */
var SENDERS = [];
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

/* Engine state: callback suspends and shields. */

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
 * The queue of a walk that runs no code of anyone's, so never nests:
 * waitsOn()'s and sweepTree()'s. Kept empty between walks.
 * @const @type {Array<ICompute | Owner | Receiver | null>}
 */
var WALK = [];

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
 * The sender c.error() reads: its error is no throw (failed).
 * @type {Sender | null}
 */
var SAFE = null;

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
 * as it travels through reads, waits and owner chains, so a caught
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
/** @type {IFiber | null} */
Clock.prototype._fib = null;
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
	/**
	 * @type {T | Array | null | undefined} The value its queued writes
	 *  leave, while FLAG_SCHEDULED. A channel takes no queued write: it
	 *  holds its post log here instead, while posts are in it, and null
	 *  otherwise. The log is the value it holds for good, then a
	 *  [post, write] pair for each write not yet part of it, in order.
	 *  The post is null once it has settled.
	 */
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
	/** @type {IFiber | null} */
	this._fib = null;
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
	/** @type {IFiber | null} */
	this._fib = null;
	/** @type {W | undefined} */
	this._args = args;
}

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

/** The prototypes, which the methods are assigned to. @const */
var RootProto = Root.prototype;
var SignalProto = Signal.prototype;
var ComputeProto = Compute.prototype;
var EffectProto = Effect.prototype;
var SubscribeProto = Subscribe.prototype;
var PostProto = Post.prototype;
var ClockProto = Clock.prototype;
var TaskContextProto = TaskContext.prototype;
var SpawnContextProto = SpawnContext.prototype;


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
 * The fn of a channel, which never runs: it marks the compute as a
 * channel, compared by identity.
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

/** @this {Owner} */
function compute(depOrFn, fnOrSeed, optsOrSeed, opts) {
	return makeCompute(this, 0, depOrFn, fnOrSeed, optsOrSeed, opts);
}

/**
 * c.task(fn) and c.task(dep, fn).
 * @this {Owner}
 */
function task(depOrFn, fnOrSeed, optsOrSeed, opts) {
	return makeCompute(this, FLAG_ASYNC, depOrFn, fnOrSeed, optsOrSeed, opts);
}

/**
 * A channel: a value that posts write to, c.post(channel, fn). It holds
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
	let node = new Compute(keepPrev, FLAG_ASYNC, null, value);
	/** It never runs: no owner, no deps, and its fn keeps the value. */
	node._flag = FLAG_ASYNC;
	/** Its post log, while posts are in it: a write to a channel is
	 *  never queued in _pending (writeTask). */
	node._pending = null;
	return node;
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
	let node = new Subscribe(fn, dep, this, args);
	own(this, node);
	startEffect(node);
	return node;
}

/** Install factory methods on Clock, which Root inherits, and Effect */
EffectProto.compute = ClockProto.compute = compute;
EffectProto.task = ClockProto.task = task;
EffectProto.effect = ClockProto.effect = effect;
EffectProto.spawn = ClockProto.spawn = spawn;
EffectProto.subscribe = ClockProto.subscribe = subscribe;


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
	return new Error(state & FLAG_DISPOSED || sender === node ? ILLEGAL_READ : CYCLE);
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

ClockProto.refresh = RootProto.refresh = ComputeProto.refresh = EffectProto.refresh = contextRefresh;

/* Writes: c.set(), c.touch(), and the write queue. */

/**
 * A write to a signal. Outside any run, with no write queued for it,
 * it is a tick of its own: the value is stored, and its readers run
 * before it returns. Otherwise it is queued for the next tick: the
 * value goes to _pending, and the tick commits it. An updater runs at
 * once, on the value the writes queued before it leave, so two updaters
 * in one tick both count, and one that throws throws to the writer,
 * having written nothing. A queued write is only ever found from a run:
 * every tick drains its queue before the engine is idle again.
 * @template T
 * @param {Signal<T>} node
 * @param {T | (function(T): T)} value
 * @returns {void}
 */
function write(node, value) {
	let flag = node._flag;
	if (flag & FLAG_SCHEDULED) {
		node._pending = resolveValue(node._pending, value);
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
		postSettle(node, commit);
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
		/** Outside any run it is committed as a tick of its own, and
		 *  never enters the write queue: the drain then reads signals
		 *  alone, as it does in a program that writes no computes. */
		if (IDLE) {
			transact(commitCompute, node);
			return;
		}
		node._flag = flag | FLAG_SCHEDULED;
		postSettle(node, commitCompute);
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
	if (IDLE) {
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
	if (SENDERS[SENDER_COUNT - 1] !== node) {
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
		TIME++;
		if (CHAIN > 5e5) {
			for (; i < LATER_COUNT; i++) {
				laters[i] = null;
			}
			CHAIN = 0;
			collect(new Error(CYCLE));
		} else if (SENDERS[SENDER_COUNT - 1] !== node) {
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
		node._ctime = TIME;
	}
	settleTask(node, changed);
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
	let time = (node._time = ++TIME);
	if (node._fib !== null) {
		node._fib._run = time;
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
 * Queues `fn(node)` on the write queue, which the drain
 * runs in order: a write (write, writeCompute, which mark it
 * FLAG_SCHEDULED), a c.touch(), a refresh(), or a settle made while the
 * engine is busy, such as a callback resolved from inside another
 * node's fn. Each brings its own handler, so the drain loop does not
 * branch. A queued settle leaves the node loading until the drain
 * settles it, so a run in progress never sees the graph change under
 * it. A settle made while the node's own fn runs (FLAG_CALLBACK) is
 * held by the node instead.
 * @param {Sender | Disposer} node
 * @param {Function} fn
 * @returns {void}
 */
function postSettle(node, fn) {
	let index = SENDER_COUNT++;
	SENDERS[index] = /** @type {Sender} */(node);
	UPDATES[index] = fn;
}

/**
 * Runs fn(node) now, at idle, as a transaction, or queues it for the
 * running drain (postSettle).
 * @param {Sender | Disposer} node
 * @param {function(?): void} fn
 * @returns {void}
 */
function runOrPost(node, fn) {
	if (IDLE) {
		transact(fn, node);
	} else {
		postSettle(node, fn);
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
		postSettle(sender, poke);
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
	if (IDLE) {
		ended(this);
	}
	clockSet(sender, value);
}

ClockProto.set = clockSet;
/** A root's context writes as the global `c` does, until the root is
 *  disposed: from outside a run, it has ended then, and throws (ended:
 *  a root has no run of its own). During the disposal, its cleanups
 *  still write through it. */
RootProto.set = ComputeProto.set = EffectProto.set = contextSet;
ClockProto.touch = ComputeProto.touch = EffectProto.touch = contextTouch;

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
ClockProto.batch = ComputeProto.batch = EffectProto.batch = TaskContextProto.batch = SpawnContextProto.batch = function (fn) {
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
				fns[i + 1](ctx);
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
	drainSteps(steps, count);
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
		resetFiber(this);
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
	if (value !== null) {
		this._flag |= FLAG_ERROR;
	} else if (!(flag & (FLAG_TRACKING | FLAG_SETUP))) {
		try {
			let ctx = flag & FLAG_ASYNC ? ((base = queuedWork()), enterTask(this)) : this;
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
			value = this._fn(flag & FLAG_ASYNC ? ((base = queuedWork()), enterTask(this)) : this, prev);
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
		/** Callbacks and a promise give the run two ends: it fails, as a
		 *  throw in the fn does. The promise is let go, settled or not. */
		if (state & FLAG_CALLBACK && isThenable(value)) {
			value = failRun(this, twoEnds(value));
			state = this._flag;
		}
		if (state & FLAG_CALLBACK) {
			/** What a callback delivered while the fn ran ends the run,
			 *  and the fn's return value is ignored. A callback runs now,
			 *  and links its reads as it makes them, and the steps it
			 *  continues with run too (see runStep). */
			try {
				value = runStep(this, base);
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
			 *  steps link as they read, and may link a dep twice:
			 *  settleDeps drops the copy. */
			this._flag &= ~(FLAG_LOADING | FLAG_CALLBACK | FLAG_SOFT);
			if (this._flag & FLAG_LINKED) {
				settleDeps(this);
			}
		} else if (state & FLAG_ASYNC && startAsync(this, value)) {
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
		let waiters = hasWaiters(this);
		if (flag & FLAG_LOADING || waiters) {
			this._value = this._flag & FLAG_ERROR ? new Fault(/** @type {Defect} */(value), prev) : value;
			this._ctime = time;
			if (waiters) {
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
	this._ctime = FLUSHING ? TIME : TIME + 1;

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
			COMPUTES[COMPUTE_COUNT++] = this;
			notify(this, FLAG_PENDING);
		}
		flush();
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
 * @param {number} depth - how much deeper notify() may recurse: a call
 *     from outside notify() passes NOTIFY_DEPTH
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
		resetFiber(this);
		/** Reject any nodes waiting on this task. */
		let fiber = this._fib;
		if (fiber._wait1 !== null) {
			rejectWaiters(this, fiber, new Defect(new Error("Awaited task was disposed"), PANIC));
		}
	}
	/** A channel's log goes with it: the posts that waited for one of
	 *  its writes to settle no longer do. */
	if (this._fn === keepPrev && this._pending !== null) {
		let log = this._pending;
		this._pending = null;
		wakeLog(log);
	}
	let error = this._hooks !== null ? clearHooks(this) : null;
	endContext(this);
	this._fn = this._value = this._pending = this._fib = null;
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
		resetFiber(this);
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

	if (!(flag & (FLAG_TRACKING | FLAG_SETUP))) {
		try {
			let ctx = flag & FLAG_ASYNC ? ((base = queuedWork()), enterSpawn(this)) : this;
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
			value = this._fn(flag & FLAG_ASYNC ? ((base = queuedWork()), enterSpawn(this)) : this, args);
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
		if (flag & FLAG_CALLBACK) {
			/** Callbacks and a promise give the run two ends: it fails, as
			 *  a throw in the fn does (abortRun). */
			if (isThenable(value)) {
				throw twoEnds(/** @type {!IThenable<*>} */(value));
			}
			/** Loading from here on, until the callback delivers. */
			this._flag = (flag | FLAG_LOADING) & ~FLAG_CALLBACK;
			settleHeldEffect(this, base);
			return;
		}
		if (flag & FLAG_ASYNC && startAsync(this, value)) {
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
 * @this {Effect}
 * @returns {void}
 */
EffectProto._receive = function () {
	let flag = this._flag;
	if (flag & (FLAG_SHIELD | FLAG_DISPOSING | FLAG_DISPOSED)) {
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
		resetFiber(this);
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
 * down when the tick ends: once the run, the root's fn or the step is
 * done. Given a Defect, it escalates its error.
 * @this {Owner}
 * @param {*} val
 * @returns {void}
 */
EffectProto.fatal = RootProto.fatal = SpawnContextProto.fatal = function (val) {
	let node = nodeOf(this);
	killTree(node, val instanceof Defect ? val.error : val);
	if (IDLE) {
		flush();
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
 * @returns {AbortController}
 */
function controller() {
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

ClockProto.loading = RootProto.loading = ComputeProto.loading = EffectProto.loading = loadingOf;
ClockProto.error = RootProto.error = ComputeProto.error = EffectProto.error = TaskContextProto.error = SpawnContextProto.error = errorOf;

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
	ctxNode(this).refresh(node);
};

/**
 * @this {Context}
 * @param {(Sender | Array<Sender>)=} tasks
 * @returns {boolean}
 */
TaskContextProto.loading = SpawnContextProto.loading = function (tasks) {
	return ctxNode(this).loading(tasks);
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
	ctxNode(this).equal(eq);
};

/**
 * @this {TaskContext}
 * @param {*} val
 * @returns {Defect}
 */
TaskContextProto.refuse = function (val) {
	return ctxNode(this).refuse(val);
};

/**
 * @this {SpawnContext}
 * @param {function(Defect): void} fn
 * @returns {void}
 */
SpawnContextProto.recover = function (fn) {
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
	return ctxNode(this).subscribe(dep, fn, args);
};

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
	let node = nodeOf(this);
	/** A disposed node's context has ended, as for c.set() (ended). */
	if (IDLE && node._flag & FLAG_DISPOSED) {
		throw new Error(ENDED);
	}
	/** Anything but a live channel is no target: its writes are plain. */
	let live = target._fn === keepPrev && !(target._flag & (FLAG_DISPOSED | FLAG_DISPOSING));
	transact(runPost, new Post(live ? target : null), fn, arg);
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
		result = fn(node, arg);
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
	TIME++;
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
	return transact(fn, this);
};

/** A post is no node: it owns nothing, and has no owner. */
PostProto._type = 0;

ClockProto.post = EffectProto.post = PostProto.post = SpawnContextProto.post = post;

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
		target._ctime = TIME;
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
	TIME++;
	if (task._flag & FLAG_ERROR) {
		task._value._val = value;
	} else if (changed || value !== task._value) {
		task._value = value;
		task._ctime = TIME;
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
		listen(request, answerPost, node);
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
		result = fn(failed ? defect(value) : value);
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
	if (IDLE) {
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
	TIME++;
	if (log.length === 1) {
		target._flag &= ~FLAG_LOADING;
		target._pending = null;
		target._ctime = TIME;
		settleTask(target, true);
		/** What its waiters pulled ran at this time. */
		TIME++;
	} else {
		if (error) {
			target._ctime = TIME;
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
	if (IDLE || node._flag & FLAG_CALLBACK) {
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
	return !(waiter._flag & FLAG_DISPOSED) && (KILLED.length === 0 || !isKilled(waiter));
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
		runDelivery(node, fiber._run, fn, fn !== null && isError ? defect(value) : value);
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
		if (GUARD !== null) {
			GUARD_STEPS[GUARD_STEP_COUNT++] = node;
			GUARD_STEPS[GUARD_STEP_COUNT++] = time;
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
			let n = STEP_COUNT;
			STEPS[n] = node;
			STEPS[n + 1] = time;
			STEP_COUNT = n + 2;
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
		 *  makes waits until it returns, so its run is still live then. */
		value = fn(value);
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
	return SENDER_COUNT + DISPOSER_COUNT + LATER_COUNT + GUARD_COUNT;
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
	drainSteps(steps, count);
}

/**
 * Runs a drained queue of steps, pairs [node, time, ...]: each whose run
 * is still live and suspended, with the delivery held for it. A step
 * that is over leaves the fiber alone: a re-run or a disposal cleared
 * it, and a new activation may hold its own. What the steps queue goes
 * to the other queue, so the drained one is the spare after.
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
	SPARE_STEPS = steps;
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
	if (node !== void 0) {
		disposeNode(node, force);
	}
};
RootProto.dispose = ComputeProto.dispose = EffectProto.dispose = contextDispose;

/**
 * @this {Context}
 * @param {Disposer=} node
 * @param {boolean=} force
 * @returns {void}
 */
TaskContextProto.dispose = SpawnContextProto.dispose = function (node, force) {
	ctxNode(this).dispose(node, force);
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

/* Shields: c.shield(). */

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
 * at the global `c`. A compute has no owner to walk up: a task in the
 * tree was swept, which unlinked it from what it waits on, so nothing
 * resumes it, and the flush disposes it before idle.
 * @param {Owner | Subscribe | Receiver} node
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
 * @param {Effect | Subscribe} node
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
			unshield(node);
		}
		return null;
	}
	/** Its own shield ends first, so that its disposal does not wait for
	 *  it, and the teardown's error is suppressed here. */
	let owner = node._owner;
	let shielded = freeLock(node);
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
								UPDATES[i](node);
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
					SENDERS[i] = UPDATES[i] = null;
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
						abortCtrl(node);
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
				SENDERS.length = UPDATES.length = DISPOSES.length =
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

export {
	channel,
	FLAG_STALE,
	FLAG_PENDING,
	FLAG_DISPOSED,
	FLAG_SETUP,
	FLAG_TRACKING,
	FLAG_ASYNC,
	FLAG_BOUND,
	FLAG_SHIELD,
	FLAG_DISPOSING,
	TYPE_OWNER,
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
	Subscribe,

	connect,
	addOwned,
	startRoot,
	startEffect,

	signal,
	root,
	flush
};
