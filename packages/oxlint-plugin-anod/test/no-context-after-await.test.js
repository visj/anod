import { run, errors } from "./_tester.js";

const after = errors("after");

run("no-context-after-await", {
	valid: [
		/* Before the first await, the code is the run. */
		`const s = c.signal(0); c.task(async (t) => { const v = t.get(s); t.set(s, 1); await fetch(v); return 1; });`,
		/* An await's operand runs before the wait. */
		`const s = c.signal(0); c.task(async (t) => await load(t.get(s)));`,
		/* A step after a wait is the run: the way to read after one. */
		`const s = c.signal(0); c.task((t) => t.suspend(fetch("/x"), (v) => v + t.get(s)));`,
		/* What the run needs, passed in; what it gets, returned. */
		`const s = c.signal(0); c.task(async (t) => { const id = t.get(s); const ctrl = new AbortController(); t.revoke(() => ctrl.abort()); const res = await fetch(id, { signal: ctrl.signal }); return res.json(); });`,
		/* Methods that work anywhere. */
		`c.spawn(async (sp) => { await 1; if (!sp.current()) return; sp.peek(s); sp.is(1); sp.version(); });`,
		/* The global c after an await: a write from outside, as meant. */
		`const s = c.signal(0); c.spawn(async (sp) => { await 1; c.set(s, 1); });`,
		/* An async function that doesn't use a context. */
		`const s = c.signal(0); c.effect((e) => { const id = e.get(s); (async () => { await 1; console.log(id); })(); });`,
		/* An async test's await: the context's run was over before it. */
		`const s = c.signal(0); let write; c.root((r) => { write = () => r.set(s, 1); }); test("x", async () => { await 1; write(); });`,
		/* A nested async function's await doesn't wait the outer code. */
		`const s = c.signal(0); c.task((t) => { const f = async () => { await 1; }; f(); return t.get(s); });`,
	],
	invalid: [
		/* A task's, a spawn's, a post's own context. */
		{ code: `const s = c.signal(0); c.task(async (t) => { await 1; return t.get(s); });`, errors: after },
		{ code: `const s = c.signal(0); c.spawn(async (sp) => { await 1; sp.set(s, 1); });`, errors: after },
		{ code: `const ch = c.channel(0); c.post(ch, async (p) => { await 1; p.set(ch, 1); });`, errors: after },
		{ code: `const s = c.signal(0); c.task(s, async (v, t) => { await 1; t.set(s, v); });`, errors: after },
		/* A context closed over by an async function. */
		{ code: `const s = c.signal(0); c.effect((e) => { const save = async () => { await 1; e.set(s, 1); }; save(); });`, errors: after },
		{ code: `const s = c.signal(0); c.root((r) => { el.onclick = async () => { await 1; r.get(s); }; });`, errors: after },
		/* After an await in a loop, the next turn is after it too. */
		{ code: `const s = c.signal(0); c.spawn(async (sp) => { for (const x of xs) { sp.get(s); await x; } });`, errors: after },
		{ code: `const s = c.signal(0); c.spawn(async (sp) => { while (true) { sp.set(s, 1); await 1; } });`, errors: after },
		{ code: `const s = c.signal(0); c.spawn(async (sp) => { for await (const x of xs) { sp.set(s, x); } });`, errors: after },
		/* In a callback called after the await. */
		{ code: `const s = c.signal(0); c.spawn(async (sp) => { const xs = await load(); xs.forEach((x) => sp.set(s, x)); });`, errors: after },
		/* Through an alias, or a helper. */
		{ code: `const s = c.signal(0); c.task(async (t) => { const a = t; await 1; return a.get(s); });`, errors: after },
		{ code: `const s = c.signal(0); function read(x) { return x.get(s); } c.task(async (t) => { await 1; return read(t); });`, errors: errors("viaCall") },
	],
});
