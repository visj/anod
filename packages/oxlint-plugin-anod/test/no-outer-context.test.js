import { run, errors } from "./_tester.js";

const outer = errors("outer");
const elsewhere = errors("elsewhere");

run("no-outer-context", {
	valid: [
		/* Each fn uses the context it is given. */
		`const s = c.signal(0); c.effect((e) => { e.get(s); e.effect((e2) => { e2.get(s); e2.compute((k) => k.get(s)); }); });`,
		`const s = c.signal(0); c.effect((e) => { const k = e.compute((k) => k.get(s)); e.get(k); });`,
		/* A guard's fn, a batch's fn, a cleanup run as the node: its own c works. */
		`const s = c.signal(0); c.effect((e) => { e.guard((g) => { e.set(s, 1); g.set(s, 2); }); });`,
		`const s = c.signal(0); c.effect((e) => { e.batch((b) => { e.set(s, 1); b.set(s, 2); }); });`,
		`const s = c.signal(0); c.effect((e) => { e.cleanup(() => e.set(s, 1)); e.finalize(() => e.set(s, 2)); e.recover(() => true); });`,
		/* A task's or a spawn's steps are part of its run. */
		`const s = c.signal(0); c.spawn((sp) => { sp.suspend(1, (v) => { sp.set(s, v); }); });`,
		/* Methods the development build doesn't check. */
		`const s = c.signal(0); c.effect((e) => { e.effect((e2) => { e.peek(s); e.is(1); e.version(); }); });`,
		`const s = c.signal(0); c.spawn((sp) => { sp.effect((e) => { if (!sp.current()) return; }); });`,
		/* A listener in an inner run is not a run. */
		`const s = c.signal(0); c.effect((e) => { e.effect((e2) => { setTimeout(() => e.set(s, 1)); }); });`,
		/* A helper given the context of the run it is called in. */
		`const s = c.signal(0); function read(x) { return x.get(s); } c.effect((e) => { read(e); e.effect((e2) => { read(e2); }); });`,
		`const s = c.signal(0); const read = (x) => x.get(s); c.effect((e) => { e.compute((k) => read(k)); });`,
		/* One helper, several callers: each passes its own context. */
		`const s = c.signal(0); function inner(x) { return x.get(s); } function outer(y) { return inner(y); } c.effect((e) => { outer(e); e.effect((e2) => { outer(e2); }); });`,
		/* A callback a helper calls inside its own run. */
		`const s = c.signal(0); function inEffect(r, fn) { r.effect((e) => fn(e)); } c.root((r) => { inEffect(r, (e) => { e.get(s); }); });`,
		/* A helper's parameter, used by a closure inside it: each call passes its own. */
		`const s = c.signal(0); function chain(x) { const next = () => x.get(s); return next(); } c.effect((e) => { chain(e); e.effect((e2) => { chain(e2); }); });`,
		/* A helper that calls the fn it is given: each call gives its own. */
		`const s = c.signal(0); function outcome(fn) { try { return fn(); } catch (e) { return e; } } c.effect((e) => { outcome(() => e.get(s)); e.effect((e2) => { outcome(() => e2.get(s)); }); });`,
		`const s = c.signal(0); function twice(fn) { fn(); fn(); } function outer(fn) { twice(fn); } c.effect((e) => { outer(() => e.get(s)); e.effect((e2) => { outer(() => e2.get(s)); }); });`,
		/* A closure over its own run's context, called in that run. */
		`const s = c.signal(0); c.effect((e) => { const read = () => e.get(s); read(); [1].forEach(read); });`,
		/* A root's context: no-foreign-root-context's job, never this rule's. */
		`const s = c.signal(0); c.root((r) => { r.effect((e) => { r.set(s, 1); }); r.root((r2) => { r.set(s, 1); }); });`,
		/* Shadowing: the inner c is the inner run's. */
		`const s = c.signal(0); c.effect((c) => { c.effect((c) => { c.get(s); }); });`,
	],
	invalid: [
		/* An inner fn that closes over the outer c. */
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect(() => { e.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { const k = e.compute(() => e.get(s)); e.get(k); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.task(async () => e.get(s)); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.spawn(async () => { e.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect(s, (v, e2) => { e.set(s, 1); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.compute(s, (v, k) => { e.get(s); return v; }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.compute((k) => { k.effect(() => { k.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.task((t) => { t.effect(() => { t.get(s); }); });`, errors: outer },
		{ code: `const ch = c.channel(0); c.effect((e) => { e.post(ch, (p) => { e.set(ch, 1); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.root((r) => { e.get(s); }); });`, errors: outer },
		/* Two levels out. */
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect((e2) => { e2.effect((e3) => { e.get(s); }); }); });`, errors: outer },
		/* A run inside a guard, a step, a cleanup of an inner node. */
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect((e2) => { e2.guard((g) => { e.set(s, 1); }); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect((e2) => { e2.cleanup(() => { e.set(s, 1); }); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.spawn((sp) => { sp.suspend(1, () => { sp.effect(() => { sp.get(s); }); }); });`, errors: outer },
		/* Through an alias, of every shape. */
		{ code: `const s = c.signal(0); c.effect((e) => { const a = e; e.effect(() => { a.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { let a; a = e; e.effect(() => { a.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { const a = e, b = a; e.effect(() => { b.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { const a = s ? e : e; e.effect(() => { a.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { const a = null || e; e.effect(() => { a.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { const a = (0, e); e.effect(() => { a.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect(() => { (e as any).get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect(() => { e!.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect(() => { (e satisfies object).get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect(() => { (<any>e).get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect(() => { e?.get(s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { e.effect(() => { e["get"](s); }); });`, errors: outer },
		{ code: `const s = c.signal(0); c.effect((e) => { function f(x = e) { x.get(s); } e.effect(() => { f(); }); });`, errors: errors("viaOuter") },
		/* A fn passed by name as the run's fn. */
		{ code: `const s = c.signal(0); c.effect((e) => { const fn = () => { e.get(s); }; e.effect(fn); });`, errors: outer },
		/* Through a helper: reported at the call. */
		{ code: `const s = c.signal(0); function read(x) { return x.get(s); } c.effect((e) => { e.effect((e2) => { read(e); }); });`, errors: errors("viaOuter") },
		{ code: `const s = c.signal(0); c.effect((e) => { const read = () => e.get(s); e.effect((e2) => { read(); }); });`, errors: errors("viaOuter") },
		{ code: `const s = c.signal(0); function inner(x) { return x.get(s); } function outer(y) { return inner(y); } c.effect((e) => { e.effect(() => { outer(e); }); });`, errors: errors("viaOuter") },
		{ code: `const s = c.signal(0); function call(fn) { return fn(); } c.effect((e) => { e.effect(() => { call(() => e.get(s)); }); });`, errors: errors("viaOuter") },
		{ code: `const s = c.signal(0); function chain(x) { const next = () => x.get(s); return next(); } c.effect((e) => { e.effect((e2) => { chain(e); }); });`, errors: errors("viaOuter") },
		{ code: `const s = c.signal(0); function twice(fn) { fn(); fn(); } function outer(fn) { twice(fn); } c.effect((e) => { e.effect(() => { outer(() => e.get(s)); }); });`, errors: errors("viaOuter") },
		/* A context used in a run it doesn't belong to, kept past its own. */
		{ code: `const s = c.signal(0); let keep; c.effect((e) => { keep = e; }); c.effect((e2) => { keep.get(s); });`, errors: elsewhere },
		{ code: `const s = c.signal(0); let read; c.effect((e) => { read = () => e.get(s); }); c.effect((e2) => { read(); });`, errors: errors("viaElsewhere") },
	],
});
