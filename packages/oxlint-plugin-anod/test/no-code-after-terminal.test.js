import { run, errors } from "./_tester.js";

const after = errors("after");

run("no-code-after-terminal", {
	valid: [
		/* Returned, or the last thing the fn does. */
		`const s = c.signal(0); c.compute((cc) => { if (cc.get(s) < 0) return cc.reject("neg"); return cc.get(s); });`,
		`const s = c.signal(0); c.compute((cc) => (cc.get(s) < 0 ? cc.reject("neg") : cc.get(s)));`,
		`const s = c.signal(0); c.compute((cc) => { cc.get(s); cc.reject("neg"); });`,
		/* A bare return after it. */
		`const s = c.signal(0); c.compute((cc) => { if (cc.get(s) < 0) { cc.reject("neg"); return; } return cc.get(s); });`,
		/* The end of a branch that ends the fn. */
		`const s = c.signal(0); c.compute((cc) => { if (cc.get(s) < 0) { cc.reject("neg"); } else { return 1; } });`,
		/* c.pending() in a compute, a bound compute and a draft. */
		`const t = c.task(() => Promise.resolve(1)); c.compute((cc) => { const v = cc.get(t); if (cc.loading()) return cc.pending(); return v; });`,
		`const t = c.task(() => Promise.resolve(1)); c.compute(t, (v, cc) => { if (cc.loading()) { cc.pending(); return; } return v; });`,
		`const t = c.task(() => Promise.resolve(1)); c.draft((cc) => { cc.get(t); cc.pending(); });`,
		/* A task's reject and suspend, returned, in the fn and in a step. */
		`c.task((t) => t.suspend(Promise.resolve(1), (v) => (v < 0 ? t.reject(v) : v)));`,
		`c.task((t) => { return t.suspend(Promise.resolve(1)); });`,
		/* A spawn's and a post's suspend as their last statement. */
		`c.spawn((sp) => { sp.suspend(Promise.resolve(1), () => {}); });`,
		`const ch = c.channel(0); c.post(ch, (p) => { p.suspend(Promise.resolve(1), (v) => { p.set(ch, v); }); });`,
		/* A reject in a callback ends that callback: the plugin can't follow further. */
		`const s = c.signal([1]); c.compute((cc) => { cc.get(s).forEach((x) => { if (x < 0) cc.reject(x); }); return 1; });`,
		/* Methods of the same name on other things are left alone. */
		`const api = { reject(x) {}, pending() {} }; c.compute(() => { api.reject(1); api.pending(); return 1; });`,
		/* reject is no effect's: no-unavailable-context-method reports it, not this rule. */
		`c.effect((e) => { e.reject(1); e.get(c.signal(0)); });`,
	],
	invalid: [
		/* A value returned after it is dropped. */
		{ code: `const s = c.signal(0); c.compute((cc) => { cc.reject("x"); return 5; });`, errors: after },
		{ code: `const s = c.signal(0); c.compute((cc) => { cc.get(s); cc.pending(); return cc.get(s); });`, errors: after },
		/* Code after it, in the fn or after the block it ends. */
		{ code: `const s = c.signal(0); c.compute((cc) => { if (cc.get(s) < 0) { cc.reject("neg"); } return cc.get(s); });`, errors: after },
		{ code: `const s = c.signal(0); c.compute(s, (v, cc) => { if (v < 0) cc.reject("neg"); return v; });`, errors: after },
		{ code: `const s = c.signal(0); c.draft((cc) => { cc.pending(); console.log(cc.get(s)); });`, errors: after },
		/* The next turn of a loop. */
		{ code: `const s = c.signal([1]); c.compute((cc) => { for (const x of cc.get(s)) { if (x < 0) { cc.reject(x); } } });`, errors: after },
		/* A task's reject in its fn and in a step. */
		{ code: `c.task((t) => { t.reject("x"); return 1; });`, errors: after },
		{ code: `c.task((t) => t.suspend(Promise.resolve(1), (v) => { t.reject(v); return v; }));`, errors: after },
		/* Code after a suspend runs before its step, not after it. */
		{ code: `const log = []; c.spawn((sp) => { sp.suspend(Promise.resolve(1), () => {}); log.push("after"); });`, errors: after },
		{ code: `c.task((t) => { const step = t.suspend(Promise.resolve(1)); t.suspend(Promise.resolve(2)); return step; });`, errors: after },
		/* Through an alias, and in a root's compute. */
		{ code: `c.root((r) => { r.compute((cc) => { const k = cc; k.reject(1); return 2; }); });`, errors: after },
		{ code: `c.compute((cc) => { (cc.reject(1) as any); return 2; });`, errors: after },
	],
});
