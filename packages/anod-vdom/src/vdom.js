/**
 * anod/vdom: reactive islands, written as tagged templates.
 *
 *   html`<tr class=${cls}><td>${label}</td></tr>`
 *
 * A template's static parts are parsed once, for its call site: the
 * strings array a tag gets is the same object each time the site runs,
 * and keys its template. Each mount clones the template's element and
 * finds its holes by a walk recorded with it; each render after only
 * compares the new values with the last, hole by hole, and writes those
 * that changed. No tree of vnodes is made, kept, or diffed.
 *
 * A hole is an attribute's whole value, an `on…` listener, a `ref`, or
 * a child. A child is text; nothing (null, undefined, a boolean);
 * another template; h(Component, props); list(items, key, fn); an array
 * of children; a signal, which writes a text node; or a fn of a
 * context, a region, an effect that renders again alone. An attribute
 * bound to a signal or a fn of a context is written by an effect of its
 * own, with no render.
 *
 * Components, told apart by arity:
 *   - fn(props), one parameter or none: a template component. It reads
 *     no signal, and runs again when its props change, shallowly: the
 *     same values leave it be.
 *   - fn(c, props): runs in an effect of its own. One that returns a
 *     child is its own render, run again when a signal it read changes,
 *     or its props do. One that returns a function was a setup: the
 *     function, fn(c), renders from then on, and new props run the
 *     setup anew, with fresh state.
 *
 * Whitespace between tags that holds a line break is dropped from a
 * template, as JSX drops it, but in <pre> and <textarea>.
 *
 * A render that runs was told something changed. An array changed in
 * place (c.touch()) is the same object it was, so an array is never
 * taken as unchanged for being the same: a list() keeps a copy of its
 * items to compare with, an array child is patched again, and a
 * template component given an array runs again.
 *
 * On the engine: a component's or a region's effect is made in the
 * scope of what it renders in, and queued by level (FLAG_SCOPE), so a
 * parent renders before its children; it gets a scope of its own when
 * it first needs one, for what it renders. Bindings are owned by that
 * scope, and one that went checks that it went before it writes.
 */
import { FLAG_SCOPE, FLAG_STALE, TYPE_OWNER } from "../../../src/_flags.js";
import { Signal, Compute } from "../../../src/_nodes.js";
import { DEV, checkCurrent, devRun } from "../../../src/_dev.js";
import { CORE } from "../../../src/_core.js";
import { resolve, attrOf, setStyle, lis } from "../../anod-dom/src/_html.js";

/** What anod/vdom takes from the engine (see CORE in _core.js). */
const { ClockProto, disposeScope, makeScope, transact } = CORE;

const SVG_NS = "http://www.w3.org/2000/svg";

/* What a Mount shows. */
/** Taken down: a run already queued does nothing. */
const DEAD = -1;
/** null, undefined or a boolean: an empty text node. */
const EMPTY = 0;
/** A string or a number. */
const TEXT = 1;
/** A template's clone. */
const HTML = 2;
const COMP = 3;
/** A function child. */
const REGION = 4;
/** A signal child: a text node it writes. */
const BIND = 5;
/** An array of children. */
const ARRAY = 6;
/** A list(). */
const ROWS = 7;
/** What c.render() renders into an element. */
const ROOT = 8;

/* What a template's hole is. */
/** An attribute's value. */
const H_ATTR = 0;
/** An on… listener. */
const H_ON = 1;
const H_REF = 2;
const H_CHILD = 3;
/** Where a hole can't be: inside an attribute's value with other text,
 *  in a comment, in a <textarea>'s text. Its value is passed over. */
const H_NONE = 4;

/* Where the scan of a template's strings is. */
const S_TEXT = 0;
const S_TAG = 1;
const S_DQ = 2;
const S_SQ = 3;
const S_COMMENT = 4;

/* The steps of a template's walk to its holes; a step of 0 or more is
 * the index of a hole the node reached holds. */
const W_FIRST = -1;
const W_NEXT = -2;
const W_UP = -3;

