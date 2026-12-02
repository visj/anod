# anod-dom

Parked. It binds server-rendered markup to anod signals: CSS selectors find the elements, `<template>` elements hold what lists and branches clone, and every binding belongs to the context that made it. The design is in [docs/anod-dom.md](docs/anod-dom.md), and the implementation notes are in [docs/anod-dom-impl.md](docs/anod-dom-impl.md).

It is not built, tested or kept up to date with anod. Its source reaches into anod's engine by relative path (`../../../src/`). `src/_html.js` holds what anod-dom and anod-vdom share.

The tests in `test/` type-check (`bun x tsc -p packages/anod-dom/test`), but they don't run: `#anod` and `#anod-dom` resolve only for the type checker.
