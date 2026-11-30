import { run, errors } from "./_tester.js";

const missing = errors("missing");

run("no-unavailable-context-method", {
	valid: [
		`c.task((t) => t.suspend(1)); c.spawn((sp) => { sp.suspend(1); sp.current(); });`,
		`const ch = c.channel(0); c.post(ch, (p) => { p.suspend(1); });`,
		`c.root((r) => { r.fatal(1); r.recover(() => true); r.cleanup(() => {}); });`,
		`c.effect((e) => { e.fatal(1); e.finalize(() => {}); e.guard(() => {}); e.shield(); e.controller(); });`,
		`const s = c.signal(0); c.compute((k) => { k.equal(true); k.refuse(1); k.finalize(() => {}); return k.get(s); });`,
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
		{ code: `c.effect((e) => { e.current(); });`, errors: missing },
		{ code: `c.compute((k) => { k.fatal(1); });`, errors: missing },
		{ code: `c.task((t) => { t.recover(() => true); });`, errors: missing },
		{ code: `c.effect((e) => { e.refuse(1); });`, errors: missing },
		{ code: `c.root((r) => { r.finalize(() => {}); r.guard(() => {}); });`, errors: errors("missing", 2) },
		{ code: `c.cleanup(() => {}); c.recover(() => true);`, errors: errors("missing", 2) },
		{ code: `const ch = c.channel(0); c.post(ch, (p) => { p.get(ch); p.cleanup(() => {}); });`, errors: errors("missing", 2) },
		{ code: `const s = c.signal(0); c.compute(s, (v, k) => k.get(s));`, errors: missing },
		{ code: `const s = c.signal(0); c.task(s, (v, t) => t.get(s));`, errors: missing },
	],
});
