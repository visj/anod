/**
 * anod/array: changes an array held in a signal or a compute in place,
 * with no copy, and keeps the snapshot every run sees. Changing the
 * array a read gave in place corrupts it: a run in this tick would see
 * it change under it, and no one is told. These methods are writes:
 *
 *   c.push(list, item);
 *
 * Outside any run, as in a listener, the change is a tick of its own:
 * the array changes, and its readers run before the call returns. In a
 * run, a step or a batch it is queued, as c.set() is, and the array
 * changes when the tick's writes land, in the order they were made: no
 * run in this tick sees it. A change that changes nothing, such as a
 * pop of an empty array, notifies no one; the rest notify, as c.touch()
 * does. They return nothing, since the change may not have happened
 * yet: read the array once it has.
 *
 * Importing it installs its methods on the engine's contexts: the
 * global `c`, every root, every effect and every compute, and a task's
 * and a spawn's. A post's context has none: a failed post can't take a
 * change made in place back.
 *
 * Each method queues one entry on the write queue, its handler and its
 * payload: what it takes besides the node, an array when that is more
 * than one value. The handler changes the array and notifies. A value
 * that is not an array is left alone, and so is a disposed compute, a
 * task and a channel. A failed compute's array is the one it held
 * before, and the change replaces the error, as a write does.
 */
import {
	FLAG_ASYNC,
	FLAG_DISPOSED,
	FLAG_DISPOSING,
	FLAG_ERROR,
	FLAG_PENDING,
	FLAG_RUNNING,
	FLAG_SCHEDULED,
	FLAG_STALE,
	TYPE_RECEIVER
} from "./_flags.js";
import { Fault } from "./_nodes.js";
import { DEV, checkCurrent } from "./_dev.js";
import {
	AsyncContextProto,
	ClockProto,
	ComputeProto,
	ENDED,
	ended,
	idle,
	notify,
	now,
	refreshWrite,
	runOrPost,
	tick
} from "./_core.js";

/** @const */
const slice = Array.prototype.slice;

/**
 * Checks the context, as c.set() does, and queues fn(node, payload), or
 * runs it at once as a tick of its own (runOrPost). A compute out of
 * date runs first, as for a write: the change is made to what the fn
 * derives now. A queued change marks it FLAG_SCHEDULED, as a write does.
 * @throws
 * @param {?} ctx - the context the method was called on
 * @param {?} node
 * @param {function(?, ?): void} fn
 * @param {*=} payload
 * @returns {void}
 */
function change(ctx, node, fn, payload) {
	if (DEV) {
		checkCurrent(ctx);
	}
	if (idle()) {
		ended(ctx);
	}
	let flag = node._flag;
	if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
		return;
	}
	if (node._type & TYPE_RECEIVER) {
		if (flag & FLAG_ASYNC) {
			return;
		}
		if (flag & (FLAG_STALE | FLAG_PENDING) && !(flag & (FLAG_SCHEDULED | FLAG_RUNNING))) {
			refreshWrite(node);
			if (node._flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
				return;
			}
		}
		if (!idle()) {
			node._flag |= FLAG_SCHEDULED;
		}
	}
	runOrPost(node, fn, payload);
}

/**
 * The array a handler changes: the node's value, a failed compute's the
 * one it held before. Null if it is not an array, or the compute was
 * disposed while the change waited. Its write is no longer queued.
 * @param {?} node
 * @returns {Array | null}
 */
function arrayOf(node) {
	let flag = node._flag;
	if (flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
		return null;
	}
	node._flag = flag & ~FLAG_SCHEDULED;
	let value = node._value;
	if (value instanceof Fault) {
		value = value._val;
	}
	return Array.isArray(value) ? value : null;
}

/**
 * Tells the node's readers its array changed. A compute holds it again,
 * if it failed, and is stamped as a write stamps it (commitCompute).
 * @param {?} node
 * @param {Array} list
 * @returns {void}
 */
function changed(node, list) {
	if (node._type & TYPE_RECEIVER) {
		node._flag &= ~FLAG_ERROR;
		node._value = list;
		node._ctime = now();
	}
	notify(node, FLAG_STALE);
}

/* The handlers: each runs as its change lands. */

/**
 * @param {?} node
 * @param {*} item
 * @returns {void}
 */
function pushOne(node, item) {
	let list = arrayOf(node);
	if (list !== null) {
		list.push(item);
		changed(node, list);
	}
}

/**
 * @param {?} node
 * @param {Array} items
 * @returns {void}
 */
function pushAll(node, items) {
	let list = arrayOf(node);
	if (list !== null) {
		for (let i = 0; i < items.length; i++) {
			list.push(items[i]);
		}
		changed(node, list);
	}
}

/**
 * @param {?} node
 * @returns {void}
 */
function popOne(node) {
	let list = arrayOf(node);
	if (list !== null && list.length > 0) {
		list.pop();
		changed(node, list);
	}
}

