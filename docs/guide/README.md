# anod guide

The [README](../../README.md) shows what anod is for. This guide is how it works.

1. **[Basics](basics.md)**: the context `c`, roots, signals, computes, effects and subscriptions, and when a write lands.
2. **[Async](async.md)**: tasks and spawns, `c.suspend()` and its steps, the ways to wait, `c.controller()`, `c.shield()` and `c.shield(true)`, and what happens to a run that is no longer current.
3. **[Posts and guards](posts-and-guards.md)**: channels and the writes to them that take time, `c.post()`, and writes that don't run their writer again, `c.guard()`.
4. **[Errors](errors.md)**: `Defect` and its types `Defect.Refuse`, `Defect.Panic` and `Defect.Fatal`, `c.recover()`, `c.finalize()`, and what the caller gets.
5. **[The reactive graph](graph.md)**: lazy pull, dependency tracking, `c.equal()`, `c.cleanup()`, `c.refresh()`, `c.loading()` and `c.error()`, and the creation options.
6. **[Benchmarks](benchmarks.md)**: anod against alien-signals and Solid 2.0, in an app-shaped benchmark.
7. **[Bundling and limitations](notes.md)**.

**Comparisons:** [docs/reference](../reference/README.md) solves fourteen async problems in anod, React with TanStack Query, Solid 2.0, React with Jotai and Svelte 5. Every version runs, and a harness checks that they all show the same thing.
