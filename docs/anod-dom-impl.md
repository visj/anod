# anod/dom: implementation notes

> **Parked (2026-12-01).** anod/dom and anod/vdom are out of the build and the test gate, and not kept up to date with the engine. `Scope`, `makeScope()` and `disposeScope()` are gone: a nested `c.root()` now has its maker as owner, and `disposeRoot()` (anod/internal) disposes a root at once. What follows describes the code as it was.

`src/dom.js` is written against the split core (`_core.js`, `_nodes.js`, `_flags.js`) and runs on the engine's `Scope` (§1).

```
bun run test:dom     # bun test ./test/dom/dom.run.ts: 40 tests, happy-dom
```

The DOM tests run in their own process on purpose. Bun shares modules across test files, so loading `dom.js` would install `c.on` and friends for every other file (`subscribe.test.ts` asserts that core has no `c.on`). For the same reason they type-check in a program of their own (`test/dom/tsconfig.json`): `types/dom.d.ts` adds the methods to every context's type, and the core tests pin them as absent with `@ts-expect-error`. `bun scripts/test.js` runs them against src and dist.

Size: **3.96 KB gzipped** (`dist/dom.js`, terser, `_` props mangled, importing the shared `dist/_core.js`), inside the 3–4 KB budget. The dom entry costs the core chunk nothing.

---

## 1. Engine changes

These landed as three commits, each on its own:

1. **Effect inherits `Clock.prototype`**, as Root does, so the factories are assigned once, not once per prototype. Compute is not an owner and keeps its own prototype. Benchmarked neutral (geomean 1.01x bound, 1.16x vs 1.17x unbound).
2. **`c.signal()`, `c.root()`, `c.channel()`**: every node is made through a context, and the top-level `signal`, `root` and `channel` exports are gone. They are on every context (the global `c`, roots, effects, computes, posts, task and spawn contexts, which throw once their activation has ended). A signal or channel has no owner, and a root is a tree of its own, whichever context makes it.
3. **An internal `Scope`**, for anod/dom, exported from `anod/internal`. Root stays the app's top-level boundary and gains no fields.

### 1.1 `Scope`

```js
import { makeScope, disposeScope, FLAG_SCOPE } from "anod/internal";

let scope = makeScope(owner, fn, args);   // runs fn(scope, args) at once
disposeScope(scope);                      // now, even in a run
driver._flag |= FLAG_SCOPE;              // queue the driver by level
```

