/**
 * anod/dom: binds server-rendered markup to signals. Plain CSS selectors
 * find the elements, plain <template> elements hold what lists and
 * branches clone, and every binding belongs to the context that made it:
 * disposing a scope unbinds everything in it.
 *
 * Importing it installs its methods on the engine's contexts: the
 * global `c`, every root, and every effect.
 *
 * A scope is the engine's Scope (anod/internal) whose _args is its
 * element: a mount's, a row's, a branch's or a view's. A selector is
 * matched inside the nearest scope, the document at the global `c`.
 * Structures (c.each, c.match, views) keep their state in one object,
 * the _args of the effect that drives them, and run one shared handler:
 * nothing they do allocates a closure per row or per update.
 *
 * A scope is not in its owner's _owned: its owner's re-runs leave it
 * alone, and whoever made it disposes it. A structure disposes the
 * scopes it made when they go, and all of them when its driver is
 * disposed (drive).
 */
import { FLAG_DISPOSED, FLAG_SCOPE, TYPE_OWNER } from "../../../src/_flags.js";
import { Signal, Compute } from "../../../src/_nodes.js";
import { DEV, checkCurrent } from "../../../src/_dev.js";
import { CORE } from "../../../src/_core.js";
import { ON, SUBMIT, scopeOf, resolve, select, attrOf, setAttr, setStyle, Listener, lis } from "./_html.js";

/** What anod/dom takes from the engine (see CORE in _core.js). */
const { ClockProto, clockSet, disposeScope, makeScope, peek, transact } = CORE;

/* What a Bind writes. */
const TEXT = 0;
const HTML = 1;
const SHOW = 2;
const PROP = 3;
const ATTR = 4;
const STYLE = 5;
const CLASS = 6;
const SWAP = 7;
const VIEW = 8;

/* What a Model binds: its controls' kind. */
const CHECK = 0;
const CHECKS = 1;
const RADIO = 2;
const MULTI = 3;
const NUMBER = 4;
const VALUE = 5;

/** What a Bind has written before its first write. */
const UNSET = {};

/** @const {Array} */
const EMPTY = [];

/**
 * The fn and the item of the row a scope is made for: set right before
 * makeScope(driver, startRow, el), which runs startRow at once, and taken by it
 * before it calls anything. A row fn that makes rows of its own sets
 * them again: each read sees its own.
 * @type {Function | null}
 */
var ROW_FN = null;
/** @type {Signal | null} */
var ROW_ITEM = null;

/**
 * The fn and the elements of a c.mount(), handed to its scopes the same
 * way.
 * @type {Function | null}
 */
var MOUNT_FN = null;
/** @type {Array<Element> | null} */
var MOUNT_ELS = null;

/**
 * The row being bound while its fn runs, if it is a fresh clone of its
 * list's template, and the list: a selector matched in it is found by
 * the path it has in the template (find).
 * @type {Element | null}
 */
var CLONE_EL = null;
/** @type {List | null} */
var CLONE_LIST = null;
/**
 * Whether find() last matched in the row being bound, a fresh clone:
 * what it found goes with the row's element, listeners and all.
 * @type {boolean}
 */
var IN_CLONE = false;

/* Scopes and selectors. */

/**
 * The root element of a template, which every clone copies, imported
 * into the document once: a clone of it is the document's already, with
 * no adoption when it is inserted. A template holds one element: a
 * list's row, or a branch. A custom element in it upgrades here once,
 * and in each clone.
 * @param {Element | null} tpl
 * @returns {Element | null}
 */
function rootOf(tpl) {
	let root = tpl !== null ? tpl.content.firstElementChild : null;
	return root !== null ? /** @type {Element} */(document.importNode(root, true)) : null;
}

/**
 * A template named by a selector, in the scope first and then in the
 * document, or the element itself.
 * @param {*} ctx
 * @param {string | Element | null} tpl
 * @returns {Element | null}
 */
function findTemplate(ctx, tpl) {
	if (typeof tpl !== "string") {
		return tpl;
	}
	return scopeOf(ctx).querySelector(tpl) || document.querySelector(tpl);
}

/**
 * Clones a template's root (rootOf).
 * @param {Element} tpl
 * @returns {Element}
 */
function clone(tpl) {
	return /** @type {Element} */(tpl.cloneNode(true));
}

/**
 * The elements a target names, as resolve() finds them, but in a row
 * being bound that is a fresh clone of its template, a selector is
 * found by the paths its matches have in the template, worked out once
 * per list: every clone has the same. A path that no longer leads to an
 * element of the same tag, as when the row fn changed the markup first,
 * falls back to querySelectorAll, as does every selector after c.html()
 * wrote markup in the row. Markup the row fn changed by hand, before it
 * binds, is otherwise not looked at: an element it added is not found,
 * and one in a template element's place, of its tag, is taken for it.
 * @param {*} ctx
 * @param {*} target
 * @returns {Array<?>}
 */
function find(ctx, target) {
	IN_CLONE = false;
	if (CLONE_EL === null || typeof target !== "string") {
		return resolve(ctx, target);
	}
	let scope = scopeOf(ctx);
	if (scope !== CLONE_EL) {
		return target === "" ? [scope] : select(scope, target);
	}
	IN_CLONE = true;
	if (target === "") {
		return [scope];
	}
	let list = /** @type {List} */(CLONE_LIST);
	let cache = list._paths;
	if (cache === null) {
		cache = list._paths = new Map();
	}
	let paths = cache.get(target);
	if (paths === void 0) {
		paths = pathsOf(list._tpl, target);
		cache.set(target, paths);
	}
	let count = paths.length;
	let els = new Array(count);
	for (let i = 0; i < count; i++) {
		let path = paths[i];
		let node = scope;
		let last = path.length - 1;
		for (let k = 0; k < last && node !== null; k++) {
			node = node.firstElementChild;
			for (let n = path[k]; n > 0 && node !== null; n--) {
				node = node.nextElementSibling;
			}
		}
		if (node === null || node.localName !== path[last]) {
			return select(scope, target);
		}
		els[i] = node;
	}
	return els;
}

