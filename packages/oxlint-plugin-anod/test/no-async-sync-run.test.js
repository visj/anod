import { run, errors } from "./_tester.js";

const async = errors("async");

run("no-async-sync-run", {
	valid: [
		/* Tasks, spawns and posts take time. */
		`c.task(async (t) => { await 1; return 1; }); c.spawn(async (sp) => { await 1; });`,
		`const s = c.signal(0); c.task(s, async (v, t) => v); c.spawn(s, async (v, sp) => {});`,
		`const ch = c.channel(0); c.post(ch, async (p) => { await 1; });`,
		/* Async code outside anod's runs. */
		`test("x", async () => { await 1; }); c.effect((e) => { setTimeout(async () => { await 1; }); });`,
	],
	invalid: [
		{ code: `c.effect(async (e) => { await 1; });`, errors: async },
		{ code: `const s = c.signal(0); c.effect(s, async (v, e) => {});`, errors: async },
		{ code: `c.compute(async (k) => 1);`, errors: async },
		{ code: `c.root(async (r) => {});`, errors: async },
		{ code: `c.mount("#a", async (r) => {});`, errors: async },
		{ code: `c.effect(function* (e) { yield 1; });`, errors: async },
		{ code: `c.effect((e) => { e.guard(async (g) => {}); });`, errors: async },
		{ code: `c.effect((e) => { e.batch(async (b) => {}); });`, errors: async },
		{ code: `c.root((r) => { r.cleanup(async () => {}); r.recover(async () => true); });`, errors: errors("async", 2) },
		{ code: `const run = async (e) => {}; c.effect(run);`, errors: async },
	],
});
