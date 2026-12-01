/**
 * The type of the async runtime's hooks, the engine's ART: _async.js
 * installs them (install), and the engine calls each only behind a flag
 * or a field that the async runtime alone sets. For the closure
 * compiler's type checks only: nothing here runs. It names the node
 * classes (_nodes.js) as well as the interfaces (types.js), which
 * types.js can't, as the classes implement those.
 */
import { Compute, Effect, Signal } from "./_nodes.js";
import { AsyncReceiver, Context } from "./types.js";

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
	 * @param {Array<*>} senders
	 * @param {Array<Function>} updates
	 * @param {Array<*>} payloads
	 * @param {number} count
	 * @param {Array<?>} steps
	 * @param {number} stepCount
	 * @returns {number}
	 */
	_cutOff(senders, updates, payloads, count, steps, stepCount) { }
	/**
	 * @param {AsyncReceiver} node
	 * @returns {void}
	 */
	_resetFiber(node) { }
	/**
	 * @param {Compute} node
	 * @returns {Context | Compute} the node itself in production
	 */
	_enterTask(node) { }
	/**
	 * @param {Effect} node
	 * @returns {Context | Effect} the node itself in production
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
	 * @param {Compute} task
	 * @returns {Signal}
	 */
	_status(task) { }
	/**
	 * @param {Compute} task
	 * @param {number} time
	 * @returns {void}
	 */
	_statusChanged(task, time) { }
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
	 * @param {number=} since
	 * @returns {void}
	 */
	_settleNotify(node, quiet, rerun, since) { }
	/**
	 * @param {Compute} node
	 * @returns {void}
	 */
	_dropFiber(node) { }
	/**
	 * @param {Array<*>} log
	 * @returns {void}
	 */
	_wakeLog(log) { }
	/**
	 * @param {AsyncReceiver} node
	 * @returns {void}
	 */
	_dropStep(node) { }
}

export { AsyncRuntime };