- **Fields**: `_flag`, `_hooks`, `_owned`, `_owner`, `_level` (= its owner's), `_args`. Its prototype is Root's, so its context reads without subscribing, as a root's does.
- **Part of its owner's tree** through `_owner`. Errors in it go to the owner's `c.recover()`. A `c.fatal()` in it ends the tree up to the outermost root (`killTree`). Shields lock the path through it. Its effects sit one level below its owner.
- **Not in `_owned`**. The owner's re-run leaves it alone, and `clearOwned` is unchanged. Whoever made it disposes it: anod/dom keeps rows in `List._roots` and disposes them itself, from a cleanup on the driver at the latest. Disposing the owner doesn't reach a scope, so the maker must.
- **`makeScope`** throws on a disposed owner. Made in a swept subtree, it is swept. If fn throws, the scope is disposed and the error passes on. On the global `c` it has no owner, and is a tree of its own.
- **`disposeScope`** disposes synchronously, as a root's teardown does, and sends teardown errors to the owner's handlers. A shield under it holds the disposal back. Disposing twice is a no-op. On disposal `_owner` and `_args` are nulled. Don't call it from a run inside the scope itself.
- **`FLAG_SCOPE`** (bit 16, the last free one) on an effect queues it by level even when it owns no children (`_receive` checks it beside `_owned`). Without it, a driver that owns nothing is flat and drains after every level, so a row's scoped effects run on an item the driver is about to remove. Test: `test/scope.test.js`, *FLAG_SCOPE*.

### 1.2 How dom.js uses it

- **Rows, branches and views** are `makeScope(driver, fn, el)`. Each driver (list, switch, view) is a bound or tracking effect with `FLAG_SCOPE`, so it is queued by level before the scoped effects in its rows, even when it owns nothing. A removed row, a replaced branch and an old view go with `disposeScope()`.
- **A driver's disposal takes its scopes.** Each run adds the state's `_drop` as a cleanup on the driver: it disposes every live scope (rows last first) only when the driver has `FLAG_DISPOSED`, which `_dispose()` sets before its cleanups run, so a re-run keeps them. `_owner` is still set while those cleanups run, so a row's teardown error goes up the driver's owners. One closure per structure, none per run or row.
- **`c.mount`** makes an outer scope with no element (`makeScope(ctx, mountAll, null)`) over one scope per matched element, which the outer scope disposes from its own cleanup. Made on an owner, the outer scope is disposed from a cleanup on that owner: when a run ends, or a root or scope is disposed. Made on the global `c`, it is a tree of its own until `c.dispose()`d.
- **`scopeOf()`** walks `_owner` to the nearest non-receiver whose `_args` is neither null nor undefined. A root has no `_args` and no owner, so a root made inside a mount matches in the document. A mount's outer scope has a null `_args`, so its fn's scopes are each element's.
- The methods are installed on `Clock.prototype` only. Root, Scope and Effect inherit it.

---

## 2. Build and packaging

Done:

- **Entry:** `dom` is an input of the same rolldown build as `core`, `async` and `internal`, so `dist/dom.js` imports the shared `dist/_core.js` and bundles no engine of its own.
- **package.json:** the `"./dom"` export (`types`, `src`, `import`), `dist/dom.js` and `dist/dom.d.ts` in `files`, `"#anod-dom"` in `imports` for the tests, and `"test:dom"`.
- **Types:** `types/dom.d.ts` augments `Factory`, which the global `c`, roots, scopes and effect contexts share, and is copied to `dist/`.
- **Tests:** `test/dom/dom.run.ts`, typed, in its own tsconfig; `scripts/test.js` runs it against src and dist and type-checks it.

Still open:

- **Mangling:** a build adds dom's new `_` properties to `mangle.json` (`_kind _els _name _dep _prev _roots _parent _anchor _tpl _key _keys _items _tests _tpls _fns _index _el _root _sig _seeded _drop`). The cache must be committed with the release build that first ships dom. The engine properties it reads (`_type _owner _args _flag`) keep core's names.
- **No `"sideEffects"` field.** Listing only the dom files would mark every other module side-effect free, and `anod/async` also only installs methods: a bundler would drop `import "anod/async"`. With no field, every module keeps its side effects, which is right for all of them.
- **Closure:** dom isn't in the closure build. If it joins, it needs externs for the branch fields `match`, `tpl` and `fn` (user object literals); `handleEvent` is in the browser externs.
- **Spawn contexts:** a spawn's `c` is its own object (`SpawnContext` in `_async.js`) and has none of the dom methods, though its type extends an effect's context and so claims them. Installing them there would need dom to reach `_async.js` and resolve the spawn's node for its scope.

---

## 3. API as built

Every method is on the global `c`, every root, and every effect. A `target` is null or `""` for the scope itself, an element, `document` or `window`, or a selector matched in the scope. A target that matches nothing binds nothing. `dep` is a signal (or any sender), which uses a slim `subscribe`, or a `function (c)`, which uses an effect.

| Method | |
| --- | --- |
| `c.mount(target, fn)` | `fn(c, el, data)` once per match, each in its own scope, scoped to `el`. `data` is the JSON of a `<script type="application/json">` child. Returns one scope over all of them, to `c.dispose()`. Made in a run, it goes with the run. Removes `data-cloak` after `fn` runs. |
| `c.el(target)` | first match, or null |
| `c.text(t, dep)`, `c.html(t, dep)`, `c.show(t, dep)` | `textContent`, `innerHTML`, `hidden` |
| `c.prop(t, name, dep)`, `c.attr(t, name, dep)`, `c.style(t, name, dep)` | `attr`: `true` writes `""`, `false` or null removes, `aria-*` booleans become `"true"`/`"false"`. `style`: false or null removes. |
| `c.class(t, name, dep)` / `c.class(t, dep)` | toggle one class / swap a class string, never removing and re-adding a class that's in both |
| `c.html(t, dep, fn)` | a view: each new markup gets a new scope running `fn(c, el)`; the old scope and its bindings go first |
| `c.on(t, type, fn, opts?)` | `fn(ev, el)` attached to each match; no closure per element (`handleEvent`); writes land together; removed when the context's run ends |
| `c.submit(t, fn)` | `fn(formData, form, ev)` with `preventDefault`; `FormData` includes the submitter button |
| `c.model(t, sig)` | two-way; details below |
| `c.each(t, dep, fn, key?, tpl?)` | `fn(c, el, item)` once per row, where `item` is always a signal |
| `c.match(t, dep, branches)` | `branches: [{ match?, tpl?, fn? }]` |
| `c.when(t, cond, fn?, elseFn?)` | `c.match` over the container's first and second templates |

**Every write compares first.** Text, attributes, props, style and `hidden` are read before writing. `innerHTML` is compared once, over the server's markup, then by value. So the first run over matching server-rendered markup changes no DOM.

**Disposal unbinds, structures move DOM.** No cleanup ever removes DOM. A disposed mount leaves its markup in place, inert. Only `each`, `match`/`when` and views add or remove elements.

**`c.model`.** Supports a checkbox bound to a boolean, a checkbox group bound to an array, a radio group, `<select multiple>` bound to an array, number and range inputs, and everything else as a string value. Read-backs keep the signal's type, so a number stays a number (radio values, group arrays). A number input compares as a number, so `"2.0"` mid-typing survives a write of `2`, and `NaN` never overwrites. If any control is *dirty* (`value !== defaultValue`, `checked !== defaultChecked`, or an option's `selected` differs from its `selected` attribute), the DOM wins: the signal takes what the user or the browser left there, and the stale first write is skipped.