/**
 * The path of each match of a selector in a template's root: the index
 * among its element siblings of each element down to it, then its tag.
 * @param {Element} root
 * @param {string} target
 * @returns {Array<Array<number | string>>}
 */
function pathsOf(root, target) {
	let els = select(root, target);
	let paths = new Array(els.length);
	for (let i = 0; i < els.length; i++) {
		let path = [els[i].localName];
		for (let el = els[i]; el !== root; el = el.parentNode) {
			let n = 0;
			for (let prev = el.previousElementSibling; prev !== null; prev = prev.previousElementSibling) {
				n++;
			}
			path.unshift(n);
		}
		paths[i] = path;
	}
	return paths;
}

/**
 * Detaches an element, if it is still attached: DOM changed by others
 * never throws here.
 * @param {Element} el
 * @returns {void}
 */
function detach(el) {
	let parent = el.parentNode;
	if (parent !== null) {
		parent.removeChild(el);
	}
}

/**
 * Starts the effect that drives a structure: bound to a sender, or
 * tracking a fn of the context. Its args are the state: one object, one
 * shared handler. It makes the structure's scopes, so it is queued by
 * level (FLAG_SCOPE), before what runs in them, even when it owns
 * nothing.
 *
 * Its scopes are not its children: its re-runs keep them. Each run adds
 * the state's _drop as a cleanup, which disposes them all once the
 * driver itself is disposed: _dispose() sets FLAG_DISPOSED before its
 * cleanups run, and keeps _owner until they have, so what their teardown
 * throws still goes up the driver's owners.
 * @param {*} ctx
 * @param {*} dep - a sender, or a function(c)
 * @param {Object} state
 * @param {Function} bound - fn(value, c, state)
 * @param {Function} tracked - fn(c, state)
 * @param {function(?): void} drop - disposes the state's scopes
 * @returns {void}
 */
function drive(ctx, dep, state, bound, tracked, drop) {
	let node = null;
	state._drop = function () {
		if (node._flag & FLAG_DISPOSED) {
			drop(state);
		}
	};
	if (typeof dep === "function") {
		node = ctx.effect(tracked, 0, state);
	} else {
		node = ctx.effect(dep, bound, 0, state);
	}
	node._flag |= FLAG_SCOPE;
}

/* Writers. */

/**
 * One binding: what it writes, to which elements, from what. A sender
 * drives it through a subscribe, a fn of the context through an effect,
 * and both call write(). A view's driver is an effect either way: it
 * owns the roots it makes in its elements.
 * @constructor
 * @param {number} kind
 * @param {Array<Element>} els
 * @param {string | null} name - the attribute, property, style or class
 * @param {*} dep
 * @param {Function | null} fn - a view's
 */
function Bind(kind, els, name, dep, fn) {
	/** @type {number} */
	this._kind = kind;
	/** @type {Array<Element>} */
	this._els = els;
	/** @type {string | null} */
	this._name = name;
	/** @type {*} */
	this._dep = dep;
	/** @type {Function | null} */
	this._fn = fn;
	/** @type {*} What it wrote last, UNSET before its first write. */
	this._prev = UNSET;
	/** @type {Array<Object> | null} A view's scopes, one per element. */
	this._roots = null;
	/** @type {function(): void | null} A view's cleanup (drive). */
	this._drop = null;
}

/**
 * A subscribe's fn: fn(value, args, prev).
 * @param {*} value
 * @param {Bind} b
 * @returns {void}
 */
function onSend(value, b) {
	write(b, value);
}

/**
 * A tracking effect's fn: fn(c, args).
 * @param {*} c
 * @param {Bind} b
 * @returns {void}
 */
function onRun(c, b) {
	write(b, b._dep(c));
}

/**
 * Writes a value to every element of a binding. Each write first reads
 * what is there: the first run over server-rendered markup that already
 * shows the value changes nothing.
 * @param {Bind} b
 * @param {*} value
 * @returns {void}
 */
function write(b, value) {
	let kind = b._kind;
	let els = b._els;
	let name = /** @type {string} */(b._name);
	let prev = b._prev;
	let count = els.length;
	b._prev = value;
	if (kind === HTML) {
		if (value === prev) {
			return;
		}
		value = value === null || value === void 0 ? "" : "" + value;
	} else if (kind === SWAP) {
		swap(els, prev === UNSET ? EMPTY : tokens(prev), tokens(value));
		return;
	} else if (kind === ATTR) {
		value = attrOf(name, value);
	}
	for (let i = 0; i < count; i++) {
		let el = els[i];
		switch (kind) {
			case TEXT: {
				let str = value === null || value === void 0 ? "" : "" + value;
				/** A fresh clone holds its template's text, not the
				 *  server's: its first write needs no read. */
				if ((prev === UNSET && CLONE_EL !== null) || el.textContent !== str) {
					el.textContent = str;
				}
				break;
			}
			case HTML:
				/** Read once, over the server's markup: the serialized
				 *  form may differ from what was written. */
				if (prev !== UNSET || el.innerHTML !== value) {
					el.innerHTML = value;
					/** The row's markup is not its template's now. */
					CLONE_EL = null;
				}
				break;
			case SHOW:
				if (el.hidden !== !value) {
					el.hidden = !value;
				}
				break;
			case PROP:
				if (el[name] !== value) {
					el[name] = value;
				}
				break;
			case ATTR:
				setAttr(el, name, value);
				break;
			case STYLE:
				setStyle(el, name, value);
				break;
			case CLASS:
				/** A toggle with force changes nothing when the class is
				 *  already as asked. */
				el.classList.toggle(name, !!value);
				break;
		}
	}
}