/** What a template's attribute holes are named, while it is parsed. */
const MARK = "$anod";
/** The name and opening quote of an attribute at the end of a string. */
const ATTR_END = /([^\s"'<>\/=]+)\s*=\s*(["']?)$/;

/** The props of a component given none. */
const NOPROPS = {};
const NONE = [];

/**
 * The refs of the elements a render made, ref fn and element in turn,
 * called once the outermost render running has put them in the page.
 * @type {Array}
 */
var REFS = [];
/** How many renders run inside each other. */
var DEPTH = 0;

/** The roots of a c.render(), for its scope's fn (startRender). */
var ROOTS = null;

/** Each template, by its strings. */
var TPLS = new WeakMap();
/** The strings looked up last, and their template: a list's rows look
 *  up the same one, over and over. */
var LAST_S = null;
/** @type {Tpl | null} */
var LAST_T = null;

/* Values. */

/**
 * What html`` and svg`` return: a template's strings, and the values of
 * its holes.
 * @constructor
 * @param {!Array<string>} strings
 * @param {!Array} values
 * @param {boolean} isSvg
 */
function Html(strings, values, isSvg) {
	/** @type {!Array<string>} */
	this._s = strings;
	/** @type {!Array} */
	this._v = values;
	/** @type {boolean} */
	this._svg = isSvg;
}

/**
 * A component, with its props: what h() returns.
 * @constructor
 * @param {Function} type
 * @param {Object | null} props
 * @param {*} key
 */
function VNode(type, props, key) {
	/** @type {Function} */
	this._tag = type;
	/** @type {Object | null} */
	this._attrs = props;
	/** @type {*} */
	this._key = key;
}

/**
 * What list() returns.
 * @constructor
 * @param {*} items
 * @param {*} key
 * @param {Function} fn
 */
function List(items, key, fn) {
	/** @type {*} */
	this._src = items;
	/** @type {*} */
	this._key = key;
	/** @type {Function} */
	this._fn = fn;
}

/**
 * The values of a tag's holes: its arguments after the strings.
 * @param {!IArrayLike} args
 * @returns {!Array}
 */
function valuesOf(args) {
	let count = args.length - 1;
	let values = new Array(count);
	for (let i = 0; i < count; i++) {
		values[i] = args[i + 1];
	}
	return values;
}

/**
 * html`…`: a template of HTML.
 * @param {!Array<string>} strings
 * @param {...*} values
 * @returns {Html}
 */
function html(strings, values) {
	return new Html(strings, valuesOf(arguments), false);
}

/**
 * svg`…`: a template of SVG elements, to render in an <svg>.
 * @param {!Array<string>} strings
 * @param {...*} values
 * @returns {Html}
 */
function svg(strings, values) {
	return new Html(strings, valuesOf(arguments), true);
}

/**
 * h(Component, props, children): a component. Its children, if any, are
 * its `children` prop; its key, if any, `props.key`.
 * @param {Function} type
 * @param {Object=} props
 * @param {*=} children
 * @returns {VNode}
 */
function h(type, props, children) {
	if (props === void 0) {
		props = null;
	}
	let key = props !== null ? props.key : void 0;
	if (children !== void 0) {
		let next = {};
		for (let name in props) {
			next[name] = props[name];
		}
		next.children = children;
		props = next;
	}
	return new VNode(type, props, key);
}

/**
 * list(items, key, fn): keyed rows. A row is fn(item, index), made once
 * for each key; an item that is not the same object runs fn again, and
 * patches the row. Items are an array, or a signal or a fn of a context
 * that gives one, which the list follows on its own. The key is an
 * item's property, or fn(item, index).
 * @param {*} items
 * @param {*} key
 * @param {Function} fn
 * @returns {List}
 */
function list(items, key, fn) {
	return new List(items, key, fn);
}

/* State. */

/**
 * What is mounted for one child value. One small shape for every kind.
 * @constructor
 * @param {number} kind
 * @param {*} v
 */
function Mount(kind, v) {
	/** @type {number} */
	this._kind = kind;
	/**
	 * @type {*} What it shows: a string, a signal, a fn, an array; a
	 *  clone's template; a component's vnode.
	 */
	this._v = v;
	/**
	 * @type {*} Its node: a text, a clone's element, an empty array's or
	 *  list's placeholder; the nodes of a clone of many.
	 */
	this._dom = null;
	/** @type {*} A clone's holes; a component's or region's output; an array's or list's rows. */
	this._kids = null;
	/**
	 * @type {*} A clone's values; a component's, region's or root's
	 *  Block; a signal child's subscribe; a list's state; a keyed
	 *  array's keys.
	 */
	this._x = null;
}

/**
 * What a stateful component, a region or a root holds.
 * @constructor
 */
function Block() {
	/** @type {*} Its scope, once it needs one (scopeFor); a root's, at once. */
	this._scope = null;
	/** @type {*} Its render effect. */
	this._node = null;
	/** @type {*} The effect made for it in its parent's scope. */
	this._top = null;
	/** @type {Function | null} A component's render. */
	this._render = null;
}

/**
 * An attribute bound to a signal or a fn, which a node writes. `_el` is
 * null once it went.
 * @constructor
 * @param {Element} el
 * @param {string} name
 * @param {*} dep - the signal, or null
 * @param {Function | null} fn - the fn, or null
 */
function Bind(el, name, dep, fn) {
	/** @type {Element | null} */
	this._el = el;
	/** @type {string} */
	this._name = name;
	/** @type {*} */
	this._dep = dep;
	/** @type {Function | null} */
	this._fn = fn;
	/** @type {*} Its node. */
	this._node = null;
	/** @type {*} What it wrote last. */
	this._prev = void 0;
}

/**
 * A listener: fn(event, element), its writes landing together. A new
 * fn in its place is swapped in.
 * @constructor
 * @param {Element} el
 * @param {Function} fn
 */
function On(el, fn) {
	/** @type {Element} */
	this._el = el;
	/** @type {Function} */
	this._fn = fn;
}

/**
 * @param {Event} ev
 * @returns {void}
 */
On.prototype.handleEvent = function (ev) {
	transact(fire, this, ev);
};

/**
 * @param {On} l
 * @param {Event} ev
 * @returns {void}
 */
function fire(l, ev) {
	l._fn(ev, l._el);
}

/**
 * A template: its element, cloned for each mount, and its holes.
 * @constructor
 * @param {!Array<string>} strings
 */
function Tpl(strings) {
	/** @type {!Array<string>} */
	this._s = strings;
	/** @type {Node} Its root element, or a fragment of its nodes. */
	this._dom = null;
	/** @type {!Array<number>} Each hole's kind. */
	this._kinds = NONE;
	/** @type {!Array<string>} Each attribute hole's name, as written; an on… hole's event. */
	this._names = NONE;
	/** @type {!Array<number>} The walk from a clone to its holes. */
	this._walk = NONE;
	/**
	 * @type {Array<number> | null} For a template of many nodes, or one
	 *  that is a hole: each node's hole, or -1 for one that is static.
	 */
	this._tops = null;
}

/**
 * A list's state.
 * @constructor
 * @param {List} v
 * @param {Mount} blk
 */
function Rows(v, blk) {
	/** @type {*} The items: an array, a signal, or a fn. */
	this._src = v._src;
	/** @type {*} */
	this._key = v._key;
	/** @type {Function} */
	this._fn = v._fn;
	/** @type {Array} Each row's key. */
	this._keys = NONE;
	/** @type {Array} Each row's item. */
	this._items = NONE;
	/** @type {*} The effect that follows a signal or a fn. */
	this._node = null;
	/** @type {Mount} What it renders in. */
	this._blk = blk;
}

/**
 * The kind of Mount a child value needs.
 * @param {*} v
 * @returns {number}
 */
function kindOf(v) {
	if (v instanceof Html) {
		return HTML;
	}
	if (v === null || v === void 0) {
		return EMPTY;
	}
	let type = typeof v;
	if (type === "string" || type === "number") {
		return TEXT;
	}
	if (type === "boolean") {
		return EMPTY;
	}
	if (type === "function") {
		return REGION;
	}
	if (v instanceof VNode) {
		return COMP;
	}
	if (v instanceof List) {
		return ROWS;
	}
	if (Array.isArray(v)) {
		return ARRAY;
	}
	if (isSender(v)) {
		return BIND;
	}
	return TEXT;
}

/**
 * @param {*} v
 * @returns {boolean}
 */
function isSender(v) {
	return v instanceof Signal || v instanceof Compute;
}

/**
 * Whether an attribute's value is bound: a signal, or a fn of a context.
 * @param {*} v
 * @returns {boolean}
 */
function isBound(v) {
	return typeof v === "function" || isSender(v);
}

/**
 * Whether a value writes no attribute: it removes it. False is "false"
 * for an aria attribute.
 * @param {string} name
 * @param {*} value
 * @returns {boolean}
 */
function isNone(name, value) {
	return value === null || value === void 0 || (value === false && name.lastIndexOf("aria-", 0) !== 0);
}

/**
 * Whether every item of an array is a component with a key.
 * @param {Array} arr
 * @returns {boolean}
 */
function allKeyed(arr) {
	if (arr.length === 0) {
		return false;
	}
	for (let i = 0; i < arr.length; i++) {
		let v = arr[i];
		if (!(v instanceof VNode) || v._key === void 0 || v._key === null) {
			return false;
		}
	}
	return true;
}

/**
 * @param {VNode} v
 * @returns {Object}
 */
function propsOf(v) {
	return v._attrs !== null ? v._attrs : NOPROPS;
}

/**
 * Whether two props objects hold the same values, by key. An array is
 * never the same: it may have changed in place.
 * @param {Object} a
 * @param {Object} b
 * @returns {boolean}
 */
function same(a, b) {
	if (a === b) {
		return true;
	}
	let count = 0;
	for (let name in a) {
		let value = a[name];
		if (value !== b[name] || Array.isArray(value)) {
			return false;
		}
		count++;
	}
	for (let name in b) {
		count--;
	}
	return count === 0;
}

/**
 * @param {string} str
 * @returns {Text}
 */
function text(str) {
	return document.createTextNode(str);
}

/* Templates. */

/**
 * The template of a tag's strings: parsed the first time they are seen.
 * @param {Html} v
 * @returns {Tpl}
 */
function tplOf(v) {
	let s = v._s;
	if (s === LAST_S) {
		return /** @type {Tpl} */(LAST_T);
	}
	let tpl = TPLS.get(s);
	if (tpl === void 0) {
		tpl = parse(s, v._svg);
		TPLS.set(s, tpl);
	}
	LAST_S = s;
	LAST_T = tpl;
	return tpl;
}

/**
 * Where the scan of a template's markup is at the end of a string.
 * @param {string} s
 * @param {number} state
 * @returns {number}
 */
function scan(s, state) {
	for (let j = 0; j < s.length; j++) {
		let ch = s.charCodeAt(j);
		switch (state) {
			case S_TEXT:
				if (ch === 60) {
					if (s.startsWith("!--", j + 1)) {
						state = S_COMMENT;
						j += 3;
					} else {
						let next = s.charCodeAt(j + 1) | 32;
						/** A letter, or "/": a tag. */
						if (next === 47 || (next >= 97 && next <= 122)) {
							state = S_TAG;
						}
					}
				}
				break;
			case S_TAG:
				if (ch === 34) {
					state = S_DQ;
				} else if (ch === 39) {
					state = S_SQ;
				} else if (ch === 62) {
					state = S_TEXT;
				}
				break;
			case S_DQ:
				if (ch === 34) {
					state = S_TAG;
				}
				break;
			case S_SQ:
				if (ch === 39) {
					state = S_TAG;
				}
				break;
			case S_COMMENT:
				if (ch === 45 && s.startsWith("->", j + 1)) {
					state = S_TEXT;
					j += 2;
				}
				break;
		}
	}
	return state;
}

/**
 * Parses a template: its markup, each hole marked, an attribute's by an
 * attribute named MARK and its index, a child's by a comment of `$` and
 * its index, is made into elements; then each mark is taken out, a
 * child's for an empty text node, and the walk to each recorded.
 * @param {!Array<string>} strings
 * @param {boolean} isSvg
 * @returns {Tpl}
 */
function parse(strings, isSvg) {
	let count = strings.length - 1;
	let kinds = new Array(count);
	let names = new Array(count);
	let markup = "";
	let state = S_TEXT;
	let quote = "";
	for (let i = 0; i <= count; i++) {
		let s = strings[i];
		if (quote !== "") {
			/** The quote that closes the attribute value a hole was. */
			if (s.charAt(0) === quote) {
				s = s.slice(1);
			}
			quote = "";
		}
		state = scan(s, state);
		if (i === count) {
			markup += s;
			break;
		}
		let kind = H_NONE;
		let name = "";
		if (state === S_TEXT) {
			kind = H_CHILD;
			s += "<!--$" + i + "-->";
		} else if (state !== S_COMMENT) {
			let m = ATTR_END.exec(s);
			if (m !== null && (state === S_TAG) === (m[2] === "")) {
				name = m[1];
				s = s.slice(0, m.index) + MARK + i;
				if (m[2] !== "") {
					quote = m[2];
					state = S_TAG;
				}
				let lower = name.toLowerCase();
				if (lower === "ref") {
					kind = H_REF;
				} else if (lower.length > 2 && lower.charCodeAt(0) === 111 && lower.charCodeAt(1) === 110) {
					kind = H_ON;
					name = lower.slice(2);
				} else {
					kind = H_ATTR;
				}
			}
		}
		kinds[i] = kind;
		names[i] = name;
		markup += s;
	}
	let t = document.createElement("template");
	let content;
	if (isSvg) {
		t.innerHTML = "<svg>" + markup + "</svg>";
		let el = /** @type {Node} */(t.content.firstChild);
		content = document.createDocumentFragment();
		while (el.firstChild !== null) {
			content.appendChild(el.firstChild);
		}
	} else {
		t.innerHTML = markup;
		content = t.content;
	}
	/** Each node with holes: its path, then its holes, in document order. */
	let found = [];
	let seen = new Array(count);
	prepare(content, [], found, seen, false);
	for (let i = 0; i < count; i++) {
		if (seen[i] !== true) {
			kinds[i] = H_NONE;
		}
	}
	if (content.firstChild === null) {
		content.appendChild(text(""));
	}
	let tpl = new Tpl(strings);
	tpl._kinds = kinds;
	tpl._names = names;
	let root = /** @type {Node} */(content.firstChild);
	if (root.nextSibling === null && root.nodeType === 1) {
		/** One element: the walk starts at it. */
		for (let k = 0; k < found.length; k += 2) {
			found[k].shift();
		}
		tpl._dom = document.importNode(root, true);
	} else {
		let tops = [];
		for (let node = root; node !== null; node = node.nextSibling) {
			tops.push(-1);
		}
		/** A child hole at the top is a node of its own there. */
		for (let k = 0; k < found.length; k += 2) {
			let path = found[k];
			if (path.length === 1 && content.childNodes[path[0]].nodeType === 3) {
				tops[path[0]] = found[k + 1][0];
			}
		}
		tpl._tops = tops;
		tpl._dom = document.importNode(content, true);
	}
	tpl._walk = walkOf(found);
	return tpl;
}

/**
 * Takes a template's marks out of a node's children, and records each
 * node with holes, with its path: in document order, an element before
 * what it holds.
 * @param {Node} parent
 * @param {!Array<number>} path - the parent's
 * @param {!Array} found - path, then holes, for each node with holes
 * @param {!Array} seen - each hole found
 * @param {boolean} pre - whether the parent keeps its whitespace
 * @returns {void}
 */
function prepare(parent, path, found, seen, pre) {
	let index = 0;
	let node = parent.firstChild;
	while (node !== null) {
		let next = node.nextSibling;
		let type = node.nodeType;
		if (type === 8) {
			let data = node.data;
			if (data.charCodeAt(0) === 36) {
				let i = +data.slice(1);
				parent.replaceChild(text(""), node);
				seen[i] = true;
				found.push(path.concat(index), [i]);
			}
		} else if (type === 3) {
			let data = node.data;
			if (!pre && data.indexOf("\n") !== -1 && data.trim() === "") {
				parent.removeChild(node);
				node = next;
				continue;
			}
		} else if (type === 1) {
			let attrs = node.attributes;
			let holes = null;
			for (let a = attrs.length - 1; a >= 0; a--) {
				let name = attrs[a].name;
				if (name.startsWith(MARK)) {
					let i = +name.slice(MARK.length);
					node.removeAttribute(name);
					seen[i] = true;
					if (holes === null) {
						holes = [];
					}
					holes.push(i);
				}
			}
			let own = path.concat(index);
			if (holes !== null) {
				found.push(own, holes.reverse());
			}
			let tag = node.localName;
			prepare(node, own, found, seen, pre || tag === "pre" || tag === "textarea");
		}
		index++;
		node = next;
	}
}

/**
 * The walk from a clone's root to each node with holes, in document
 * order: steps to the first child, the next sibling, the parent, and
 * each hole's index where the node reached holds it.
 * @param {!Array} found
 * @returns {!Array<number>}
 */
function walkOf(found) {
	let walk = [];
	let cur = [];
	for (let k = 0; k < found.length; k += 2) {
		let path = found[k];
		let common = 0;
		while (common < cur.length && common < path.length && cur[common] === path[common]) {
			common++;
		}
		let d = common;
		if (common < cur.length) {
			/** Up to the ancestor at this depth, then across to path's. */
			for (let up = cur.length - common - 1; up > 0; up--) {
				walk.push(W_UP);
			}
			for (let n = path[common] - cur[common]; n > 0; n--) {
				walk.push(W_NEXT);
			}
			d = common + 1;
		}
		for (; d < path.length; d++) {
			walk.push(W_FIRST);
			for (let n = path[d]; n > 0; n--) {
				walk.push(W_NEXT);
			}
		}
		let holes = found[k + 1];
		for (let j = 0; j < holes.length; j++) {
			walk.push(holes[j]);
		}
		cur = path;
	}
	return walk;
}

/* Scopes. */

/**
 * The scope that owns what a component, a region or a root renders:
 * made under its render effect when first asked for.
 * @param {Mount} blk
 * @returns {*}
 */
function scopeFor(blk) {
	let b = /** @type {Block} */(blk._x);
	let scope = b._scope;
	if (scope === null) {
		scope = b._scope = makeScope(b._node, noop, null);
	}
	return scope;
}

/** A scope made empty. */
function noop() {}

/**
 * Makes a node in a scope, from the render it serves: fn(scope, arg).
 * The scope is not above the render, as the development build asks of
 * a scope's context, but below it, or beside it: the development build
 * runs fn as the scope's run, as the engine runs its own calls.
 * @param {*} scope
 * @param {function(*, *): *} fn
 * @param {*} arg
 * @returns {*}
 */
function makeIn(scope, fn, arg) {
	return DEV ? devRun(scope, fn, scope, arg) : fn(scope, arg);
}

/** @param {*} s @param {Mount} m @returns {*} */
function compIn(s, m) {
	return s.effect(runComp, 0, m);
}

/** @param {*} s @param {Mount} m @returns {*} */
function regionIn(s, m) {
	return s.effect(runRegion, 0, m);
}

/** @param {*} s @param {Mount} m @returns {*} */
function listIn(s, m) {
	return s.effect(runList, 0, m);
}

/** @param {*} s @param {Mount} m @returns {*} */
function textIn(s, m) {
	return s.subscribe(m._v, onText, m);
}

/** @param {*} s @param {Bind} b @returns {*} */
function attrIn(s, b) {
	return b._fn !== null ? s.effect(runAttr, 0, b) : s.subscribe(b._dep, onAttr, b);
}

/**
 * Runs a component's, a region's or an attribute's effect again, after
 * what it runs with changed: unless it is stale already, and runs later
 * in this pass, below its parent, when it sees it.
 * @param {*} c
 * @param {*} node
 * @returns {void}
 */
function poke(c, node) {
	if (node !== null && !(node._flag & FLAG_STALE)) {
		c.refresh(node);
	}
}

/* Mounting. */

/**
 * Mounts a child value, detached: its nodes are inserted after.
 * @param {*} c - the render running
 * @param {Mount} blk - the component, region or root it renders in
 * @param {*} v
 * @returns {Mount}
 */
function mount(c, blk, v) {
	let kind = kindOf(v);
	let m = new Mount(kind, v);
	switch (kind) {
		case EMPTY:
			m._dom = text("");
			break;
		case TEXT:
			m._dom = text("" + v);
			break;
		case HTML:
			mountHtml(c, blk, m, v);
			break;
		case COMP:
			mountComp(c, blk, m, v);
			break;
		case REGION: {
			let b = m._x = new Block();
			let node = makeIn(scopeFor(blk), regionIn, m);
			node._flag |= FLAG_SCOPE;
			b._top = node;
			break;
		}
		case BIND:
			m._dom = text("");
			m._x = makeIn(scopeFor(blk), textIn, m);
			break;
		case ARRAY:
			mountArray(c, blk, m, v);
			break;
		case ROWS:
			mountRows(c, blk, m, v);
			break;
	}
	return m;
}

/**
 * Mounts a template: a clone of its element, walked to its holes, which
 * are filled. A clone's holes array holds, for each hole, what it is
 * now: the element of an attribute written as it is, or the Bind that
 * writes it; the element, or the On, of a listener; the text node of a
 * text child, or the Mount of any other.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {Html} v
 * @returns {void}
 */
function mountHtml(c, blk, m, v) {
	let tpl = tplOf(v);
	let root = tpl._dom.cloneNode(true);
	let kinds = tpl._kinds;
	let names = tpl._names;
	let count = kinds.length;
	let parts = new Array(count);
	let walk = tpl._walk;
	let node = root;
	for (let i = 0; i < walk.length; i++) {
		let step = walk[i];
		if (step >= 0) {
			parts[step] = node;
		} else if (step === W_FIRST) {
			node = node.firstChild;
		} else if (step === W_NEXT) {
			node = node.nextSibling;
		} else {
			node = node.parentNode;
		}
	}
	let tops = tpl._tops;
	if (tops === null) {
		m._dom = root;
	} else {
		let nodes = new Array(tops.length);
		let k = 0;
		for (let n = root.firstChild; n !== null; n = n.nextSibling) {
			nodes[k++] = n;
		}
		m._dom = nodes;
	}
	m._v = tpl;
	let vals = v._v;
	m._x = vals;
	m._kids = parts;
	for (let i = 0; i < count; i++) {
		let value = vals[i];
		switch (kinds[i]) {
			case H_ATTR:
				if (isBound(value)) {
					parts[i] = bind(blk, parts[i], names[i], value, void 0);
				} else if (!isNone(names[i], value)) {
					assign(parts[i], names[i], value, void 0);
				}
				break;
			case H_ON:
				if (typeof value === "function") {
					parts[i] = listen(parts[i], names[i], value);
				}
				break;
			case H_REF:
				if (typeof value === "function") {
					REFS.push(value, parts[i]);
				}
				break;
			case H_CHILD:
				fillChild(c, blk, parts, i, value);
				break;
		}
	}
}

/**
 * Fills a child hole of a fresh clone: text is written into its text
 * node; anything else mounts in its place.
 * @param {*} c
 * @param {Mount} blk
 * @param {!Array} parts
 * @param {number} i
 * @param {*} value
 * @returns {void}
 */
function fillChild(c, blk, parts, i, value) {
	let node = /** @type {Text} */(parts[i]);
	let type = typeof value;
	if (type === "string" || type === "number") {
		node.data = "" + value;
		return;
	}
	let kind = kindOf(value);
	if (kind === EMPTY) {
		return;
	}
	if (kind === TEXT) {
		node.data = "" + value;
		return;
	}
	let m = mount(c, blk, value);
	let parent = /** @type {Node} */(node.parentNode);
	insert(m, parent, node);
	parent.removeChild(node);
	parts[i] = m;
}

/**
 * Binds an attribute to a signal or a fn of a context.
 * @param {Mount} blk
 * @param {Element} el
 * @param {string} name
 * @param {*} value
 * @param {*} prev - what it shows
 * @returns {Bind}
 */
function bind(blk, el, name, value, prev) {
	let b = typeof value === "function" ? new Bind(el, name, null, value) : new Bind(el, name, value, null);
	b._prev = prev;
	b._node = makeIn(scopeFor(blk), attrIn, b);
	return b;
}

/**
 * @param {Element} el
 * @param {string} type
 * @param {Function} fn
 * @returns {On}
 */
function listen(el, type, fn) {
	let l = new On(el, fn);
	el.addEventListener(type, l);
	return l;
}

/**
 * Mounts a component. A template component runs at once; a stateful one
 * runs in an effect of its own.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {VNode} v
 * @returns {void}
 */
function mountComp(c, blk, m, v) {
	let type = v._tag;
	if (type.length < 2) {
		m._kids = mount(c, blk, type(propsOf(v)));
	} else {
		let b = m._x = new Block();
		let node = makeIn(scopeFor(blk), compIn, m);
		node._flag |= FLAG_SCOPE;
		b._top = node;
	}
}

/**
 * Mounts an array: each item, or a placeholder for none.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {Array} arr
 * @returns {void}
 */
function mountArray(c, blk, m, arr) {
	let count = arr.length;
	let rows = new Array(count);
	for (let i = 0; i < count; i++) {
		rows[i] = mount(c, blk, arr[i]);
	}
	m._kids = rows;
	if (count === 0) {
		m._dom = text("");
	}
	if (allKeyed(arr)) {
		m._x = keysOf(arr);
	}
}

/**
 * @param {Array<VNode>} arr
 * @returns {Array}
 */
function keysOf(arr) {
	let keys = new Array(arr.length);
	for (let i = 0; i < arr.length; i++) {
		keys[i] = arr[i]._key;
	}
	return keys;
}

/**
 * Mounts a list(): its rows now for an array; for a signal or a fn, an
 * effect that follows it, which makes them now.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {List} v
 * @returns {void}
 */
function mountRows(c, blk, m, v) {
	let st = m._x = new Rows(v, blk);
	m._kids = NONE;
	m._dom = text("");
	follow(c, m, st._src);
}

/**
 * Has a list follow its items: an array is set now, a signal or a fn
 * by an effect.
 * @param {*} c
 * @param {Mount} m
 * @param {*} src
 * @returns {void}
 */
function follow(c, m, src) {
	let st = /** @type {Rows} */(m._x);
	st._src = src;
	if (typeof src === "function" || isSender(src)) {
		let node = makeIn(scopeFor(st._blk), listIn, m);
		node._flag |= FLAG_SCOPE;
		st._node = node;
	} else {
		setRows(c, m, src);
	}
}

/**
 * A list's effect.
 * @param {*} c
 * @param {Mount} m
 * @returns {void}
 */
function runList(c, m) {
	if (m._kind === DEAD) {
		return;
	}
	let src = m._x._src;
	let items = typeof src === "function" ? src(c) : c.get(src);
	DEPTH++;
	let ok = false;
	try {
		setRows(c, m, items);
		ok = true;
	} finally {
		leave(ok);
	}
}

/**
 * Brings a list's rows in line with its items: while it is detached,
 * as it is first mounted, they are made in order, to be inserted with it.
 * @param {*} c
 * @param {Mount} m
 * @param {*} items
 * @returns {void}
 */
function setRows(c, m, items) {
	let st = /** @type {Rows} */(m._x);
	if (items === null || items === void 0) {
		items = NONE;
	}
	/**
	 * The items are copied, with their keys: an array changed in place
	 * (c.touch()) is the same object next time, and what it held is
	 * what the next change is compared with.
	 */
	let count = items.length;
	let keys = new Array(count);
	let vals = new Array(count);
	let key = st._key;
	if (typeof key === "function") {
		for (let j = 0; j < count; j++) {
			let item = vals[j] = items[j];
			keys[j] = key(item, j);
		}
	} else {
		for (let j = 0; j < count; j++) {
			let item = vals[j] = items[j];
			keys[j] = item[key];
		}
	}
	let rows = m._kids;
	if (rows.length === 0 && m._dom !== null && m._dom.parentNode === null) {
		rows = new Array(count);
		let fn = st._fn;
		let blk = st._blk;
		for (let j = 0; j < count; j++) {
			rows[j] = mount(c, blk, fn(vals[j], j));
		}
		m._kids = rows;
		if (count > 0) {
			m._dom = null;
		}
	} else {
		reconcile(c, st._blk, m, st._keys, st._items, keys, vals, st);
	}
	st._keys = keys;
	st._items = vals;
}

/* Running. */

/**
 * A stateful component's effect. Its first run tells a render from a
 * setup: a setup returned a function, which an effect under this one
 * runs from then on; this one runs again for new props, or a signal
 * the setup read, and sets the component up anew. A render runs here
 * each time.
 * @param {*} c
 * @param {Mount} m
 * @returns {void}
 */
function runComp(c, m) {
	if (m._kind === DEAD) {
		return;
	}
	let v = /** @type {VNode} */(m._v);
	let type = v._tag;
	let b = /** @type {Block} */(m._x);
	if (b._render === type) {
		b._node = c;
		update(c, m, type(c, propsOf(v)));
		return;
	}
	if (m._kids !== null) {
		reset(c, m);
	}
	let out = type(c, propsOf(v));
	if (typeof out === "function") {
		b._render = out;
		c.effect(runRender, 0, m)._flag |= FLAG_SCOPE;
	} else {
		b._render = type;
		b._node = c;
		update(c, m, out);
	}
}

/**
 * A stateful component's render effect.
 * @param {*} c
 * @param {Mount} m
 * @returns {void}
 */
function runRender(c, m) {
	if (m._kind === DEAD) {
		return;
	}
	let b = /** @type {Block} */(m._x);
	b._node = c;
	update(c, m, /** @type {Function} */(b._render)(c));
}

/**
 * A region's effect: it runs its fn, the one its parent passed last.
 * @param {*} c
 * @param {Mount} m
 * @returns {void}
 */
function runRegion(c, m) {
	if (m._kind === DEAD) {
		return;
	}
	m._x._node = c;
	update(c, m, m._v(c));
}

/**
 * A setup that runs again starts from nothing: what it rendered goes,
 * with its scope, for an empty text node, which the new render replaces.
 * @param {*} c
 * @param {Mount} m
 * @returns {void}
 */
function reset(c, m) {
	let old = /** @type {Mount} */(m._kids);
	let mark = new Mount(EMPTY, null);
	let node = mark._dom = text("");
	let ref = first(old);
	let parent = ref.parentNode;
	if (parent !== null) {
		parent.insertBefore(node, ref);
	}
	remove(c, old);
	m._kids = mark;
	let b = /** @type {Block} */(m._x);
	b._render = null;
	if (b._scope !== null) {
		disposeScope(b._scope);
		b._scope = null;
	}
}

/**
 * Renders a component's, a region's output: mounted the first time,
 * patched after. Refs are called once the outermost render running is
 * done, when its elements are in the page.
 * @param {*} c
 * @param {Mount} m
 * @param {*} out
 * @returns {void}
 */
function update(c, m, out) {
	DEPTH++;
	let ok = false;
	try {
		let old = m._kids;
		m._kids = old === null ? mount(c, m, out) : patch(c, m, old, out);
		ok = true;
	} finally {
		leave(ok);
	}
}

/**
 * @param {boolean} ok - whether the render finished
 * @returns {void}
 */
function leave(ok) {
	if (--DEPTH === 0 && REFS.length > 0) {
		let refs = REFS;
		REFS = [];
		if (ok) {
			for (let i = 0; i < refs.length; i += 2) {
				refs[i](refs[i + 1]);
			}
		}
	}
}

/* Patching. */

/**
 * Brings a Mount in line with a new value: the same kind, and for a
 * template the same strings, for a component the same type and key, is
 * updated in place; anything else is replaced.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {*} v
 * @returns {Mount} the Mount now in its place
 */
function patch(c, blk, m, v) {
	let kind = kindOf(v);
	if (kind === m._kind) {
		let prev = m._v;
		switch (kind) {
			case EMPTY:
				return m;
			case TEXT:
				if (v !== prev) {
					m._v = v;
					/** @type {Text} */(m._dom).data = "" + v;
				}
				return m;
			case HTML:
				if (prev._s === v._s) {
					patchHtml(c, blk, m, v);
					return m;
				}
				break;
			case COMP:
				if (prev._tag === v._tag && prev._key === v._key) {
					patchComp(c, blk, m, v);
					return m;
				}
				break;
			case REGION:
				m._v = v;
				poke(c, m._x._node);
				return m;
			case BIND:
				if (prev === v) {
					return m;
				}
				break;
			case ARRAY:
				patchArray(c, blk, m, v);
				return m;
			case ROWS:
				patchRows(c, m, v);
				return m;
		}
	}
	return replace(c, blk, m, v);
}

/**
 * Mounts a value in a Mount's place, and takes the Mount down.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {*} v
 * @returns {Mount}
 */
function replace(c, blk, m, v) {
	let next = mount(c, blk, v);
	let ref = first(m);
	insert(next, /** @type {Node} */(ref.parentNode), ref);
	remove(c, m);
	return next;
}

/**
 * Patches a clone with new values of its template: each hole whose
 * value is not the same as the last is brought in line, and an array
 * child even when it is the same: it may have changed in place.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {Html} v
 * @returns {void}
 */
function patchHtml(c, blk, m, v) {
	let vals = v._v;
	let prevs = /** @type {!Array} */(m._x);
	m._x = vals;
	let tpl = /** @type {Tpl} */(m._v);
	let kinds = tpl._kinds;
	let parts = /** @type {!Array} */(m._kids);
	for (let i = 0; i < vals.length; i++) {
		let value = vals[i];
		let prev = prevs[i];
		if (value !== prev) {
			switch (kinds[i]) {
				case H_ATTR:
					patchAttr(c, blk, parts, i, tpl._names[i], value, prev);
					break;
				case H_ON:
					patchOn(parts, i, tpl._names[i], value);
					break;
				case H_CHILD:
					patchChild(c, blk, parts, i, value);
					break;
			}
		} else if (kinds[i] === H_CHILD && Array.isArray(value)) {
			patchChild(c, blk, parts, i, value);
		}
	}
}

/**
 * An attribute hole's new value. A fn in place of a fn runs in its
 * effect; anything else bound binds anew; a value is written, over
 * what was written or bound last, unless it is none over none.
 * @param {*} c
 * @param {Mount} blk
 * @param {!Array} parts
 * @param {number} i
 * @param {string} name
 * @param {*} value
 * @param {*} prev
 * @returns {void}
 */
function patchAttr(c, blk, parts, i, name, value, prev) {
	let part = parts[i];
	if (part instanceof Bind) {
		if (typeof value === "function" && part._fn !== null) {
			part._fn = value;
			poke(c, part._node);
			return;
		}
		let el = /** @type {Element} */(part._el);
		prev = part._prev;
		part._el = null;
		c.dispose(part._node);
		part = parts[i] = el;
	}
	if (isBound(value)) {
		parts[i] = bind(blk, part, name, value, prev);
	} else if (!(isNone(name, value) && isNone(name, prev))) {
		assign(part, name, value, prev);
	}
}

/**
 * A listener hole's new value: a fn is swapped in; anything else
 * removes the listener.
 * @param {!Array} parts
 * @param {number} i
 * @param {string} type
 * @param {*} value
 * @returns {void}
 */
function patchOn(parts, i, type, value) {
	let part = parts[i];
	if (part instanceof On) {
		if (typeof value === "function") {
			part._fn = value;
		} else {
			part._el.removeEventListener(type, part);
			parts[i] = part._el;
		}
	} else if (typeof value === "function") {
		parts[i] = listen(part, type, value);
	}
}

/**
 * A child hole's new value: a text node shows text and nothing; any
 * other value mounts in its place, and is patched from then on.
 * @param {*} c
 * @param {Mount} blk
 * @param {!Array} parts
 * @param {number} i
 * @param {*} value
 * @returns {void}
 */
function patchChild(c, blk, parts, i, value) {
	let part = parts[i];
	if (part instanceof Mount) {
		parts[i] = patch(c, blk, part, value);
		return;
	}
	let node = /** @type {Text} */(part);
	let kind = kindOf(value);
	if (kind === TEXT) {
		node.data = "" + value;
	} else if (kind === EMPTY) {
		node.data = "";
	} else {
		let m = mount(c, blk, value);
		let parent = /** @type {Node} */(node.parentNode);
		insert(m, parent, node);
		parent.removeChild(node);
		parts[i] = m;
	}
}

/**
 * New props for a component: the same values leave it be. A template
 * component runs again, and its output is patched; a stateful one runs
 * again (poke).
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {VNode} v
 * @returns {void}
 */
function patchComp(c, blk, m, v) {
	let prev = /** @type {VNode} */(m._v);
	if (prev === v || same(propsOf(prev), propsOf(v))) {
		return;
	}
	m._v = v;
	if (m._x !== null) {
		poke(c, m._x._top);
		return;
	}
	m._kids = patch(c, blk, /** @type {Mount} */(m._kids), v._tag(propsOf(v)));
}

/**
 * An array in place of another, or the same one again, which may have
 * changed in place: by key when both are keyed components, by position
 * otherwise.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {Array} arr
 * @returns {void}
 */
function patchArray(c, blk, m, arr) {
	let prev = /** @type {Array} */(m._v);
	m._v = arr;
	let keyed = allKeyed(arr);
	if (m._x !== null && keyed) {
		let keys = keysOf(arr);
		reconcile(c, blk, m, /** @type {Array} */(m._x), prev, keys, arr, null);
		m._x = keys;
		return;
	}
	m._x = keyed ? keysOf(arr) : null;
	align(c, blk, m, arr);
}

/**
 * Patches an array by position.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {Array} arr
 * @returns {void}
 */
function align(c, blk, m, arr) {
	let old = /** @type {Array<Mount>} */(m._kids);
	let ocount = old.length;
	let count = arr.length;
	let parent = /** @type {Node} */(first(m).parentNode);
	let after = last(m).nextSibling;
	if (count === 0) {
		if (ocount > 0) {
			clear(c, old, parent, after);
			let mark = m._dom = text("");
			parent.insertBefore(mark, after);
			m._kids = NONE;
		}
		return;
	}
	let rows = new Array(count);
	let min = ocount < count ? ocount : count;
	for (let i = 0; i < min; i++) {
		rows[i] = patch(c, blk, old[i], arr[i]);
	}
	for (let i = ocount - 1; i >= min; i--) {
		remove(c, old[i]);
	}
	for (let i = min; i < count; i++) {
		rows[i] = mount(c, blk, arr[i]);
		insert(rows[i], parent, after);
	}
	if (ocount === 0) {
		parent.removeChild(/** @type {Node} */(m._dom));
		m._dom = null;
	}
	m._kids = rows;
}

/**
 * A list() in place of another: its new fn and key make the rows from
 * now on; rows stay. Its items are set again, an array even when it is
 * the same one; a new signal or fn is followed.
 * @param {*} c
 * @param {Mount} m
 * @param {List} v
 * @returns {void}
 */
function patchRows(c, m, v) {
	let st = /** @type {Rows} */(m._x);
	m._v = v;
	st._fn = v._fn;
	st._key = v._key;
	let src = v._src;
	if (src === st._src) {
		/** A signal or a fn its effect follows; the same array may have changed in place. */
		if (st._node === null) {
			setRows(c, m, src);
		}
		return;
	}
	if (st._node !== null) {
		c.dispose(st._node);
		st._node = null;
	}
	follow(c, m, src);
}

/**
 * Brings keyed rows in line with new keys: the rows of keys that stay
 * are kept and moved, the fewest moves the longest increasing run of
 * old positions allows; the others are made, or go. A list's kept row
 * runs its fn again for an item that is not the same object, and is
 * patched; an array's is patched with its new component.
 * @param {*} c
 * @param {Mount} blk
 * @param {Mount} m
 * @param {Array} okeys
 * @param {Array} ovals
 * @param {Array} keys
 * @param {Array} vals
 * @param {Rows | null} st - a list's state, or null for an array
 * @returns {void}
 */
function reconcile(c, blk, m, okeys, ovals, keys, vals, st) {
	let old = /** @type {Array<Mount>} */(m._kids);
	let ocount = old.length;
	let count = vals.length;
	let parent = /** @type {Node} */(first(m).parentNode);
	let after = last(m).nextSibling;
	if (count === 0) {
		if (ocount > 0) {
			clear(c, old, parent, after);
			let mark = m._dom = text("");
			parent.insertBefore(mark, after);
			m._kids = NONE;
		}
		return;
	}
	let rows = new Array(count);
	if (ocount === 0) {
		for (let j = 0; j < count; j++) {
			rows[j] = row(c, blk, st, vals[j], j);
			insert(rows[j], parent, after);
		}
		parent.removeChild(/** @type {Node} */(m._dom));
		m._dom = null;
		m._kids = rows;
		return;
	}
	let start = 0;
	let oend = ocount - 1;
	let nend = count - 1;
	while (start <= oend && start <= nend && okeys[start] === keys[start]) {
		rows[start] = keep(c, blk, st, old[start], ovals[start], vals[start], start);
		start++;
	}
	while (start <= oend && start <= nend && okeys[oend] === keys[nend]) {
		rows[nend] = keep(c, blk, st, old[oend], ovals[oend], vals[nend], nend);
		oend--;
		nend--;
	}
	if (start > oend) {
		let next = nend + 1 < count ? first(rows[nend + 1]) : after;
		for (let j = start; j <= nend; j++) {
			rows[j] = row(c, blk, st, vals[j], j);
			insert(rows[j], parent, next);
		}
	} else if (start > nend) {
		for (let i = start; i <= oend; i++) {
			remove(c, old[i]);
		}
	} else {
		let len = nend - start + 1;
		let sources = new Array(len);
		let map = new Map();
		for (let i = start; i <= oend; i++) {
			map.set(okeys[i], i);
		}
		let moved = false;
		let prev = -1;
		let kept = 0;
		for (let j = start; j <= nend; j++) {
			let i = map.get(keys[j]);
			if (i === void 0) {
				sources[j - start] = -1;
			} else {
				map.delete(keys[j]);
				sources[j - start] = i;
				if (i < prev) {
					moved = true;
				} else {
					prev = i;
				}
				kept++;
			}
		}
		if (kept === 0 && start === 0 && oend === ocount - 1) {
			/** Nothing stays: all go at once, and the new ones are added. */
			clear(c, old, parent, after);
			for (let j = 0; j < count; j++) {
				rows[j] = row(c, blk, st, vals[j], j);
				insert(rows[j], parent, after);
			}
			m._kids = rows;
			return;
		}
		for (let j = start; j <= nend; j++) {
			let i = sources[j - start];
			if (i !== -1) {
				rows[j] = keep(c, blk, st, old[i], ovals[i], vals[j], j);
				old[i] = null;
			}
		}
		for (let i = start; i <= oend; i++) {
			if (old[i] !== null) {
				remove(c, old[i]);
			}
		}
		let stay = moved ? lis(sources) : null;
		let s = stay !== null ? stay.length - 1 : -1;
		for (let j = nend; j >= start; j--) {
			let next = j + 1 < count ? first(rows[j + 1]) : after;
			if (sources[j - start] === -1) {
				rows[j] = row(c, blk, st, vals[j], j);
				insert(rows[j], parent, next);
			} else if (moved) {
				if (s >= 0 && stay[s] === j - start) {
					s--;
				} else {
					insert(rows[j], parent, next);
				}
			}
		}
	}
	m._kids = rows;
}

/**
 * A new row: a list's, from its fn; an array's, its component.
 * @param {*} c
 * @param {Mount} blk
 * @param {Rows | null} st
 * @param {*} val
 * @param {number} j
 * @returns {Mount}
 */
function row(c, blk, st, val, j) {
	return st !== null ? mount(c, st._blk, st._fn(val, j)) : mount(c, blk, val);
}

/**
 * A row whose key stays.
 * @param {*} c
 * @param {Mount} blk
 * @param {Rows | null} st
 * @param {Mount} m
 * @param {*} ov
 * @param {*} v
 * @param {number} j
 * @returns {Mount}
 */
function keep(c, blk, st, m, ov, v, j) {
	if (st === null) {
		return patch(c, blk, m, v);
	}
	if (ov === v) {
		return m;
	}
	return patch(c, st._blk, m, st._fn(v, j));
}

/**
 * Takes rows down. When they are all their parent holds, the parent is
 * emptied at once, as ivi and Inferno do.
 * @param {*} c
 * @param {Array<Mount | null>} old
 * @param {Node} parent
 * @param {Node | null} after
 * @returns {void}
 */
function clear(c, old, parent, after) {
	let count = old.length;
	if (after === null && parent.firstChild === first(/** @type {Mount} */(old[0]))) {
		parent.textContent = "";
		for (let i = 0; i < count; i++) {
			unmount(c, /** @type {Mount} */(old[i]));
		}
	} else {
		for (let i = count - 1; i >= 0; i--) {
			remove(c, /** @type {Mount} */(old[i]));
		}
	}
}

/* Writers. */

/**
 * Writes an attribute's value: `style` as a string or an object of
 * properties, the live state of form controls as properties compared
 * with what they hold, `innerHTML` as a property, an HTML element's
 * class as className, and anything else as an attribute, with the
 * values anod/dom's c.attr() takes. Only called for a value that
 * changed, it writes without reading the attribute.
 * @param {*} el
 * @param {string} name
 * @param {*} value
 * @param {*} prev
 * @returns {void}
 */
function assign(el, name, value, prev) {
	switch (name) {
		case "style":
			writeStyle(el, value, prev);
			return;
		case "value":
		case "innerHTML": {
			let str = value === null || value === void 0 ? "" : "" + value;
			if (el[name] !== str) {
				el[name] = str;
			}
			return;
		}
		case "checked":
		case "selected":
		case "indeterminate":
		case "muted": {
			let on = !!value;
			if (el[name] !== on) {
				el[name] = on;
			}
			return;
		}
	}
	value = attrOf(name, value);
	if (value === null || value === void 0 || value === false) {
		el.removeAttribute(name);
	} else if (name === "class" && el.namespaceURI !== SVG_NS) {
		el.className = value;
	} else {
		el.setAttribute(name, "" + value);
	}
}

/**
 * A style: a string is the whole of it; an object sets each property,
 * as anod/dom's c.style() does, and removes those the last one had.
 * @param {*} el
 * @param {*} value
 * @param {*} prev
 * @returns {void}
 */
function writeStyle(el, value, prev) {
	let style = el.style;
	if (value === null || value === void 0 || value === false || typeof value !== "object") {
		let str = value === null || value === void 0 || value === false ? "" : "" + value;
		if (str === "") {
			el.removeAttribute("style");
		} else {
			style.cssText = str;
		}
		return;
	}
	let obj = prev !== null && typeof prev === "object";
	if (obj) {
		for (let name in prev) {
			if (!(name in value)) {
				style.removeProperty(name);
			}
		}
	} else if (prev !== null && prev !== void 0 && prev !== false && prev !== "") {
		style.cssText = "";
	}
	for (let name in value) {
		if (!obj || prev[name] !== value[name]) {
			setStyle(el, name, value[name]);
		}
	}
}

/**
 * A signal attribute's subscribe: fn(value, args).
 * @param {*} value
 * @param {Bind} b
 * @returns {void}
 */
function onAttr(value, b) {
	if (b._el !== null) {
		write(b, value);
	}
}

/**
 * Writes a binding's value, unless it shows it already: the same value,
 * or no value over none.
 * @param {Bind} b
 * @param {*} value
 * @returns {void}
 */
function write(b, value) {
	let prev = b._prev;
	b._prev = value;
	if (value === prev || (isNone(b._name, value) && isNone(b._name, prev))) {
		return;
	}
	assign(b._el, b._name, value, prev);
}

/**
 * A fn attribute's effect: it runs the fn passed last.
 * @param {*} c
 * @param {Bind} b
 * @returns {void}
 */
function runAttr(c, b) {
	if (b._el === null) {
		return;
	}
	write(b, /** @type {Function} */(b._fn)(c));
}

/**
 * A signal child's subscribe: fn(value, args).
 * @param {*} value
 * @param {Mount} m
 * @returns {void}
 */
function onText(value, m) {
	let node = /** @type {Text | null} */(m._dom);
	if (node !== null) {
		let str = value === null || value === void 0 ? "" : "" + value;
		if (node.data !== str) {
			node.data = str;
		}
	}
}

/* Taking down. */

/**
 * Takes a Mount out of the page and disposes what it holds.
 * @param {*} c
 * @param {Mount} m
 * @returns {void}
 */
function remove(c, m) {
	detach(m);
	unmount(c, m);
}

/**
 * Removes a Mount's nodes from the page.
 * @param {Mount} m
 * @returns {void}
 */
function detach(m) {
	switch (m._kind) {
		case HTML: {
			let tops = m._v._tops;
			if (tops !== null) {
				for (let k = 0; k < tops.length; k++) {
					let x = topAt(m, k);
					if (x instanceof Mount) {
						detach(x);
					} else if (x.parentNode !== null) {
						x.parentNode.removeChild(x);
					}
				}
				return;
			}
			break;
		}
		case COMP:
		case REGION:
			detach(/** @type {Mount} */(m._kids));
			return;
		case ARRAY:
		case ROWS:
			if (m._dom === null) {
				let rows = m._kids;
				let parent = first(m).parentNode;
				/** All their parent holds: emptied at once. */
				if (parent !== null && parent.firstChild === first(m) && parent.lastChild === last(m)) {
					parent.textContent = "";
					return;
				}
				for (let i = 0; i < rows.length; i++) {
					detach(rows[i]);
				}
				return;
			}
	}
	let node = /** @type {Node} */(m._dom);
	let parent = node.parentNode;
	if (parent !== null) {
		parent.removeChild(node);
	}
}

/**
 * Disposes what a Mount holds: its bindings, and its components',
 * regions' and lists' nodes and scopes. Listeners go with their
 * elements.
 * @param {*} c
 * @param {Mount} m
 * @returns {void}
 */
function unmount(c, m) {
	switch (m._kind) {
		case HTML: {
			let parts = m._kids;
			for (let i = 0; i < parts.length; i++) {
				let p = parts[i];
				if (p instanceof Mount) {
					unmount(c, p);
				} else if (p instanceof Bind) {
					p._el = null;
					c.dispose(p._node);
				}
			}
			break;
		}
		case COMP:
			if (m._x === null) {
				unmount(c, /** @type {Mount} */(m._kids));
			} else {
				end(c, m);
			}
			break;
		case REGION:
			end(c, m);
			break;
		case BIND:
			m._dom = null;
			c.dispose(m._x);
			break;
		case ARRAY: {
			let rows = m._kids;
			for (let i = 0; i < rows.length; i++) {
				unmount(c, rows[i]);
			}
			break;
		}
		case ROWS: {
			m._kind = DEAD;
			let st = /** @type {Rows} */(m._x);
			if (st._node !== null) {
				c.dispose(st._node);
			}
			let rows = m._kids;
			for (let i = 0; i < rows.length; i++) {
				unmount(c, rows[i]);
			}
			break;
		}
	}
}

/**
 * Disposes the scopes of the components and regions in what a render
 * made, when it goes with the scope above it: they are not that scope's
 * children (makeScope). Bindings and effects go with their scope.
 * @param {Mount} m
 * @returns {void}
 */
function teardown(m) {
	switch (m._kind) {
		case HTML: {
			let parts = m._kids;
			for (let i = 0; i < parts.length; i++) {
				if (parts[i] instanceof Mount) {
					teardown(parts[i]);
				}
			}
			break;
		}
		case COMP:
			if (m._x === null) {
				teardown(/** @type {Mount} */(m._kids));
			} else {
				end(null, m);
			}
			break;
		case REGION:
			end(null, m);
			break;
		case ARRAY:
		case ROWS: {
			if (m._kind === ROWS) {
				m._kind = DEAD;
			}
			let rows = m._kids;
			for (let i = 0; i < rows.length; i++) {
				teardown(rows[i]);
			}
			break;
		}
	}
}

/**
 * Takes a stateful component or a region down: first the scopes of what
 * it rendered, then its own scope, then, unmounted on its own, its
 * effect, which a run already queued finds gone. In a teardown, its
 * effect goes with the scope it is in.
 * @param {*} c - the render it is unmounted in, or null in a teardown
 * @param {Mount} m
 * @returns {void}
 */
function end(c, m) {
	let b = /** @type {Block} */(m._x);
	m._kind = DEAD;
	if (m._kids !== null) {
		teardown(m._kids);
	}
	if (b._scope !== null) {
		disposeScope(b._scope);
		b._scope = null;
	}
	if (c !== null && b._top !== null) {
		c.dispose(b._top);
	}
	b._top = null;
}

/* Positions. */

/**
 * A node of a clone of many: a static node, or what its hole holds now,
 * a text node or a Mount.
 * @param {Mount} m
 * @param {number} k
 * @returns {*}
 */
function topAt(m, k) {
	let hole = m._v._tops[k];
	return hole >= 0 ? m._kids[hole] : m._dom[k];
}

/**
 * @param {Mount} m
 * @returns {Node}
 */
function first(m) {
	switch (m._kind) {
		case HTML:
			if (m._v._tops !== null) {
				let x = topAt(m, 0);
				return x instanceof Mount ? first(x) : x;
			}
			break;
		case COMP:
		case REGION:
		case DEAD:
			if (m._kids instanceof Mount) {
				return first(m._kids);
			}
			break;
		case ARRAY:
		case ROWS:
			if (m._dom === null) {
				return first(m._kids[0]);
			}
	}
	return /** @type {Node} */(m._dom);
}

/**
 * @param {Mount} m
 * @returns {Node}
 */
function last(m) {
	switch (m._kind) {
		case HTML: {
			let tops = m._v._tops;
			if (tops !== null) {
				let x = topAt(m, tops.length - 1);
				return x instanceof Mount ? last(x) : x;
			}
			break;
		}
		case COMP:
		case REGION:
			return last(/** @type {Mount} */(m._kids));
		case ARRAY:
		case ROWS:
			if (m._dom === null) {
				let rows = m._kids;
				return last(rows[rows.length - 1]);
			}
	}
	return /** @type {Node} */(m._dom);
}

/**
 * Inserts a Mount's nodes before `next`, in order.
 * @param {Mount} m
 * @param {Node} parent
 * @param {Node | null} next
 * @returns {void}
 */
function insert(m, parent, next) {
	switch (m._kind) {
		case HTML: {
			let tops = m._v._tops;
			if (tops !== null) {
				for (let k = 0; k < tops.length; k++) {
					let x = topAt(m, k);
					if (x instanceof Mount) {
						insert(x, parent, next);
					} else {
						parent.insertBefore(x, next);
					}
				}
				return;
			}
			break;
		}
		case COMP:
		case REGION:
			insert(/** @type {Mount} */(m._kids), parent, next);
			return;
		case ARRAY:
		case ROWS:
			if (m._dom === null) {
				let rows = m._kids;
				for (let i = 0; i < rows.length; i++) {
					insert(rows[i], parent, next);
				}
				return;
			}
	}
	parent.insertBefore(/** @type {Node} */(m._dom), next);
}

/* The context method. */

/**
 * c.render(target, child): renders the child into each element the
 * target matches, replacing what the element held. Returns one scope
 * over them all: c.dispose() it to stop them, which leaves what they
 * show in the page. Made in a run, they go when the run does; made on a
 * root or a scope, with it.
 * @this {*}
 * @param {*} target
 * @param {*} v
 * @returns {Object}
 */
function render(target, v) {
	if (DEV) {
		checkCurrent(this);
	}
	let els = resolve(this, target);
	let roots = new Array(els.length);
	for (let i = 0; i < els.length; i++) {
		let root = roots[i] = new Mount(ROOT, v);
		root._dom = els[i];
		root._x = new Block();
	}
	ROOTS = roots;
	let scope = makeScope(this, startRender, null);
	if (this._type & TYPE_OWNER) {
		this.cleanup(function () {
			disposeScope(scope);
		});
	}
	return scope;
}

/**
 * The scope fn of a c.render(): each root mounts in it, and its
 * components' scopes go when it does.
 * @param {*} s
 * @returns {void}
 */
function startRender(s) {
	let roots = /** @type {Array<Mount>} */(ROOTS);
	ROOTS = null;
	s.cleanup(function () {
		for (let i = roots.length - 1; i >= 0; i--) {
			if (roots[i]._kids !== null) {
				teardown(roots[i]._kids);
			}
		}
	});
	for (let i = 0; i < roots.length; i++) {
		let root = roots[i];
		let el = /** @type {Element} */(root._dom);
		let b = /** @type {Block} */(root._x);
		b._scope = s;
		b._node = s;
		DEPTH++;
		let ok = false;
		try {
			root._kids = mount(s, root, root._v);
			el.textContent = "";
			insert(root._kids, el, null);
			ok = true;
		} finally {
			leave(ok);
		}
	}
}

ClockProto.render = render;

export { html, svg, h, list };
