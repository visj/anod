import { run, errors } from "./_tester.js";

const deferred = errors("deferred");

run("no-deferred-creation", {
	valid: [
		/* Made in the run. */
		`c.root((r) => { r.effect(() => {}); r.compute(() => 1); });`,
		/* Through the global c, from a listener. */
		`c.root((r) => { el.addEventListener("click", () => { c.effect(() => {}); }); });`,
		/* Unowned nodes through a kept root context: a signal, a channel, a root. */
		`let make; c.root((r) => { make = () => [r.signal(0), r.channel(0), r.root(() => {})]; }); make();`,
		/* Writes and reads through a kept root context: a listener's job. */
		`const s = c.signal(0); c.root((r) => { setTimeout(() => { r.set(s, 1); r.get(s); }); });`,
		/* A spawn's context lives until its async run ends: a listener in it may make nodes. */
		`const s = c.signal(0); c.spawn((sp) => { sp.suspend((resolve) => { ws.addEventListener("open", () => { sp.effect(s, () => {}); resolve(); }); }); });`,
		/* A closure defined in a run, called in it. */
		`c.root((r) => { const make = () => r.effect(() => {}); make(); });`,
	],
	invalid: [
		/* From a timer, a listener, a promise. */
		{ code: `c.root((r) => { setTimeout(() => { r.effect(() => {}); }); });`, errors: deferred },
		{ code: `c.effect((e) => { el.addEventListener("click", () => { e.compute(() => 1); }); });`, errors: deferred },
		{ code: `c.root((r) => { fetch("/x").then(() => { r.effect(() => {}); }); });`, errors: deferred },
		{ code: `const s = c.signal(0); c.root((r) => { r.subscribe(s, () => { r.effect(() => {}); }); });`, errors: deferred },
		{ code: `c.mount("#a", (r) => { r.on("#b", "click", () => { r.html("#c", () => "x"); }); });`, errors: deferred },
		/* Through a closure called after the run. */
		{ code: `let make; c.root((r) => { make = () => r.effect(() => {}); }); make();`, errors: errors("viaCall") },
		{ code: `c.root((r) => { const make = () => r.effect(() => {}); setTimeout(make, 0); });`, errors: errors("viaCall") },
	],
});
