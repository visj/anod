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
 * compute never runs again, and the effect runs again for it. The
 * global c, the one `anod` exports, is the wrong context anywhere anod
 * runs user code: it throws there too (INSIDE), and is for code outside
 * anod, such as a listener, a timer or a module's top level.
 */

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

/** @const */
const OUTER = "Cannot use an outer context inside an inner run";

/** @const */
const INSIDE = "Cannot use the global c inside a callback anod runs: use the context it gives";

/**
 * The global c (devGlobal).
 * @type {Object}
 */
let GLOBAL = null;

/**
 * How many callbacks anod runs that aren't runs are in progress: a
 * root's or a scope's fn, a cleanup, a finalizer, a recover handler
 * (devCall). The global c throws in them, as in a run. A callback given
 * no context is not counted: a subscription's fn and a suspend's setup
 * talk to the world outside, as a listener does, and the global c may
 * be the only context in reach there, for a subscription made on it.
 * @type {number}
 */
let CALLS = 0;

/**
 * Registers the global c, which checkCurrent() tells apart.
 * @param {Object} ctx
 * @returns {void}
 */
export function devGlobal(ctx) {
	GLOBAL = ctx;
}

/**
 * Calls fn(a, b), user code anod runs that isn't a run (CALLS).
 * @template R
 * @param {function(?, ?): R} fn
 * @param {*=} a
 * @param {*=} b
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
 * guard and a post. A root's or a scope's fn is none: they own a part
 * of the tree, and their context makes nodes in it, or ends it, from
 * whatever run on purpose. Development only: a global that holds nodes,
 * written at each run, costs the engine up to 18% where it makes nodes,
 * even if nothing reads it.
 * @type {!Array<Object>}
 */
const RUNS = [];

/**
 * Enters `node` as the innermost run. Returns the depth to restore.
 * @param {Object} node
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
 * engine runs outside a node's _update: a step, a guard and a post.
 * @template R
 * @param {Object} node
 * @param {function(?, ?): R} fn
 * @param {*} a
 * @param {*=} b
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
 * Throws if `ctx` is the context of a run that is in progress, but not
 * the innermost one (OUTER), or is the global c, while anod runs any
 * user code (INSIDE). Every context method checks, but peek(),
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
	if (top > 0) {
		/** A task's or a spawn's context: its node, or null once ended. */
		let node = /** @type {Object} */ (ctx._node);
		if (node === void 0) {
			node = /** @type {Object} */ (ctx);
		}
		if (node !== RUNS[top] && RUNS.lastIndexOf(node, top - 1) !== -1) {
			throw new Error(OUTER);
		}
	}
}
