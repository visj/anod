```markdown
# `anod/dom` — Implementation Design Document

**Target file:** `src/dom.js` (exported as `anod/dom`)  
**Core dependency:** `src/internal.js` (`anod/core` — sync engine only; works with or without `anod/async`)  
**Constraints:** Plain ES5-compatible JavaScript with JSDoc types, safe under Google Closure Compiler `ADVANCED_OPTIMIZATIONS` (sharing `mangle.json` with core), zero build step required, target size **~3–4 kB minified + gzipped**.

---

## 1. Architecture Overview

`anod/dom` is a plugin that attaches DOM binding methods directly onto `Clock.prototype` and `Effect.prototype` (which `Root.prototype` inherits from). It allocates **no wrapper context objects** (`DomContext` is not used).

### Core Modifications Required in `src/internal.js`
1. **Reserve 1 free flag bit:**
   ```js
   /** On an owner (Root or Effect): _args holds a DOM mount scope (Element or Fragment). */
   const FLAG_MOUNT = 1 << 7; // bits 7, 16, 21, 22 are free

```

Export `FLAG_MOUNT` from `src/internal.js`.
2. **Initialize `_args` on `Root`:**
Add `this._args = null;` to `function Root()` so `Root` and `Effect` share a consistent `_args` field for Closure Compiler and V8 hidden classes.
3. **Export internal constructors/helpers needed by `dom.js`:**
`Clock`, `Root`, `Effect`, `FLAG_MOUNT`, `root`, `signal`, `c` (and `SpawnContext` if forwarding DOM methods onto spawns when async is loaded).

### Scope Storage & Inheritance (`scopeOf`)

* A mounted `Root` or `Effect` has `FLAG_MOUNT` set on `_flag` and stores its DOM scope in `_args`:
* **Single-root scope (95% of cases):** `_args` is the `Element` directly (`el.nodeType === 1`).
* **Multi-root `<template>` scope:** `_args` is a tiny 2-field `Fragment` struct:
```js
/**
 * @constructor
 * @param {Array<Node>} nodes - all cloned childNodes (including text nodes, for leak-free removal)
 * @param {Array<Element>} els - top-level Element children (for scoped querying)
 */
function Fragment(nodes, els) {
	this._nodes = nodes;
	this._els = els;
}

```




* **Walking up the scope (`scopeOf(node)`):**
When any DOM method is called on a `c` (which might be a nested `c.effect` without `FLAG_MOUNT`), walk `_owner` upward:
```js
function scopeOf(node) {
	for (var cur = node; cur !== null; cur = cur._owner) {
		if (cur._flag & FLAG_MOUNT) {
			return cur._args;
		}
	}
	return document;
}

