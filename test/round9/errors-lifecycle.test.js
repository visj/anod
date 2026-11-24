import { describe, test, expect } from "#test-runner";
import { root, signal, c, PANIC, DISPOSED } from "#anod";
import { spawnSync } from "node:child_process";

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
    for (let i = 0; i < 20; i++) {
        await tick();
    }
};

/** A promise with its resolve and reject. */
function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
    try {
        fn();
    } catch (err) {
        return err;
    }
    return null;
}

/**
 * Runs body in its own process, so an unhandled rejection can't leak into
 * this test run, and returns what it printed as JSON.
 */
function runIsolated(body) {
    const src = new URL("../../src/index.js", import.meta.url).href;
    const script = `import { root, signal, c, DISPOSED } from ${JSON.stringify(src)};\n` + body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

describe("recover and finalize as catch and finally", () => {
    /** DOC (verifier: confirmed; README §c.finalize() "behave just like a try/catch/finally clause" vs the finalizer-first order pinned in test/error-async.test.js:107). Hunter's note: README says recover + finalize "behave just like a try/catch/finally clause", but finalizers run before the handlers (pinned in test/error-async.test.js "a finalizer that writes: it runs before the handler"), the reverse of JS, where catch runs before finally. The README should name the order. */
    test("a failed run calls its recover handler before its finalizer, as catch runs before finally", () => {
        const log = [];
        root((r) => {
            r.effect((cx) => {
                cx.finalize(() => log.push("finally"));
                cx.recover(() => log.push("catch"));
                throw "boom";
            });
        });
        expect(log).toEqual(["catch", "finally"]);
    });
});

describe("root() that throws leaves nothing behind", () => {
    /** CONFIRMED BUG (verifier): startRoot() at idle disposes the root only when fn itself throws; when the flush after fn (its tick) throws, root() throws without disposing, so the caller can't reach the tree. The same child error in a first run (rethrown into fn) does dispose the root, and a c.fatal() in the tick tears it down (test/ownership-fatal.test.js), so this path is the odd one out. Fix: in startRoot, catch the flush's throw, dispose the root, rethrow (cold path; no test in test/*.test.js changes). Hunter's note: root() throws a child's unhandled error from its fn's tick, but the tree stays alive, and the caller has no handle to dispose it. Promise: "A root owns the nodes created inside it and disposes them together" (README §Basic usage); a root whose fn throws is torn down and root() throws (test/root.test.js). Actual: root() throws the PANIC, the root's cleanup never runs, and its other effects keep running on later writes. */
    test("a root fn whose write fails a child unhandled: root() throws and the tree is torn down", () => {
        const log = [];
        const w = signal(0);
        const s = signal(0);
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.effect((cx) => log.push("watch " + cx.val(w)));
                r.effect((cx) => {
                    if (cx.val(s)) {
                        throw "child";
                    }
                });
                r.set(s, 1);
            })
        );
        expect(err.type).toBe(PANIC);
        expect(err.error).toBe("child");
        c.set(w, 1);
        expect(log).toEqual(["watch 0", "root cleanup"]);
    });

    /** CONFIRMED BUG (verifier): same root cause as the test above (startRoot doesn't dispose when its tick's flush throws; here the flush throws the finalizer's suppressed PANIC); kept as a second path for the same fix. Hunter's note: same leak through another path: a finalizer that throws after its run's own handler took the error. Promise: "A root owns the nodes created inside it and disposes them together" (README §Basic usage), and the finalizer's error "reaches the caller after it" (README §c.finalize()). Actual: root() throws the finalizer's PANIC, and the tree it built stays live with no handle to dispose it. */
    test("a finalizer error that makes root() throw: the tree is torn down too", () => {
        const log = [];
        const w = signal(0);
        const err = thrown(() =>
            root((r) => {
                r.cleanup(() => log.push("root cleanup"));
                r.effect((cx) => log.push("watch " + cx.val(w)));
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

describe("unmounting in the guard's window", () => {
    /** UNCLEAR (verifier): same root cause as the next test: a held child keeps _owner after its owner moved on (root disposed at once, per 9d0eebf "owners re-run and tear down at once"), and endRun bubbles through that owner, whose handlers are gone. With c.shield() the root waits and its handler is asked (pinned, test/lifecycle-shield.test.js:1182). Options: (a) keep it: own handlers, then unhandled, and the README's c.suspend() paragraph says an owner torn down in the window no longer handles the node's errors; (b) keep the dead root's handlers for its held children, a partial lock, which 9d0eebf removed on purpose. Recommend (a). Cold path (endRun). Hunter's note: a held child that throws after its root was unmounted in the window skips the root's c.recover(). Why: README §Recovery: "A root's recover() is the last line of defense", and "A step that ends the run, by returning or throwing, ends it first: ... its error reaches the run's handlers" (§c.suspend()); but owners "tear down at once", so the root's handlers are gone. Actual: the root's handler is not asked, and the PANIC is an unhandled rejection; with c.shield() instead, the root's handler gets it. */
    test("a held child's error after an unmount in the window reaches the root's handler", () => {
        const out = runIsolated(`
            const log = [];
            process.on("unhandledRejection", (e) => log.push("unhandled " + e.error));
            let release;
            const fetched = new Promise((r) => (release = r));
            const app = root((r) => {
                r.recover((e) => log.push("root " + e.error));
                r.spawn(async (cx) => {
                    await cx.suspend(fetched);
                    throw "late";
                });
            });
            release();
            Promise.resolve().then(() => app.dispose());
            setTimeout(() => console.log(JSON.stringify(log)), 20);
        `);
        expect(out).toEqual(["root late"]);
    });

    /** UNCLEAR (verifier), leaning bug: the held child of run 0 keeps _owner, the owner re-runs at once (decided, 9d0eebf), and endRun's bubble() asks the owner's handlers as they are now, run 1's. README §c.cleanup() routes a run's teardown errors to "the recover handlers of the run the cleanup belonged to", and §c.recover() handlers are per run, so run 1 catching run 0's error contradicts the spirit, though nothing names held children. Options: (a) an owner that re-ran or was disposed since the child's run began is skipped (the child counts as orphaned: own handlers, then unhandled, same as the test above); (b) keep and document that the owner's current handlers get it. Recommend (a), one rule for both tests. Cold path (endRun / the deferred disposal in deferDispose). Hunter's note: the error of a child from an owner's previous run lands in the handler of the owner's new run. Why: the intro says c.recover() works "like catch ... for a reactive run", and a re-run drops the old run ("its late response never lands"); but README §c.suspend() lets the continuation through ("runs as current") while "its owners re-run ... at once", and says nothing about where its error then goes. Actual: the owner's run-1 handler (closed over route 1) gets run 0's child error, and the owner's run-0 cleanup runs before that child's. */
    test("a held child of an owner's old run does not fail into the owner's new run's handler", async () => {
        const log = [];
        const route = signal(0);
        const fetched = deferred();
        const app = root((r) => {
            r.effect((cx) => {
                const v = cx.val(route);
                cx.recover((e) => log.push("owner" + v + " caught " + e.error));
                cx.spawn(async (cx) => {
                    if (v === 0) {
                        await cx.suspend(fetched.promise);
                        throw "old request failed";
                    }
                });
            });
        });
        fetched.resolve();
        /** Queued after the guard's check, before the continuation. */
        Promise.resolve().then(() => c.set(route, 1));
        await settle();
        expect(log).not.toContain("owner1 caught old request failed");
        app.dispose();
    });
});
