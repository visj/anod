import { run, errors } from "./_tester.js";

const statement = errors("statement");

run("return-suspend", {
	valid: [
		/* Returned, from the fn and from each step. */
		`c.task((t) => t.suspend(Promise.resolve(1)));`,
		`c.task((t) => { return t.suspend(Promise.resolve(1), (v) => t.suspend(Promise.resolve(v), (w) => w + 1)); });`,
		`c.task((t) => { return t.suspend(Promise.resolve(1), (v) => { return t.suspend(Promise.resolve(v)); }); });`,
		/* A branch, a fallback, or a cast still returns it. */
		`const s = c.signal(0); c.task((t) => (t.get(s) > 0 ? t.suspend(Promise.resolve(1)) : 5));`,
		`const s = c.signal(0); c.task((t) => t.get(s) || (t.suspend(Promise.resolve(1)) as any));`,
		`const s = c.signal(0); c.task((t) => { if (t.get(s)) return 1; return t.suspend(Promise.resolve(2))!; });`,
		/* A bound task's fn. */
		`const s = c.signal(0); c.task(s, (v, t) => t.suspend(Promise.resolve(v)));`,
		/* A spawn's and a post's return is ignored. */
		`c.spawn((sp) => { sp.suspend(Promise.resolve(1), () => {}); });`,
		`const ch = c.channel(0); c.post(ch, (p) => { p.suspend(Promise.resolve(1), (v) => { p.set(ch, v); }); });`,
		/* A helper, or a stored step, is left alone. */
		`function load(t) { t.suspend(Promise.resolve(1)); } c.task((t) => { load(t); });`,
		`c.task((t) => { const step = t.suspend(Promise.resolve(1)); return step; });`,
		/* A fn passed to a plain function call isn't a step. */
		`function wrap(a, f) { return f; } c.task((t) => { wrap(1, () => { t.suspend(Promise.resolve(1)); }); });`,
	],
	invalid: [
		{ code: `c.task((t) => { t.suspend(Promise.resolve(1)); });`, errors: statement },
		{ code: `const s = c.signal(0); c.task(s, (v, t) => { t.suspend(Promise.resolve(v)); });`, errors: statement },
		/* A step that continues the run without returning its step. */
		{ code: `c.task((t) => t.suspend(Promise.resolve(1), (v) => { t.suspend(Promise.resolve(v)); }));`, errors: statement },
		/* Both: the fn's and the step's. */
		{ code: `c.task((t) => { t.suspend(Promise.resolve(1), (v) => { t.suspend(Promise.resolve(v), () => 1); }); });`, errors: errors("statement", 2) },
		/* A branch left as a statement. */
		{ code: `const s = c.signal(0); c.task((t) => { if (t.get(s)) { t.suspend(Promise.resolve(1)); return; } return 2; });`, errors: statement },
		{ code: `c.root((r) => { r.task((t) => { (t.suspend(Promise.resolve(1)) as any); }); });`, errors: statement },
	],
});
