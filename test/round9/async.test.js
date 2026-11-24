import { describe, test, expect } from "#test-runner";
import { signal, root, c } from "#anod";

/**
 * Round 9, async angle: the README's async promises (Async reactivity,
 * Async reactivity in depth, and the intro's "Async without races" and
 * "Tracking that survives await"), tried claim by claim.
 */

const settle = async (n = 20) => {
    for (let i = 0; i < n; i++) {
        await Promise.resolve();
    }
};

function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe("README async examples as written", () => {
    /** DOC (verifier: confirmed; no set() on a Signal in src/internal.js, README line 49 and on use it; duplicate of round9/sync.test.js "a signal can be written with signal.set()…", which is the one to keep). Hunter's note: the Quick example (and the Task, Spawn, c.suspend(), c.controller() and c.shield() examples) write with `query.set("ant")`, but since the snapshot refactor a signal has no set(): writes go through c.set(signal, value). The examples throw a TypeError as written. */
    test("the quick example's query.set() exists on a signal", () => {
        const query = signal("an");
        expect(typeof query.set).toBe("function");
    });
});

describe("abort on a dependency change", () => {
    /** UNCLEAR (verifier): ComputeProto._receive only forwards PENDING for a lazy task (no EAGER or WAITER), and its comment records why: "In-flight async work is left alone: the notice may resolve to no change, so it is only torn down when the node actually re-runs (_update) or is disposed". That reason holds for a PENDING notice, not for a direct dep change: the task is STALE, isCurrent() already drops its late result (checked: value stays, loading), yet c.controller() stays live until a read or disposal. The intro promises the abort; §c.controller() ("aborted when the node re-runs or is disposed") and §Eager creation, lazy pull (re-run on read) allow the narrow reading. Options: (a) abort the run of a loading task when it is marked STALE (route FLAG_LOADING to the COMPUTES branch of _receive, a mask change with no cost for other computes on the sync propagation path, and abort without re-running in the cold drain); a PENDING-marked one is only known dead at its settle (needsUpdate), so it would need a pull in the drain; (b) narrow the intro: aborted when the task re-runs, on its next read, or at once when EAGER or awaited. Recommend (a) for STALE, plus (b)'s wording for indirect deps. Hunter's note: a task loading with no readers whose dep changes leaves its request running. Why: the intro says "When a dependency changes while one is in flight, the old run is dropped: its late response never lands, and its AbortController is aborted"; README §Eager creation, lazy pull says a task is lazy after its first run, so it re-runs (and aborts) only on its next read, or at once with EAGER. The run is already dead (its late response is dropped), so aborting when it goes stale would keep laziness and the intro's promise. Actual: the controller stays live until the next read or disposal: a leaked request. */
    test("a loading task with no readers aborts its request when its dep changes", async () => {
        const id = signal(1);
        const ctrls = [];
        root((c) => {
            c.task(id, async (v, c) => {
                ctrls.push(c.controller());
                return await c.suspend(new Promise(() => {}));
            });
        });
        c.set(id, 2);
        await settle();
        expect(ctrls[0].signal.aborted).toBe(true);
    });
});

describe("uncovered guarantees (passing)", () => {
    test("a shielded spawn awaiting two tasks that both reload mid-await resumes with a pair from one snapshot", async () => {
        /** README Stale activation safety: "If a run suspends on 10 tasks, it continues once all 10 have settled, each with a valid value"; docs/reference/06-tearing: "Bob | a1, a2 is never shown". */
        const s = signal(1);
        const loads = { a: [], b: [] };
        const seen = [];
        root((c) => {
            const a = c.task(s, async (v, c) => {
                const d = deferred();
                loads.a.push([v, d]);
                return "a" + (await c.suspend(d.promise));
            });
            const b = c.task(s, async (v, c) => {
                const d = deferred();
                loads.b.push([v, d]);
                return "b" + (await c.suspend(d.promise));
            });
            c.spawn(async (c) => {
                c.shield();
                const pair = await c.suspend([a, b]);
                seen.push(pair.join(","));
            });
        });
        loads.a[0][1].resolve(1);
        await settle();
        c.set(s, 2);
        await settle();
        const lastB = loads.b[loads.b.length - 1];
        lastB[1].resolve(lastB[0]);
        await settle();
        const lastA = loads.a[loads.a.length - 1];
        lastA[1].resolve(lastA[0]);
        await settle();
        expect(seen).toEqual(["a2,b2"]);
    });

    test("a deferred token that changes while its request is in flight re-runs the task even when that request fails", async () => {
        /** README c.defer(): "the dependency is registered at settle time after the async work completes ... If it changed during the fetch, the task re-runs"; docs/reference/10: the token refresh case, where the old token's request is the one that fails. */
        const token = signal("t1");
        const calls = [];
        const loads = [];
        root((c) => {
            const data = c.task(async (c) => {
                const t = c.defer(token);
                calls.push(t);
                const d = deferred();
                loads.push(d);
                return await c.suspend(d.promise);
            });
            c.effect((c) => {
                c.rejected(data);
            });
        });
        c.set(token, "t2");
        loads[0].reject(new Error("401"));
        await settle();
        expect(calls).toEqual(["t1", "t2"]);
    });
});
