import { describe, test, expect, errorsOf } from "#test-runner";
import * as anod from "#anod";
import * as internal from "#anod-internal";
import * as core from "#anod-core";
import * as async from "#anod-async";
import { c } from "#anod";
import { Defect } from "#anod-internal";
import path from "node:path";
import ts from "typescript";

const typesDir = path.resolve(import.meta.dirname, "../types");
const indexPath = path.join(typesDir, "index.d.ts");
const internalPath = path.join(typesDir, "internal.d.ts");
const corePath = path.join(typesDir, "core.d.ts");
const asyncPath = path.join(typesDir, "async.d.ts");
const checkPath = path.join(typesDir, "__check__.ts");

/**
 * Type-checks the declarations, plus an optional virtual source file that
 * imports from them, and returns the program, its diagnostics, and the
 * 0-based line in the source file of each diagnostic (-1 elsewhere).
 * @param {string=} source
 */
function compile(source?: string, entries?: string[]) {
    const options = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2020, lib: ["lib.es2020.d.ts", "lib.dom.d.ts"] };
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile;
    host.getSourceFile = (fileName, version, ...rest) => {
        if (source !== void 0 && path.resolve(fileName) === checkPath) {
            return ts.createSourceFile(fileName, source, version);
        }
        return getSourceFile.call(host, fileName, version, ...rest);
    };
    entries = entries || [indexPath, corePath, asyncPath, internalPath];
    const roots = source !== void 0 ? [...entries, checkPath] : entries;
    const program = ts.createProgram(roots, options, host);
    const all = ts.getPreEmitDiagnostics(program);
    const diagnostics = all.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    const lines = all.map((d) =>
        d.file !== void 0 && path.resolve(d.file.fileName) === checkPath
            ? d.file.getLineAndCharacterOfPosition(d.start!).line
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
function declaredValues(program: ts.Program, file: string) {
    const checker = program.getTypeChecker();
    const source = program.getSourceFile(file)!;
    const module = checker.getTypeOfSymbolAtLocation(checker.getSymbolAtLocation(source)!, source);
    return checker.getPropertiesOfType(module).map((symbol) => symbol.name).sort();
}

describe("declarations", () => {
    test("type-check cleanly", () => {
        expect(compile().diagnostics).toEqual([]);
    });

    test("declare exactly what anod exports", () => {
        expect(declaredValues(compile().program, indexPath)).toEqual(Object.keys(anod).sort());
    });

    test("anod/core alone has no async methods: anod/async adds them", () => {
        const source = `
            import { c } from "./core.js";
            c.task((cx) => Promise.resolve(1));
            c.spawn((cx) => {});
            c.post;
            c.compute((cx) => cx.channel(0));
            c.root((cx) => cx.spawn((sx) => sx.shield()));
            c.compute((cx) => cx.get(c.compute(() => 1)));
        `;
        const alone = compile(source, [corePath]).lines;
        expect([...new Set(alone.filter((line) => line >= 0))].sort()).toEqual([2, 3, 4, 5, 6]);
        const withAsync = compile(source + `\n            import "./async.js";`, [corePath]).diagnostics;
        expect(withAsync).toEqual([]);
    });

    test("declare exactly what anod/core exports", () => {
        expect(declaredValues(compile().program, corePath)).toEqual(Object.keys(core).sort());
    });

    test("declare exactly what anod/async exports", () => {
        expect(declaredValues(compile().program, asyncPath)).toEqual(Object.keys(async).sort());
    });

    test("anod exports anod/core and anod/async together", () => {
        expect(Object.keys(anod).sort()).toEqual([...Object.keys(core), ...Object.keys(async)].sort());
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

    test("anod and anod/core export Writable and Draft: what c.set() takes", () => {
        const { diagnostics } = compile(`
            import { c, type Writable, type Signal, type Compute, type Draft, type ReadonlySignal } from "./index.js";
            import type { Writable as CoreWritable } from "./core.js";
            import type { Task, Channel } from "./async.js";
            function reset<T>(node: Writable<T>, value: T): void { c.set(node, value); }
            declare const s: Signal<number>, l: Draft<number>, k: Compute<number>, t: Task<number>, ch: Channel<number>;
            reset(s, 1); reset(l, 1); reset(ch, 1);
            const w: CoreWritable<number> = s;
            declare const r: ReadonlySignal<number>;
            // @ts-expect-error a readonly signal isn't writable
            reset(r, 1);
            // @ts-expect-error only a draft is a writable compute
            reset(k, 1);
            // @ts-expect-error a task is never writable
            reset(t, 1);
        `);
        expect(diagnostics).toEqual([]);
    });

    test("anod/internal declares the constructors", () => {
        const { diagnostics } = compile(`
            import { c, Compute, Effect, Subscribe, Root, connect, addOwned, startEffect } from "./internal.js";
            const s = c.signal(1);
            const owner = new Root(null, -1);
            const node = new Effect(0, (v: number, c) => {}, s, owner);
            /** connect()'s doc names _dep1slot, which the public types do not declare. */
            type Slotted = { _dep1slot: number };
            (node as unknown as Slotted)._dep1slot = connect(s, node, -1);
            addOwned(owner, node);
            startEffect(node);
            const k: Compute<string> = new Compute((v: number, c) => String(v), 0, s);
            function Derived(this: Effect) {
                Effect.call(this, 0, (c) => { c.get(s); }, null, null);
            }
            Derived.prototype = Object.create(Effect.prototype);
            const act = new Subscribe((v: number, args: string) => {}, s, owner, "x");
            (act as unknown as Slotted)._dep1slot = connect(s, act, -1);
            addOwned(owner, act);
            startEffect(act);
        `);
        expect(diagnostics).toEqual([]);
    });

    test("error() is typed as returning the error", () => {
        const { diagnostics } = compile(`
            import type { Context, Defect } from "./index.js";
            type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
            const ok: Equal<ReturnType<Context["error"]>, Defect | null> = true;
        `);
        expect(diagnostics).toEqual([]);
    });

    test("options, states and Defect types type-check where they belong", () => {
        const { diagnostics } = compile(`
            import { c, Mode, Status, Defect } from "./index.js";
            const s = c.signal(1);
            const m = c.signal({ n: 0 });
            const n = c.compute((cx) => cx.get(s), void 0, Mode.Stable);
            c.compute((cx) => cx.get(s), void 0, Mode.Eager);
            c.compute((cx) => cx.get(s), void 0, Mode.Lazy | Mode.Stable);
            c.effect(s, (v, cx) => { cx.is(Status.Error); cx.peek(n); }, Mode.Lazy);
            c.spawn((cx) => { cx.is(Status.Loading); }, Mode.Stable);
            c.task((cx) => Promise.resolve(1), void 0, Mode.Eager);
            const a = c.subscribe(s, (v: number) => { c.set(s, v); });
            c.subscribe(n, (v, args: string) => {}, "x");
            c.root((cx) => cx.subscribe(s, (v) => {}));
            c.effect((cx) => { cx.subscribe(s, (v) => {}); });
            a.is(Status.Disposed);
            c.refresh(a);
            c.dispose(a);
            c.peek(n);
            const ch = c.channel(0);
            ch.is(Status.Loading);
            c.post(ch, (pc) => { pc.set(ch, 1); pc.touch(m); });
            n.is(Status.Loading);
            s.is(Status.Error);
            c.root((cx) => cx.is(Status.Disposed));
            const d = c.peek(c.compute((cx) => cx.error(n)));
            if (d !== null && d.type === Defect.Reject) {}
            c.compute((cx) => cx.reject(new Error("x")));
            c.compute((cx) => { throw "x"; });
            c.compute((cx) => { throw new Defect("x", Defect.Reject); });
            c.task((cx) => { throw "x"; });
            c.root((cx) => {
                cx.recover((e: Defect) => {
                    if (e.type !== Defect.Panic) {
                        throw e;
                    }
                });
                cx.effect((cx) => { throw "x"; });
                cx.spawn((cx) => { throw "x"; });
                cx.peek(s);
            });
            try { c.set(s, 2); } catch (e) { if (e instanceof Defect && e.type !== Defect.Panic) { const inner: Defect[] | null = e.inner; } }
            c.touch(m, (o) => { o.n++; });
            c.set(ch, (v) => v + 1);
            const k: number = c.batch((cx) => { cx.touch(m); return 1; });
        `);
        expect(diagnostics).toEqual([]);
    });

    test("misused options, states and Defect types are compile errors", () => {
        const cases = [
            "c.compute(() => 1, void 0, Status.Error);",
            "c.effect(() => {}, Status.Loading);",
            "c.effect(() => {}, Mode.Eager);",
            "c.effect(() => {}, Mode.Lazy);",
            "c.spawn(() => {}, Mode.Eager);",
            "c.compute(() => 1, void 0, 5);",
            "c.compute(() => 1, void 0, Defect.Panic);",
            "n.is(Defect.Reject);",
            "n.is(Mode.Stable);",
            "n.is(Mode.Eager);",
            "n.is(5);",
            "if (d.type === Status.Error) {}",
            "new Defect('x', 3);",
            "c.signal(1, false);",
            "c.post(ch, (pc) => { pc.touch(n, () => {}); });",
            "c.post(() => {});",
            "c.post(n, (pc) => {});",
            "c.post(c.signal(0), (pc) => {});",
            "c.task(1);",
            "new Defect('x', 4);",
            "c.compute((cx) => { cx.panic('x'); });",
            "n.get();",
            "c.compute(n, (v, cx) => cx.get(n));",
            "c.compute((cx) => cx.val(n));",
            "c.task((cx) => { cx.alive(); });",
            "c.recover(() => {});",
            "c.effect((cx) => { cx.fatal('x'); });",
            "c.compute((cx) => { cx.recover(() => {}); });",
            "c.effect((cx) => { cx.reject('x'); });",
            "n.stable();",
            "n.weak();",
            "n.eager();",
            "n.disposed;",
            "n.loading;",
            "n.error;",
            "c.action(() => {});",
            "c.subscribe(() => {});",
            "c.subscribe(n, (v: string) => {});",
            "c.subscribe(n, () => {}).cleanup(() => {});",
            "c.subscribe(n, () => {}).get(n);",
            "c.subscribe(n, () => {}).pause();",
            "c.compute((cx) => { cx.suspend((res: (v: number) => void) => res(1)); });",
            "c.effect((cx) => { cx.suspend(() => {}); });"
        ];
        const header = [
            `import { c, Mode, Status, Defect } from "./index.js";`,
            "const n = c.compute(() => 1);",
            "const ch = c.channel(0);",
            `declare const d: import("./index.js").Defect;`
        ];
        /** One program for all the cases: each sits on its own line, in its own block. */
        const { lines } = compile(header.concat(cases.map((line) => `{ ${line} }`)).join("\n"));
        const errors = cases.map((line, i) => [line, lines.filter((l) => l === header.length + i).length]);
        expect(errors).toEqual(cases.map((line) => [line, 1]));
        expect(lines.length).toBe(cases.length);
    });

    test("rejected() returns the error at runtime", () => {
        const s1 = c.signal(1);
        const c1 = c.compute((cx) => {
            const v = cx.get(s1);
            return v > 10 ? cx.reject("too large") : v;
        });
        let err;
        const c2 = c.compute((cx) => {
            err = cx.error(c1);
            return 0;
        });
        c.peek(c2);
        expect(err).toBe(null);
        c.set(s1, 20);
        c.peek(c2);
        expect(err).toEqual(new Defect("too large", Defect.Reject));
    });
});
