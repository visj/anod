import { run, errors } from "./_tester.js";

const outside = errors("outside");
const viaCall = errors("viaCall");

run("no-foreign-root-context", {
	valid: [
		/* Anywhere in its tree: its effects, computes, tasks, posts, scopes. */
		`const s = c.signal(0); c.root((r) => { r.effect((e) => { r.set(s, 1); }); });`,
		`const s = c.signal(0); c.root((r) => { const k = r.compute((k) => r.get(s)); r.get(k); });`,
		`const s = c.signal(0); c.root((r) => { r.effect((e) => { e.effect((e2) => { e2.task(async (t) => { r.set(s, 1); }); }); }); });`,
		`const ch = c.channel(0); c.root((r) => { r.post(ch, (p) => { r.set(ch, 1); }); });`,
		`const s = c.signal(0); c.mount("#app", (r) => { r.html("#v", s, (sc) => { r.set(s, 1); sc.effect((e) => { r.set(s, 2); }); }); });`,
		/* Its own hooks and handlers. */
		`const s = c.signal(0); c.root((r) => { r.cleanup(() => r.set(s, 1)); r.recover(() => { r.set(s, 2); return true; }); });`,
		/* A listener made in its fn, called outside any run. */
		`const s = c.signal(0); let end; c.root((r) => { end = () => r.set(s, 1); }); end();`,
		/* A closure called inside its own tree. */
		`const s = c.signal(0); c.root((r) => { const write = () => r.set(s, 1); r.effect((e) => { write(); }); });`,
		/* Methods the development build doesn't check. */
		`const s = c.signal(0); c.root((r) => { r.root((r2) => { r.peek(s); r.is(1); }); });`,
		/* Its own context in a nested root: fine. */
		`const s = c.signal(0); c.root((r) => { r.root((r2) => { r2.set(s, 1); }); });`,
		/* A root made through a root's, an effect's or a scope's context is in its maker's tree. */
		`const s = c.signal(0); c.root((r) => { r.root((r2) => { r.set(s, 1); }); });`,
		`const s = c.signal(0); c.root((r) => { r.root((r2) => { r2.effect((e) => { r.get(s); }); }); });`,
		`const s = c.signal(0); c.root((r) => { r.effect((e) => { e.root((r2) => { r.set(s, 1); }); }); });`,
		`const s = c.signal(0); c.root((r) => { r.mount("#a", (m) => { r.set(s, 1); }); });`,
		`const s = c.signal(0); function write(x) { x.set(s, 1); } c.root((r) => { r.root((r2) => { write(r); }); });`,
		`const s = c.signal(0); c.mount("#app", (r) => { r.html("#v", s, (sc) => { sc.root((x) => { sc.set(s, 1); }); }); });`,
	],
	invalid: [
		/* A root made in a post's run is a tree of its own. */
		{ code: `const s = c.signal(0); const ch = c.channel(0); c.root((r) => { r.post(ch, (p) => { p.root((r2) => { r2.effect((e) => { r.set(s, 1); }); }); }); });`, errors: outside },
		/* A closure of one tree, called from a run of another. */
		{ code: `const s = c.signal(0); let end; c.root((r) => { end = () => r.set(s, 1); }); c.root((r2) => { r2.effect((e) => { end(); }); });`, errors: viaCall },
		{ code: `const s = c.signal(0); let make; c.root((r) => { make = () => r.effect(() => {}); }); c.effect((e) => { make(); });`, errors: viaCall },
		/* A helper passed another tree's root context. */
		{ code: `const s = c.signal(0); function write(x) { x.set(s, 1); } let keep; c.root((r) => { keep = r; }); c.root((r2) => { write(keep); });`, errors: viaCall },
		/* A kept root context, used straight from another tree's run. */
		{ code: `const s = c.signal(0); let keep; c.root((r) => { keep = r; }); c.effect((e) => { keep.set(s, 1); });`, errors: outside },
	],
});
