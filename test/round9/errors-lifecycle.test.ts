import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import { Defect } from "#anod-internal";

/** Runs fn, and returns what it threw, or null. */
function thrown(fn: any) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

describe("recover and finalize as catch and finally", () => {
    /** Was DOC: README §c.finalize() said recover and finalize "behave just like a try/catch/finally clause", but finalizers run first (pinned in test/error-async.test.js "a finalizer that writes: it runs before the handler"). The README now names the order. */
    test("a failed run calls its finalizer before its recover handler", () => {
        const log: any[] = [];
        c.root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("finally"));
                cx.recover(() => log.push("catch"));
                throw "boom";
            });
        });
        expect(log).toEqual(["finally", "catch"]);
    });
});

describe("root() that throws leaves nothing behind", () => {
    /** CONFIRMED BUG (verifier): startRoot() at idle disposes the root only when fn itself throws; when the flush after fn (its tick) throws, root() throws without disposing, so the caller can't reach the tree. The same child error in a first run (rethrown into fn) does dispose the root, and a c.fatal() in the tick tears it down (test/ownership-fatal.test.js), so this path is the odd one out. Fix: in startRoot, catch the flush's throw, dispose the root, rethrow (cold path; no test in test/*.test.js changes). Hunter's note: root() throws a child's unhandled error from its fn's tick, but the tree stays alive, and the caller has no handle to dispose it. Promise: "A root owns the nodes created inside it and disposes them together" (README §Basic usage); a root whose fn throws is torn down and root() throws (test/root.test.js). Actual: root() throws the PANIC, the root's cleanup never runs, and its other effects keep running on later writes. */
    test("a root fn whose write fails a child unhandled: root() throws and the tree is torn down", () => {
        const log: any[] = [];
        const w = c.signal(0);
        const s = c.signal(0);
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.effect((cx) => log.push("watch " + cx.get(w)));
                r.effect((cx) => {
                    if (cx.get(s)) {
                        throw "child";
                    }
                });
                r.set(s, 1);
            })
        );
        expect(err.type).toBe(Defect.Panic);
        expect(err.error).toBe("child");
        c.set(w, 1);
        expect(log).toEqual(["watch 0", "root cleanup"]);
    });

    /** CONFIRMED BUG (verifier): same root cause as the test above (startRoot doesn't dispose when its tick's flush throws; here the flush throws the finalizer's suppressed PANIC); kept as a second path for the same fix. Hunter's note: same leak through another path: a finalizer that throws after its run's own handler took the error. Promise: "A root owns the nodes created inside it and disposes them together" (README §Basic usage), and the finalizer's error "reaches the caller after it" (README §c.finalize()). Actual: root() throws the finalizer's PANIC, and the tree it built stays live with no handle to dispose it. */
    test("a finalizer error that makes root() throw: the tree is torn down too", () => {
        const log: any[] = [];
        const w = c.signal(0);
        const err = thrown(() =>
            c.root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.effect((cx) => log.push("watch " + cx.get(w)));
                r.effect((cx) => {
                    cx.finalize(() => {
                        throw "finalizer";
                    });
                    cx.recover(() => log.push("handled"));
                    throw "run";
                });
            })
        );
        expect(err.error).toBe("finalizer");
        c.set(w, 1);
        expect(log).toEqual(["watch 0", "handled", "root cleanup"]);
    });
});

