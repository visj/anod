# Bundling and limitations

## Bundling

anod is written in plain JavaScript with JSDoc types, so one source serves two type systems: TypeScript, through the shipped `.d.ts` files, and Google's Closure Compiler, with which it is safe to use ADVANCED_OPTIMIZATIONS. Closure once had experimental TypeScript support, but it was discontinued, and it reads JSDoc types only.

The public API is declared in `externs/anod.js`, and the async runtime's in `externs/anod-async.js`. Both ship with the package, and the classes in `src/` implement their interfaces, so pass them to Closure with `--externs` when you compile anod's source. ADVANCED then keeps the public names and renames everything else. The test suite runs against anod compiled that way (`bun run closure`, into `dist/closure/`), as well as against the source and the minified build.

The npm package ships both the minified build, in `dist/`, and the raw source, in `src/`. Bundlers pick the build by default, and the `src` export condition picks the source.

The `development` export condition picks the development build, in `dist/dev/`, which Vite and webpack use in dev mode. It checks how contexts are used: an outer `c` read inside an inner run, the global `c` used inside one, and the `c` of a task's or a spawn's run used after that run has ended, as by a listener nobody removed. Each throws where it happens, where production goes on: there a task's or a spawn's `c` is the node itself, and stale code checks `c.version()` (see [Code that outlives its run](async.md#code-that-outlives-its-run)). Run your tests with it too: Node and test runners pick it with `--conditions=development`.

The context `c` is the node itself, and its methods live on prototypes. Ordinary bundlers can't tree-shake methods out of a prototype, so they keep all of anod, which is about 14 kB minified and gzipped; to my knowledge, only Closure Compiler can drop the methods you don't call. The build mangles anod's internal property names, and the name map ships as `anod/mangle.json`, so a library that extends anod can minify its own code with the same names.

## Limitations

I went back and forth between a global listener and a context object, and settled on the context: a global can't follow a run into a step that runs later, and the async graph needs exactly that. The cost is that `c` has to be passed along, and reading through the wrong one, such as an outer `c` inside an inner callback, subscribes the wrong node while the outer run is still going, and throws once it is over. Naming the parameter `c` in every callback, as the examples here do, shadows the outer one. A lint rule, or a stronger compile-time check, could catch the rest.

A library built on anod can still offer a global listener for sync code, and hand out the context only where a task or a spawn needs it.

anod uses the O(1) two-way slot binding that S.js uses: each link stores its index in the other node's list, so a receiver that is disposed, or that drops a dep on a re-run, is unlinked at once by moving the last entry into its slot. The cost is memory: `_subs` and `_deps` hold pairs, which doubles their length. Ownership lists are cheaper: a child disposed on its own stays in its owner's `_owned` list until the owner compacts the list, once the disposal has finished.

A write marks the computes downstream of it by recursion for the first levels, and past them by a loop, so a chain of computes that each read the previous one has no depth limit: 200,000 deep writes and reads fine under V8 (Node, Chrome) and Bun. Reading a deep chain is iterative too, when the computes in it are only pending, as when the change reached them through the one before. When each of them reads the changed signal itself as well, reading recurses through each fn, and overflows the call stack with its default size at about 1,400 deep under V8 and 7,700 in Bun: the compute that overflowed fails with the RangeError. A real graph is rarely more than a few dozen computes deep: a list modeled as one compute per item, each reading the one before (running totals, layout offsets), is better written as one compute over the array.

A chain of tasks, each waiting on the one before, settles one link per pass of the flush, so it takes no stack. Past 100,000 links the flush takes it for a runaway, and stops it with `Cycle detected`.

A chain of tasks, each waiting on the one before, takes no stack: a settle resumes each waiter in its own round of the flush. A flush stops at 100,000 rounds as a runaway, though, so a chain longer than that, settled in one go, fails with `"Cycle detected"`.
