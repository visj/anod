import { describe, describeDev, describeProd, test, expect, isFatal, errorsOf, thrown } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";
import { spawnSync } from "node:child_process";
import type { Compute, Effect, EffectReader, Root, RootContext, Task } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


/**
 * Builds a fresh graph and checks it propagates: a signal, a compute
 * and two effects, written to twice. Used after a throwing flush to
 * show the engine was not left in a bad state.
 */
function healthy() {
    const s = c.signal(1);
    const log: string[] = [];
    const r = c.root((r) => {
        const d = r.compute((cx) => cx.get(s) * 2);
        r.effect((cx) => {
            log.push("a" + cx.get(d));
        });
        r.effect((cx) => {
            log.push("b" + cx.get(s));
        });
    });
    c.set(s, 2);
    c.batch(() => {
        c.set(s, 3);
        c.set(s, 4);
    });
    c.dispose(r);
    c.set(s, 5);
    return log;
}
const HEALTHY = ["a2", "b1", "a4", "b2", "a8", "b4"];

/** Whether every entry of a joined Defect's inner is a single Defect. */
function flatInner(err: Defect) {
    if (err.inner === null) {
        return true;
    }
    for (let i = 0; i < err.inner!.length; i++) {
        const e = err.inner![i];
        if (e === null || typeof e !== "object" || e.inner !== null || e === err) {
            return false;
        }
    }
    return true;
}

describe("recover: handled unless the handler throws", () => {
    test("a handler that returns has handled the error, whatever it returns", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        let e!: Effect;
        c.root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            e = r.effect((cx) => {
                cx.recover(() => {
                    seen.push("own");
                    return false;
                });
                if (cx.get(s) === 1) {
                    throw new Error("boom");
                }
            });
        });
        c.set(s, 1);
        expect(seen).toEqual(["own"]);
        expect(e.is(Status.Disposed)).toBe(false);
    });

    test("a handler that throws replaces the error for the next handler and the owners", () => {
        const seen: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                seen.push("root: " + err.error);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("first: " + (err.error as Error).message);
                    throw "replaced";
                });
                cx.recover((err) => {
                    seen.push("second: " + err.error);
                    throw err;
                });
                throw new Error("original");
            });
        });
        expect(seen).toEqual(["first: original", "second: replaced", "root: replaced"]);
    });

    test("a thrown non-Defect replaces the error as a PANIC", () => {
        let seen = null;
        c.root((r) => {
            r.recover((err) => {
                seen = err;
            });
            r.effect((cx) => {
                cx.recover(() => {
                    throw "from handler";
                });
                throw new Error("original");
            });
        });
        expect(seen!.type).toBe(Defect.Panic);
        expect(seen!.error).toBe("from handler");
    });

    test("what no handler takes reaches the creator, the replaced error included", () => {
        const err = thrown(() => {
            c.root((r) => {
                r.recover((e) => {
                    throw "from root";
                });
                r.effect(() => {
                    throw new Error("original");
                });
            });
        });
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("from root");
    });
});

describe("failing goes through c", () => {
    test("c.refuse keeps a Defect instead of wrapping it again", () => {
        const s = c.signal(-1);
        const a = c.compute((cx) => {
            const v = cx.get(s);
            return v < 0 ? cx.refuse("neg") : v;
        });
        const b = c.compute((cx) => {
            const err = cx.error(a);
            return err !== null ? cx.refuse(err) : 1;
        });
        expect(c.peek(b)).toBe(c.peek(a));
        expect((c.peek(b) as Defect).type).toBe(Defect.Refuse);
        expect((c.peek(b) as Defect).error).toBe("neg");
    });

    test("c.refuse holds any value, an Error with its stack included", () => {
        const e = new Error("oh no");
        const a = c.compute((cx) => cx.refuse(e));
        expect(c.peek(a).error).toBe(e);
        expect(typeof (c.peek(a).error as Error).stack).toBe("string");
    });

    test("a thrown REFUSE passes on as it is, throwing its error makes a PANIC of it, and a PANIC passes on", () => {
        const a = c.compute((cx) => cx.refuse("neg"));
        const r = c.compute((cx) => {
            throw cx.error(a);
        });
        expect(c.peek(r)).toBe(c.peek(a));
        const b = c.compute((cx) => {
            throw cx.error(a)!.error;
        });
        const d = c.compute((cx) => {
            throw cx.error(b);
        });
        expect(c.peek(b).type).toBe(Defect.Panic);
        expect(c.peek(b).error).toBe("neg");
        expect(c.peek(d)).toBe(c.peek(b));
    });

    test("roots and effects panic, and a subscription's throw is a panic", () => {
        let seen: string[] = [];
        c.root((r) => {
            r.recover((err) => {
                seen.push(err.type + ":" + err.error);
            });
            r.subscribe(r.signal(1), () => {
                throw "action";
            });
            r.effect((cx) => {
                throw "effect";
            });
        });
        expect(seen).toEqual([Defect.Panic + ":action", Defect.Panic + ":effect"]);
    });

    test("an owner's c.fatal() ends its tree wherever it is called from", () => {
        let r1!: RootContext;
        let err = null;
        try {
            c.root((r) => {
                // oxlint-disable-next-line anod/no-context-escape -- c.root() throws, so its context is the only handle
                r1 = r;
                /** A compute that reaches it through a closure. */
                r.compute(() => {
                    r.fatal("through a closure");
                });
            });
        } catch (e) {
            err = e;
        }
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["through a closure"]);
        expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("catching what c.fatal() throws does not save the tree", () => {
        const s = c.signal(0);
        let after = 0;
        const r1 = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    try {
                        cx.fatal("caught");
                    } catch (e) {
                        after++;
                    }
                }
            });
        });
        let err = null;
        try {
            c.set(s, 1);
        } catch (e) {
            err = e;
        }
        expect(after).toBe(1);
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["caught"]);
        expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("c.fatal escalates a Defect's error", () => {
        let caught = null;
        try {
            c.root((r) => {
                r.recover((err) => {
                    r.fatal(err);
                });
                r.effect(() => {
                    throw new Error("boom");
                });
            });
        } catch (err) {
            caught = err;
        }
        expect(isFatal(caught)).toBe(true);
        expect(errorsOf(caught).length).toBe(1);
        expect((errorsOf(caught)[0] as Error).message).toBe("boom");
    });
});

