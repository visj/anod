# anod-vdom

Parked. It renders reactive islands for anod, written as tagged templates (``html`<tr>…</tr>` ``): each call site's template is parsed once, then cloned, and patched hole by hole. No tree of vnodes is made or diffed.

It is not built, tested or kept up to date with anod. Its source reaches into anod's engine by relative path (`../../../src/`), and shares `_html.js` with [anod-dom](../anod-dom).

The tests in `test/` type-check (`bun x tsc -p packages/anod-vdom/test`), but they don't run: `#anod` and `#anod-vdom` resolve only for the type checker.
