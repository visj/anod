import { describe, test, expect } from "#test-runner";
import { c, Status, Defect } from "#anod";
import { spawnSync } from "node:child_process";
import type { Channel, Post } from "#anod";

/*
 * Posts at their edges: a thenable request waiting for its turn, an
 * onReject given without an onResolve, and an updater that throws while
 * the channel holds an error. From break-it round 11.
 */

const settle = async (n = 10) => {
    for (let i = 0; i < n; i++) {
        await Promise.resolve();
    }
};

/** Runs body in its own process, where an unhandled rejection can be
 *  recorded, and parses the JSON it prints (as test/post.test.ts does). */
function runIsolated(body: string): unknown {
    const src = new URL("../src/index.js", import.meta.url).href;
    const script =
        `import { c, Status } from ${JSON.stringify(src)};\n` +
        `const rejected = []; process.on("unhandledRejection", (r) => { rejected.push(r !== null && typeof r === "object" && "message" in r ? String(r.message) : String(r)); });\n` +
        `const wait = () => new Promise((r) => setTimeout(r, 5));\n` +
        body;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    try {
        return JSON.parse(out.stdout.trim());
    } catch (e) {
        throw new Error("isolated run failed: " + out.stdout + out.stderr);
    }
}

/** A post to ch that waits on a request the test fails or answers. */
function open(ch: Channel<number>, write?: number | ((v: number) => number)) {
    let resolve!: (v?: unknown) => void;
    let reject!: (e: unknown) => void;
    c.post(ch, (c) => {
        if (write !== void 0) {
            c.set(ch, write);
        }
        c.suspend<unknown>((res, rej) => {
            resolve = res;
            reject = rej;
        });
    });
    return {
        ok: (v?: unknown) => resolve(v),
        fail: (msg: string) => reject(new Error(msg)),
    };
}

function errorOf(ch: Channel<number>): string | null {
    const err = c.error(ch);
    return err === null ? null : (err.error as Error).message;
}

describe("a thenable passed to a post's suspend()", () => {
    /**
     * The guide: docs/guide/posts.md: "A thenable passed to
     * `c.suspend()` is a request already sent, which nothing can order:
     * its answer is taken in the post's turn." and "An `onReject` that
     * returns handles the failure: the post settles, and the channel
     * keeps no error." A rejection the post's onReject handles is no
     * unhandled rejection; a task's c.suspend(promise) attaches its
     * handlers at once (waitPromise), and twoEnds()/quiet() exist so that
     * anod never leaves a thenable it was given unhandled.
     */
    test("rejecting while it waits behind an older post is no unhandled rejection, though onReject handles it", () => {
        const out = runIsolated(`
            const ch = c.channel(0);
            let first;
            c.post(ch, (c) => { c.set(ch, 1); c.suspend((res) => { first = res; }); });
            let reject;
            const sent = new Promise((_, rej) => { reject = rej; });
            let handled = null;
            c.post(ch, (c) => { c.set(ch, 2); c.suspend(sent, () => {}, (e) => { handled = e.error.message; }); });
            reject(new Error("late"));
            await wait();
            first();
            await wait();
            console.log(JSON.stringify({ rejected, handled, value: c.peek(ch), error: c.error(ch) !== null }));
        `);
        expect(out).toEqual({ rejected: [], handled: "late", value: 2, error: false });
    });

    /**
     * The guide: as above; and "A throw while `c.post()` runs ... its
     * request is never sent". The thenable it was given is dropped
     * (runPost's catch sets _send = REGRET, src/_async.js:1311) without
     * handlers, where a task's dropped wait never leaves one unhandled.
     */
    test("a post whose fn throws after suspend(thenable) leaves no unhandled rejection behind", () => {
        const out = runIsolated(`
            const ch = c.channel(0);
            let reject;
            const sent = new Promise((_, rej) => { reject = rej; });
            let caught = null;
            try {
                c.post(ch, (c) => { c.suspend(sent, () => {}, () => {}); throw new Error("fn"); });
            } catch (e) { caught = e.error.message; }
            reject(new Error("late"));
            await wait();
            console.log(JSON.stringify({ rejected, caught }));
        `);
        expect(out).toEqual({ rejected: [], caught: "fn" });
    });
});