describe("a REFUSE that reaches an effect is a PANIC", () => {
    test("recover sees a PANIC with the refused error", () => {
        const s = c.signal(1);
        let seen = null;
        c.root((r) => {
            const a = r.compute((cx) => {
                const v = cx.get(s);
                return v < 0 ? cx.refuse("neg") : v;
            });
            r.recover((err) => {
                seen = err;
            });
            r.effect((cx) => {
                cx.get(a);
            });
        });
        c.set(s, -1);
        expect(seen!.type).toBe(Defect.Panic);
        expect(seen!.error).toBe("neg");
    });

    test("an effect's thrown REFUSE reaches its creator as a PANIC", () => {
        const err = thrown(() => {
            c.effect(() => {
                throw new Defect("expected", Defect.Refuse);
            });
        });
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("expected");
    });

    test("a bound child effect over a refused compute hands its owner's handler a PANIC with the refused error", () => {
        const s = c.signal(-1);
        let seen = null;
        c.root((r) => {
            const a = r.compute((cx) => {
                const v = cx.get(s);
                return v < 0 ? cx.refuse("neg") : v;
            });
            r.effect((cx) => {
                cx.recover((e) => {
                    seen = e;
                    return true;
                });
                cx.effect(a, () => { });
            });
        });
        expect(seen).toEqual(new Defect("neg", Defect.Panic));
    });
});