```


* On the global `c` (`Clock`), `_owner` is `null` and `FLAG_MOUNT` is unset, so `scopeOf(c)` returns `document`.
* User-supplied `_args` on normal `c.effect(fn, 0, myData)` are safely ignored because `FLAG_MOUNT` is not set.



---

## 2. Target Resolution (`resolveAll` / `resolveOne`)

Every DOM method accepts `target` as:

1. **`null` / `undefined` / `""**`: targets the current scope element(s) themselves (`scopeOf(this)`).
2. **`Element` / `Document` / `Window**`: used directly (enables portals like `document.body` and global listeners like `window` with zero extra API).
3. **`string` (CSS selector)**: queried relative to `scopeOf(this)` using `querySelectorAll(target)` (jQuery-style: a single call binds to *all* matched elements in the scope).
* If `scope` is a `Fragment`, collect matches across `scope._els` (checking both `el.matches(target)` and `el.querySelectorAll(target)`).
* In dev mode (optional), warn if a string selector matches 0 elements.



---

## 3. Dual-Mode Reactive Binding Helper (`bind`)

All DOM writer methods (`text`, `html`, `show`, `attr`, `prop`, `class`, `style`) accept `dep` as either:

* **A `Sender` (`Signal`, `Compute`, `Task`)** — fast path: uses `this.subscribe(dep, sharedSetter, arg)` (8-field `Subscribe` node, **zero closure allocation**).
* **A `function(c)**` — derived path: uses `this.effect(function(c) { sharedSetter(dep(c), arg); })` so users can write inline expressions like `c.text(".full", function(c) { return c.get(first) + " " + c.get(last); })`.

---

## 4. Public API Specification

### 4.1 Mounting & Scoping

* **`mount(target, fn)`** (exported function)
* Resolves `el = typeof target === "string" ? document.querySelector(target) : target`.
* Strips `data-cloak` attribute from `el` (`el.removeAttribute("data-cloak")`).
* Creates a `root()` with `root._flag |= FLAG_MOUNT; root._args = el;`.
* Runs `fn(c, el)` and returns the `Root` (disposable via `c.dispose(app)`).


* **`mountAll(selector, fn)`** (exported function)
* Runs `document.querySelectorAll(selector)`, calls `mount(el, fn)` for each element.
* Returns an array of `Root`s (or a single disposer function that disposes all of them).


* **`c.scope(target, fn)`** (prototype method)
* Creates a child `Effect` (or runs `fn` with a child owner) with `FLAG_MOUNT` and `_args = el` for each matched element, without adding reactive dependencies.


* **`c.all(selector, fn)`** (prototype method)
* Matches all static elements via `resolveAll(this, selector)` and runs `fn(subC, el, index)` for each, with `subC` scoped to `el` (`FLAG_MOUNT`).


* **`c.el(selector?)`** (prototype method)
* Returns the first matching `Element` in the current scope (or the scope element itself if `selector` is omitted).



### 4.2 DOM Writers (Zero-Closure Shared Setters)

| Method | Signature | Shared Setter Behavior |
| --- | --- | --- |
| **`c.text`** | `c.text(target, dep)` | `el.textContent = val == null ? "" : val;` |
| **`c.html`** | `c.html(target, dep)` | `el.innerHTML = val == null ? "" : val;` |
| **`c.show`** | `c.show(target, dep)` | `el.hidden = !val;` |
| **`c.prop`** | `c.prop(target, name, dep)` | `el[name] = val;` |
| **`c.style`** | `c.style(target, prop, dep)` | If `val == null || val === false`, `el.style.removeProperty(prop)`; else `el.style.setProperty(prop, val)`. |
| **`c.attr`** | `c.attr(target, name, dep)` | If `name.indexOf("aria-") === 0 && typeof val === "boolean"`, `el.setAttribute(name, val ? "true" : "false")`. Otherwise: `val === false || val == null` calls `el.removeAttribute(name)`; `val === true` calls `el.setAttribute(name, "")`; else `el.setAttribute(name, val)`. |
| **`c.class`** | `c.class(target, name, dep)` | `el.classList.toggle(name, !!val)`. |
| **`c.class`** | `c.class(target, dep)` | 2-arg form: swaps class string using `Subscribe`'s `prev` return value (`if (prev) el.classList.remove(prev); if (val) el.classList.add(val); return val;`). |
| **`c.busy`** | `c.busy(target, taskOrChannel)` | Tracks `c.loading(taskOrChannel)`: toggles `el.disabled = loading` (if `"disabled" in el`), `aria-busy`, and `.is-loading`. |

### 4.3 Events & Forms

* **`c.on(event, target, fn, opts?)`**
* Direct attachment on every element in `resolveAll(this, target)` (no delegation — avoids non-bubbling event bugs and nested list collisions).
* Wraps `fn` in `owner.batch(function() { fn(ev, ev.currentTarget); })` so multiple `c.set()` calls inside an event handler commit as one atomic tick.
* Registers `removeEventListener` in `this.cleanup(...)`.


* **`c.outside(target, fn)`**
* Resolves `el = resolveOne(this, target)`.
* Attaches `pointerdown` on `document`; if `!el.contains(ev.target)`, calls `owner.batch(function() { fn(ev); })`.
* Removes listener in `this.cleanup(...)`.


* **`c.submit(target, fn)`**
* Calls `this.on("submit", target, function(ev, form) { ev.preventDefault(); fn(new FormData(form), form, ev); })`.


* **`c.val(target, sig)`**
* Resolves all matching form elements (`resolveAll(this, target)` — supports radio groups and checkbox groups sharing one signal).
* **SSR Pre-Hydration:** If `this.peek(sig) === void 0`, read the initial value from the DOM element(s) and call `this.set(sig, initialVal)` instead of wiping out pre-hydration user input.
* **Control types:**
* **Checkbox (`type === "checkbox"`):**
* If `Array.isArray(peek(sig))`: toggle `el.value` in/out of array on `change`; sync `el.checked = val.indexOf(el.value) !== -1`.
* Otherwise: sync `el.checked = !!val` and write `el.checked` on `change`.


* **Radio (`type === "radio"`):**
* Sync `el.checked = el.value === String(val)`; on `change`, if `el.checked`, write `el.value`.


* **`<select multiple>`:**
* Sync `el.options[i].selected = val.indexOf(opt.value) !== -1`; on `change`, collect selected values into an array.


* **Number / Range (`type === "number" || type === "range"`):**
* If signal holds a number, write `el.valueAsNumber` on `input`.
* **NaN guard:** In Signal → DOM writer, if `typeof val === "number" && val !== val` (`NaN`), do **not** overwrite `el.value` (prevents wiping out `""`, `"-"`, or `"1."` mid-typing).


* **Text / Textarea / Single `<select>` / Other:**
* Listen to `input` (or `change` for `<select>`).
* **Caret guard:** In Signal → DOM writer, always check `if (el.value !== next) el.value = next;` to prevent cursor jumping.







---

## 5. Templates, Control Flow & Reconciliation

### 5.1 Template Mounting Helper (`mountTemplate`)

```js
function mountTemplate(tpl, parent, anchor) {
	var frag = tpl.content.cloneNode(true);
	if (frag.childElementCount === 1) {
		var el = frag.firstElementChild;
		parent.insertBefore(el, anchor);
		return el;
	}
	var nodes = [];
	var els = [];
	for (var n = frag.firstChild; n !== null; n = n.nextSibling) {
		nodes.push(n);
		if (n.nodeType === 1) els.push(n);
	}
	parent.insertBefore(frag, anchor);
	return new Fragment(nodes, els);
}