/**
 * The classes in a class string: none for a falsy value.
 * @param {*} value
 * @returns {Array<string>}
 */
function tokens(value) {
	let list = [];
	if (value) {
		let parts = ("" + value).split(" ");
		for (let i = 0; i < parts.length; i++) {
			if (parts[i] !== "") {
				list.push(parts[i]);
			}
		}
	}
	return list;
}

/**
 * Replaces the classes a binding added last with its new ones. A class
 * in both stays: it is never removed and added back.
 * @param {Array<Element>} els
 * @param {Array<string>} prev
 * @param {Array<string>} next
 * @returns {void}
 */
function swap(els, prev, next) {
	for (let i = 0; i < els.length; i++) {
		let list = els[i].classList;
		for (let j = 0; j < prev.length; j++) {
			if (next.indexOf(prev[j]) === -1) {
				list.remove(prev[j]);
			}
		}
		for (let j = 0; j < next.length; j++) {
			list.add(next[j]);
		}
	}
}

/**
 * Binds a writer: one node for every element the target matches, or
 * for a plain value, none: it is written once. A target that matches
 * nothing binds nothing.
 * @param {*} ctx
 * @param {number} kind
 * @param {*} target
 * @param {string | null} name
 * @param {*} dep
 * @returns {void}
 */
function bind(ctx, kind, target, name, dep) {
	let els = find(ctx, target);
	if (els.length > 0) {
		if (typeof dep === "function") {
			ctx.effect(onRun, 0, new Bind(kind, els, name, dep, null));
		} else if (dep instanceof Signal || dep instanceof Compute) {
			ctx.subscribe(dep, onSend, new Bind(kind, els, name, dep, null));
		} else {
			/** A plain value is written once, with no node, through a
			 *  Bind kept for it. */
			let b = ONCE;
			b._kind = kind;
			b._els = els;
			b._name = name;
			b._prev = UNSET;
			write(b, dep);
			b._els = EMPTY;
		}
	}
}

/** The Bind a plain value is written through (bind). */
var ONCE = new Bind(0, [], null, null, null);

/**
 * A view's driver, bound: fn(value, c, args).
 * @param {*} value
 * @param {*} c
 * @param {Bind} b
 * @returns {void}
 */
function onView(value, c, b) {
	c.cleanup(b._drop);
	view(c, b, value);
}

/**
 * A view's driver, tracking: fn(c, args).
 * @param {*} c
 * @param {Bind} b
 * @returns {void}
 */
function onViewRun(c, b) {
	c.cleanup(b._drop);
	view(c, b, b._dep(c));
}

/**
 * Swaps a view's HTML: each element's old scope goes first, with every
 * binding in the old markup, then the new markup is written and bound
 * in a new scope. Over the server's markup, the first run binds what is
 * there.
 * @param {*} c - the driver
 * @param {Bind} b
 * @param {*} value
 * @returns {void}
 */
function view(c, b, value) {
	let prev = b._prev;
	if (value === prev) {
		return;
	}
	b._prev = value;
	let html = value === null || value === void 0 ? "" : "" + value;
	let els = b._els;
	let roots = b._roots;
	if (roots === null) {
		roots = b._roots = new Array(els.length);
	}
	for (let i = 0; i < els.length; i++) {
		let el = els[i];
		if (roots[i] !== void 0) {
			disposeScope(roots[i]);
		}
		if (prev !== UNSET || el.innerHTML !== html) {
			el.innerHTML = html;
			CLONE_EL = null;
		}
		roots[i] = makeScope(c, b._fn, el);
	}
}

/**
 * A disposed view's scopes go with it.
 * @param {Bind} b
 * @returns {void}
 */
function dropView(b) {
	let roots = b._roots;
	if (roots !== null) {
		b._roots = null;
		for (let i = roots.length - 1; i >= 0; i--) {
			if (roots[i] !== void 0) {
				disposeScope(roots[i]);
			}
		}
	}
}

/* Events and forms. */

/**
 * Adds a listener to elements, and removes it when the context's run
 * ends or the context is disposed. On the global `c`, which has no
 * end, it stays.
 * @param {*} ctx
 * @param {Array<EventTarget>} els
 * @param {string} type
 * @param {EventListener | Object} l
 * @param {*} opts
 * @returns {void}
 */
function listen(ctx, els, type, l, opts) {
	let count = els.length;
	if (count === 0) {
		return;
	}
	for (let i = 0; i < count; i++) {
		els[i].addEventListener(type, l, opts);
	}
	/** In a fresh row, the listeners go with its elements. */
	if (ctx._type & TYPE_OWNER && !IN_CLONE) {
		ctx.cleanup(function () {
			for (let i = 0; i < count; i++) {
				els[i].removeEventListener(type, l, opts);
			}
		});
	}
}

/**
 * Two-way binding of form controls to a signal: one Model for all the
 * controls the target matches, a radio or checkbox group among them.
 * It is the controls' listener, and the args of the subscribe that
 * writes them.
 * @constructor
 * @param {Array<Element>} els
 * @param {*} sig
 * @param {number} kind
 * @param {boolean} seeded
 */
function Model(els, sig, kind, seeded) {
	/** @type {Array<Element>} */
	this._els = els;
	/** @type {*} */
	this._sig = sig;
	/** @type {number} */
	this._kind = kind;
	/** @type {boolean} The controls held what the user or the browser
	 *  left in them: the first write, of the value before, is skipped. */
	this._seeded = seeded;
}

/**
 * @param {Event} ev
 * @returns {void}
 */
Model.prototype.handleEvent = function (ev) {
	transact(readModel, this, ev.currentTarget);
};

