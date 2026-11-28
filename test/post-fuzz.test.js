import { describe, test, expect } from "#test-runner";
import { root, c, Status } from "#anod";

/* Fuzz: posts and plain writes on a few tasks, settled in any order.  */
/* -------------------------------------------------------------------- */

/**
 * Each run has a few tasks and a stream of steps: start a post, answer
 * or fail a request that was sent, write a task plainly, with a value or
 * an updater. A post writes one or two tasks, with values or updaters,
 * and may write again when its request is answered, to a task it wrote
 * before or to a new one. Posts come in four forms: a request whose
 * resolve writes the answer, a request as a function whose answer runs a
 * callback step, both sent in turn; a fn that returns a promise already
 * sent, in no order, whose .then writes the answer; and a promise already
 * sent whose answer runs a callback step, taken in the post's turn.
 * Every value is a string, and every write adds a token no other write
 * has, so a write that is lost, doubled or out of place shows.
 *
 * The truth: a task shows its first value with every write made to it
 * since folded over it, in order, without the writes of posts that
 * failed. A plain updater is replayed as a post's is. A post's writes to a task stay together, in the place of its
 * first. A task is loading while a post that wrote it is unsettled.
 *
 * Checked after every step: each task shows the truth and is loading
 * when it should be, each watching effect last saw the truth, a request
 * is only sent once no older unsettled post writes any of its tasks,
 * and in the end every post has settled and no task is loading.
 */
