/**
 * Parity with anod's development build: each snippet runs against the
 * sources (the development build), and what its checks throw decides
 * what the rules must report. INSIDE is no-global-context-in-run, OUTER
 * no-outer-context, OUTSIDE no-foreign-root-context; a snippet that runs
 * clean must be clean for all three.
 *
 * Skipped outside the anod repository, where there are no sources.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { run } from "./_tester.js";
import { devThrows } from "./_parity.js";

const SRC = fileURLToPath(new URL("../../../src/index.js", import.meta.url));

/** [name, code]: plain JS, the global c in scope. */
const CASES = [
 ["root fn global set", `const s = c.signal(0); c.root((r) => { c.set(s, 1); });`],
 ["effect global get", `const s = c.signal(0); c.effect((e) => { c.get(s); });`],
 ["compute global get read", `const s = c.signal(0); c.effect((e) => { const x = e.compute((cc) => c.get(s)); e.get(x); });`],
 ["root cleanup global", `const s = c.signal(0); const r = c.root((r) => { r.cleanup(() => { c.set(s, 1); }); }); c.dispose(r);`],
 ["recover global", `const s = c.signal(0); c.root((r) => { r.recover(() => { c.set(s, 2); return true; }); r.effect((e) => { throw new Error("x"); }); });`],
 ["guard global", `const s = c.signal(0); c.effect((e) => { e.guard((g) => { c.set(s, 1); }); });`],
 ["forEach global", `const s = c.signal(0); c.effect((e) => { [1].forEach(() => c.get(s)); });`],
 ["helper global", `const s = c.signal(0); function h() { return c.get(s); } c.effect((e) => { h(); });`],
 ["subscribe global", `const s = c.signal(0); const t = c.signal(0); c.subscribe(s, (v) => { c.set(t, v); }); c.set(s, 1);`],
 ["peek global in effect", `const s = c.signal(0); c.effect((e) => { c.peek(s); });`],
 ["task global", `const s = c.signal(0); c.effect((e) => { const t = e.task((tc) => c.get(s)); e.get(t); });`],
 ["post global", `const ch = c.channel(0); c.post(ch, (p) => { c.set(ch, 1); });`],
 ["outer effect in effect", `const s = c.signal(0); c.effect((e) => { e.effect((e2) => { e.get(s); }); });`],
 ["outer compute read", `const s = c.signal(0); c.effect((e) => { const x = e.compute(() => e.get(s)); e.get(x); });`],
 ["alias outer", `const s = c.signal(0); c.effect((e) => { const a = e; e.effect(() => { a.get(s); }); });`],
 ["ternary alias outer", `const s = c.signal(0); c.effect((e) => { const a = s ? e : e; e.effect((e2) => { a.get(s); }); });`],
 ["helper param outer", `const s = c.signal(0); function h(x) { x.get(s); } c.effect((e) => { e.effect((e2) => { h(e); }); });`],
 ["helper param ok", `const s = c.signal(0); function h(x) { x.get(s); } c.effect((e) => { e.effect((e2) => { h(e2); }); h(e); });`],
 ["closure outer", `const s = c.signal(0); c.effect((e) => { const f = () => e.get(s); e.effect((e2) => { f(); }); });`],
 ["root in effect uses e", `const s = c.signal(0); c.effect((e) => { e.root((r) => { e.get(s); }); });`],
 ["post in effect uses e", `const ch = c.channel(0); c.effect((e) => { e.post(ch, (p) => { e.set(ch, 1); }); });`],
 ["guard uses e", `const s = c.signal(0); c.effect((e) => { e.guard((g) => { e.set(s, 1); }); });`],
 ["batch uses e", `const s = c.signal(0); c.effect((e) => { e.batch((b) => { e.set(s, 1); }); });`],
 ["cleanup uses e", `const s = c.signal(0); const h = c.effect((e) => { e.cleanup(() => { e.set(s, 1); }); }); c.dispose(h);`],
 ["nested root uses r", `const s = c.signal(0); c.root((r) => { r.root((r2) => { r.set(s, 1); }); });`],
 ["root ctx in its effect", `const s = c.signal(0); c.root((r) => { r.effect((e) => { r.set(s, 1); }); });`],
 ["root ctx in its compute", `const s = c.signal(0); c.root((r) => { const x = r.compute((cc) => r.get(s)); r.get(x); });`],
 ["root ctx in its post", `const ch = c.channel(0); c.root((r) => { r.post(ch, (p) => { r.set(ch, 1); }); });`],
 ["root ctx deep", `const s = c.signal(0); c.root((r) => { r.effect((e) => { e.effect((e2) => { r.get(s); }); }); });`],
 ["kept root other tree", `const s = c.signal(0); let end; c.root((r) => { end = () => r.set(s, 1); }); c.root((r2) => { r2.effect((e) => { end(); }); });`],
 ["kept root at idle", `const s = c.signal(0); let end; c.root((r) => { end = () => r.set(s, 1); }); end();`],
 ["root compute inside effect", `const s = c.signal(0); c.root((r) => { r.effect((e) => { const x = r.compute((cc) => cc.get(s)); e.get(x); }); });`],
 ["root cleanup uses r", `const s = c.signal(0); const h = c.root((r) => { r.cleanup(() => { r.set(s, 1); }); }); c.dispose(h);`],
 ["root handle cleanup global", `const s = c.signal(0); const h = c.root((r) => {}); h.cleanup(() => { c.set(s, 1); }); c.dispose(h);`],
 ["iife global in run", `const s = c.signal(0); c.effect((e) => { (() => c.get(s))(); });`],
 ["batch global at idle", `const s = c.signal(0); c.batch(() => { c.set(s, 1); });`],
 ["guard via param g", `const s = c.signal(0); c.effect((e) => { e.guard((g) => { g.set(s, 1); }); });`],
 ["outer in guard of inner", `const s = c.signal(0); c.effect((e) => { e.effect((e2) => { e2.guard((g) => { e.set(s, 1); }); }); });`],
 ["spawn global", `const s = c.signal(0); c.spawn((sp) => { c.get(s); });`],
 ["touch updater global in run", `const s = c.signal({}); c.effect((e) => { e.touch(s, () => { c.peek(s); c.get(s); }); });`],
 ["set updater global in run", `const s = c.signal(0); c.effect((e) => { e.set(s, (v) => c.get(s)); });`],
 ["two helpers chain", `const s = c.signal(0); function a() { return c.get(s); } function b() { return a(); } c.effect((e) => { b(); });`],
 ["helper passed by name to forEach", `const s = c.signal(0); function a() { return c.get(s); } c.effect((e) => { [1].forEach(a); });`],
 ["bound effect outer", `const s = c.signal(0); c.effect((e) => { e.effect(s, (v, e2) => { e.get(s); }); });`],
 ["bound compute outer", `const s = c.signal(0); c.effect((e) => { const x = e.compute(s, (v, cc) => { e.get(s); return v; }); e.get(x); });`],
 ["spawn ctx in step", `const s = c.signal(0); c.spawn((sp) => { sp.suspend(1, (v) => { sp.set(s, v); }); });`],
 ["global in step", `const s = c.signal(0); c.spawn((sp) => { sp.suspend(1, (v) => { c.set(s, v); }); });`],
 ["global in suspend setup", `const s = c.signal(0); c.spawn((sp) => { sp.suspend((res) => { c.set(s, 1); res(1); }); });`],
 ["effect ctx in root's post outer", `const ch = c.channel(0); c.root((r) => { r.effect((e) => { r.post(ch, (p) => { e.set(ch, 1); }); }); });`],
 ["two roots via param helper", `const s = c.signal(0); function h(x) { x.set(s, 1); } c.root((r) => { r.root((r2) => { h(r); }); });`],
];

/**
 * Where the rules see more than the development build can: it checks
 * the run stack when a method is called, the rules see the code.
 */
const STRICTER = [
	/* The guard runs at the flush, when the outer run is no longer on the
	 * stack: the outer context is still the wrong one. */
	["outer in guard of inner", "no-outer-context"],
];

const RULES = { inside: "no-global-context-in-run", outer: "no-outer-context", outside: "no-foreign-root-context" };

if (!existsSync(SRC)) {
	test.skip("parity with the development build (no anod sources)", () => {});
} else {
	const anod = await import(SRC);
	const stricter = new Map(STRICTER);
	for (const rule of Object.values(RULES)) {
		const valid = [];
		const invalid = [];
		for (const [name, code] of CASES) {
			const thrown = devThrows(anod, code);
			const expected = thrown === null ? stricter.get(name) : RULES[thrown];
			if (expected === rule) invalid.push({ code, errors: 1 });
			else valid.push(code);
		}
		run(rule, { valid, invalid });
	}
}