/**
 * @param {?} node
 * @returns {void}
 */
function shiftOne(node) {
	let list = arrayOf(node);
	if (list !== null && list.length > 0) {
		list.shift();
		changed(node, list);
	}
}

/**
 * @param {?} node
 * @param {*} item
 * @returns {void}
 */
function unshiftOne(node, item) {
	let list = arrayOf(node);
	if (list !== null) {
		list.unshift(item);
		changed(node, list);
	}
}

/**
 * @param {?} node
 * @param {Array} items
 * @returns {void}
 */
function unshiftAll(node, items) {
	let list = arrayOf(node);
	if (list !== null) {
		list.unshift.apply(list, items);
		changed(node, list);
	}
}

/**
 * Where splice() starts in an array of `length` items: as Array's own
 * reads its start, from the end if negative, clamped to the array, and
 * 0 for what is not a number.
 * @param {*} start
 * @param {number} length
 * @returns {number}
 */
function startOf(start, length) {
	let at = +start;
	if (at < 0) {
		at = length + Math.ceil(at);
		return at < 0 ? 0 : at;
	}
	at = Math.floor(at);
	return at > length ? length : at === at ? at : 0;
}

/**
 * How many items splice() removes at `at`: as Array's own reads its
 * deleteCount, clamped to what is there, and 0 for what is not a number.
 * @param {*} count
 * @param {number} at
 * @param {number} length
 * @returns {number}
 */
function countOf(count, at, length) {
	let del = +count;
	if (!(del > 0)) {
		return 0;
	}
	del = Math.floor(del);
	return del > length - at ? length - at : del;
}

/**
 * c.splice(node, start): removes the rest, by cutting the length.
 * @param {?} node
 * @param {*} start
 * @returns {void}
 */
function spliceRest(node, start) {
	let list = arrayOf(node);
	if (list !== null) {
		let at = startOf(start, list.length);
		if (at < list.length) {
			list.length = at;
			changed(node, list);
		}
	}
}

/**
 * c.splice(node, start, deleteCount): removes, and adds nothing. What
 * reaches the end is cut off by the length.
 * @param {?} node
 * @param {Array} args - start and deleteCount
 * @returns {void}
 */
function spliceDelete(node, args) {
	let list = arrayOf(node);
	if (list !== null) {
		let length = list.length;
		let at = startOf(args[0], length);
		let del = countOf(args[1], at, length);
		if (del > 0) {
			if (at + del === length) {
				list.length = at;
			} else {
				list.splice(at, del);
			}
			changed(node, list);
		}
	}
}

/**
 * c.splice(node, start, deleteCount, item): one item, inserted, or put
 * in the place of the one it removes. It always adds, so it notifies.
 * @param {?} node
 * @param {Array} args - start, deleteCount and the item
 * @returns {void}
 */
function spliceOne(node, args) {
	let list = arrayOf(node);
	if (list !== null) {
		let length = list.length;
		let at = startOf(args[0], length);
		let del = countOf(args[1], at, length);
		if (del === 1) {
			list[at] = args[2];
		} else {
			list.splice(at, del, args[2]);
		}
		changed(node, list);
	}
}

/**
 * c.splice(node, start, deleteCount, ...items), with two items or more.
 * It always adds, so it notifies.
 * @param {?} node
 * @param {Array} args - splice()'s own: start, deleteCount and the items
 * @returns {void}
 */
function spliceAll(node, args) {
	let list = arrayOf(node);
	if (list !== null) {
		list.splice.apply(list, args);
		changed(node, list);
	}
}

/**
 * The compare fn is user code: what it pulled ran at this time, and the
 * clock moves on, as after an updater (commit).
 * @param {?} node
 * @param {*} compare
 * @returns {void}
 */
function sortAll(node, compare) {
	let list = arrayOf(node);
	if (list !== null && list.length > 1) {
		if (typeof compare === "function") {
			list.sort(/** @type {function(?, ?): number} */(compare));
			tick();
			/** It may have disposed the compute. */
			if (node._flag & (FLAG_DISPOSED | FLAG_DISPOSING)) {
				return;
			}
		} else {
			list.sort();
		}
		changed(node, list);
	}
}

/**
 * @param {?} node
 * @returns {void}
 */
function reverseAll(node) {
	let list = arrayOf(node);
	if (list !== null && list.length > 1) {
		list.reverse();
		changed(node, list);
	}
}

/**
 * @param {?} node
 * @param {Array} args - fill()'s own: the value, and start and end if
 *   given
 * @returns {void}
 */
function fillAll(node, args) {
	let list = arrayOf(node);
	if (list !== null && list.length > 0) {
		list.fill.apply(list, args);
		changed(node, list);
	}
}

/**
 * list[index] = value, for an index in the array or the one past its
 * end. Any other index is ignored, and so is a value `===` the one there.
 * @param {?} node
 * @param {Array} args - the index and the value
 * @returns {void}
 */