**`c.each`.**
- The template is the container's last element child, or `tpl` (an element or a selector, looked up in the scope and then the document) for recursive trees. Without a template, nothing is bound.
- The first run adopts the server's rows in order, one per item, and removes extras.
- Later runs reconcile by key (`key`: a property name, a function, or identity by default) in the ivi/Inferno style: common prefix and suffix, a key map for the middle, an LIS so only rows outside the longest increasing run move, and a fresh row for each duplicate key.
- A kept row keeps its element, scope and bindings. Its item signal takes the new item.
- New rows are bound detached, then inserted.
- State is one `List` object on the driver's `_args`, with parallel arrays (keys, scopes, item signals) and no object per row. The row element is the scope's `_args`.

**`c.match`.**
- One `Switch` object on the driver's `_args`.
- The first branch whose `match` equals the value, or whose `match` function returns truthy, or that has no `match`, wins. The same branch again is a no-op.
- `tpl` defaults to the container's template at the branch's position.
- **Hydration:** on the first run, the container's first non-template element is compared with the branch templates' root elements (tag name plus every class). If it matches the chosen branch it's adopted. If it matches another branch it's removed. Anything else is left alone.

**Selector boundaries (provisional).** A match is skipped when an element between it and the scope element has a `<template>` as its last element child. That element is a structure's container, and its other children are rows or a branch, each with its own scope. This is read from the markup alone, so it doesn't matter whether the structure has run, or whether the server or the client made the rows. The scope element itself isn't checked, so templates kept at the end of a mount element don't hide its content. Test: *selectors skip rows and branches of structures below*.

### Where this departs from `docs/anod-dom.md`

- **`c.on(target, type, …)`:** target first, like every other method. The draft had the event first.
- **`c.model`** instead of `c.val`, which was core's old name for `c.get`. Naming for 1.0 is still open.
- **`c.match(target, dep, [branches])`:** takes a container and an array. `c.when(target, cond, fn, elseFn)` needs no template selectors.
- **`c.html(t, dep, fn)`** absorbs `c.view`. **`c.mount`** is a method and absorbs `mount`, `mountAll`, `c.scope` and `c.all`.
- **Cut:** `c.busy`, `c.outside` (use Popover or `<dialog>`), `Fragment` and multi-root templates, `FLAG_MOUNT`.

---

## 4. Open questions

1. **Selector boundaries.** Keep the "last child is a `<template>`" rule? Its known gap: a scope that is itself a list container (`c.mount("ul", c => c.each("", …))`) doesn't hide its rows from its own selectors. Nested `c.mount` scopes aren't boundaries either.
2. **The item signal.** It's always passed, even for identity-keyed lists where it never changes.
3. **Names for 1.0:** `model`, `class`, `html` with a view function, `when` and `match`.
4. **Generalise 1.4** to every direct child, not only roots?
5. **Spawn contexts.** Give them the dom methods (see §2), or leave them out of the types?
6. **Errors inside reconcile.** A row `fn` that throws during a reconcile aborts it partway, leaving `List` out of step with the DOM. The error reaches the scope's `recover`, but the list should probably finish its bookkeeping first (with the row skipped) before rethrowing.
