import { run, errors } from "./_tester.js";

const inside = errors("inside");
const viaCall = errors("viaCall");

run("no-global-context-in-run", {
	valid: [
		/* An updater runs when the writes land, outside any run. */
		`const s = c.signal({}); c.effect((e) => { e.touch(s, () => { c.get(s); }); });`,
		`const s = c.signal(0); c.effect((e) => { e.set(s, (v) => v + c.get(s)); });`,
		/* Outside anod: a module's top level, a test's fn. */
		`const s = c.signal(0); c.set(s, 1); c.effect((e) => { e.get(s); });`,
		`const s = c.signal(0); test("x", () => { c.set(s, 1); c.root((r) => { r.set(s, 2); }); });`,
		/* Its own context, shadowing the global one. */
		`const s = c.signal(0); c.effect((c) => { c.get(s); c.effect((c) => { c.get(s); }); });`,
		/* Listeners and timers run outside any run. */
		`const s = c.signal(0); c.root((r) => { el.addEventListener("click", () => { c.set(s, 1); }); });`,
		`const s = c.signal(0); c.effect((e) => { setTimeout(() => { c.set(s, 1); }, 0); });`,
		`const s = c.signal(0); c.effect((e) => { queueMicrotask(() => c.set(s, 1)); requestAnimationFrame(() => c.set(s, 2)); });`,
		`const s = c.signal(0); c.effect((e) => { fetch("/x").then((v) => c.set(s, v)).catch(() => c.set(s, 0)).finally(() => {}); });`,
		/* After an await, the code is no longer the run: a write from outside. */
		`const s = c.signal(0); c.spawn(async (sp) => { await 1; c.set(s, 1); });`,
		/* A revoke hook runs as outside code: a re-run another run pulls ends the run as a disposal at idle does. */
		`const s = c.signal(0); c.task((t) => { t.revoke(() => { c.set(s, 1); }); return t.suspend(() => {}); });`,
		/* A subscription's fn is not a run. */
		`const s = c.signal(0); const t = c.signal(0); c.subscribe(s, (v) => { c.set(t, v); });`,
		/* Unchecked methods work anywhere. */
		`const s = c.signal(0); c.effect((e) => { c.peek(s); c.version(); });`,
		/* A post's request and its steps run after its fn. */
		`const s = c.signal(0); const ch = c.channel(0); c.post(ch, (pc) => { pc.suspend((resolve) => { c.set(s, 2); resolve(); }, () => { c.set(s, 3); }); });`,
		/* A helper that uses the global c, called outside any run. */
		`const s = c.signal(0); function bump() { c.set(s, c.peek(s) + 1); } bump(); c.effect((e) => { setTimeout(bump, 10); el.addEventListener("click", bump); });`,
		/* A helper defined in a run, called later. */
		`const s = c.signal(0); c.root((r) => { const write = () => c.set(s, 1); el.onclick = write; });`,
		/* A c from somewhere else is not anod's. */
		{ code: `import { c } from "other"; c.effect(() => { c.set(1, 2); });`, raw: true },
		{ code: `const c = { effect(fn) { fn(); }, set() {} }; c.effect(() => { c.set(1, 2); });`, raw: true },
		{ code: `import type { c } from "anod"; declare const x: typeof c;`, raw: true },
		/* A module the settings don't name. */
		{ code: `import { c } from "#anod"; c.effect(() => { c.set(1, 2); });`, raw: true },
		/* A c imported from anod/core or anod/async is the same global c. */
		{ code: `import { c } from "anod/core"; const s = c.signal(0); c.set(s, 1);`, raw: true },
	],
	invalid: [
		/* Every kind of run. */
		{ code: `const s = c.signal(0); c.root((r) => { c.set(s, 1); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect((e) => { c.get(s); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect(s, (v, e) => { c.set(s, 1); });`, errors: inside },
		{ code: `const s = c.signal(0); c.compute((k) => c.get(s));`, errors: inside },
		{ code: `const s = c.signal(0); c.compute(s, (v, k) => c.get(s));`, errors: inside },
		{ code: `const s = c.signal(0); c.task(async (t) => c.get(s));`, errors: inside },
		{ code: `const s = c.signal(0); c.spawn(async (sp) => { c.set(s, 1); await 1; });`, errors: inside },
		{ code: `const ch = c.channel(0); c.post(ch, (pc) => { c.set(ch, 1); });`, errors: inside },
		/* Callbacks anod runs as a node: cleanups, deferred fns, recover handlers. */
		{ code: `const s = c.signal(0); c.root((r) => { r.cleanup(() => { c.set(s, 1); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect((e) => { e.defer(() => { c.set(s, 1); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.root((r) => { r.recover(() => { c.set(s, 1); return true; }); });`, errors: inside },
		{ code: `const s = c.signal(0); const app = c.root((r) => {}); app.cleanup(() => { c.set(s, 1); });`, errors: inside },
		{ code: `const s = c.signal(0); const app = c.root((r) => {}); app.recover(() => { c.set(s, 1); return true; });`, errors: inside },
		/* A task's or a spawn's steps and setup are part of its run. */
		{ code: `const s = c.signal(0); c.spawn((sp) => { sp.suspend(1, (v) => { c.set(s, v); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.spawn((sp) => { sp.suspend(p, () => {}, (err) => { c.set(s, 0); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.task((t) => t.suspend((resolve) => { c.set(s, 1); resolve(1); }));`, errors: inside },
		/* Fns called before the method that takes them returns. */
		{ code: `const s = c.signal(0); c.effect((e) => { [1, 2].forEach(() => c.get(s)); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect((e) => { [1].map((x) => x).filter(() => c.get(s)); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect((e) => { (() => c.get(s))(); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect((e) => { (function () { c.get(s); })(); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect((e) => { e.batch(() => { c.set(s, 1); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect((e) => { new Promise((res) => { c.set(s, 1); res(); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.effect((e) => { expect(() => c.set(s, 1)).toThrow(); });`, errors: inside },
		/* Through a helper: reported at the call. */
		{ code: `const s = c.signal(0); function read() { return c.get(s); } c.effect((e) => { read(); });`, errors: viaCall },
		{ code: `const s = c.signal(0); const read = () => c.get(s); c.effect((e) => { read(); });`, errors: viaCall },
		{ code: `const s = c.signal(0); function a() { return c.get(s); } function b() { return a(); } c.effect((e) => { b(); });`, errors: viaCall },
		{ code: `const s = c.signal(0); function a() { return c.get(s); } c.effect((e) => { [1].forEach(a); });`, errors: viaCall },
		{ code: `const s = c.signal(0); function call(fn) { fn(); } c.effect((e) => { call(() => c.get(s)); });`, errors: viaCall },
		/* Every way to name it. */
		{ code: `import { c as anod } from "anod"; const s = anod.signal(0); anod.effect((e) => { anod.get(s); });`, raw: true, errors: inside },
		{ code: `import * as anod from "anod"; const s = anod.c.signal(0); anod.c.effect((e) => { anod.c.get(s); });`, raw: true, errors: inside },
		{ code: `const g = c; const s = g.signal(0); c.effect((e) => { g.get(s); });`, errors: inside },
		{ code: `let g; g = c; const s = c.signal(0); c.effect((e) => { (g as any).get(s); });`, errors: inside },
		{ code: `import { c } from "#anod"; c.effect(() => { c.set(1, 2); });`, raw: true, errors: inside, settings: { anod: { modules: ["#anod"] } } },
		/* anod/dom: scope fns and a binding's dep fn. */
		{ code: `c.mount("#app", (r, el) => { c.signal(0); });`, errors: inside },
		{ code: `const s = c.signal(0); c.mount("#app", (r) => { r.html("#v", s, (sc, el) => { c.get(s); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.mount("#app", (r) => { r.text("#t", (e) => c.get(s)); });`, errors: inside },
		{ code: `const s = c.signal([]); c.mount("#app", (r) => { r.each("#l", s, (sc, el, item) => { c.get(item); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.mount("#app", (r) => { r.when("#w", s, (sc) => {}, (sc) => { c.get(s); }); });`, errors: inside },
		{ code: `const s = c.signal(0); c.mount("#app", (r) => { r.match("#m", s, [{ match: 1, fn: (sc) => { c.get(s); } }]); });`, errors: inside },
	],
});