/**
 * The kind of a control, and for a checkbox, of the value it binds: a
 * checkbox bound to an array is one of a group.
 * @param {Element} el
 * @param {*} value
 * @returns {number}
 */
function kindOf(el, value) {
	let type = el.type;
	if (type === "checkbox") {
		return Array.isArray(value) ? CHECKS : CHECK;
	}
	if (type === "radio") {
		return RADIO;
	}
	if (type === "select-multiple") {
		return MULTI;
	}
	if (type === "number" || type === "range") {
		return NUMBER;
	}
	return VALUE;
}

/**
 * Whether the user or the browser changed a control since the server
 * rendered it: typed before the script ran, restored it on back and
 * forward, or filled it in.
 * @param {*} el
 * @returns {boolean}
 */
function dirty(el) {
	let type = el.type;
	if (type === "checkbox" || type === "radio") {
		return el.checked !== el.defaultChecked;
	}
	if (el.options !== void 0) {
		let options = el.options;
		for (let i = 0; i < options.length; i++) {
			/** defaultSelected reflects the attribute, which every DOM has. */
			if (options[i].selected !== options[i].hasAttribute("selected")) {
				return true;
			}
		}
		return false;
	}
	return el.value !== el.defaultValue;
}

/**
 * A control's string as the signal's type: a number stays a number.
 * @param {*} current
 * @param {string} str
 * @returns {*}
 */
function coerce(current, str) {
	return typeof current === "number" ? +str : str;
}

/**
 * Whether a list holds a value, compared as strings, as controls hold
 * them.
 * @param {*} list
 * @param {string} str
 * @returns {boolean}
 */
function holds(list, str) {
	if (list !== null && list !== void 0) {
		for (let i = 0; i < list.length; i++) {
			if ("" + list[i] === str) {
				return true;
			}
		}
	}
	return false;
}

/**
 * The value the controls hold, read after an event on `el`, or from
 * all of them for a group.
 * @param {Model} m
 * @param {*} el
 * @returns {*}
 */
function readControls(m, el) {
	let current = peek(m._sig);
	let els = m._els;
	switch (m._kind) {
		case CHECK:
			return el.checked;
		case CHECKS: {
			let list = [];
			let item = Array.isArray(current) && current.length > 0 ? current[0] : "";
			for (let i = 0; i < els.length; i++) {
				if (els[i].checked) {
					list.push(coerce(item, els[i].value));
				}
			}
			return list;
		}
		case RADIO:
			for (let i = 0; i < els.length; i++) {
				if (els[i].checked) {
					return coerce(current, els[i].value);
				}
			}
			return current;
		case MULTI: {
			let list = [];
			let options = el.options;
			let item = Array.isArray(current) && current.length > 0 ? current[0] : "";
			for (let i = 0; i < options.length; i++) {
				if (options[i].selected) {
					list.push(coerce(item, options[i].value));
				}
			}
			return list;
		}
		case NUMBER:
			return typeof current === "number" ? el.valueAsNumber : el.value;
	}
	return coerce(current, el.value);
}

/**
 * The listener's work: what the controls hold goes to the signal.
 * @param {Model} m
 * @param {*} el
 * @returns {void}
 */
function readModel(m, el) {
	clockSet(m._sig, readControls(m, el));
}

/**
 * The subscribe's fn: the signal's value goes to every control. Each
 * is compared first, so a write never moves the caret of the control
 * being typed in, and a number input is compared as a number: "1." or
 * "1.0" mid-typing reads as 1, and stays.
 * @param {*} value
 * @param {Model} m
 * @returns {void}
 */
function writeModel(value, m) {
	if (m._seeded) {
		m._seeded = false;
		return;
	}
	let els = m._els;
	let kind = m._kind;
	for (let i = 0; i < els.length; i++) {
		let el = els[i];
		switch (kind) {
			case CHECK:
			case CHECKS:
			case RADIO: {
				let on = kind === CHECK ? !!value : kind === CHECKS ? holds(value, el.value) : value !== null && value !== void 0 && "" + value === el.value;
				if (el.checked !== on) {
					el.checked = on;
				}
				break;
			}
			case MULTI: {
				let options = el.options;
				for (let j = 0; j < options.length; j++) {
					let on = holds(value, options[j].value);
					if (options[j].selected !== on) {
						options[j].selected = on;
					}
				}
				break;
			}
			case NUMBER:
				if (typeof value === "number") {
					if (value !== value || el.valueAsNumber === value) {
						break;
					}
				}
			/* falls through */
			default: {
				let str = value === null || value === void 0 ? "" : "" + value;
				if (el.value !== str) {
					el.value = str;
				}
			}
		}
	}
}

/* Lists. */

/**
 * The state of one c.each(): its container, its template, its rows. A
 * row is a scope whose _args is its element, and an item signal, kept in
 * parallel arrays by position: no object per row.
 * @constructor
 * @param {Element} parent
 * @param {Element | null} anchor - the template, if it is in the container
 * @param {Element} tpl - the template's root element
 * @param {Function} fn
 * @param {string | Function | null} key
 * @param {*} dep
 */
function List(parent, anchor, tpl, fn, key, dep) {
	/** @type {Element} */
	this._parent = parent;
	/** @type {Element | null} */
	this._anchor = anchor;
	/** @type {Element} */
	this._tpl = tpl;
	/** @type {Function} */
	this._fn = fn;
	/** @type {string | Function | null} */
	this._key = key;
	/** @type {*} */
	this._dep = dep;
	/** @type {Array | null} Each row's key; null until the first run,
	 *  which adopts the server's rows. */
	this._keys = null;
	/** @type {Array<Object>} */
	this._roots = [];
	/** @type {Array<Signal>} */
	this._items = [];
	/** @type {function(): void | null} Its cleanup (drive). */
	this._drop = null;
	/** @type {Map<string, Array> | null} Where each selector leads in its template (find). */
	this._paths = null;
}