describe("FATAL tears its tree down", () => {
    test("no handler is asked, the tree is disposed, and the writer gets a Fatal", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        let r1, inner!: Effect, sibling!: Effect;
        r1 = c.root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            r.cleanup(() => seen.push("root cleanup"));
            r.effect((cx) => {
                cx.recover(() => {
                    seen.push("outer");
                });
                inner = cx.effect((cx2) => {
                    cx2.recover(() => {
                        seen.push("inner");
                    });
                    cx2.cleanup(() => seen.push("inner cleanup"));
                    if (cx2.get(s) === 1) {
                        cx2.fatal("give up");
                    }
                });
            });
            sibling = r.effect((cx) => {
                cx.get(s);
                seen.push("sibling ran");
            });
        });
        seen.length = 0;
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["give up"]);
        expect(seen).not.toContain("root");
        expect(seen).not.toContain("outer");
        expect(seen).not.toContain("inner");
        expect(seen).toContain("inner cleanup");
        expect(seen).toContain("root cleanup");
        expect(r1.is(Status.Disposed)).toBe(true);
        expect(inner.is(Status.Disposed)).toBe(true);
        expect(sibling.is(Status.Disposed)).toBe(true);
    });

    test("other trees are left alone", () => {
        const s = c.signal(0);
        let other = 0;
        let r1, r2;
        r1 = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("one tree");
                }
            });
        });
        r2 = c.root((r) => {
            r.effect((cx) => {
                cx.get(s);
                other++;
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(r1.is(Status.Disposed)).toBe(true);
        expect(r2.is(Status.Disposed)).toBe(false);
        expect(other).toBe(2);
        c.set(s, 2);
        expect(other).toBe(3);
    });

    test("an effect made on the global c is its own tree", () => {
        const s = c.signal(0);
        const e = c.effect((cx) => {
            if (cx.get(s) === 1) {
                cx.fatal("alone");
            }
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("every error of a flush is in one Defect: the first FATAL is the main error, the rest follow in order", () => {
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("first");
                }
            });
        });
        c.effect((cx) => {
            if (cx.get(s) === 1) {
                throw new Error("a panic");
            }
        });
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("second");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["first", err.inner![0].error, "second"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
        expect((err.inner![0].error as Error).message).toBe("a panic");
        expect(err.inner![1].type).toBe(Defect.Fatal);
        /** The next flush starts clean. */
        expect(() => c.set(s, 2)).not.toThrow();
    });

    test("a FATAL in a root's fn disposes it and reaches c.root()'s caller", () => {
        let r1 = null;
        const err = thrown(() => {
            r1 = c.root((r) => {
                r.cleanup(() => {});
                r.fatal("setup failed");
            });
        });
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["setup failed"]);
    });

    test("a FATAL in a new effect reaches the creator at idle as a Fatal", () => {
        let r1;
        const err = thrown(() => {
            r1 = c.root((r) => {
                r.effect((cx) => {
                    cx.fatal("first run");
                });
            });
        });
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["first run"]);
    });

    test("a cleanup that throws during the teardown reaches the writer behind the FATAL, and asks no handler", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        let r1;
        r1 = c.root((r) => {
            r.recover((err) => {
                seen.push("root: " + err.error);
            });
            r.cleanup(() => seen.push("root cleanup"));
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.cleanup(() => {
                        seen.push("cleanup");
                        throw new Error("cleanup");
                    });
                    cx.fatal("fatal");
                }
            });
            r.effect((cx) => {
                cx.cleanup(() => {
                    seen.push("sibling cleanup");
                    throw new Error("sibling cleanup");
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("fatal");
        expect(err.inner!.length).toBe(2);
        expect(err.inner![0].type).toBe(Defect.Panic);
        expect((err.inner![0].error as Error).message).toBe("sibling cleanup");
        expect(err.inner![1].type).toBe(Defect.Panic);
        expect((err.inner![1].error as Error).message).toBe("cleanup");
        expect(seen).toEqual(["sibling cleanup", "cleanup", "root cleanup"]);
        expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("a shielded tree is ended rather than waited for", async () => {
        const s = c.signal(0);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let r1;
        r1 = c.root((r) => {
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(gate, () => { });
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("now");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(r1.is(Status.Disposed)).toBe(true);
        release();
        await settle();
    });

    test("the shielded effect itself can end its tree mid-run", () => {
        const src = new URL("../src/index.js", import.meta.url).href;
        const script = `
            import { c, Status, Defect } from ${JSON.stringify(src)};
            const isFatal = (e) => e !== null && typeof e === "object" && e.type === Defect.Fatal; const errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));
            let seen = null;
            process.on("unhandledRejection", (reason) => {
                seen = { fatal: isFatal(reason), errors: errorsOf(reason) };
            });
            const s = c.signal(0);
            let after = false;
            const r1 = c.root((r) => {
                r.spawn((cx) => {
                    cx.get(s);
                    cx.shield(true);
                    cx.suspend(Promise.resolve(), () => {
                        cx.fatal("shielded");
                        after = true;
                    });
                });
            });
            setTimeout(() => {
                c.set(s, 1);
                console.log(JSON.stringify({ disposed: r1.is(Status.Disposed), after, seen }));
            }, 20);
        `;
        const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
        const out = spawnSync(process.execPath, args, { encoding: "utf8" });
        expect(JSON.parse(out.stdout.trim())).toEqual({
            disposed: true,
            after: false,
            seen: { fatal: true, errors: ["shielded"] }
        });
    });

    test("a FATAL Defect thrown again inside a node is an ordinary PANIC with the same error", () => {
        const s = c.signal(0);
        let caught = null;
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("first");
                }
            });
        });
        try {
            c.set(s, 1);
        } catch (e) {
            caught = e;
        }
        expect(isFatal(caught)).toBe(true);
        const t = c.signal(0);
        const seen: Defect<unknown>[] = [];
        const r2 = c.root((r) => {
            r.recover((err) => {
                seen.push(err);
            });
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    throw caught;
                }
            });
        });
        c.set(t, 1);
        expect(seen.length).toBe(1);
        expect(seen[0]).not.toBe(caught);
        expect(seen[0].type).toBe(Defect.Panic);
        expect(seen[0].error).toBe("first");
        expect(seen[0].inner).toBe(null);
        expect(r2.is(Status.Disposed)).toBe(false);
    });

    /** Nothing can catch it there, so it is an unhandled rejection: a test
     *  runner fails on one, so it runs in a process of its own. */
    test("a FATAL in a spawn's step disposes its tree and is an unhandled rejection", () => {
        const src = new URL("../src/index.js", import.meta.url).href;
        const script = `
            import { c, Status, Defect } from ${JSON.stringify(src)};
            const isFatal = (e) => e !== null && typeof e === "object" && e.type === Defect.Fatal; const errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));
            let seen = null;
            process.on("unhandledRejection", (reason) => {
                seen = { fatal: isFatal(reason), errors: errorsOf(reason) };
            });
            const r1 = c.root((r) => {
                r.spawn((cx) => {
                    cx.suspend(Promise.resolve(), () => {
                        cx.fatal("late");
                    });
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ disposed: r1.is(Status.Disposed), seen }));
            }, 20);
        `;
        const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
        const out = spawnSync(process.execPath, args, { encoding: "utf8" });
        expect(JSON.parse(out.stdout.trim())).toEqual({
            disposed: true,
            seen: { fatal: true, errors: ["late"] }
        });
    });

    test("a handler that escalates a step's failure ends the tree, as an unhandled rejection", () => {
        const src = new URL("../src/index.js", import.meta.url).href;
        const script = `
            import { c, Status, Defect } from ${JSON.stringify(src)};
            const isFatal = (e) => e !== null && typeof e === "object" && e.type === Defect.Fatal; const errorsOf = (e) => [e.error].concat((e.inner || []).map((x) => x.error));
            let seen = null;
            process.on("unhandledRejection", (reason) => {
                seen = { fatal: isFatal(reason), errors: errorsOf(reason) };
            });
            const r1 = c.root((r) => {
                r.recover((err) => {
                    r.fatal(err);
                });
                r.spawn((cx) => {
                    cx.suspend(Promise.resolve(), () => {
                        throw "async";
                    });
                });
            });
            setTimeout(() => {
                console.log(JSON.stringify({ disposed: r1.is(Status.Disposed), seen }));
            }, 20);
        `;
        const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
        const out = spawnSync(process.execPath, args, { encoding: "utf8" });
        expect(JSON.parse(out.stdout.trim())).toEqual({
            disposed: true,
            seen: { fatal: true, errors: ["async"] }
        });
    });

    test("c.fatal() in a cleanup ends the tree like any other", () => {
        const s = c.signal(0);
        let seen = null;
        const r1 = c.root((r) => {
            r.recover((err) => {
                seen = err;
            });
            r.effect((cx) => {
                cx.get(s);
                cx.cleanup(() => {
                    r.fatal("from a cleanup");
                });
            });
        });
        let err = null;
        try {
            c.set(s, 1);
        } catch (e) {
            err = e;
        }
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["from a cleanup"]);
        expect(seen).toBe(null);
        expect(r1.is(Status.Disposed)).toBe(true);
    });
});

describe("a FATAL a handler escalates to during a disposal", () => {
    test("asks no handler above, and dispose() throws a Fatal", () => {
        const seen: string[] = [];
        const r1 = c.root((r) => {
            r.recover((err) => {
                seen.push("root: " + err.type);
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("own: " + (err.error as Error).message);
                    cx.fatal(err);
                });
                cx.cleanup(() => {
                    throw new Error("cleanup");
                });
            });
        });
        const err = thrown(() => c.dispose(r1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err).map((e) => (e as Error).message)).toEqual(["cleanup"]);
        expect(seen).toEqual(["own: cleanup"]);
        expect(r1.is(Status.Disposed)).toBe(true);
    });
});

describe("a teardown released by a shield", () => {
    test("dispose(true) throws what no handler took", async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const r1 = c.root((r) => {
            r.cleanup(() => {
                throw new Error("root cleanup");
            });
            r.spawn((cx) => {
                cx.shield(true);
                cx.suspend(gate, () => { });
            });
        });
        const err = thrown(() => c.dispose(r1, true));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("root cleanup");
        expect(r1.is(Status.Disposed)).toBe(true);
        release();
        await settle();
    });
});

