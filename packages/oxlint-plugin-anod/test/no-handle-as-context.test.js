import { run, errors } from "./_tester.js";

const handle = errors("handle");

run("no-handle-as-context", {
	valid: [
		`const app = c.root((r) => {}); app.is(1); app.recover(() => true); app.cleanup(() => {}); c.dispose(app);`,
		`const e = c.effect((e) => {}); e.is(1); c.dispose(e);`,
		`const sp = c.spawn(async () => {}); sp.cleanup(() => {});`,
		/* A compute and a task are senders, not handles of a tree. */
		`const k = c.compute(() => 1); c.get(k);`,
	],
	invalid: [
		{ code: `const app = c.root((r) => {}); app.effect(() => {});`, errors: handle },
		{ code: `const app = c.root((r) => {}); app.set(s, 1);`, errors: handle },
		{ code: `const app = c.root((r) => {}); app.fatal("x");`, errors: handle },
		{ code: `let app; app = c.root((r) => {}); (app as any).compute(() => 1);`, errors: handle },
		{ code: `const e = c.effect((e) => {}); e.get(s);`, errors: handle },
		{ code: `const sp = c.spawn(async () => {}); sp.suspend(1);`, errors: handle },
		{ code: `const m = c.mount("#app", (r) => {}); m.html("#a", () => "x");`, errors: handle },
	],
});
