/**
 * The development build's checks. The sources are the development
 * build, so the tests run them. dist/ swaps this file for _dev.prod.js,
 * where DEV is false and the rest is undefined; a closure compiler build
 * sets DEV with --define (see DEV). Either way each `if (DEV)` folds
 * away with the call it guards, and none of this is in production.
 *
 * What it checks: a call through the context of a run that is in
 * progress, but not the innermost one, throws (OUTER). That is an inner
 * fn that left out its own parameter, and so closes over the outer c:
 *
 *   c.effect((c) => { c.compute(() => c.get(s)); });
 *
 * Unchecked, the read links s to the effect, not the compute: the
 * compute never runs again, and the effect runs again for it. A root's
 * or a scope's context is for code in its tree: from a run outside it,
 * it was kept past its fn, and throws (OUTSIDE). The global c, the one
 * `anod` exports, is the wrong context anywhere anod runs user code: it
 * throws there too (INSIDE), and is for code outside anod, such as a
 * listener, a timer or a module's top level.
 */

import { TYPE_OWNER, TYPE_RECEIVER } from "./_flags.js";

/**
 * Whether this is the development build. A closure compiler build sets
 * it with --define: a define in a module is named after its path, so
 * from the package root that is
 *
 *   --define='DEV$$module$src$_dev=false'
 *
 * and from a project that compiles anod's sources where npm installed
 * them, DEV$$module$node_modules$anod$src$_dev.
 * @define {boolean}
 */
export const DEV = true;

/** @const {string} */
const OUTER = "Cannot use an outer context inside an inner run";

/** @const {string} */
const OUTSIDE = "Cannot use a root's or a scope's context from a run outside its tree";

/** @const {string} */
const INSIDE = "Cannot use the global c inside a callback anod runs: use the context it gives";

/** @const {string} */
const READONLY = "Cannot write a compute or a task: make a writable one with c.draft()";

/** @const {string} */
const TOUCH_CHANNEL = "Cannot touch a channel: write it with an updater, c.set(channel, fn)";

/**
 * The computes c.set() may write: drafts, and channels. The production
 * build doesn't tell them apart, and leaves the check to the types.
 * @type {!WeakSet<!Object>}
 */
const WRITABLE = new WeakSet();

/**
 * Marks a node as one c.set() and c.touch(node, fn) may write.
 * @param {!Object} node
 * @returns {void}
 */
export function devWritable(node) {
	WRITABLE.add(node);
}

/**
 * Throws for a write to a compute or a task that isn't a draft or a
 * channel: a derived value is the fn's alone.
 * @param {!Object} node
 * @returns {void}
 */
export function checkWritable(node) {
	if (!WRITABLE.has(node)) {
		throw new Error(READONLY);
	}
}

/**
 * Throws for a touch that a compute or a task can't take: given fn, it
 * writes, which only a draft takes. A channel takes neither form: its
 * value is its writes applied in order, and a change made in place
 * can't be applied again.
 * @param {!Object} node
 * @param {boolean} write - given fn
 * @param {boolean} channel
 * @returns {void}
 */
export function checkTouch(node, write, channel) {
	if (channel) {
		throw new Error(TOUCH_CHANNEL);
	}
	if (write) {
		checkWritable(node);
	}
}

/**
 * The global c (devGlobal).
 * @type {Object | null}
 */
let GLOBAL = null;

/**
 * How many callbacks anod runs that aren't runs are in progress: a
 * root's or a scope's fn, a cleanup, a deferred fn, a recover handler
 * (devCall). The global c throws in them, as in a run. A callback given
 * no context is not counted: a subscription's fn and a suspend's setup
 * talk to the world outside, as a listener does, and the global c may
 * be the only context in reach there, for a subscription made on it.
 * @type {number}
 */
let CALLS = 0;

/**
 * Registers the global c, which checkCurrent() tells apart.
 * @param {!Object} ctx
 * @returns {void}
 */
export function devGlobal(ctx) {
	GLOBAL = ctx;
}

/**
 * Calls fn(a, b), user code anod runs that isn't a run (CALLS).
 * @template R, A, B
 * @param {function(A, B): R} fn - it may take fewer
 * @param {A=} a
 * @param {B=} b
 * @returns {R}
 */
export function devCall(fn, a, b) {
	CALLS++;
	try {
		return fn(a, b);
	} finally {
		CALLS--;
	}
}

/**
 * The runs in progress, the innermost last: a node's fn, a step, a
 * post, a root's or a scope's fn, and a node's cleanups,
 * deferred fns and recover handlers. Development only: a global that
 * holds nodes, written at each run, costs the engine up to 18% where it
 * makes nodes, even if nothing reads it.
 * @type {!Array<!Object>}
 */
