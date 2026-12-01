/**
 * The type of the async runtime's hooks, the engine's ART: _async.js
 * installs them (install), and the engine calls each only behind a flag
 * or a field that the async runtime alone sets. For the closure
 * compiler's type checks only: nothing here runs. It names the node
 * classes (_nodes.js) as well as the interfaces (types.js), which
 * types.js can't, as the classes implement those.
 */
import { Signal } from "./_nodes.js";
import { AsyncReceiver, Context, ICompute, IEffect } from "./types.js";

/**
 * @record
 */
class AsyncRuntime {
	/**
	 * @param {ICompute} node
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
	 * @param {ICompute} node
	 * @returns {Context | ICompute} the node itself in production
	 */
	_enterTask(node) { }
	/**
	 * @param {IEffect} node
	 * @returns {Context | IEffect} the node itself in production
	 */
	_enterSpawn(node) { }
	/**
	 * @param {ICompute} node
	 * @param {*} value
	 * @param {number} state
	 * @param {number} flag
	 * @param {number} time
	 * @param {number} base
	 * @returns {*}
	 */
	_runTask(node, value, state, flag, time, base) { }
	/**
	 * @param {ICompute} task
	 * @returns {Signal}
	 */
	_status(task) { }
	/**
	 * @param {ICompute} task
	 * @param {number} time
	 * @returns {void}
	 */
	_statusChanged(task, time) { }
	/**
	 * @param {IEffect} node
	 * @param {*} value
	 * @param {number} flag
	 * @param {number} base
	 * @returns {boolean}
	 */
	_runSpawn(node, value, flag, base) { }
	/**
	 * @param {ICompute} node
	 * @param {boolean} quiet
	 * @param {boolean=} rerun
	 * @param {number=} since
	 * @returns {void}
	 */
	_settleNotify(node, quiet, rerun, since) { }
	/**
	 * @param {ICompute} node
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