describe("the error methods each context has", () => {
    test("the global c has no refuse, panic, fatal or recover", () => {
        // @ts-expect-error: not a method of this context; this pins that it's absent
        // oxlint-disable-next-line anod/no-detached-context-method -- pins that the global c has no such method
        expect(c.refuse).toBe(void 0);
        // @ts-expect-error: not a method of this context; this pins that it's absent
        expect(c.panic).toBe(void 0);
        // @ts-expect-error: not a method of this context; this pins that it's absent
        // oxlint-disable-next-line anod/no-detached-context-method -- pins that the global c has no such method
        expect(c.fatal).toBe(void 0);
        // @ts-expect-error: not a method of this context; this pins that it's absent
        // oxlint-disable-next-line anod/no-detached-context-method -- pins that the global c has no such method
        expect(c.recover).toBe(void 0);
    });

    test("a root and an effect end trees, a compute refuses, none has panic, a subscription has no context", () => {
        let root!: Record<string, unknown>, effect!: Record<string, unknown>, compute!: Record<string, unknown>, args;
        c.root((r) => {
            root = {
                // @ts-expect-error: not a method of this context; this pins that it's absent
                panic: r.panic,
                fatal: typeof r.fatal,
                // @ts-expect-error: not a method of this context; this pins that it's absent
                // oxlint-disable-next-line anod/no-detached-context-method -- pins that this context has no such method
                refuse: r.refuse,
            };
            r.effect((cx) => {
                effect = {
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    panic: cx.panic,
                    fatal: typeof cx.fatal,
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    // oxlint-disable-next-line anod/no-detached-context-method -- pins that this context has no such method
                    refuse: cx.refuse,
                };
            });
            c.peek(r.compute((cx) => {
                compute = {
                    refuse: typeof cx.refuse,
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    panic: cx.panic,
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    // oxlint-disable-next-line anod/no-detached-context-method -- pins that this context has no such method
                    fatal: cx.fatal,
                    // @ts-expect-error: not a method of this context; this pins that it's absent
                    // oxlint-disable-next-line anod/no-detached-context-method -- pins that this context has no such method
                    recover: cx.recover,
                };
            }));
            r.subscribe(r.signal(0), (v, a) => {
                args = a;
            }, "args");
        });
        expect([root.panic, root.fatal, root.refuse]).toEqual([void 0, "function", void 0]);
        expect([effect.panic, effect.fatal, effect.refuse]).toEqual([void 0, "function", void 0]);
        expect([compute.refuse, compute.panic, compute.fatal, compute.recover]).toEqual(["function", void 0, void 0, void 0]);
        expect(args).toBe("args");
    });
});