/**
 * A list's driver, bound: fn(value, c, args).
 * @param {*} items
 * @param {*} c
 * @param {List} list
 * @returns {void}
 */
function onList(items, c, list) {
	c.cleanup(list._drop);
	reconcile(c, list, items);
}

/**
 * A list's driver, tracking: fn(c, args).
 * @param {*} c
 * @param {List} list
 * @returns {void}
 */
function onListRun(c, list) {
	c.cleanup(list._drop);
	reconcile(c, list, list._dep(c));
}

/**
 * A disposed list's rows go with it, last first, as children do. Their
 * elements stay: disposal unbinds, it never removes markup.
 * @param {List} list
 * @returns {void}
 */
function dropList(list) {
	let roots = list._roots;
	list._roots = [];
	list._items = [];
	list._keys = null;
	for (let i = roots.length - 1; i >= 0; i--) {
		disposeScope(roots[i]);
	}
}

/**
 * The identity of an item: the item itself, its property named by the
 * key, or what the key fn returns.
 * @param {List} list
 * @param {*} item
 * @returns {*}
 */
function keyOf(list, item) {
	let key = list._key;
	if (key === null) {
		return item;
	}
	if (typeof key === "function") {
		return key(item);
	}
	return item === null || item === void 0 ? item : item[key];
}

/**
 * Makes the scope of a row: the row fn runs in it at once, with the
 * row's element and item signal.
 * @param {*} c - the driver, which makes its rows
 * @param {Function} fn
 * @param {Element} el
 * @param {Signal} item
 * @returns {Object}
 */
function row(c, fn, el, item) {
	ROW_FN = fn;
	ROW_ITEM = item;
	return makeScope(c, startRow, el);
}

/**
 * A row scope's fn: fn(c, args), its args the row's element.
 * @param {*} r
 * @param {Element} el
 * @returns {void}
 */
function startRow(r, el) {
	let fn = ROW_FN;
	let item = ROW_ITEM;
	ROW_FN = ROW_ITEM = null;
	fn(r, el, item);
}

/**
 * Makes the row at position j for a new item: a clone of the template,
 * bound while it is detached, then inserted before `next`.
 * @param {*} c
 * @param {List} list
 * @param {*} value
 * @param {Element | null} next
 * @param {Array<Object>} roots
 * @param {Array<Signal>} sigs
 * @param {number} j
 * @returns {void}
 */
function createRow(c, list, value, next, roots, sigs, j) {
	let el = clone(/** @type {Element} */(list._tpl));
	let item = sigs[j] = new Signal(value);
	let prevEl = CLONE_EL;
	let prevList = CLONE_LIST;
	CLONE_EL = el;
	CLONE_LIST = list;
	try {
		roots[j] = row(c, list._fn, el, item);
	} finally {
		CLONE_EL = prevEl;
		CLONE_LIST = prevList;
	}
	list._parent.insertBefore(el, next);
}

/**
 * Takes a row down: its scope first, with every binding in it, then its
 * element.
 * @param {*} root
 * @returns {void}
 */
function removeRow(root) {
	let el = root._args;
	disposeScope(root);
	detach(el);
}

/**
 * Takes every row down. When the rows, and the template if it is there,
 * are all the container holds, it is emptied at once, as ivi and
 * Inferno do, and the template put back, instead of one removal per
 * row.
 * @param {List} list
 * @param {Array<Object>} roots
 * @returns {void}
 */
function clearRows(list, roots) {
	let parent = list._parent;
	let anchor = list._anchor;
	let count = roots.length;
	if (parent.childNodes.length === (anchor !== null ? count + 1 : count) && (anchor === null || parent.lastChild === anchor)) {
		for (let i = 0; i < count; i++) {
			disposeScope(roots[i]);
		}
		parent.textContent = "";
		if (anchor !== null) {
			parent.appendChild(anchor);
		}
	} else {
		for (let i = 0; i < count; i++) {
			removeRow(roots[i]);
		}
	}
}

/**
 * The first run: the server's rows are adopted in order, one per item,
 * as the state they were rendered from is the list's. Rows the server
 * rendered beyond the list are removed, and items beyond its rows are
 * cloned.
 * @param {*} c
 * @param {List} list
 * @param {Array} items
 * @returns {void}
 */
function hydrate(c, list, items) {
	let parent = list._parent;
	let rendered = [];
	for (let el = parent.firstElementChild; el !== null; el = el.nextElementSibling) {
		if (el.localName !== "template") {
			rendered.push(el);
		}
	}
	let count = items.length;
	let keys = new Array(count);
	let roots = new Array(count);
	let sigs = new Array(count);
	for (let i = 0; i < count; i++) {
		keys[i] = keyOf(list, items[i]);
		if (i < rendered.length) {
			sigs[i] = new Signal(items[i]);
			roots[i] = row(c, list._fn, rendered[i], sigs[i]);
		} else {
			createRow(c, list, items[i], list._anchor, roots, sigs, i);
		}
	}
	for (let i = count; i < rendered.length; i++) {
		detach(rendered[i]);
	}
	list._keys = keys;
	list._roots = roots;
	list._items = sigs;
}

/**
 * Brings the rows in line with the items, by key: a row whose key
 * stays keeps its element, its scope and everything bound in it, and
 * its item signal takes the new item. The common prefix and suffix are
 * skipped; in what is left, rows that go are removed, and new ones are
 * cloned. Of the rows that stay, those in the longest increasing run
 * of their old positions stay where they are, and only the others
 * move. As in ivi and Inferno.
 * @param {*} c - the driver
 * @param {List} list
 * @param {*} items
 * @returns {void}
 */