function mulberry32(a) {
    return function () {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Lets promise reactions run: an async post takes a few hops per step. */
async function micro() {
    for (let i = 0; i < 12; i++) {
        await Promise.resolve();
    }
}

async function runPosts(seed, steps) {
    const rnd = mulberry32(seed);
    const ri = (n) => Math.floor(rnd() * n);
    let fresh = 0;
    const token = () => "#" + (fresh++);
    const failures = [];
    const fail = (step, msg) => failures.push(`seed ${seed} step ${step}: ${msg}`);

    const NT = 1 + ri(3);
    /** The truth, per task: its first value, and the writes since. */
    const truth = [];
    const tasks = [];
    const seen = [];
    const errors = [];
    let rc;
    const r = root((cx) => {
        rc = cx;
        cx.recover((err) => { errors.push(err); });
        for (let i = 0; i < NT; i++) {
            truth.push({ base: "t" + i, entries: [] });
            tasks.push(cx.task(() => "t" + i));
            seen.push(null);
            cx.effect((c) => { seen[i] = c.get(tasks[i]); });
        }
    });

    const apply = (write, value) => (typeof write === "function" ? write(value) : write);
    const shown = (i) => {
        let value = truth[i].base;
        const entries = truth[i].entries;
        for (let k = 0; k < entries.length; k++) {
            if (entries[k].post === null || entries[k].post.state !== "failed") {
                value = apply(entries[k].write, value);
            }
        }
        return value;
    };
    const loading = (i) => truth[i].entries.some((e) => e.post !== null && e.post.state === "open");
    const enter = (i, post, write) => {
        const entries = truth[i].entries;
        let at = entries.length;
        if (post !== null) {
            for (let k = entries.length - 1; k >= 0; k--) {
                if (entries[k].post === post) {
                    at = k + 1;
                    break;
                }
            }
        }
        entries.splice(at, 0, { post, write });
    };
    const makeWrite = () => {
        const tok = token();
        return rnd() < 0.6 ? (v) => v + tok : "v" + tok;
    };

    /** @type {{ seq: number, state: string, sent: boolean, wrote: number[], settle: Function | null }[]} */
    const posts = [];
    let stepNow = 0;
    const checkTurn = (post) => {
        for (let k = 0; k < posts.length; k++) {
            const other = posts[k];
            if (other.seq < post.seq && other.state === "open" && other.wrote.some((i) => post.wrote.includes(i))) {
                fail(stepNow, `post ${post.seq} sent before post ${other.seq} settled`);
            }
        }
    };

    const startPost = () => {
        const post = { seq: posts.length, state: "open", sent: false, wrote: [], settle: null };
        posts.push(post);
        const form = ri(4);
        const first = [];
        for (let k = 0, n = 1 + ri(2); k < n; k++) {
            first.push([ri(NT), makeWrite()]);
        }
        /** What it writes when its request is answered, if anything. */
        const answer = rnd() < 0.6 ? [ri(NT), makeWrite()] : null;
        const writeAll = (cx, list) => {
            for (let k = 0; k < list.length; k++) {
                cx.set(tasks[list[k][0]], list[k][1]);
                enter(list[k][0], post, list[k][1]);
                if (!post.wrote.includes(list[k][0])) {
                    post.wrote.push(list[k][0]);
                }
            }
        };
        if (form === 0) {
            rc.post((cx) => {
                writeAll(cx, first);
                cx.suspend((resolve, reject) => {
                    post.sent = true;
                    checkTurn(post);
                    post.settle = (ok) => {
                        if (ok) {
                            resolve();
                        } else {
                            post.state = "failed";
                            reject(new Error("failed " + post.seq));
                        }
                    };
                }, () => {
                    /** The answer is the post's step: its writes are the post's. */
                    if (answer !== null) {
                        writeAll(cx, [answer]);
                    }
                    post.state = "ok";
                });
            });
        } else {
            const ordered = form === 1;
            /** A promise already sent fails when its answer is taken: in
             *  the post's turn for a step, at once for a returned one. */
            const early = form !== 3;
            const make = () => new Promise((resolve, reject) => {
                post.sent = true;
                if (ordered) {
                    checkTurn(post);
                }
                post.settle = (ok) => {
                    if (ok) {
                        resolve();
                    } else {
                        if (early) {
                            post.state = "failed";
                        }
                        reject(new Error("failed " + post.seq));
                    }
                };
            });
            const answered = (cx) => () => {
                if (answer !== null) {
                    writeAll(cx, [answer]);
                }
                post.state = "ok";
            };
            if (form === 2) {
                /** The fn returns the promise, already sent, in no order. Its
                 *  reaction is no step of the post: it writes nothing. */
                rc.post((cx) => {
                    writeAll(cx, first);
                    return make().then(() => {
                        post.state = "ok";
                    });
                });
            } else {
                rc.post((cx) => {
                    writeAll(cx, first);
                    cx.suspend(ordered ? make : make(), answered(cx), (e) => {
                        post.state = "failed";
                        throw e.error;
                    });
                });
            }
        }
    };

    const settleOne = (ok) => {
        const ready = posts.filter((p) => p.state === "open" && p.sent && p.settle !== null);
        if (ready.length === 0) {
            return false;
        }
        const post = ready[ri(ready.length)];
        const settle = post.settle;
        post.settle = null;
        settle(ok);
        return true;
    };

    const check = (step) => {
        for (let i = 0; i < NT; i++) {
            const want = shown(i);
            const got = c.peek(tasks[i]);
            if (got !== want) {
                fail(step, `task ${i} is ${got}, want ${want}`);
            }
            if (seen[i] !== want) {
                fail(step, `task ${i}'s reader saw ${seen[i]}, want ${want}`);
            }
            if (tasks[i].is(Status.Loading) !== loading(i)) {
                fail(step, `task ${i} loading is ${tasks[i].is(Status.Loading)}, want ${loading(i)}`);
            }
        }
    };

    for (let step = 0; step < steps && failures.length === 0; step++) {
        stepNow = step;
        const op = ri(10);
        if (op < 4) {
            startPost();
        } else if (op < 8) {
            settleOne(rnd() < 0.7);
        } else {
            const i = ri(NT);
            if (rnd() < 0.5) {
                const tok = token();
                const updater = (v) => v + tok;
                c.set(tasks[i], updater);
                enter(i, null, updater);
            } else {
                const value = "p" + token();
                c.set(tasks[i], value);
                enter(i, null, value);
            }
        }
        await micro();
        check(step);
    }
    /** Every post can settle: none waits on a post that waits on it. */
    for (let guard = 0; guard < 10000 && failures.length === 0; guard++) {
        if (!settleOne(true)) {
            break;
        }
        await micro();
    }
    await micro();
    if (failures.length === 0) {
        stepNow = steps;
        check(steps);
        const open = posts.filter((p) => p.state === "open");
        if (open.length > 0) {
            fail(steps, `${open.length} posts never settled`);
        }
        const failed = posts.filter((p) => p.state === "failed").length;
        if (errors.length !== failed) {
            fail(steps, `${errors.length} errors reached the owner, want ${failed}`);
        }
    }
    c.dispose(r);
    return failures;
}

describe("post fuzz", () => {
    test("tasks show every unsettled and settled write in order, over 300 random runs", async () => {
        const failures = [];
        for (let seed = 1; seed <= 300 && failures.length === 0; seed++) {
            failures.push(...(await runPosts(seed, 60)));
        }
        expect(failures).toEqual([]);
    });
});
