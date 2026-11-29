/**
 * The type of the async runtime's hooks, the engine's ART: _async.js
 * installs them (install), and the engine calls each only behind a flag
 * or a field that the async runtime alone sets. For the closure
 * compiler's type checks only: nothing here runs. It names the node
 * classes (_nodes.js) as well as the interfaces (types.js), which
 * types.js can't, as the classes implement those.
 */
import { Compute, Effect, Subscribe } from "./_nodes.js";
import { Owner, Receiver, AsyncReceiver, Context } from "./types.js";

/**
 * @record
 */
class AsyncRuntime {
	/**
	 * @param {Compute} node
	 * @param {*} value
	 * @returns {void}
	 */
	_writeTask(node, value) { }
	/**
	 * @param {Array<AsyncReceiver | number>} steps
	 * @param {number} count
	 * @returns {void}
	 */
	_drainSteps(steps, count) { }
	/**
	 * @param {AsyncReceiver} node
	 * @returns {void}
	 */
	_resetFiber(node) { }
	/** @returns {number} */
	_queuedWork() { }
	/**
	 * @param {Compute} node
	 * @returns {Context}
	 */
	_enterTask(node) { }
	/**
	 * @param {Effect} node
	 * @returns {Context}
	 */
	_enterSpawn(node) { }
	/**
	 * @param {Compute} node
	 * @param {*} value
	 * @param {number} state
	 * @param {number} flag
	 * @param {number} time
	 * @param {number} base
	 * @returns {*}
	 */
	_runTask(node, value, state, flag, time, base) { }
	/**
	 * @param {Effect} node
	 * @param {*} value
	 * @param {number} flag
	 * @param {number} base
	 * @returns {boolean}
	 */
	_runSpawn(node, value, flag, base) { }
	/**
	 * @param {Compute} node
	 * @param {boolean} quiet
	 * @param {boolean=} rerun
	 * @returns {void}
	 */
	_settleNotify(node, quiet, rerun) { }
	/**
	 * @param {Compute} node
	 * @returns {void}
	 */
	_dropFiber(node) { }
	/**
	 * @param {Array} log
	 * @returns {void}
	 */
	_wakeLog(log) { }
	/**
	 * @param {Effect | Subscribe} node
	 * @returns {void}
	 */
	_unshield(node) { }
	/**
	 * @param {Owner} node
	 * @returns {void}
	 */
	_forceShield(node) { }
	/**
	 * @param {AsyncReceiver} node
	 * @returns {void}
	 */
	_dropStep(node) { }
	/**
	 * @param {Owner} node
	 * @returns {void}
	 */
	_endShields(node) { }
	/**
	 * @param {Owner | Receiver} node
	 * @returns {boolean}
	 */
	_freeLock(node) { }
	/**
	 * @param {Owner | Receiver | null} node
	 * @returns {void}
	 */
	_replay(node) { }
	/**
	 * @param {AsyncReceiver} node
	 * @returns {void}
	 */
	_abortCtrl(node) { }
}

export { AsyncRuntime };
