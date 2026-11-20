import { describe, test, expect } from "#test-runner";
import * as anod from "#anod";
import * as internal from "#anod-internal";
import { signal, c, REFUSE } from "#anod";
import { Defect } from "#anod-internal";
import path from "node:path";
import ts from "typescript";

const typesDir = path.resolve(import.meta.dirname, "../types");
const indexPath = path.join(typesDir, "index.d.ts");
const internalPath = path.join(typesDir, "internal.d.ts");
const checkPath = path.join(typesDir, "__check__.ts");

/**
 * Type-checks the declarations, plus an optional virtual source file that
 * imports from them, and returns the program, its diagnostics, and the
 * 0-based line in the source file of each diagnostic (-1 elsewhere).
 * @param {string=} source
 */
function compile(source) {
    const options = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2020, lib: ["lib.es2020.d.ts", "lib.dom.d.ts"] };
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (fileName, version, ...rest) => {
        if (source !== void 0 && path.resolve(fileName) === checkPath) {
            return ts.createSourceFile(fileName, source, version);
        }
        return getSourceFile.call(host, fileName, version, ...rest);
    };
    const roots = source !== void 0 ? [indexPath, internalPath, checkPath] : [indexPath, internalPath];
    const program = ts.createProgram(roots, options, host);
    const all = ts.getPreEmitDiagnostics(program);
    const diagnostics = all.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    const lines = all.map((d) =>
        d.file !== void 0 && path.resolve(d.file.fileName) === checkPath
            ? d.file.getLineAndCharacterOfPosition(d.start).line
            : -1
    );
    return { program, diagnostics, lines };
}

/**
 * The names a declaration file exports as values. Types, and names
 * re-exported with `export type`, are not part of the module's value.
 * @param {ts.Program} program
 * @param {string} file
 */
function declaredValues(program, file) {
    const checker = program.getTypeChecker();
    const source = program.getSourceFile(file);
    const module = checker.getTypeOfSymbolAtLocation(checker.getSymbolAtLocation(source), source);
    return checker.getPropertiesOfType(module).map((symbol) => symbol.name).sort();
}

