import { run, errors } from "./_tester.js";

const missing = errors("missing");

run("no-unavailable-context-method", {
	valid: [
		`c.task((t) => t.suspend(1)); c.spawn((sp) => { sp.suspend(1); sp.revoke(() => {}); });`,
		`const ch = c.channel(0); c.post(ch, (p) => { p.suspend(1); });`,
		`c.root((r) => { r.recover(() => true); r.cleanup(() => {}); });`,
		`c.effect((e) => { e.defer(() => {}); e.shield(); });`,
		`c.task((t) => { t.revoke(() => {}); }); c.spawn((sp) => { sp.revoke(() => {}); });`,
		`const s = c.signal(0); c.compute((k) => { k.equal(true); k.reject(1); k.defer(() => {}); return k.get(s); });`,
		`const s = c.signal(0); c.draft((k) => { if (k.loading()) return k.pending(); return k.get(s); });`,
		/* A bound effect has get(); a bound compute or task doesn't. */
		`const s = c.signal(0); c.effect(s, (v, e) => { e.get(s); });`,
		/* Unknown kind: a helper's parameter. */
		`function f(x) { x.suspend(1); }`,
	],
	invalid: [
		{ code: `c.effect((e) => { e.suspend(1); });`, errors: missing },
		{ code: `c.compute((k) => { k.suspend(1); });`, errors: missing },
		{ code: `c.root((r) => { r.suspend(1); });`, errors: missing },
		{ code: `c.suspend(1);`, errors: missing },
		{ code: `c.task((t) => { t.recover(() => true); });`, errors: missing },
		{ code: `c.effect((e) => { e.reject(1); });`, errors: missing },
		{ code: `c.task((t) => { t.pending(); });`, errors: missing },
		{ code: `c.effect((e) => { e.pending(); });`, errors: missing },
		{ code: `c.root((r) => { r.defer(() => {}); });`, errors: missing },
		{ code: `c.effect((e) => { e.revoke(() => {}); });`, errors: missing },
		{ code: `c.compute((k) => { k.revoke(() => {}); return 0; });`, errors: missing },
		{ code: `c.cleanup(() => {}); c.recover(() => true);`, errors: errors("missing", 2) },
		{ code: `const ch = c.channel(0); c.post(ch, (p) => { p.get(ch); p.cleanup(() => {}); });`, errors: errors("missing", 2) },
		{ code: `const s = c.signal(0); c.compute(s, (v, k) => k.get(s));`, errors: missing },
		{ code: `const s = c.signal(0); c.task(s, (v, t) => t.get(s));`, errors: missing },
	],
});