function reconcile(c, list, items) {
	if (items === null || items === void 0) {
		items = EMPTY;
	}
	let keys = list._keys;
	if (keys === null) {
		hydrate(c, list, items);
		return;
	}
	let roots = list._roots;
	let sigs = list._items;
	let parent = list._parent;
	let anchor = list._anchor;
	let count = items.length;
	let nkeys = new Array(count);
	let nroots = new Array(count);
	let nsigs = new Array(count);
	for (let i = 0; i < count; i++) {
		nkeys[i] = keyOf(list, items[i]);
	}
	let start = 0;
	let oend = keys.length - 1;
	let nend = count - 1;
	while (start <= oend && start <= nend && keys[start] === nkeys[start]) {
		nroots[start] = roots[start];
		nsigs[start] = sigs[start];
		c.set(sigs[start], items[start]);
		start++;
	}
	while (start <= oend && start <= nend && keys[oend] === nkeys[nend]) {
		nroots[nend] = roots[oend];
		nsigs[nend] = sigs[oend];
		c.set(sigs[oend], items[nend]);
		oend--;
		nend--;
	}
	if (start > oend) {
		/** Only new rows, all before the first row of the suffix. */
		let next = nend + 1 < count ? nroots[nend + 1]._args : anchor;
		for (let j = start; j <= nend; j++) {
			createRow(c, list, items[j], next, nroots, nsigs, j);
		}
	} else if (start > nend) {
		/** Only rows that go. */
		if (count === 0) {
			clearRows(list, roots);
		} else {
			for (let i = start; i <= oend; i++) {
				removeRow(roots[i]);
			}
		}
	} else {
		let len = nend - start + 1;
		/** Each new position's old one, or -1 for a new item. A key is
		 *  matched once: a duplicate gets a new row. */
		let sources = new Array(len);
		let map = new Map();
		for (let i = start; i <= oend; i++) {
			map.set(keys[i], i);
		}
		let moved = false;
		let last = -1;
		let kept = 0;
		for (let j = start; j <= nend; j++) {
			let k = nkeys[j];
			let i = map.get(k);
			if (i === void 0) {
				sources[j - start] = -1;
			} else {
				map.delete(k);
				sources[j - start] = i;
				if (i < last) {
					moved = true;
				} else {
					last = i;
				}
				nroots[j] = roots[i];
				nsigs[j] = sigs[i];
				c.set(sigs[i], items[j]);
				roots[i] = null;
				kept++;
			}
		}
		if (kept === 0 && start === 0 && oend === keys.length - 1) {
			/** No row stays: all go at once, and the new ones are cloned. */
			clearRows(list, roots);
			for (let j = 0; j < count; j++) {
				createRow(c, list, items[j], anchor, nroots, nsigs, j);
			}
			list._keys = nkeys;
			list._roots = nroots;
			list._items = nsigs;
			return;
		}
		for (let i = start; i <= oend; i++) {
			if (roots[i] !== null) {
				removeRow(roots[i]);
			}
		}
		let stay = moved ? lis(sources) : null;
		let s = stay !== null ? stay.length - 1 : -1;
		for (let j = nend; j >= start; j--) {
			let next = j + 1 < count ? nroots[j + 1]._args : anchor;
			let source = sources[j - start];
			if (source === -1) {
				createRow(c, list, items[j], next, nroots, nsigs, j);
			} else if (moved) {
				if (s >= 0 && stay[s] === j - start) {
					s--;
				} else {
					parent.insertBefore(nroots[j]._args, next);
				}
			}
		}
	}
	list._keys = nkeys;
	list._roots = nroots;
	list._items = nsigs;
}

/* Branches. */

/**
 * The state of one c.match(): its container, its branches, and the
 * branch it shows. A branch is a test, a template root and a fn, kept
 * in parallel arrays.
 * @constructor
 * @param {Element} parent
 * @param {Element | null} anchor - the first template in the container
 * @param {Array<*>} tests
 * @param {Array<Element | null>} tpls
 * @param {Array<Function | null>} fns
 * @param {*} dep
 */
function Switch(parent, anchor, tests, tpls, fns, dep) {
	/** @type {Element} */
	this._parent = parent;
	/** @type {Element | null} */
	this._anchor = anchor;
	/** @type {Array<*>} */
	this._tests = tests;
	/** @type {Array<Element | null>} */
	this._tpls = tpls;
	/** @type {Array<Function | null>} */
	this._fns = fns;
	/** @type {*} */
	this._dep = dep;
	/** @type {number} The branch it shows: -1 for none, -2 before its
	 *  first run. */
	this._index = -2;
	/** @type {Element | null} */
	this._el = null;
	/** @type {Object | null} The branch's scope. */
	this._root = null;
	/** @type {function(): void | null} Its cleanup (drive). */
	this._drop = null;
}

/**
 * @param {*} value
 * @param {*} c
 * @param {Switch} sw
 * @returns {void}
 */
function onSwitch(value, c, sw) {
	c.cleanup(sw._drop);
	choose(c, sw, value);
}

/**
 * @param {*} c
 * @param {Switch} sw
 * @returns {void}
 */
function onSwitchRun(c, sw) {
	c.cleanup(sw._drop);
	choose(c, sw, sw._dep(c));
}

/**
 * A disposed switch's branch goes with it; its element stays.
 * @param {Switch} sw
 * @returns {void}
 */
function dropSwitch(sw) {
	let root = sw._root;
	if (root !== null) {
		sw._root = null;
		disposeScope(root);
	}
}

/**
 * Whether an element is a branch: the tag of the template's root, and
 * each of its classes.
 * @param {Element} el
 * @param {Element | null} tpl
 * @returns {boolean}
 */
function like(el, tpl) {
	if (tpl === null || el.localName !== tpl.localName) {
		return false;
	}
	let list = tpl.classList;
	for (let i = 0; i < list.length; i++) {
		if (!el.classList.contains(list[i])) {
			return false;
		}
	}
	return true;
}

