import { describe, test, expect } from "#test-runner";
import { c } from "#anod";
import type { Compute } from "#anod";

describe("sync compute with channel", () => {
    test("controller is aborted on re-run", () => {
        const s = c.signal(0);
        let aborted = false;
        let c1!: Compute<number>;
        c.root((r) => {
            c1 = r.compute((cx) => {
                let v = cx.get(s);
                let ctrl = cx.controller();
                ctrl.signal.addEventListener("abort", () => { aborted = true; });
                return v * 10;
            });
            r.effect(c1, () => {});
        });
        expect(c.peek(c1)).toBe(0);
        expect(aborted).toBe(false);
        c.set(s, 1);
        expect(c.peek(c1)).toBe(10);
        expect(aborted).toBe(true);
    });

    test("controller is aborted on dispose", () => {
        let aborted = false;
        const r = c.root((r) => {
            c.peek(r.compute((cx) => {
                let ctrl = cx.controller();
                ctrl.signal.addEventListener("abort", () => { aborted = true; });
                return 1;
            }));
        });
        expect(aborted).toBe(false);
        c.dispose(r);
        expect(aborted).toBe(true);
    });

    test("each re-run gets a fresh controller", () => {
        const s = c.signal(0);
        let controllers: AbortController[] = [];
        let c1;
        c.root((r) => {
            c1 = r.compute((cx) => {
                let v = cx.get(s);
                controllers.push(cx.controller());
                return v;
            });
            r.effect(c1, () => {});
        });
        c.set(s, 1);
        c.set(s, 2);
        expect(controllers.length).toBe(3);
        expect(controllers[0]).not.toBe(controllers[1]);
        expect(controllers[1]).not.toBe(controllers[2]);
        expect(controllers[0].signal.aborted).toBe(true);
        expect(controllers[1].signal.aborted).toBe(true);
        expect(controllers[2].signal.aborted).toBe(false);
    });

    test("controller() returns the same controller within one activation", () => {
        const s = c.signal(0);
        let first!: AbortController, second, prev!: AbortController, c1!: Compute<void>;
        c.root((r) => {
            c1 = r.compute((cx) => {
                cx.get(s);
                prev = first;
                first = cx.controller();
                second = cx.controller();
            });
        });
        expect(second).toBe(first);
        c.set(s, 1);
        c.peek(c1);
        expect(second).toBe(first);
        expect(first).not.toBe(prev);
        expect(prev.signal.aborted).toBe(true);
    });

    test("controller() replaces a controller the user aborted", () => {
        let first, second!: AbortController;
        c.root((r) => {
            r.compute((cx) => {
                first = cx.controller();
                first.abort();
                second = cx.controller();
            });
        });
        expect(second).not.toBe(first);
        expect(second.signal.aborted).toBe(false);
    });
});