```

* Removing a mounted scope: if `scope instanceof Fragment`, remove each `node` in `scope._nodes` (checking `node.parentNode !== null`); else `scope.remove()`.

### 5.2 `c.match(dep, ...branches)` and `c.when(cond, tpl, fn, elseTpl?, elseFn?)`

* **Branch object shape:** `{ match?: any | ((val: any) => boolean), tpl: string | HTMLTemplateElement, fn?: (c, el) => void }`.
* `match === void 0`: default fallback branch (placed last).
* `typeof match === "function"`: predicate `match(val)`.
* Otherwise: strict equality `match === val`.


* **`c.when`:** 3-line sugar over `c.match`:
```js
function when(cond, tpl, fn, elseTpl, elseFn) {
	if (elseTpl !== void 0) {
		return this.match(cond, { match: Boolean, tpl: tpl, fn: fn }, { tpl: elseTpl, fn: elseFn });
	}
	return this.match(cond, { match: Boolean, tpl: tpl, fn: fn });
}

```


* **Anchor:** Resolve the first branch's `<template>` (`typeof b.tpl === "string" ? scopeEl.querySelector(b.tpl) : b.tpl`).
* If that `<template>` is a descendant of `scopeEl`, use it directly as the permanent `insertBefore` anchor (`parent = anchor.parentNode`).
* If it is an external/global `<template>` node outside `scopeEl`, insert a permanent `document.createComment("")` anchor at the end of `scopeEl`.


* **Execution & Hydration:**
* Track `var activeBranch = null;` and `var activeOwner = null;` in the `c.match` closure.
* Inside a `c.effect` tracking `dep`:
1. Find matching branch `next`.
2. If `next === activeBranch`, return immediately (no-op; prevents tearing down DOM when truthy value changes from `1` to `2`).
3. If `activeOwner !== null`, call `c.dispose(activeOwner)` (which removes the previous branch's DOM via `c.cleanup` and disposes all nested bindings).
4. **Hydration on first run (`activeBranch === null`):** Check `anchor.previousElementSibling`. If it exists and is not a `<template>` (and not already owned), adopt it as `el` instead of cloning `next.tpl`. Otherwise clone `next.tpl` via `mountTemplate(tpl, parent, anchor)`.
5. Create a child `Effect` (`activeOwner`) with `FLAG_MOUNT` and `_args = el`, register `cleanup` to remove `el`, and run `next.fn(activeOwner, el)`.
6. Set `activeBranch = next`.





### 5.3 `c.each(container, listDep, fn, keyFn?)`

* **HTML structure:** `<template>` sits inside `container` (typically as the last child, acting as both blueprint and permanent `insertBefore` anchor). Optional `opts.template` can pass an external `<template>` element for recursive trees.
* **Row state:** Each live item gets:
* An `anod` `Signal<T>` (`itemSig`) holding the current item value.
* A child `Effect` (`owner`) with `FLAG_MOUNT` and `_args = el`.
* `fn(owner, itemSig, el)` runs **once per key/identity** — subsequent updates to the same item only call `c.set(itemSig, newItem)`.


* **Identity / Keying:**
* Default (no `keyFn`): match by item reference (`===`), using a `Map` (or linear/stamp lookup).
* With `keyFn`: match by `keyFn(item)`.


* **Hydration on first run (`current === null`):**
1. Collect existing non-`<template>` element children of `container` before `anchor` into `ssrNodes`.
2. For each item `i` in `list`:
* If `i < ssrNodes.length`: adopt `ssrNodes[i]` directly (zero cloning).
* Else: clone `tpl` via `mountTemplate(tpl, container, anchor)`.


3. If `ssrNodes.length > list.length`: remove excess `ssrNodes[i]` so DOM matches signal state.


* **Subsequent runs — Surplus-style DOM Array Reconciliation:**
* Implement `reconcile(parent, ns, us, anchor)` adapted from Surplus's `reconcileArrays` (stripped of `Text`/`string`/`ntext`/`utext` handling):
1. Trim common prefix (`u === n`).
2. Trim common suffix (`ux === nx`), updating `ul = nx` (starting with `ul = anchor`).
3. Handle simple head/tail reversals (`u === nx` and `ux === n`).
4. If `umin > umax`, remove remaining `ns[nmin..nmax]` (guarding `if (node.parentNode === parent) parent.removeChild(node)` so foreign DOM mutations never throw).
5. If `nmin > nmax`, insert remaining `us[umin..umax]` before `ul`.
6. Otherwise: stamp remaining `ns` with a batch-masked `__order` property (or `Map`), compute `longestPositiveIncreasingSubsequence(src)`, mark LIS nodes `NOINSERT`, remove unpreserved `ns`, and insert remaining `us` backwards before `ul`.


* Dispose the `Effect` owner of every removed row (`c.dispose(row.owner)`).



### 5.4 `c.view(target, htmlDep, fn?)`

* Safe server-fragment swapper.
* Creates a `c.effect` tracking `htmlDep`:
* Disposes the previous child scope (automatically cleaning up all listeners/subscriptions inside the old HTML).
* Sets `el.innerHTML = html == null ? "" : html`.
* If `fn` is provided, creates a new child `Effect` with `FLAG_MOUNT` and `_args = el`, and runs `fn(subC, el)`.



---

## 6. Verification Checklist

* [ ] `mount` / `mountAll` strip `data-cloak` and return disposable roots; disposing cleans up all listeners and subscriptions.
* [ ] Nested `c.effect` inside `mount` inherits the nearest `FLAG_MOUNT` scope via `_owner` walk.
* [ ] `c.text`, `c.class`, `c.attr` work with both a `Sender` (zero-closure `Subscribe`) and a `function(c)` (`Effect`).
* [ ] `c.attr` handles `aria-*` booleans (`"true"`/`"false"`) vs standard boolean attributes (`""`/remove).
* [ ] `c.val` preserves pre-hydration user input when `signal()` starts `undefined`, prevents cursor jumping on text inputs, handles `NaN` on number inputs, and supports checkbox groups, radio groups, and `<select multiple>`.
* [ ] `c.on` auto-batches writes and cleans up listeners on scope disposal.
* [ ] `c.each` hydrates existing SSR rows, trims excess SSR rows, reconciles reorders/reversals/insertions/removals with minimal DOM moves, and supports nested `c.match` / `c.when` inside `<template>` rows with cascading disposal.
* [ ] Closure Compiler `ADVANCED_OPTIMIZATIONS` build succeeds with `mangle.json` and bundle size stays under ~4 kB gzipped.