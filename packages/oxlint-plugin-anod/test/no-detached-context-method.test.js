import { run, errors } from "./_tester.js";

const detached = errors("detached");
const destructure = errors("destructure");

run("no-detached-context-method", {
	valid: [
		`const s = c.signal(0); c.set(s, 1); c.effect((e) => { e.get(s); e?.set(s, 2); });`,
		/* bind, call and apply keep the context. */
		`const set = c.set.bind(c); c.get.call(c, s); c.peek.apply(c, [s]);`,
		`if (typeof c.post === "function") {}`,
		/* Not a context. */
		`const obj = { set() {} }; const f = obj.set; const { get } = new Map();`,
		/* A property that isn't a method. */
		`const x = c.foo;`,
	],
	invalid: [
		{ code: `const set = c.set;`, errors: detached },
		{ code: `c.effect((e) => { const get = e.get; get(s); });`, errors: detached },
		{ code: `c.effect((e) => { [s].forEach(e.get); });`, errors: detached },
		{ code: `c.effect((e) => { expect(e.fatal).toBeDefined(); });`, errors: detached },
		{ code: `const { set, get } = c;`, errors: destructure },
		{ code: `c.root((r) => { const { effect } = r; effect(() => {}); });`, errors: destructure },
		{ code: `c.effect(({ get }) => { get(s); });`, errors: destructure },
		{ code: `c.effect(s, (v, { set }) => { set(s, 1); });`, errors: destructure },
		{ code: `c.effect((e) => { e.guard(({ set }) => { set(s, 1); }); });`, errors: destructure },
		{ code: `let set; ({ set } = c);`, errors: destructure },
	],
});
