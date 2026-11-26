import { describe, test, expect } from "#test-runner";
import { root, signal, c, Status } from "#anod";
import { Defect } from "#anod-internal";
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
    const script = `import { root, signal, c, Status } from ${JSON.stringify(src)};\n` + body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

describe("recover and finalize as catch and finally", () => {
    /** Was DOC: README §c.finalize() said recover and finalize "behave just like a try/catch/finally clause", but finalizers run first (pinned in test/error-async.test.js "a finalizer that writes: it runs before the handler"). The README now names the order. */
    test("a failed run calls its finalizer before its recover handler", () => {
        const log = [];
        root((r) => {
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
        const log = [];
        const w = signal(0);
        const s = signal(0);
        const err = thrown(() =>
            root((r) => {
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
        const log = [];
        const w = signal(0);
        const err = thrown(() =>
            root((r) => {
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

describe("unmounting in the guard's window", () => {
    /** DECIDED (2026-11-25, was U3): a continuation the guard let through after its owner moved on (here, the root was unmounted in the window) is a stale run, so its error is dropped, as its result would be: no handler is asked and nothing rejects unhandled. With c.shield() the root waits, and its handler is asked (pinned, test/lifecycle-shield.test.js). */
    test("a held child's error after an unmount in the window is dropped", () => {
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
        expect(out).toEqual([]);
    });

    /** DECIDED (2026-11-25, was U3): as above. The owner re-ran at once, so the old run's child is stale, and its error is dropped instead of landing in the handler the owner's new run registered. */
    test("a held child of an owner's old run does not fail into the owner's new run's handler", async () => {
        const log = [];
        const route = signal(0);
        const fetched = deferred();
        const app = root((r) => {
            r.effect((cx) => {
                const v = cx.get(route);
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
        expect(log).toEqual([]);
        app.dispose();
    });
});