/**
 * Shows the branch the value picks: the first whose test is the value,
 * or a fn that returns true for it, or that has no test. The same
 * branch again changes nothing. On the first run, a branch the server
 * rendered in the container is adopted when it is the one picked, and
 * removed when it is another; any other element is left alone.
 * @param {*} c - the driver, which makes the branch's scope
 * @param {Switch} sw
 * @param {*} value
 * @returns {void}
 */
function choose(c, sw, value) {
	let tests = sw._tests;
	let index = -1;
	for (let i = 0; i < tests.length; i++) {
		let test = tests[i];
		if (test === void 0 || (typeof test === "function" ? test(value) : test === value)) {
			index = i;
			break;
		}
	}
	if (index === sw._index) {
		return;
	}
	let first = sw._index === -2;
	let tpl = index >= 0 ? sw._tpls[index] : null;
	let el = null;
	sw._index = index;
	if (sw._root !== null) {
		let root = sw._root;
		sw._root = null;
		disposeScope(root);
	}
	if (first) {
		let parent = sw._parent;
		for (let next = parent.firstElementChild; next !== null; next = next.nextElementSibling) {
			if (next.localName !== "template") {
				if (like(next, tpl)) {
					el = next;
				} else {
					for (let i = 0; i < sw._tpls.length; i++) {
						if (like(next, sw._tpls[i])) {
							detach(next);
							break;
						}
					}
				}
				break;
			}
		}
	} else if (sw._el !== null) {
		detach(sw._el);
	}
	if (el === null && tpl !== null) {
		el = clone(tpl);
		sw._parent.insertBefore(el, sw._anchor);
	}
	sw._el = el;
	let fn = index >= 0 ? sw._fns[index] : null;
	if (el !== null && fn !== null) {
		sw._root = makeScope(c, fn, el);
	}
}

/* The context methods: on the global `c`, and on every root, scope and
 * effect, which inherit its prototype. */

/**
 * c.mount(target, fn): runs fn(c, el, data) once for each element the
 * target matches, each in a scope of its own, scoped to the element.
 * `data` is the JSON of a <script type="application/json"> child, if
 * the element has one. Returns one scope over them all: disposing it,
 * with c.dispose(), unbinds every one. A data-cloak attribute is removed
 * once its fn has run.
 *
 * The scopes are part of the context's tree: their errors go to its
 * recover handlers. Made in a run, they
 * go when the run does; made on a root or a scope, with it. Made on the
 * global `c`, they are a tree of their own, until disposed.
 * @param {*} target
 * @param {function(?, Element, *): void} fn
 * @returns {Object}
 */
function mount(target, fn) {
	if (DEV) {
		checkCurrent(this);
	}
	MOUNT_ELS = find(this, target);
	MOUNT_FN = fn;
	let scope = makeScope(this, mountAll, null);
	if (this._type & TYPE_OWNER) {
		this.cleanup(function () {
			disposeScope(scope);
		});
	}
	return scope;
}

/**
 * The outer scope's fn: one scope per element, which it disposes when
 * it is disposed, last first.
 * @param {*} r
 * @returns {void}
 */
function mountAll(r) {
	let els = /** @type {Array<Element>} */(MOUNT_ELS);
	let fn = MOUNT_FN;
	MOUNT_ELS = null;
	let scopes = new Array(els.length);
	r.cleanup(function () {
		for (let i = scopes.length - 1; i >= 0; i--) {
			if (scopes[i] !== void 0) {
				disposeScope(scopes[i]);
			}
		}
	});
	for (let i = 0; i < els.length; i++) {
		MOUNT_FN = fn;
		scopes[i] = makeScope(r, mountOne, els[i]);
	}
	MOUNT_FN = null;
}

/**
 * @param {*} r
 * @param {Element} el
 * @returns {void}
 */
function mountOne(r, el) {
	let fn = /** @type {Function} */(MOUNT_FN);
	MOUNT_FN = null;
	fn(r, el, dataOf(el));
	if (el.hasAttribute("data-cloak")) {
		el.removeAttribute("data-cloak");
	}
}

/**
 * The state the server left in an element: the JSON of its first
 * <script type="application/json"> child.
 * @param {Element} el
 * @returns {*}
 */
function dataOf(el) {
	for (let next = el.firstElementChild; next !== null; next = next.nextElementSibling) {
		if (next.localName === "script" && next.type === "application/json") {
			return JSON.parse(next.textContent);
		}
	}
	return void 0;
}

/**
 * c.el(target): the first element the target matches, or null.
 * @param {*} target
 * @returns {?}
 */
function el(target) {
	if (DEV) {
		checkCurrent(this);
	}
	let els = find(this, target);
	return els.length > 0 ? els[0] : null;
}

/** @this {*} */
function text(target, dep) {
	if (DEV) {
		checkCurrent(this);
	}
	bind(this, TEXT, target, null, dep);
}

/**
 * c.html(target, dep, fn?): sets innerHTML. With fn, each new markup is
 * bound in a root of its own, fn(c, el), and the old one's bindings go
 * with it.
 * @this {*}
 */
function html(target, dep, fn) {
	if (DEV) {
		checkCurrent(this);
	}
	if (fn === void 0) {
		bind(this, HTML, target, null, dep);
	} else {
		let els = find(this, target);
		if (els.length > 0) {
			drive(this, dep, new Bind(VIEW, els, null, dep, fn), onView, onViewRun, dropView);
		}
	}
}

/** @this {*} */
function show(target, dep) {
	if (DEV) {
		checkCurrent(this);
	}
	bind(this, SHOW, target, null, dep);
}

