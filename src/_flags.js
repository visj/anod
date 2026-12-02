/**
 * The engine's constants: a node's flags (_flag), what a node is (_type),
 * the creation options and the states that is() answers for. Pure
 * numbers: the build inlines them wherever they are read. Unbundled, from
 * src, each read is an imported binding, which V8 does not fold into a
 * constant: a flag test is measurably slower there than in dist.
 */

/* Sender flags (bits 0-6) — readable on any Sender (Signal or Compute). */
/** A dep changed: the node must run again. */
const FLAG_STALE = 1 << 0;
/** A compute upstream may have changed: the deps must be checked. */
const FLAG_PENDING = 1 << 1;
/** A compute has writes in the queue (writeCompute), until the tick
 *  commits them (commitCompute): a write made then doesn't bring it up
 *  to date again. A signal's
 *  writes need no mark: each is an entry, with its value as payload. */
const FLAG_SCHEDULED = 1 << 2;
/** On an owner, which is never written to: the dispose drain took a
 *  child of it down, and compacts its _owned (purge). */
const FLAG_PURGE = FLAG_SCHEDULED;
/** Torn down. */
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
 * The owners (Root, Effect) carry PURGE and RECOVER, and FLAG_VISIT
 * goes on any node. A post's flags are a few of a task's (see Post). A
 * bit that only one kind of node carries is shared with one only
 * another kind carries. Bit 10 is LAZY's, read at creation alone. */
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
/** On a compute: c.equal() in this run, the new value counts as
 *  unchanged. c.equal(false) sets FLAG_MUTABLE instead. */
const FLAG_EQUAL = 1 << 13;
/** A task or spawn: it may suspend, and a thenable its fn returns is
 *  waited on, and settles it. */
const FLAG_ASYNC = 1 << 14;
/** Created with a dep: _dep1 is that dep, and its value is the fn's
 *  first argument. */
const FLAG_BOUND = 1 << 15;
/** On an effect: queued by level, as an effect that owns children is,
 *  though it owns none. A library sets it on an effect that disposes
 *  roots it made, which its _owned doesn't hold, so that it runs before
 *  their effects. */
const FLAG_SCOPE = 1 << 16;
/** Its revoke hooks, deferred fns or cleanups run now: a hook added
 *  meanwhile runs at once (addHook). */
const FLAG_CLEANING = 1 << 17;
/** Walking an array wait (waitArray): settleNotify neither subscribes
 *  it as a waiter nor wakes it as one: its walk rescans instead. */
const FLAG_BLOCKED = 1 << 18;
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
/** On a task or a spawn whose _hooks holds a revoke hook (c.revoke()):
 *  a teardown that ends its activation before it settled runs them
 *  first, and so does the drop of a stale lazy task's run. A settle
 *  drops them unrun (clearDefers). See Hooks. */
const FLAG_REVOKE = 1 << 19;
/** On a task or a spawn that called c.shield(): while its run loads,
 *  its own re-run waits, and follows when the run settles or fails. It
 *  holds no owner, and no disposal. */
const FLAG_SOFT = 1 << 24;
/** On a receiver: its run asked c.loading(), so it runs again when a
 *  dep's loading changes alone, as a load starts or ends on an equal
 *  value (loadingChanged). The run's, not a dep's: it hears the loading
 *  of every task it reads, not only those it asked about. Each run
 *  starts without it. */
const FLAG_WATCH = 1 << 25;
/** On a node whose _hooks holds a deferred fn: a single fn is one, and
 *  the run's end runs them (clearDefers). See Hooks. */
const FLAG_DEFER = 1 << 26;
/** A callback suspend was made while the fn, or a step's callback, still
 *  runs: a delivery is held in its fiber's _step until it returns. */
const FLAG_CALLBACK = 1 << 27;
/** c.refuse() was called in an async activation, or a task's run
 *  failed (_error). It becomes FLAG_ERROR when the activation settles, so
 *  readers never see the error flag next to the previous value. */
const FLAG_REFUSE = 1 << 28;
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

/** A Defect's type, in order of severity. */
const REFUSE = 1;
const PANIC = 2;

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

export {
	FLAG_STALE,
	FLAG_PENDING,
	FLAG_SCHEDULED,
	FLAG_PURGE,
	FLAG_DISPOSED,
	FLAG_ERROR,
	FLAG_MUTABLE,
	FLAG_RUNNING,
	FLAG_LINKED,
	FLAG_SETUP,
	FLAG_LOADING,
	FLAG_TRACKING,
	FLAG_RECOVER,
	FLAG_EQUAL,
	FLAG_ASYNC,
	FLAG_BOUND,
	FLAG_SCOPE,
	FLAG_CLEANING,
	FLAG_BLOCKED,
	FLAG_SUSPEND,
	FLAG_SHUFFLE,
	FLAG_CURSOR,
	FLAG_EAGER,
	FLAG_SOFT,
	FLAG_WATCH,
	FLAG_DEFER,
	FLAG_REVOKE,
	FLAG_CALLBACK,
	FLAG_REFUSE,
	TYPE_OWNER,
	TYPE_SENDER,
	TYPE_RECEIVER,
	FLAG_VISIT,
	REFUSE,
	PANIC,
	LAZY,
	STABLE,
	EAGER,
	DISPOSED,
	LOADING,
	ERROR,
	TRACKING,
	PUBLIC
};