describe("c.suspend(request, undefined, onReject) in a post", () => {
    /**
     * The guide: docs/guide/posts.md: "`c.suspend(request,
     * onResolve, onReject)`: the answer runs `onResolve`, or `onReject`
     * with a `Defect`, as the post's next step ... An `onReject` that
     * returns handles the failure: the post settles, and the channel
     * keeps no error." types/async.d.ts types Post.suspend's onResolve as
     * optional with onReject given (`onResolve?`, `onReject?`), so this
     * call type-checks. A spawn's c.suspend(promise, undefined, onReject)
     * runs onReject (suspend sets onResolve = keep).
     */
    test("a setup request: onReject runs and handles the failure", () => {
        const ch = c.channel(1);
        let reject!: (e: unknown) => void;
        let handled: string | null = null;
        c.post(ch, (c) => {
            c.set(ch, 2);
            c.suspend<void>((_res, rej) => {
                reject = rej;
            }, void 0, (e) => {
                handled = (e.error as Error).message;
            });
        });
        reject(new Error("no"));
        expect(handled).toBe("no");
        expect(errorOf(ch)).toBe(null);
        expect(ch.is(Status.Loading)).toBe(false);
    });


    test("a thenable request: onReject runs and handles the failure, as a spawn's does", async () => {
        const ch = c.channel(1);
        let handled: string | null = null;
        c.post(ch, (c) => {
            c.set(ch, 2);
            c.suspend(Promise.reject(new Error("no")), void 0, (e) => {
                handled = (e.error as Error).message;
            });
        });
        await settle();
        let spawnHandled: string | null = null;
        const r = c.root((r) => {
            r.spawn((c) => {
                /** A spawn's types want onResolve with onReject; at run time it is optional. */
                // @ts-expect-error
                c.suspend(Promise.reject(new Error("no")), void 0, (e) => {
                    spawnHandled = (e.error as Error).message;
                });
            });
        });
        await settle();
        c.dispose(r);
        expect(spawnHandled).toBe("no");
        expect(handled).toBe("no");
        expect(errorOf(ch)).toBe(null);
    });
});

describe("an updater that throws while the channel holds an error", () => {
    /**
     * The guide: docs/guide/posts.md: "The error stays until
     * the channel is written again, by a plain write or by a post", and
     * docs/1.0-api.md §10: an updater "that throws writes nothing, and is
     * thrown by the flush as a PANIC". With no post in flight a plain
     * updater that throws leaves the error in place (pinned below as the
     * reference); with an unrelated post in flight the same call ends the
     * error, though it wrote nothing. 1.0-api §10 names this shape as
     * what the design avoids: the two modes of an updater disagreeing
     * "because of an unrelated write".
     */
    test("while a post is in flight, a plain updater that throws leaves the error in place", () => {
        const ch = c.channel(1);
        const a = open(ch, 2);
        const b = open(ch);
        a.fail("boom");
        expect(errorOf(ch)).toBe("boom");
        expect(ch.is(Status.Loading)).toBe(true);
        let thrown: unknown = null;
        try {
            c.set(ch, () => {
                throw new Error("updater");
            });
        } catch (err) {
            thrown = err;
        }
        expect((thrown as Defect).error).toEqual(new Error("updater"));
        expect(c.peek(ch)).toBe(1);
        expect(errorOf(ch)).toBe("boom");
        b.ok();
    });


    test("a post's updater that throws leaves the error in place", () => {
        const ch = c.channel(1);
        open(ch, 2).fail("boom");
        expect(errorOf(ch)).toBe("boom");
        let thrown: unknown = null;
        let answer!: () => void;
        try {
            /** The fn returns: the flush throws the updater's error. */
            c.post(ch, (p) => {
                p.set(ch, () => {
                    throw new Error("updater");
                });
                p.suspend((res) => {
                    answer = res;
                });
            });
        } catch (err) {
            thrown = err;
        }
        expect((thrown as Defect).error).toEqual(new Error("updater"));
        expect(c.peek(ch)).toBe(1);
        expect(errorOf(ch)).toBe("boom");
        answer();
    });
});
