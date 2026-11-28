import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";

/* Fuzz: posts on tasks that load from a server, with loads, reloads,  */
/* pushes and posts answered in any order.                             */
/* -------------------------------------------------------------------- */

/**
 * Each run has a fake server that holds one string per task, and one
 * client: tasks that load their string, and posts that append a token to
 * it. A load gets the server's string as it was when the load started,
 * however late it answers: the stale snapshot of a real refetch. A post
 * shows its token at once and sends its request in turn; the test
 * answers it later, which is when the server appends the token, or fails
 * it. An answer may bring the server's whole string, which the post
 * writes in place of its guess.
 *
 * Steps start posts, answer or fail requests that were sent, answer
 * loads (also ones a write or a re-run dropped long ago), change a dep
 * the tasks read, refresh a task, and write the server's string to a
 * task as a push.
 *
 * Checked: a task never shows a token twice, and never one of a post
 * that failed; and whenever nothing is in flight, each task holds
 * exactly what the server holds, and every spawn that waits on tasks
 * (from a step, with an array, with a callback) has resumed with it. One client that sends in turn never
 * needs a refetch to agree with the server.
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

async function micro() {
    for (let i = 0; i < 12; i++) {
        await Promise.resolve();
    }
}

async function runServer(seed, steps) {
    const rnd = mulberry32(seed);
    const ri = (n) => Math.floor(rnd() * n);
    let fresh = 0;
    const token = () => "+" + (fresh++);
    const failures = [];
    const fail = (step, msg) => failures.push(`seed ${seed} step ${step}: ${msg}`);

    const NT = 1 + ri(2);
    const server = [];
    const tasks = [];
    /** Loads that have not been answered: some belong to runs long dropped. */
    const loads = [];
    const rev = signal(0);
    const failedTokens = [];
    let rc;
    const r = root((cx) => {
        rc = cx;
        cx.recover(() => {});
        for (let i = 0; i < NT; i++) {
            server.push("s" + i);
            tasks.push(cx.task((c) => {
                c.get(rev);
                c.suspend(new Promise((resolve) => {
                    loads.push({ snapshot: server[i], resolve });
                }), (v) => v);
            }, "s" + i));
        }
    });
    /** Watching effects, so loads start and settle as in an app. */
    const seen = [];
    for (let i = 0; i < NT; i++) {
        c.effect((c) => { seen[i] = c.get(tasks[i]); });
    }
    /** Waiters of every form: each run must resume, with what the tasks hold. */
    const waiters = [];
    const waitRoot = root((cx) => {
        for (let i = 0; i < NT; i++) {
            const j = ri(NT);
            const single = { runs: 0, done: 0, got: null, want: () => server[i] };
            /** Waits on the task from a step, after a promise. */
            cx.spawn((c) => {
                single.runs++;
                c.suspend(Promise.resolve(), () => {
                    c.suspend(tasks[i], (v) => {
                        single.got = v;
                        single.done++;
                    });
                });
            });
            const both = { runs: 0, done: 0, got: null, want: () => server[i] + "|" + server[j] };
            cx.spawn((c) => {
                both.runs++;
                c.suspend([tasks[i], tasks[j]], (vs) => {
                    both.got = vs.join("|");
                    both.done++;
                });
            });
            const called = { runs: 0, done: 0, got: null, want: () => server[i] };
            cx.spawn((c) => {
                called.runs++;
                c.suspend(tasks[i], (v) => {
                    called.got = v;
                    called.done++;
                });
            });
            waiters.push(single, both, called);
        }
    });

    /** @type {{ state: string, send: Function | null }[]} */
    const posts = [];
    const startPost = () => {
        const i = ri(NT);
        const j = rnd() < 0.3 ? ri(NT) : i;
        const tok = token();
        const post = { state: "open", send: null };
        posts.push(post);
        const full = rnd() < 0.5;
        const guess = (cx) => {
            cx.set(tasks[i], (v) => v + tok);
            if (j !== i) {
                cx.set(tasks[j], (v) => v + tok);
            }
        };
        /** The server takes the token when the request is answered. */
        const process = () => {
            server[i] += tok;
            if (j !== i) {
                server[j] += tok;
            }
            return [server[i], server[j]];
        };
        const answer = (cx, strings) => {
            if (full) {
                cx.set(tasks[i], strings[0]);
                if (j !== i) {
                    cx.set(tasks[j], strings[1]);
                }
            }
        };
        if (rnd() < 0.5) {
            rc.post((cx) => {
                guess(cx);
                /** The setup form: the answer is the post's step. */
                cx.suspend((resolve, reject) => {
                    post.send = (ok) => {
                        if (ok) {
                            resolve(process());
                        } else {
                            post.state = "failed";
                            failedTokens.push(tok);
                            reject(new Error("failed"));
                        }
                    };
                }, (strings) => {
                    answer(cx, strings);
                    post.state = "ok";
                });
            });
        } else {
            rc.post((cx) => {
                guess(cx);
                cx.suspend(() => new Promise((resolve, reject) => {
                    post.send = (ok) => {
                        if (ok) {
                            resolve(process());
                        } else {
                            post.state = "failed";
                            failedTokens.push(tok);
                            reject(new Error("failed"));
                        }
                    };
                }), (strings) => {
                    answer(cx, strings);
                    post.state = "ok";
                });
            });
        }
    };
    const answerPost = (ok) => {
        const ready = posts.filter((p) => p.state === "open" && p.send !== null);
        if (ready.length === 0) {
            return false;
        }
        const post = ready[ri(ready.length)];
        const send = post.send;
        post.send = null;
        send(ok);
        return true;
    };
    const answerLoad = () => {
        if (loads.length === 0) {
            return false;
        }
        const load = loads.splice(ri(loads.length), 1)[0];
        load.resolve(load.snapshot);
        return true;
    };

    const check = (step) => {
        for (let i = 0; i < NT; i++) {
            const value = c.peek(tasks[i]);
            const parts = value.split("+").slice(1);
            if (new Set(parts).size !== parts.length) {
                fail(step, `task ${i} shows a token twice: ${value}`);
            }
            for (let k = 0; k < failedTokens.length; k++) {
                if (parts.includes(failedTokens[k].slice(1))) {
                    fail(step, `task ${i} shows the token of a failed post: ${value}`);
                }
            }
        }
        const quiet = loads.length === 0 && posts.every((p) => p.state !== "open") &&
            tasks.every((t) => !t.is(Status.Loading));
        if (quiet) {
            for (let i = 0; i < NT; i++) {
                if (c.peek(tasks[i]) !== server[i]) {
                    fail(step, `task ${i} holds ${c.peek(tasks[i])}, the server ${server[i]}`);
                }
                if (seen[i] !== server[i]) {
                    fail(step, `task ${i}'s reader saw ${seen[i]}, the server ${server[i]}`);
                }
            }
            for (let k = 0; k < waiters.length; k++) {
                const w = waiters[k];
                if (w.done !== w.runs) {
                    fail(step, `waiter ${k} ran ${w.runs} times and resumed ${w.done}`);
                } else if (w.got !== w.want()) {
                    fail(step, `waiter ${k} got ${w.got}, the server holds ${w.want()}`);
                }
            }
        }
    };

    await micro();
    for (let step = 0; step < steps && failures.length === 0; step++) {
        const op = ri(12);
        if (op < 3) {
            startPost();
        } else if (op < 6) {
            answerPost(rnd() < 0.75);
        } else if (op < 9) {
            answerLoad();
        } else if (op === 9) {
            c.set(rev, step + 1);
        } else if (op === 10) {
            c.refresh(tasks[ri(NT)]);
        } else {
            const i = ri(NT);
            /** A push: only when the client isn't ahead of the server. */
            if (posts.every((p) => p.state !== "open")) {
                c.set(tasks[i], server[i]);
            }
        }
        await micro();
        check(step);
    }
    /** Let everything settle: every post and every load is answered. */
    for (let guard = 0; guard < 10000 && failures.length === 0; guard++) {
        const moved = answerPost(true) || answerLoad();
        await micro();
        if (!moved) {
            break;
        }
    }
    await micro();
    if (failures.length === 0) {
        check(steps);
        if (posts.some((p) => p.state === "open")) {
            fail(steps, "a post never settled");
        }
        for (let i = 0; i < NT; i++) {
            if (tasks[i].is(Status.Loading) || c.peek(tasks[i]) !== server[i]) {
                fail(steps, `in the end task ${i} holds ${c.peek(tasks[i])} (loading ${tasks[i].is(Status.Loading)}), the server ${server[i]}`);
            }
        }
    }
    c.dispose(waitRoot);
    c.dispose(r);
    return failures;
}

describe("post fuzz with loads", () => {
    test("a client that sends in turn agrees with the server whenever nothing is in flight, over 300 random runs", async () => {
        const failures = [];
        for (let seed = 1; seed <= 300 && failures.length === 0; seed++) {
            failures.push(...(await runServer(seed, 70)));
        }
        expect(failures).toEqual([]);
    });
});