const RUNS = [];

/**
 * The context a node was made through (devOwn), where its _owner does
 * not say: a compute keeps no owner, a node a compute made is not owned,
 * and a post has none. What tree a run is in. Weak both ways: a node's
 * handle keeps what made it alive no more than it does in production.
 * @type {!WeakMap<!Object, !WeakRef<!Object>>}
 */
const OWNERS = new WeakMap();

/**
 * Records the context a node was made through, see OWNERS.
 * @param {!Object} owner
 * @param {!Object} node
 * @returns {void}
 */
export function devOwn(owner, node) {
	if (owner !== GLOBAL && node._owner !== owner) {
		OWNERS.set(node, new WeakRef(owner));
	}
}

/**
 * What made `node`, or what owns it: the next one up its tree.
 * @param {!Object} node
 * @returns {Object | null}
 */
function parentOf(node) {
	let ref = OWNERS.get(node);
	let parent = ref !== void 0 ? ref.deref() : node._owner;
	return parent === void 0 ? null : /** @type {!Object} */(parent);
}

/**
 * Enters `node` as the innermost run. Returns the depth to restore.
 * @param {!Object} node
 * @returns {number}
 */
export function enterRun(node) {
	return RUNS.push(node) - 1;
}

/**
 * Leaves the runs entered since `depth`: robust to a throw that skipped
 * an inner run's leaveRun.
 * @param {number} depth
 * @returns {void}
 */
export function leaveRun(depth) {
	RUNS.length = depth;
}

/**
 * Calls fn(a, b) as the run of `node` (enterRun). For the user code the
 * engine runs outside a node's _update: a step and a post.
 * @param {!Object} node
 * @template R, A, B
 * @param {function(A, B): R} fn - it may take fewer
 * @param {A} a
 * @param {B=} b
 * @returns {R}
 */
export function devRun(node, fn, a, b) {
	let depth = enterRun(node);
	try {
		return fn(a, b);
	} finally {
		leaveRun(depth);
	}
}

/**
 * Calls fn(a, b) as code outside anod: a revoke hook, which runs when
 * whatever ends the run does, a re-run another run pulled as well as a
 * disposal at idle. The runs in progress are set aside meanwhile, so it
 * behaves the same either way: the global c writes as from outside.
 * @template R, A, B
 * @param {function(A, B): R} fn - it may take fewer
 * @param {A} a
 * @param {B=} b
 * @returns {R}
 */
export function devFree(fn, a, b) {
	let runs = RUNS.splice(0, RUNS.length);
	let calls = CALLS;
	CALLS = 0;
	try {
		return fn(a, b);
	} finally {
		RUNS.length = 0;
		for (let i = 0; i < runs.length; i++) {
			RUNS.push(runs[i]);
		}
		CALLS = calls;
	}
}

/**
 * Throws if `ctx` is the context of a run that is in progress, but not
 * the innermost one (OUTER), a root's or a scope's context while the
 * innermost run is outside its tree (OUTSIDE), or the global c, while
 * anod runs any user code (INSIDE). Every context method checks, but peek(),
 * is(), current() and version(): they don't track, and work on a
 * context that has ended. A context whose node isn't running at all,
 * parked in a wait, idle or ended, is left to the method: it reads from
 * outside its run (INACTIVE), writes as from outside, or has ended.
 * @param {*} ctx - a node, a root, a task's or a spawn's context, or
 *  the global c
 * @returns {void}
 */
export function checkCurrent(ctx) {
	if (ctx === GLOBAL) {
		if (RUNS.length > 0 || CALLS > 0) {
			throw new Error(INSIDE);
		}
		return;
	}
	let top = RUNS.length - 1;
	if (top < 0) {
		return;
	}
	/** A task's or a spawn's context: its node, or null once ended. */
	let node = /** @type {!Object} */ (ctx._node);
	if (node === void 0) {
		node = /** @type {!Object} */ (ctx);
	}
	let run = RUNS[top];
	if (node === null || node === run) {
		return;
	}
	if ((node._type & (TYPE_OWNER | TYPE_RECEIVER)) === TYPE_OWNER) {
		/** A root or a scope: the innermost run is in its tree. */
		for (let next = parentOf(run); next !== null; next = parentOf(next)) {
			if (next === node) {
				return;
			}
		}
		throw new Error(OUTSIDE);
	}
	if (top > 0 && RUNS.lastIndexOf(node, top - 1) !== -1) {
		throw new Error(OUTER);
	}
}