describe("the engine keeps working after a throwing flush", () => {
    test("after an unhandled panic, and after a Fatal, whose next Fatal holds only its own errors", () => {
        const s = c.signal(0);
        c.effect((cx) => {
            if (cx.get(s) === 1) {
                throw new Error("boom");
            }
        });
        expect(thrown(() => c.set(s, 1)).type).toBe(Defect.Panic);
        expect(healthy()).toEqual(HEALTHY);
        const t = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    cx.fatal("one");
                }
            });
        });
        expect(isFatal(thrown(() => c.set(t, 1)))).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
        const u = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(u) === 1) {
                    cx.fatal("two");
                }
            });
        });
        expect(errorsOf(thrown(() => c.set(u, 1)))).toEqual(["two"]);
    });

    test("an error thrown out of a nested write does not blame the node that wrote", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const writer = c.effect((cx) => {
            const v = cx.get(a);
            if (v > 0) {
                cx.set(b, v);
            }
        });
        c.effect((cx) => {
            if (cx.get(b) === 1) {
                throw new Error("downstream");
            }
        });
        const err = thrown(() => c.set(a, 1));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error.message).toBe("downstream");
        expect(writer.is(Status.Disposed)).toBe(false);
        c.set(a, 2);
        expect(c.peek(b)).toBe(2);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a new effect whose first run writes what makes another effect throw is not blamed for it", () => {
        const trigger = c.signal(0);
        const s = c.signal(0);
        const runs: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(trigger) === 1) {
                    throw new Error("downstream");
                }
            });
        });
        let creator!: EffectReader;
        try {
            /** Made at idle: the downstream error escapes this call, so
             *  capture the node from its context. */
            c.effect((cx) => {
                // oxlint-disable-next-line anod/no-context-escape -- c.effect() throws, so its context is the only handle
                creator = cx;
                runs.push(cx.get(s));
                cx.set(trigger, 1);
            });
        } catch (e) { }
        expect(creator.is(Status.Disposed)).toBe(false);
        c.set(s, 1);
        expect(runs).toEqual([0, 1]);
    });

    test("one failing effect does not starve its siblings, now or on the next write", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let bad!: Effect;
        c.root((r) => {
            r.effect((cx) => {
                log.push("first" + cx.get(s));
            });
            bad = r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw new Error("middle");
                }
            });
            r.effect((cx) => {
                log.push("last" + cx.get(s));
            });
        });
        log.length = 0;
        const err = thrown(() => c.set(s, 1));
        expect(err.error.message).toBe("middle");
        expect(log).toEqual(["first1", "last1"]);
        expect(bad.is(Status.Disposed)).toBe(true);
        log.length = 0;
        expect(() => c.set(s, 2)).not.toThrow();
        expect(log).toEqual(["first2", "last2"]);
    });

    test("an error in a scoped effect does not stop the flat effects of the same pass", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.recover(() => {
                log.push("root");
            });
            /** Scoped: it owns a child. */
            r.effect((cx) => {
                cx.effect(() => {});
                if (cx.get(s) === 1) {
                    throw new Error("scoped");
                }
            });
            r.effect((cx) => {
                log.push("flat" + cx.get(s));
            });
        });
        log.length = 0;
        c.set(s, 1);
        expect(log).toContain("root");
        expect(log).toContain("flat1");
    });

    test("a write a failed creation made is not picked up by a later flush, nor overwrites a later write", () => {
        const t = c.signal(0);
        const u = c.signal(0);
        const log: string[] = [];
        c.effect((cx) => {
            log.push("t" + cx.get(t));
        });
        const err = thrown(() =>
            c.effect((cx) => {
                cx.set(t, 1);
                throw "after write";
            })
        );
        expect(err.error).toBe("after write");
        const value = c.peek(t);
        const before = log.slice();
        c.set(u, 1);
        expect(c.peek(t)).toBe(value);
        expect(log).toEqual(before);
        c.set(t, 5);
        expect(c.peek(t)).toBe(5);
    });

    test("an unhandled error in a scoped effect does not leave the flat effects of the pass stale", () => {
        const s = c.signal(0);
        let e2 = 0;
        const r = c.root((r) => {
            /** Scoped: it owns a child. */
            r.effect(s, (v, cx) => {
                cx.effect(() => {});
                if (v === 1) {
                    throw new Error("boom");
                }
            });
            r.effect(s, () => { e2++; });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(e2).toBe(2);
        c.set(s, 2);
        expect(e2).toBe(3);
        c.dispose(r);
    });

    test("an unhandled effect error does not drop a write an effect that ran made in the same flush", () => {
        const s = c.signal(0);
        const out = c.signal(0);
        const r = c.root((r) => {
            r.effect(s, (v, cx) => { cx.set(out, v); });
            r.effect(s, (v) => {
                if (v === 1) {
                    throw new Error("boom");
                }
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(c.peek(out)).toBe(1);
        c.dispose(r);
    });

    test("a recover handler that throws during a flush: the failing effect is still disposed, and its sibling keeps reacting", () => {
        const s = c.signal(0);
        const log: number[] = [];
        let bad!: Effect;
        c.root((r) => {
            r.recover(() => {
                throw new Error("handler boom");
            });
            bad = r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw new Error("boom");
                }
            });
            r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        expect(() => c.set(s, 1)).toThrow();
        expect(bad.is(Status.Disposed)).toBe(true);
        c.set(s, 2);
        expect(log).toEqual([0, 1, 2]);
    });
});

describe("what the caller gets", () => {
    test("one effect failing on a panicking compute: the writer gets the compute's very Defect", () => {
        const s = c.signal(0);
        const comp = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "p";
            }
            return 0;
        });
        c.root((r) => {
            r.effect((cx) => {
                cx.get(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).toBe(c.peek(comp));
        expect(err.inner).toBe(null);
        expect(err.type).toBe(Defect.Panic);
    });

    test("two effects failing: the main error is a new Defect, the compute's own value keeps inner null", () => {
        const s = c.signal(0);
        const comp = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "p";
            }
            return 0;
        });
        c.root((r) => {
            r.effect((cx) => {
                cx.get(comp);
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "second";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).not.toBe(c.peek(comp));
        expect((c.peek(comp) as Defect).inner).toBe(null);
        expect(errorsOf(err)).toEqual(["p", "second"]);
        expect(err.type).toBe(Defect.Panic);
        expect(flatInner(err)).toBe(true);
    });

    test("the inner entries are the very Defects the nodes failed with", () => {
        const s = c.signal(0);
        const a = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "a";
            }
            return 0;
        });
        const b = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "b";
            }
            return 0;
        });
        c.root((r) => {
            r.effect((cx) => {
                cx.get(a);
            });
            r.effect((cx) => {
                cx.get(b);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.inner!.length).toBe(1);
        expect(err.inner![0]).toBe(c.peek(b));
    });

    test("a panic first and a fatal second in one flush: the FATAL is the main error, the panic follows", () => {
        const s = c.signal(0);
        c.effect((cx) => {
            if (cx.get(s) === 1) {
                throw "panic first";
            }
        });
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("fatal second");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["fatal second", "panic first"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
        expect(flatInner(err)).toBe(true);
        expect(() => c.set(s, 2)).not.toThrow();
    });

    test("two effects failing on the same compute's Defect: it appears once in what the writer gets", () => {
        const s = c.signal(0);
        const comp = c.compute((cx) => {
            if (cx.get(s) === 1) {
                throw "p";
            }
            return 0;
        });
        c.root((r) => {
            r.effect((cx) => {
                cx.get(comp);
            });
            r.effect((cx) => {
                cx.get(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).toBe(c.peek(comp));
        expect(err.inner).toBe(null);
    });

    test("a joined Defect thrown back into a node leaves anod flat again", () => {
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "a";
                }
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw "b";
                }
            });
        });
        const joined = thrown(() => c.set(s, 1));
        const t = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    throw joined;
                }
            });
            r.effect((cx) => {
                if (cx.get(t) === 1) {
                    throw "c";
                }
            });
        });
        const err = thrown(() => c.set(t, 1));
        expect(errorsOf(err)).toEqual(["a", "b", "c"]);
        expect(flatInner(err)).toBe(true);
    });

    test("errors are counted, not compared: two effects that throw undefined are both in the Defect", () => {
        const s = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw void 0;
                }
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    throw void 0;
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err).not.toBe(null);
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe(void 0);
        expect(err.inner!.length).toBe(1);
        expect(err.inner![0].error).toBe(void 0);
    });

    test("a root fn that throws a REFUSE it read: c.root() throws a PANIC with the same error", () => {
        const comp = c.compute((cx) => cx.refuse("r"));
        const err = thrown(() =>
            c.root(() => {
                throw c.peek(comp);
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("r");
    });

    test("a root fn that throws, whose cleanup throws: the setup error is main, the cleanup's behind it", () => {
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => {
                    throw "cleanup";
                });
                throw "setup";
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["setup", "cleanup"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
    });

    test("batch(): when the fn and its flush both throw, the fn's error comes first and the writes land", () => {
        const s = c.signal(0);
        const log: number[] = [];
        const e = c.effect((cx) => {
            log.push(cx.get(s));
            if (cx.get(s) === 1) {
                throw "flush error";
            }
        });
        const err = thrown(() =>
            c.batch(() => {
                c.set(s, 1);
                throw "fn error";
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["fn error", "flush error"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
        expect(log).toEqual([0, 1]);
        expect(c.peek(s)).toBe(1);
        expect(e.is(Status.Disposed)).toBe(true);
    });

    test("batch(): a FATAL from the flush goes before the fn's error", () => {
        const s = c.signal(0);
        const r = c.root((rt) => {
            rt.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("tree ends");
                }
            });
        });
        const err = thrown(() =>
            c.batch(() => {
                c.set(s, 1);
                throw "fn error";
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["tree ends", "fn error"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a new effect that writes and throws: its own error comes first, its write's flush error behind it", () => {
        const s = c.signal(0);
        c.effect((cx) => {
            if (cx.get(s) === 1) {
                throw "flush error";
            }
        });
        const err = thrown(() =>
            c.effect((cx) => {
                cx.set(s, 1);
                throw "creation error";
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(errorsOf(err)).toEqual(["creation error", "flush error"]);
        expect(c.peek(s)).toBe(1);
    });

    test("two effects writing each other forever: the writer gets a PANIC holding Error('Cycle detected')", () => {
        const a = c.signal(0);
        const b = c.signal(0);
        const r = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(a);
                if (v > 0) {
                    cx.set(b, v + 1);
                }
            });
            r.effect((cx) => {
                const v = cx.get(b);
                if (v > 0) {
                    cx.set(a, v + 1);
                }
            });
        });
        const err = thrown(() => c.set(a, 1));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBeInstanceOf(Error);
        expect(err.error.message).toBe("Cycle detected");
        expect(err.inner).toBe(null);
        c.dispose(r);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an updater that throws at idle throws its raw value and writes nothing", () => {
        const s = c.signal(1);
        const log: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        const err = thrown(() => c.set(s, () => {
            throw "u";
        }));
        expect(err).toBe("u");
        expect(c.peek(s)).toBe(1);
        expect(log).toEqual([1]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("an updater that throws, queued by an effect, is thrown by the flush as a PANIC: only its own write is lost", () => {
        const s = c.signal(0);
        const t = c.signal(0);
        const u = c.signal(0);
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.set(t, () => {
                        throw "updater";
                    });
                    cx.set(u, 7);
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("updater");
        expect(err.inner).toBe(null);
        expect(c.peek(t)).toBe(0);
        /** Changed 2026-11-30: the updater runs as the tick commits, not in the effect's run, which goes on. */
        expect(c.peek(u)).toBe(7);
    });

    test("notify() at idle throws what a reader failed with, and the other readers ran", () => {
        const s = c.signal({ n: 0 });
        const log: number[] = [];
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s).n === 1) {
                    throw "n1";
                }
            });
            r.effect((cx) => {
                log.push(cx.get(s).n);
            });
        });
        c.peek(s).n = 1;
        const err = thrown(() => c.touch(s));
        expect(err.error).toBe("n1");
        expect(log).toEqual([0, 1]);
    });
});

describe("c.fatal() wherever it is called", () => {
    test("in a finalizer: no handler is asked and the tree ends", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        const r1 = c.root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            r.effect((cx) => {
                cx.recover(() => {
                    seen.push("own");
                });
                if (cx.get(s) === 1) {
                    cx.finalize(() => {
                        cx.fatal("from finalize");
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["from finalize"]);
        expect(seen).toEqual([]);
        expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("in a recover handler: the walk ends there, no further handler is asked", () => {
        const s = c.signal(0);
        const seen: string[] = [];
        const r1 = c.root((r) => {
            r.recover(() => {
                seen.push("root");
            });
            r.effect((cx) => {
                cx.recover((err) => {
                    seen.push("first");
                    cx.fatal(err);
                });
                cx.recover(() => {
                    seen.push("second");
                });
                if (cx.get(s) === 1) {
                    throw "boom";
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["boom"]);
        expect(seen).toEqual(["first"]);
        expect(r1.is(Status.Disposed)).toBe(true);
    });

    test("in a handler asked about a re-run's cleanup error: the fn does not run again", () => {
        const s = c.signal(0);
        const log: string[] = [];
        const a = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("run" + v);
                cx.recover((err) => {
                    log.push("handler:" + err.error);
                    cx.fatal("ended by handler");
                });
                cx.cleanup(() => {
                    if (v === 0) {
                        throw "cleanup";
                    }
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["ended by handler"]);
        expect(a.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["run0", "handler:cleanup"]);
    });

    test("at idle, on a live root or one already disposed, the call throws the Fatal", () => {
        const log: string[] = [];
        /** Code of the tree's that runs at idle, as a listener would. */
        let end1!: (val: unknown) => never;
        const r1 = c.root((r) => {
            r.cleanup(() => log.push("cleanup"));
            end1 = (val) => r.fatal(val);
        });
        const err = thrown(() => end1("idle"));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["idle"]);
        expect(r1.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["cleanup"]);
        let end2!: (val: unknown) => never;
        const r2 = c.root((r) => {
            end2 = (val) => r.fatal(val);
        });
        c.dispose(r2);
        const err2 = thrown(() => end2("late"));
        expect(isFatal(err2)).toBe(true);
        expect(errorsOf(err2)).toEqual(["late"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("in a batch fn: batch() throws the Fatal, and the writes made before it land", () => {
        const s = c.signal(0);
        const log: string[] = [];
        c.root((r) => {
            r.effect((cx) => {
                log.push("other " + cx.get(s));
            });
        });
        let end!: (val: unknown) => never;
        const r1 = c.root((r) => {
            r.cleanup(() => log.push("cleanup"));
            end = (val) => r.fatal(val);
        });
        const err = thrown(() =>
            c.batch(() => {
                c.set(s, 1);
                end("in batch");
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["in batch"]);
        expect(r1.is(Status.Disposed)).toBe(true);
        expect(log).toEqual(["other 0", "cleanup", "other 1"]);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("in a stale compute pulled by get() at idle: get() throws the Fatal", () => {
        const s = c.signal(0);
        let comp!: Compute<number>;
        const a = c.root((r) => {
            comp = r.compute((cx) => {
                if (cx.get(s) === 1) {
                    r.fatal("from compute");
                }
                return cx.get(s);
            });
        });
        c.set(s, 1);
        const err = thrown(() => c.peek(comp));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["from compute"]);
        expect(a.is(Status.Disposed)).toBe(true);
    });

    test("a subscription whose fn ends another tree survives and keeps reacting", () => {
        const s = c.signal(0);
        const log: string[] = [];
        /** A subscription's fn is code from outside, as a listener is. */
        let end!: (val: unknown) => never;
        const other = c.root((r) => {
            end = (val) => r.fatal(val);
        });
        const a = c.root((r) => {
            r.subscribe(s, (v) => {
                log.push("act" + v);
                if (v === 1) {
                    end("other ends");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(other.is(Status.Disposed)).toBe(true);
        expect(a.is(Status.Disposed)).toBe(false);
        c.set(s, 2);
        expect(log).toEqual(["act0", "act1", "act2"]);
    });

    test("two trees ended in one flush: both errors are in the Fatal, and a third tree lives on", () => {
        const s = c.signal(0);
        const log: number[] = [];
        const t1 = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("one");
                }
            });
        });
        const t2 = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("two");
                }
            });
        });
        const t3 = c.root((r) => {
            r.effect((cx) => {
                log.push(cx.get(s));
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err).slice().sort()).toEqual(["one", "two"]);
        expect(t1.is(Status.Disposed)).toBe(true);
        expect(t2.is(Status.Disposed)).toBe(true);
        expect(t3.is(Status.Disposed)).toBe(false);
        c.set(s, 2);
        expect(log).toEqual([0, 1, 2]);
    });

    test("a cleanup that calls c.fatal() again while its tree is torn down: both errors are in the Fatal", () => {
        const s = c.signal(0);
        const r = c.root((r) => {
            r.cleanup(() => {
                r.fatal("second");
            });
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("first");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["first", "second"]);
        expect(r.is(Status.Disposed)).toBe(true);
        expect(healthy()).toEqual(HEALTHY);
    });

    test("a compute that ends its tree, read by another tree: that tree sees a disposed-read PANIC, never the FATAL", () => {
        const s = c.signal(0);
        const seen: Defect<Error>[] = [];
        let comp!: Compute<number>;
        const a = c.root((r) => {
            comp = r.compute((cx) => {
                if (cx.get(s) === 1) {
                    r.fatal("A");
                }
                return cx.get(s);
            });
        });
        const b = c.root((r) => {
            r.recover((err) => {
                seen.push(err as Defect<Error>);
            });
            r.effect((cx) => {
                cx.get(comp);
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["A"]);
        expect(seen.length).toBe(1);
        expect(seen[0].type).toBe(Defect.Panic);
        expect(seen[0].error).toBeInstanceOf(Error);
        expect(seen[0].error.message).toBe("Cannot read a disposed node or yourself");
        expect(a.is(Status.Disposed)).toBe(true);
        expect(b.is(Status.Disposed)).toBe(false);
    });

    test("a c.fatal() in one tree does not drop a teardown error of another tree", () => {
        const s = c.signal(0);
        const seen: unknown[] = [];
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.fatal("C");
                }
            });
        });
        const d = c.root((r) => {
            r.recover((err) => {
                seen.push(err.error);
            });
            r.effect((cx) => {
                cx.get(s);
                cx.cleanup(() => {
                    throw "d cleanup";
                });
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["C"]);
        expect(seen).toEqual(["d cleanup"]);
        expect(d.is(Status.Disposed)).toBe(false);
    });
});

describe("c.fatal() while a root fn runs", () => {
    test("a root fn that calls its own c.fatal() and catches it: the teardown waits for the fn, c.root() throws the Fatal", () => {
        const log: string[] = [];
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => log.push("cleanup"));
                try {
                    r.fatal("F");
                } catch (e) {
                    log.push("caught");
                }
                log.push("after");
            })
        );
        expect(log).toEqual(["caught", "after", "cleanup"]);
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("F");
    });

    test("an effect's c.fatal() at creation: the root is torn down once its fn has unwound", () => {
        const log: string[] = [];
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => log.push("cleanup"));
                try {
                    r.effect((cx) => cx.fatal("x"));
                } finally {
                    log.push("fn unwinds");
                }
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(log).toEqual(["fn unwinds", "cleanup"]);
    });

    test("an inner c.root()'s Fatal reaches the outer root fn, which can catch it and go on", () => {
        const log: string[] = [];
        let outer!: Root;
        expect(() => {
            outer = c.root((r) => {
                try {
                    r.root((ir) => {
                        ir.effect((cx) => cx.fatal("inner"));
                    });
                } catch (e) {
                    log.push(isFatal(e) ? "fatal:" + errorsOf(e).join() : "other");
                }
                log.push("goes on");
            });
        }).not.toThrow();
        expect(log).toEqual(["fatal:inner", "goes on"]);
        expect(outer.is(Status.Disposed)).toBe(false);
    });

    test("a root made in a batch whose effect ends it: c.root() throws the Fatal into the batch fn, which passes it on", () => {
        let r1;
        let after = false;
        let torn = false;
        const err = thrown(() =>
            c.batch(() => {
                r1 = c.root((r) => {
                    r.cleanup(() => (torn = true));
                    r.effect((cx) => cx.fatal("rb"));
                });
                after = true;
            })
        );
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["rb"]);
        expect(after).toBe(false);
        expect(r1).toBe(void 0);
        expect(torn).toBe(true);
    });
});

describe("c.refuse() without returning its Defect", () => {
    test("a compute and a task still fail with a REFUSE Defect: of what the fn returned", async () => {
        const cm = c.compute((cx) => {
            cx.refuse("x");
            return 5;
        });
        const t = c.task((cx) => {
            cx.suspend(tick(), () => {
                cx.refuse("y");
                return 6;
            });
        });
        c.peek(t);
        await settle();
        for (const [node, value] of [[cm, 5], [t, 6]] as [Compute<number> | Task<number>, number][]) {
            const err = c.peek(node);
            expect(err).toBeInstanceOf(Defect);
            expect((err as Defect).type).toBe(Defect.Refuse);
            expect((err as Defect).error).toBe(value);
            expect(node.is(Status.Error)).toBe(true);
        }
        c.dispose(t);
    });
});

/**
 * A child whose first run ends its creator's tree stops the creator's
 * code, as a c.fatal() in it would: the creator runs in that tree. The
 * code after the call that made the child does not run, whatever the
 * creator is.
 */
describe("a child that ends its creator's tree stops the creator", () => {
    test("an effect's run", () => {
        const s = c.signal(0);
        let after = false;
        const r = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.effect((cx2) => cx2.fatal("tree ends"));
                    after = true;
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(after).toBe(false);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a spawn's step", () => {
        let after = false;
        let resolve!: (value: number) => void;
        const r = c.root((r) => {
            r.spawn((cx) => {
                cx.suspend<number, void>((res) => { resolve = res; }, () => {
                    cx.effect((cx2) => cx2.fatal("tree ends"));
                    after = true;
                });
            });
        });
        /** The step runs in resolve(): its caller gets the Fatal. */
        const err = thrown(() => resolve(1));
        expect(isFatal(err)).toBe(true);
        expect(after).toBe(false);
        expect(r.is(Status.Disposed)).toBe(true);
    });

    test("a guard's fn", () => {
        const s = c.signal(0);
        let after = false;
        const r = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    cx.guard((g) => {
                        g.effect((cx2) => cx2.fatal("tree ends"));
                        after = true;
                    });
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(after).toBe(false);
        expect(r.is(Status.Disposed)).toBe(true);
    });
});

/**
 * A root's context is for the code in its tree. Kept past its fn, and
 * used from a run of another tree, it throws in the development build.
 * In production nothing can tell: what that does is below, and it must
 * not break either tree. A c.fatal() ends the tree the context is of,
 * and stops only code in that tree.
 */
const OUTSIDE = /context from a run outside its tree/;

describeDev("a root's context kept past its fn, used from a run of another tree", () => {
    test("throws, and the tree it is of is left alone", () => {
        const s = c.signal(0);
        let end!: (val: unknown) => never;
        const b = c.root((r) => {
            end = (val) => r.fatal(val);
        });
        let error: unknown = null;
        c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    try {
                        // oxlint-disable-next-line anod/no-foreign-root-context -- pins that the dev build throws
                        end("B ends");
                    } catch (err) {
                        error = err;
                    }
                }
            });
        });
        c.set(s, 1);
        expect(String((error as Error).message)).toMatch(OUTSIDE);
        expect(b.is(Status.Disposed)).toBe(false);
    });
});

describeProd("a root's context kept past its fn, used from a run of another tree, in production", () => {
    test("a node made through it whose first run ends that tree: the run that made it is not stopped, and the flush throws the Fatal", () => {
        const s = c.signal(0);
        let after = false;
        let child!: Effect;
        let make!: () => Effect;
        c.root((r) => {
            make = () => r.effect((cx2) => {
                cx2.fatal("child tree");
            });
        });
        const outer = c.root((r) => {
            r.effect((cx) => {
                if (cx.get(s) === 1) {
                    // oxlint-disable-next-line anod/no-foreign-root-context -- pins what production does with a kept root context
                    child = make();
                    after = true;
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(after).toBe(true);
        expect(child.is(Status.Disposed)).toBe(true);
        expect(outer.is(Status.Disposed)).toBe(false);
    });

    test("an effect that ends the other tree: its own tree is left alone and keeps reacting", () => {
        const s = c.signal(0);
        const log: string[] = [];
        let end!: (val: unknown) => never;
        const b = c.root((r) => {
            end = (val) => r.fatal(val);
            r.effect((cx) => {
                log.push("b" + cx.get(s));
            });
        });
        const a = c.root((r) => {
            r.effect((cx) => {
                const v = cx.get(s);
                log.push("a" + v);
                if (v === 1) {
                    // oxlint-disable-next-line anod/no-foreign-root-context -- pins what production does with a kept root context
                    end("B ends");
                }
            });
        });
        const err = thrown(() => c.set(s, 1));
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["B ends"]);
        expect(b.is(Status.Disposed)).toBe(true);
        expect(a.is(Status.Disposed)).toBe(false);
        c.set(s, 2);
        expect(log.slice(-1)).toEqual(["a2"]);
    });

    test("a root fn that throws, whose cleanup ends the other tree: the FATAL is main, the setup error behind it", () => {
        let end!: (val: unknown) => never;
        const b = c.root((r) => {
            end = (val) => r.fatal(val);
        });
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => {
                    // oxlint-disable-next-line anod/no-foreign-root-context -- pins what production does with a kept root context
                    end("b ends");
                });
                throw "setup";
            })
        );
        expect(b.is(Status.Disposed)).toBe(true);
        expect(isFatal(err)).toBe(true);
        expect(errorsOf(err)).toEqual(["b ends", "setup"]);
        expect(err.inner![0].type).toBe(Defect.Panic);
    });

    test("a root fn that ends the other tree: the call throws only a stop signal, the teardown lands when the fn returns", () => {
        const log: string[] = [];
        let end!: (val: unknown) => never;
        c.root((r) => {
            r.cleanup(() => log.push("other"));
            end = (val) => r.fatal(val);
        });
        let caught = null;
        const err = thrown(() =>
            c.root(() => {
                // oxlint-disable-next-line anod/no-foreign-root-context -- pins what production does with a kept root context
                caught = thrown(() => end("F"));
                log.push("after");
            })
        );
        expect(log).toEqual(["after", "other"]);
        expect(caught).not.toBe(null);
        expect(isFatal(caught)).toBe(false);
        expect(isFatal(err)).toBe(true);
        expect(err.error).toBe("F");
    });
});
