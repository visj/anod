import { run, errors } from "./_tester.js";

const assign = errors("assign");

run("no-context-escape", {
	valid: [
		/* Aliases and collections inside its fn. */
		`c.root((r) => { const a = r; let b; b = a; const list = [r]; list.push(r); const o = { r }; o.r = r; });`,
		`c.effect((e) => { [1].forEach(() => { const a = e; }); });`,
		/* Passed to a helper, called in the run. */
		`const s = c.signal(0); function read(x) { return x.get(s); } c.effect((e) => { read(e); });`,
		/* The global c can go anywhere. */
		`let g; g = c; const list = []; list.push(c); export const api = { c };`,
		/* A handle is not a context. */
		`let app; app = c.root((r) => {}); const all = []; all.push(c.effect((e) => {}));`,
		/* A value the context reads, stored outside: fine. */
		`const s = c.signal(0); let v; c.effect((e) => { v = e.get(s); });`,
		/* A closure over it, stored outside: allowed unless closures is on. */
		`const s = c.signal(0); let end; c.root((r) => { end = () => r.set(s, 1); });`,
		/* Returned from a nested fn, not from its own. */
		`c.root((r) => { const get = () => r; get(); });`,
	],
	invalid: [
		/* Into a variable declared outside its fn. */
		{ code: `let keep; c.root((r) => { keep = r; });`, errors: assign },
		{ code: `let keep; c.effect((e) => { keep = e; });`, errors: assign },
		{ code: `let keep; c.compute((k) => { keep = k; return 1; });`, errors: assign },
		{ code: `let keep; c.spawn(async (sp) => { keep = sp; });`, errors: assign },
		{ code: `let keep; const ch = c.channel(0); c.post(ch, (p) => { keep = p; });`, errors: assign },
		{ code: `let keep; c.effect((e) => { e.effect((e2) => { keep = e2; }); });`, errors: assign },
		/* Through an alias, or wrapped. */
		{ code: `let keep; c.root((r) => { const a = r; keep = a; });`, errors: assign },
		{ code: `let keep; c.root((r) => { keep = r as any; });`, errors: assign },
		{ code: `let keep; c.root((r) => { keep ??= r; });`, errors: assign },
		/* In a literal stored outside. */
		{ code: `let keep; c.root((r) => { keep = { ctx: r }; });`, errors: assign },
		{ code: `let keep; c.root((r) => { keep = [r]; });`, errors: assign },
		/* Onto an object or array that outlives the run. */
		{ code: `const store = {}; c.root((r) => { store.ctx = r; });`, errors: assign },
		{ code: `const store = { a: {} }; c.root((r) => { store.a.ctx = r; });`, errors: assign },
		{ code: `class A { m() { c.root((r) => { this.ctx = r; }); } }`, errors: assign },
		{ code: `const list = []; c.root((r) => { list.push(r); });`, errors: errors("store") },
		{ code: `const map = new Map(); c.root((r) => { map.set("k", r); });`, errors: errors("store") },
		{ code: `const set = new Set(); c.effect((e) => { set.add(e); });`, errors: errors("store") },
		/* Returned from the fn it is given to. */
		{ code: `c.compute((k) => k);`, errors: errors("return") },
		{ code: `c.compute((k) => { return k; });`, errors: errors("return") },
		{ code: `c.compute((k) => ({ k }));`, errors: errors("return") },
		/* Closures, when asked for. */
		{ code: `const s = c.signal(0); let end; c.root((r) => { end = () => r.set(s, 1); });`, options: [{ closures: true }], errors: errors("closure") },
		{ code: `const s = c.signal(0); const api = {}; c.effect((e) => { api.read = () => e.get(s); });`, options: [{ closures: true }], errors: errors("closure") },
	],
});
