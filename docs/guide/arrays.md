# Arrays

`anod/array` changes an array held in a signal or a compute in place, without copying it, and keeps the snapshot every run sees.

```js
import { c } from "anod";
import "anod/array";

const todos = c.signal([]);

c.push(todos, { title: "Write docs" });
c.splice(todos, 0, 1);
c.put(todos, 0, { title: "Ship it" });
```

Importing it installs its methods on every context: the global `c`, roots, effects, computes, tasks and spawns.

## Why not change the array you read?

A read gives you the array itself. Changing it in place corrupts it: another run in the same tick would see it change under it, and nothing is told it changed.

```js
const list = c.get(todos);
list.push(item);       // wrong: no one is told, and runs in this tick see it change
c.push(todos, item);   // right
```

Each method is a write, and lands as `c.set()` does:

* **Outside any run**, as in a listener, the change is a tick of its own: the array changes, and its readers run before the call returns.
* **In a run, a step or a batch**, it is queued. The array changes when the tick's writes land, in the order they were made, so no run in the tick sees it. A change queued after a `c.set()` changes the array that write left.

The methods return nothing, since the change may not have happened yet. Read the array once it has landed.

## The methods

| Method | Does |
| --- | --- |
| `c.push(node, ...items)` | adds the items at the end |
| `c.pop(node)` | removes the last item |
| `c.shift(node)` | removes the first item |
| `c.unshift(node, ...items)` | adds the items at the start, in order |
| `c.splice(node, start, deleteCount?, ...items)` | as `Array.prototype.splice` |
| `c.sort(node, compare?)` | as `Array.prototype.sort`; `compare` runs when the change lands |
| `c.reverse(node)` | reverses the items |
| `c.fill(node, value, start?, end?)` | as `Array.prototype.fill` |
| `c.put(node, index, value)` | `list[index] = value` |

`c.put` takes an index in the array, or the one just past its end. It ignores any other index, and a value `===` the one already there.

## What notifies

A change that changes nothing notifies no one: a pop or shift of an empty array, a splice that removes and adds nothing, a reverse or sort of fewer than two items. The rest notify every reader, as `c.touch()` does. A run that queues several changes runs its readers once, after they have all landed.

## Computes

A writable compute that holds an array takes the same methods. As with `c.set()`, a compute that is out of date runs first, so the change is made to what it derives now, and its next run gets the changed array as `prev`. A failed compute changes the array it held before it failed, and the change clears the error, as a write does.

Some targets are left alone: a value that is not an array, a disposed compute, a task and a channel.

## Errors

A `compare` that throws loses only its own change. Outside a run, the call throws it. In a run, the flush throws it to whoever started the tick, as it does for an updater queued from a run.

## Posts

A post's context has none of these methods. A post can fail, and a change made in place can't be taken back.

## Closure Compiler

`anod/array` adds methods to the engine's contexts, so it has to be compiled together with the engine. Compile `src/array.js` along with anod's sources, and pass `externs/anod-array.js` with `--externs`, next to `externs/anod.js`. The test suite type-checks it that way. `dist/closure/` doesn't include it.