function putAt(node, args) {
	let list = arrayOf(node);
	if (list !== null) {
		let index = args[0];
		let value = args[1];
		if (
			typeof index === "number" &&
			index >= 0 &&
			index <= list.length &&
			index % 1 === 0 &&
			(index === list.length || list[index] !== value)
		) {
			list[index] = value;
			changed(node, list);
		}
	}
}

/* The methods: one per context, installed on every kind there is. */

/**
 * c.push(node, ...items): adds the items at the end.
 * @this {?}
 * @param {?} node
 * @param {...*} items
 * @returns {void}
 */
function push(node, items) {
	let count = arguments.length;
	if (count === 2) {
		change(this, node, pushOne, items);
	} else if (count > 2) {
		change(this, node, pushAll, slice.call(arguments, 1));
	}
}

/**
 * c.pop(node): removes the last item.
 * @this {?}
 * @param {?} node
 * @returns {void}
 */
function pop(node) {
	change(this, node, popOne);
}

/**
 * c.shift(node): removes the first item.
 * @this {?}
 * @param {?} node
 * @returns {void}
 */
function shift(node) {
	change(this, node, shiftOne);
}

/**
 * c.unshift(node, ...items): adds the items at the start, in order.
 * @this {?}
 * @param {?} node
 * @param {...*} items
 * @returns {void}
 */
function unshift(node, items) {
	let count = arguments.length;
	if (count === 2) {
		change(this, node, unshiftOne, items);
	} else if (count > 2) {
		change(this, node, unshiftAll, slice.call(arguments, 1));
	}
}

/**
 * c.splice(node, start, deleteCount, ...items): as Array's splice.
 * Without deleteCount, it removes the rest. It notifies if it removed
 * or added anything. How many arguments it got picks the handler: each
 * common shape has its own, and only more than one item packs them.
 * @this {?}
 * @param {?} node
 * @param {number} start
 * @param {number=} deleteCount
 * @param {...*} items
 * @returns {void}
 */
function splice(node, start, deleteCount, items) {
	let count = arguments.length;
	if (count === 2) {
		change(this, node, spliceRest, start);
	} else if (count === 3) {
		change(this, node, spliceDelete, [start, deleteCount]);
	} else if (count === 4) {
		change(this, node, spliceOne, [start, deleteCount, items]);
	} else if (count > 4) {
		change(this, node, spliceAll, slice.call(arguments, 1));
	}
}

/**
 * c.sort(node, compare): as Array's sort. A compare that is not a fn
 * sorts as strings, as with none.
 * @this {?}
 * @param {?} node
 * @param {(function(?, ?): number)=} compare
 * @returns {void}
 */
function sort(node, compare) {
	change(this, node, sortAll, compare);
}

/**
 * c.reverse(node): reverses the items.
 * @this {?}
 * @param {?} node
 * @returns {void}
 */
function reverse(node) {
	change(this, node, reverseAll);
}

/**
 * c.fill(node, value, start, end): as Array's fill.
 * @this {?}
 * @param {?} node
 * @param {*} value
 * @param {number=} start
 * @param {number=} end
 * @returns {void}
 */
function fill(node, value, start, end) {
	change(this, node, fillAll, slice.call(arguments, 1));
}

/**
 * c.put(node, index, value): list[index] = value.
 * @this {?}
 * @param {?} node
 * @param {number} index
 * @param {*} value
 * @returns {void}
 */
function put(node, index, value) {
	change(this, node, putAt, [index, value]);
}

/**
 * A task's or a spawn's context calls the method on its node, as its
 * c.set() does, and throws once its activation has ended.
 * @param {function(this:?, ...?): void} method
 * @returns {function(this:?, ...?): void}
 */
function forward(method) {
	return function () {
		if (DEV) {
			checkCurrent(this);
		}
		let node = this._node;
		if (node === null) {
			throw new Error(ENDED);
		}
		method.apply(node, arguments);
	};
}

ClockProto.push = ComputeProto.push = push;
ClockProto.pop = ComputeProto.pop = pop;
ClockProto.shift = ComputeProto.shift = shift;
ClockProto.unshift = ComputeProto.unshift = unshift;
ClockProto.splice = ComputeProto.splice = splice;
ClockProto.sort = ComputeProto.sort = sort;
ClockProto.reverse = ComputeProto.reverse = reverse;
ClockProto.fill = ComputeProto.fill = fill;
ClockProto.put = ComputeProto.put = put;
AsyncContextProto.push = forward(push);
AsyncContextProto.pop = forward(pop);
AsyncContextProto.shift = forward(shift);
AsyncContextProto.unshift = forward(unshift);
AsyncContextProto.splice = forward(splice);
AsyncContextProto.sort = forward(sort);
AsyncContextProto.reverse = forward(reverse);
AsyncContextProto.fill = forward(fill);
AsyncContextProto.put = forward(put);
