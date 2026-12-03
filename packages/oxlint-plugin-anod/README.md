# oxlint-plugin-anod

Lint rules that keep each [anod](https://github.com/visj/anod) context where it belongs. It's an oxlint JS plugin, and works as an ESLint plugin too.

anod hands every run its own context: the `c` a root's, an effect's or a compute's fn is given. The development build checks at runtime that the right one is used. These rules check the same thing in the code, before it runs, and also catch what no runtime check can see: a context stored where it outlives its run, a node made from a listener through a context kept past its run, a method detached from its context.

```js
c.effect((c) => {
	c.compute(() => c.get(s)); // no-outer-context: the compute reads through the effect's c
});
```

## Setup

With oxlint (tested with 1.95), in `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-plugin-anod"],
  "rules": {
    "anod/no-global-context-in-run": "error",
    "anod/no-outer-context": "error",
    "anod/no-foreign-root-context": "error",
    "anod/no-context-escape": "error",
    "anod/no-context-after-await": "error",
    "anod/no-deferred-creation": "error",
    "anod/no-handle-as-context": "error",
    "anod/no-detached-context-method": "error",
    "anod/no-async-sync-run": "error",
    "anod/no-unavailable-context-method": "error",
    "anod/return-suspend": "error",
    "anod/no-code-after-terminal": "error"
  }
}
```

ESLint 9, in `eslint.config.js`:

```js
import anod, { recommended } from "oxlint-plugin-anod";

export default [{ plugins: { anod }, rules: recommended }];
```

### Settings

The global `c` is the one imported from `anod`, `anod/core`, `anod/async`, `anod/dom` or `anod/internal`. To name other modules, such as an import map entry, set `settings.anod.modules`, which replaces the list:

```json
{ "settings": { "anod": { "modules": ["anod", "#anod"] } } }
```

`settings.anod.deferredFunctions` and `settings.anod.deferredMethods` add names of functions and methods that call their fn later, outside any run, to the built-in ones: `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask`, `requestAnimationFrame`, `requestIdleCallback`, and the methods `then`, `catch`, `finally`, `addEventListener` and `nextTick`.

## How it reads code

The plugin follows every value that may be a context: the global `c`, each run's `c`, and their aliases (`const alias = c`, `c as RootContext`, `cond ? a : b`, `(0, c)`, a helper's parameter that is passed one, a parameter's default). For each function, it works out where the function runs:

- **A run of its own:** the fn given to `c.root()`, `c.effect()`, `c.compute()`, `c.task()`, `c.spawn()` or `c.post()`, a scope's fn (`c.mount()`, `c.html()`, `c.each()`, `c.when()`, a branch of `c.match()`), and a binding's dep fn.
- **As its node:** a cleanup, a deferred fn, a recover handler, a task's or a spawn's step.
- **Where it is written:** the fn given to `forEach()`, `map()` and the other array methods, `c.batch()`, `c.touch()`, an updater of `c.set()`, a task's or a spawn's setup, `new Promise()`, an IIFE, and any function the plugin doesn't know.
- **After an `await`:** outside the run it was written in.
- **Later, outside any run:** the fn given to a timer, a listener, `then()`, `c.subscribe()`, `c.on()` or `c.submit()`, and a post's request and steps.
- **Wherever it is called:** a named helper, or a fn given to one. Its uses are checked at each call, through any number of helpers, with what that call passes.

A use is reported only when it's wrong in every run the code may execute in, and for every context the value may hold. Where the plugin can't tell, it stays silent.

The test suite also runs a set of cases against anod's development build, and checks that the rules report what the build throws.

## Rules

### no-global-context-in-run

The global `c` used inside code anod runs: a run's fn, a cleanup, a deferred fn, a recover handler, a step, or a helper called from one. The development build throws there. Use the context the fn is given.

```js
c.effect((e) => {
	c.get(s); // ✗
	e.get(s); // ✓
	setTimeout(() => c.set(s, 1)); // ✓ a timer runs outside any run
});
```

`peek()`, `is()` and `version()` work from anywhere, as in the development build.

### no-outer-context

An effect's, a compute's, a task's, a spawn's or a post's context used inside another run. Usually it's an inner fn that left out its own parameter and closes over the outer `c`: its reads subscribe the outer run, and the inner one never runs again. The development build throws there. The rule also reports a context used in a run it doesn't belong to after it was stored.

```js
c.effect((e) => {
	e.effect(() => e.get(s)); // ✗ the outer run's c
	e.effect((e2) => e2.get(s)); // ✓
	e.cleanup(() => e.set(s, 1)); // ✓ a cleanup runs as its node
});
```

### no-foreign-root-context

A root's or a scope's context is for the code in its tree: its runs, hooks and handlers, at any depth, and the roots made in them. Used from a run outside the tree, it was kept past its fn. The development build throws there. A root made on the global `c` or in a post's run is a tree of its own.

```js
let keep;
c.root((r) => {
	keep = r;
	r.effect(() => r.set(s, 1)); // ✓
	r.root((r2) => r.set(s, 1)); // ✓ a root made in its tree
});
c.root((r2) => r2.effect(() => keep.set(s, 1))); // ✗ another tree
```

### no-context-escape

A run's context stored where it outlives the fn it is given to: in a variable declared outside the fn, on an object or in a collection declared outside it, or returned. A context belongs inside its fn.

```js
let keep;
c.root((r) => {
	keep = r; // ✗
});
```

With `{ "closures": true }`, the rule also reports a function that uses the context and is stored outside the fn. Such a function can run after the run, like a listener does. That use is allowed by default.

### no-context-after-await

A run's context used after an `await`. The code there is no longer the run: a read through the context throws, and a write is a write from outside, not the run's. To read after a wait, wait with `c.suspend()` and read in its step. Otherwise pass the async function what it needs, and return what it gets. Code after an `await` is outside any run for the other rules too, so the global `c` may write there.

```js
c.task(async (t) => {
	const id = t.get(user); // ✓ before the first await
	const res = await fetch(`/u/${id}`);
	return t.get(lang); // ✗
});
```

A use in a loop that awaits counts as after the await, as does one in a `for await` body or in a callback called after an await.

### no-deferred-creation

An owned node (an effect, a compute, a task, a spawn, a subscription, a binding) made through a root's, a scope's, an effect's or a compute's context from code that runs after its run, such as a listener, a timer or a closure called later. Each node it makes stays with the owner until the owner runs again or is disposed. Make nodes in a run, or on the global `c`, whose nodes nothing owns.

A task's or a spawn's context lives until its async run ends and throws after, so a listener inside the run may use it.

### no-handle-as-context

What `c.root()`, `c.mount()`, `c.effect()` and `c.spawn()` return is a handle, not a context. It has `is()`, `recover()` and `cleanup()`, and can be passed to `c.dispose()`. Its context is the one its fn is given.

```js
const app = c.root((r) => {});
app.effect(() => {}); // ✗
```

### no-detached-context-method

A context's method read off it without being called (`const set = c.set`, `list.forEach(e.get)`), or a context destructured (`c.effect(({ get }) => ...)`). Called later, the method has lost its context. `bind()`, `call()` and `apply()` are fine.

### no-async-sync-run

An async fn or a generator given to a root, a scope, an effect, a compute, a batch, a cleanup, a deferred fn or a recover handler. anod runs these fns to completion, so the code after an `await` or a `yield` runs outside them. Async work belongs in a task, a spawn or a post.

### no-unavailable-context-method

A method that kind of context doesn't have:

- `suspend()`: only on a task, a spawn or a post.
- `recover()`: only on a root, a scope, an effect or a spawn.
- `cleanup()`: not on a post or the global `c`.
- `defer()`: only on an effect, a compute, a task or a spawn.
- `revoke()`: only on a task or a spawn.
- `shield()`: only on an effect, a task or a spawn.
- `reject()` and `equal()`: only on a compute or a task.
- `pending()`: only on a compute, a draft among them.
- `get()`: not on a bound compute's or task's context, nor on a post's.

### return-suspend

A task's `c.suspend()` left as a statement, in the task's fn or in a step that continues the run. The run settles with what the step gives, and the task's TypeScript type follows only a returned step: `c.task((c) => { c.suspend(load, (r) => r.items); })` types as nothing the run gives. Write `return c.suspend(...)`, in the fn and in each step. A branch, a `??` or `||` fallback, or a cast still counts as returned. A spawn's and a post's return is ignored, so their suspends aren't checked, nor are a suspend in a helper and a step stored in a variable.

### no-code-after-terminal

Code after a `c.reject()`, a `c.pending()` or a `c.suspend()` in the same function. The call decides how the run goes on: `c.reject()` fails it and `c.pending()` keeps the value, whatever the fn returns after; the code after a `c.suspend()` runs before its step, not after it. So `c.reject("x"); return 5;` fails with `"x"`, and the 5 is dropped. End the run at the call: `return c.reject(x)`, or a bare `return;` after it. Code after the block the call ends counts, and so does the next turn of a loop. A call in a callback, such as one given to `forEach()`, ends that callback only, and isn't followed further.

### no-component-default-params

anod/vdom tells a component's kind by its arity: `fn(props)`, with one
parameter or none, is a template, and `fn(c, props)` is stateful. A
default or rest parameter is not counted in `fn.length`, so
`(c, props = {})` would run as a template component, with its props
passed as `c`.
Give the default in the body, or inside a destructured parameter:
`({ label = "" })` is fine.

A component is a function passed first to `h()` from anod/vdom. One
declared in the same file is checked where it is declared. `settings.anod.vdomModules` names
the modules `h()` comes from (default `["anod/vdom", "#anod-vdom"]`).

## Limits

- The analysis is per file. A helper imported from another file isn't followed.
- Class methods and methods of object literals aren't followed as helpers.
- Code that runs later through a function the plugin doesn't know is taken to run where it is written. Name such functions in `settings.anod.deferredFunctions` or `deferredMethods`.
- At idle, a closure written in a run can't be told from a context that leaked. Using a root's context from a listener written in its fn is allowed (except to make owned nodes), as in the development build.