/** @this {*} */
function prop(target, name, dep) {
	if (DEV) {
		checkCurrent(this);
	}
	bind(this, PROP, target, name, dep);
}

/** @this {*} */
function attr(target, name, dep) {
	if (DEV) {
		checkCurrent(this);
	}
	bind(this, ATTR, target, name, dep);
}

/** @this {*} */
function style(target, name, dep) {
	if (DEV) {
		checkCurrent(this);
	}
	bind(this, STYLE, target, name, dep);
}

/**
 * c.class(target, name, dep) toggles one class; c.class(target, dep)
 * sets the classes of a string, replacing those it set before.
 * @this {*}
 */
function cls(target, name, dep) {
	if (DEV) {
		checkCurrent(this);
	}
	/** By count: a plain value of a toggle may be undefined. */
	if (arguments.length < 3) {
		bind(this, SWAP, target, null, name);
	} else {
		bind(this, CLASS, target, name, dep);
	}
}

/**
 * c.on(target, type, fn, opts?): fn(event, el) on each element the
 * target matches, attached to each: no delegation. Its writes land
 * together.
 * @this {*}
 */
function on(target, type, fn, opts) {
	if (DEV) {
		checkCurrent(this);
	}
	listen(this, find(this, target), type, new Listener(ON, fn), opts);
}

/**
 * c.submit(target, fn): fn(formData, form, event) on submit, which no
 * longer navigates. Without the script, the form still posts.
 * @this {*}
 */
function submit(target, fn) {
	if (DEV) {
		checkCurrent(this);
	}
	listen(this, find(this, target), "submit", new Listener(SUBMIT, fn), void 0);
}

/**
 * c.model(target, sig): binds form controls and a signal both ways. A
 * checkbox binds a boolean, or with an array, is one of a group; a
 * radio group binds the checked one's value; a <select multiple> an
 * array. A number keeps its type. Controls the user or the browser
 * changed before this ran keep what they hold, and the signal takes it.
 * @this {*}
 */
function model(target, sig) {
	if (DEV) {
		checkCurrent(this);
	}
	let els = find(this, target);
	if (els.length === 0) {
		return;
	}
	let first = els[0];
	let current = peek(sig);
	let m = new Model(els, sig, kindOf(first, current), false);
	let changed = false;
	for (let i = 0; i < els.length; i++) {
		if (dirty(els[i])) {
			changed = true;
			break;
		}
	}
	if (changed) {
		let value = readControls(m, first);
		if (value !== current) {
			m._seeded = true;
			clockSet(sig, value);
		}
	}
	this.subscribe(sig, writeModel, m);
	let change = m._kind <= MULTI || first.localName === "select";
	listen(this, els, change ? "change" : "input", m, void 0);
}

/**
 * c.each(target, dep, fn, key?, tpl?): a row for each item, fn(c, el,
 * item) run once per row in a root of its own, `item` a signal of the
 * row's current item. The container's last child <template> is the
 * row, unless `tpl` names one. Rows are matched by `key`: a property
 * name, a fn of the item, or the item itself.
 * @this {*}
 */
function each(target, dep, fn, key, tpl) {
	if (DEV) {
		checkCurrent(this);
	}
	let els = find(this, target);
	for (let i = 0; i < els.length; i++) {
		let parent = els[i];
		let t = tpl === void 0 ? parent.lastElementChild : findTemplate(this, tpl);
		let root = rootOf(t !== null && t.localName === "template" ? t : null);
		/** Without a template there is nothing to make rows of. */
		if (root !== null) {
			let anchor = t.parentNode === parent ? t : null;
			let list = new List(parent, anchor, root, fn, key === void 0 ? null : key, dep);
			drive(this, dep, list, onList, onListRun, dropList);
		}
	}
}

/**
 * c.match(target, dep, branches): shows one branch in the container,
 * the first whose `match` is the value, or a fn that returns true for
 * it, or that has none. Each branch clones its `tpl`, by default the
 * container's template in the branch's position, and runs its `fn(c,
 * el)` in a root of its own.
 * @this {*}
 */
function match(target, dep, branches) {
	if (DEV) {
		checkCurrent(this);
	}
	let els = find(this, target);
	for (let i = 0; i < els.length; i++) {
		let parent = els[i];
		let own = [];
		for (let next = parent.firstElementChild; next !== null; next = next.nextElementSibling) {
			if (next.localName === "template") {
				own.push(next);
			}
		}
		let count = branches.length;
		let tests = new Array(count);
		let tpls = new Array(count);
		let fns = new Array(count);
		for (let j = 0; j < count; j++) {
			let b = branches[j];
			tests[j] = b.match;
			tpls[j] = rootOf(b.tpl === void 0 ? (j < own.length ? own[j] : null) : findTemplate(this, b.tpl));
			fns[j] = b.fn === void 0 ? null : b.fn;
		}
		let sw = new Switch(parent, own.length > 0 ? own[0] : null, tests, tpls, fns, dep);
		drive(this, dep, sw, onSwitch, onSwitchRun, dropSwitch);
	}
}

/**
 * c.when(target, cond, fn?, elseFn?): c.match with two branches, the
 * container's first template when cond is truthy, its second if any
 * when not.
 * @this {*}
 */
function when(target, cond, fn, elseFn) {
	if (DEV) {
		checkCurrent(this);
	}
	this.match(target, cond, [{ match: Boolean, fn: fn }, { fn: elseFn }]);
}

ClockProto.mount = mount;
ClockProto.el = el;
ClockProto.text = text;
ClockProto.html = html;
ClockProto.show = show;
ClockProto.prop = prop;
ClockProto.attr = attr;
ClockProto.style = style;
ClockProto["class"] = cls;
ClockProto.on = on;
ClockProto.submit = submit;
ClockProto.model = model;
ClockProto.each = each;
ClockProto.match = match;
ClockProto.when = when;
