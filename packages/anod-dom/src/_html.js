/**
 * What anod/dom and anod/vdom share: finding a context's elements,
 * writing attributes and styles, batched listeners, and the longest
 * increasing subsequence both reconcilers move rows by. Nothing here
 * has a side effect, so a page that loads only one of them carries
 * only what it uses.
 */
import { TYPE_RECEIVER } from "../../../src/_flags.js";
import { CORE } from "../../../src/_core.js";

/** What the DOM modules' shared code takes from the engine (see CORE in _core.js). */
const { transact } = CORE;

/* What a Listener does with its event. */
const ON = 0;
const SUBMIT = 1;

/* Scopes and selectors. */

/**
 * The element a context's selectors are matched in: the nearest scope up
 * its owners that has one, the document if none does. An effect is not
 * a scope (its _args is its state): its scope is. A root has no _args
 * field: it is a tree of its own, matched in the document, though its
 * errors go on to its owner. A mount's outer scope has null _args: its
 * fn's scopes are each element's.
 * @param {*} node - the context
 * @returns {Element | Document}
 */
function scopeOf(node) {
	for (let cur = node; cur !== null; cur = cur._owner) {
		if (!(cur._type & TYPE_RECEIVER)) {
			let args = cur._args;
			if (args === void 0) {
				break;
			}
			if (args !== null) {
				return args;
			}
		}
	}
	return document;
}

/**
 * The elements a target names: the scope itself for null or "", the
 * element, document or window itself, or each match of a selector in
 * the scope that is not inside a structure below it (inScope).
 * @param {*} ctx
 * @param {string | EventTarget | null | undefined} target
 * @returns {Array<?>}
 */
function resolve(ctx, target) {
	if (target === null || target === void 0 || target === "") {
		return [scopeOf(ctx)];
	}
	if (typeof target !== "string") {
		return [target];
	}
	return select(scopeOf(ctx), target);
}

/**
 * Each match of a selector in a scope that is not inside a structure
 * below it (inScope).
 * @param {Element | Document} scope
 * @param {string} target
 * @returns {Array<Element>}
 */
function select(scope, target) {
	let list = scope.querySelectorAll(target);
	let els = [];
	for (let i = 0; i < list.length; i++) {
		if (inScope(scope, list[i])) {
			els.push(list[i]);
		}
	}
	return els;
}

/**
 * Whether a match belongs to the scope, and not to a list or a branch
 * inside it. A structure's container is the element whose last element
 * child is a <template>: its other children are rows or a branch, each
 * a scope of its own, so a match inside one is skipped. Read from the
 * markup alone, so it doesn't matter whether the structure has run yet,
 * or whether the server or the client made its rows. The scope element
 * itself is not checked: templates kept at the end of a mount element
 * don't hide it.
 * @param {Element | Document} scope
 * @param {Element} el
 * @returns {boolean}
 */
function inScope(scope, el) {
	for (let p = el.parentNode; p !== scope && p !== null; p = p.parentNode) {
		let last = p.lastElementChild;
		if (last !== null && last !== void 0 && last.localName === "template") {
			return false;
		}
	}
	return true;
}

/* Writers. */

/**
 * An attribute's value as it is written: an `aria-*` boolean is "true"
 * or "false", and true is the empty string, as a boolean attribute is.
 * False, null and undefined stay: they remove it (setAttr).
 * @param {string} name
 * @param {*} value
 * @returns {*}
 */
function attrOf(name, value) {
	if (typeof value === "boolean" && name.lastIndexOf("aria-", 0) === 0) {
		return value ? "true" : "false";
	}
	return value === true ? "" : value;
}

/**
 * Sets an attribute to a value attrOf() gave: false, null or undefined
 * removes it. What is there is read first, so markup that already shows
 * the value is left alone.
 * @param {Element} el
 * @param {string} name
 * @param {*} value
 * @returns {void}
 */
function setAttr(el, name, value) {
	if (value === null || value === void 0 || value === false) {
		if (el.hasAttribute(name)) {
			el.removeAttribute(name);
		}
	} else if (el.getAttribute(name) !== "" + value) {
		el.setAttribute(name, "" + value);
	}
}

/**
 * Sets a style property: false, null or undefined removes it.
 * @param {*} el
 * @param {string} name
 * @param {*} value
 * @returns {void}
 */
function setStyle(el, name, value) {
	if (value === null || value === void 0 || value === false) {
		el.style.removeProperty(name);
	} else if (el.style.getPropertyValue(name) !== "" + value) {
		el.style.setProperty(name, "" + value);
	}
}

/* Events. */

/**
 * A listener: the DOM calls its handleEvent, and no closure is made. Its
 * fn can be swapped while it stays attached.
 * @constructor
 * @param {number} kind
 * @param {Function} fn
 */
function Listener(kind, fn) {
	/** @type {number} */
	this._kind = kind;
	/** @type {Function} */
	this._fn = fn;
}

/**
 * The writes of a handler land together, as c.batch() lands them.
 * @param {Event} ev
 * @returns {void}
 */
Listener.prototype.handleEvent = function (ev) {
	transact(dispatch, this, ev);
};

/**
 * @param {Listener} l
 * @param {Event} ev
 * @returns {void}
 */
function dispatch(l, ev) {
	let el = ev.currentTarget;
	if (l._kind === SUBMIT) {
		ev.preventDefault();
		/** The button that submitted it sends its name and value. */
		let by = ev.submitter;
		l._fn(new FormData(el, by !== null && by !== void 0 && by !== el ? by : null), el, ev);
	} else {
		l._fn(ev, el);
	}
}

/* Reconciling. */

/**
 * The positions of the longest strictly increasing run of old
 * positions, skipping new items (-1), in order.
 * @param {Array<number>} a
 * @returns {Array<number>}
 */
function lis(a) {
	let prev = new Array(a.length);
	let tails = [];
	for (let i = 0; i < a.length; i++) {
		let v = a[i];
		if (v === -1) {
			continue;
		}
		let len = tails.length;
		if (len === 0 || a[tails[len - 1]] < v) {
			prev[i] = len > 0 ? tails[len - 1] : -1;
			tails.push(i);
			continue;
		}
		let lo = 0;
		let hi = len - 1;
		while (lo < hi) {
			let mid = (lo + hi) >> 1;
			if (a[tails[mid]] < v) {
				lo = mid + 1;
			} else {
				hi = mid;
			}
		}
		if (v < a[tails[lo]]) {
			prev[i] = lo > 0 ? tails[lo - 1] : -1;
			tails[lo] = i;
		}
	}
	let len = tails.length;
	let k = len > 0 ? tails[len - 1] : -1;
	while (len-- > 0) {
		tails[len] = k;
		k = prev[k];
	}
	return tails;
}

export { ON, SUBMIT, scopeOf, resolve, select, inScope, attrOf, setAttr, setStyle, Listener, lis };