describe("declarations", () => {
    test("type-check cleanly", () => {
        expect(compile().diagnostics).toEqual([]);
    });

    test("declare exactly what anod exports", () => {
        expect(declaredValues(compile().program, indexPath)).toEqual(Object.keys(anod).sort());
    });

    test("declare exactly what anod/internal exports", () => {
        expect(declaredValues(compile().program, internalPath)).toEqual(Object.keys(internal).sort());
    });

    test("anod exposes nodes as interfaces only", () => {
        const { diagnostics } = compile(`
            import { Effect } from "./index.js";
            const E = Effect;
        `);
        expect(diagnostics.length).toBe(1);
        expect(diagnostics[0].includes("exported using 'export type'")).toBe(true);
    });

    test("anod/internal declares the constructors", () => {
        const { diagnostics } = compile(`
            import { Compute, Effect, Action, Root, connect, addOwned, startEffect, signal } from "./internal.js";
            const s = signal(1);
            const owner = new Root();
            const node = new Effect(0, (v: number, c) => {}, s, owner);
            connect(s, node);
            addOwned(owner, node);
            startEffect(node);
            const k: Compute<string> = new Compute((v: number, c) => String(v), 0, s);
            function Derived(this: Effect) {
                Effect.call(this, 0, (c) => { c.val(s); }, null, null);
            }
            Derived.prototype = Object.create(Effect.prototype);
            const act = new Action(0, (v: number, c) => { c.is(0 as any); }, s, owner);
            connect(s, act);
            addOwned(owner, act);
            startEffect(act);
        `);
        expect(diagnostics).toEqual([]);
    });

    test("rejected() is typed as returning the error", () => {
        const { diagnostics } = compile(`
            import type { Context, Defect } from "./index.js";
            type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
            const ok: Equal<ReturnType<Context["rejected"]>, Defect | null> = true;
        `);
        expect(diagnostics).toEqual([]);
    });

    test("options, states and Defect types type-check where they belong", () => {
        const { diagnostics } = compile(`
            import { c, signal, root, STABLE, WEAK, EAGER, DEFER, DISPOSED, LOADING, ERROR, TRACKING, REFUSE, PANIC, Fatal } from "./index.js";
            import type { Defect } from "./index.js";
            const s = signal(1);
            const n = c.compute((cx) => cx.val(s), void 0, STABLE);
            c.compute((cx) => cx.val(s), void 0, WEAK);
            c.compute((cx) => cx.val(s), void 0, EAGER);
            c.effect(s, (v, cx) => { cx.is(TRACKING); }, DEFER);
            c.spawn(async (cx) => { cx.is(LOADING); }, STABLE);
            c.task(async (cx) => 1, void 0, EAGER);
            const a = c.action((cx) => { cx.set(s, cx.val(s) + 1); cx.pending(n); cx.rejected(n); cx.is(TRACKING); }, STABLE);
            c.action(s, (v: number, cx) => { cx.set(s, v); }, DEFER);
            c.action(s, (v, cx, args: string) => {}, DEFER, "x");
            root((cx) => cx.action((cx) => {}));
            a.is(DISPOSED);
            a.dispose();
            n.is(TRACKING);
            n.is(WEAK);
            n.is(DEFER);
            n.is(LOADING);
            s.is(ERROR);
            root((cx) => cx.is(DISPOSED));
            const d = c.compute((cx) => cx.rejected(n)).get();
            if (d !== null && d.type === REFUSE) {}
            c.compute((cx) => cx.refuse(new Error("x")));
            c.compute((cx) => { cx.panic("x"); });
            c.task(async (cx) => { cx.panic("x"); });
            c.action((cx) => { cx.panic("x"); });
            root((cx) => {
                cx.recover((e: Defect) => {
                    if (e.type === PANIC) {
                        return;
                    }
                    cx.fatal(e);
                });
                cx.effect((cx) => { cx.panic("x"); });
                cx.spawn(async (cx) => { cx.fatal("x"); });
                cx.panic("x");
            });
            try { s.set(2); } catch (e) { if (e instanceof Fatal) { const errors: unknown[] = e.errors; } }
            if (REFUSE === PANIC) {}
        `);
        expect(diagnostics).toEqual([]);
    });

    test("misused options, states and Defect types are compile errors", () => {
        const cases = [
            "c.compute(() => 1, void 0, ERROR);",
            "c.effect(() => {}, LOADING);",
            "c.effect(() => {}, WEAK);",
            "c.spawn(async () => {}, EAGER);",
            "c.compute(() => 1, void 0, STABLE | WEAK);",
            "c.compute(() => 1, void 0, 2048);",
            "n.is(REFUSE);",
            "n.is(STABLE);",
            "c.compute(() => 1, void 0, TRACKING);",
            "n.is(LOADING | ERROR);",
            "if (d.type === ERROR) {}",
            "new Defect('x', PANIC);",
            "new Fatal();",
            "c.panic('x');",
            "c.recover(() => {});",
            "c.compute((cx) => { cx.fatal('x'); });",
            "c.compute((cx) => { cx.recover(() => {}); });",
            "c.effect((cx) => { cx.refuse('x'); });",
            "c.action((cx) => { cx.fatal('x'); });",
            "c.action((cx) => { cx.refuse('x'); });",
            "n.stable();",
            "n.weak();",
            "n.eager();",
            "n.disposed;",
            "n.loading;",
            "n.error;",
            "c.action(() => {}, WEAK);",
            "c.action(() => {}, LOADING);",
            "c.action((cx) => { cx.cleanup(() => {}); });",
            "c.action((cx) => { cx.recover(() => true); });",
            "c.action(n, (v, cx) => { cx.finalize(() => {}); });",
            "c.action((cx) => { cx.effect(() => {}); });",
            "c.action((cx) => { cx.controller(); });",
            "c.action(() => {}).pause();",
            "c.action(() => {}).cleanup(() => {});"
        ];
        const header = [
            `import { c, STABLE, WEAK, EAGER, LOADING, ERROR, TRACKING, REFUSE, PANIC, Defect, Fatal } from "./index.js";`,
            "const n = c.compute(() => 1);",
            `declare const d: import("./index.js").Defect;`
        ];
        /** One program for all the cases: each sits on its own line, in its own block. */
        const { lines } = compile(header.concat(cases.map((line) => `{ ${line} }`)).join("\n"));
        const errors = cases.map((line, i) => [line, lines.filter((l) => l === header.length + i).length]);
        expect(errors).toEqual(cases.map((line) => [line, 1]));
        expect(lines.length).toBe(cases.length);
    });

    test("rejected() returns the error at runtime", () => {
        const s1 = signal(1);
        const c1 = c.compute((cx) => {
            const v = cx.val(s1);
            return v > 10 ? cx.refuse("too large") : v;
        });
        let err;
        const c2 = c.compute((cx) => {
            err = cx.rejected(c1);
            return 0;
        });
        c2.get();
        expect(err).toBe(null);
        s1.set(20);
        c2.get();
        expect(err).toEqual(new Defect("too large", REFUSE));
    });
});
