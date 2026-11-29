import { describe, test, expect } from "#test-runner";
import { c } from "#anod";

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
    let resolve!: (value?: any) => void, reject!: (error?: any) => void;
    const promise = new Promise<any>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe("abort on a dependency change", () => {
    /** UNCLEAR (verifier): ComputeProto._receive only forwards PENDING for a lazy task (no EAGER or WAITER), and its comment records why: "In-flight async work is left alone: the notice may resolve to no change, so it is only torn down when the node actually re-runs (_update) or is disposed". That reason holds for a PENDING notice, not for a direct dep change: the task is STALE, isCurrent() already drops its late result (checked: value stays, loading), yet c.controller() stays live until a read or disposal. The intro promises the abort; §c.controller() ("aborted when the node re-runs or is disposed") and §Eager creation, lazy pull (re-run on read) allow the narrow reading. Options: (a) abort the run of a loading task when it is marked STALE (route FLAG_LOADING to the COMPUTES branch of _receive, a mask change with no cost for other computes on the sync propagation path, and abort without re-running in the cold drain); a PENDING-marked one is only known dead at its settle (needsUpdate), so it would need a pull in the drain; (b) narrow the intro: aborted when the task re-runs, on its next read, or at once when EAGER or awaited. Recommend (a) for STALE, plus (b)'s wording for indirect deps. Hunter's note: a task loading with no readers whose dep changes leaves its request running. Why: the intro says "When a dependency changes while one is in flight, the old run is dropped: its late response never lands, and its AbortController is aborted"; README §Eager creation, lazy pull says a task is lazy after its first run, so it re-runs (and aborts) only on its next read, or at once with EAGER. The run is already dead (its late response is dropped), so aborting when it goes stale would keep laziness and the intro's promise. Actual: the controller stays live until the next read or disposal: a leaked request.
     *  PORTED to callbacks (2026-11-28). */
    test("a loading task with no readers aborts its request when its dep changes", async () => {
        const id = c.signal(1);
        const ctrls: any[] = [];
        c.root((c) => {
            c.task(id, (v, c) => {
                ctrls.push(c.controller());
                c.suspend(new Promise(() => {}), (x) => x);
            });
        });
        c.set(id, 2);
        await settle();
        expect(ctrls[0].signal.aborted).toBe(true);
    });
});

describe("uncovered guarantees (passing)", () => {
    test("a shielded spawn waiting on two tasks that both reload meanwhile steps with a pair from one snapshot", async () => {
        /** README Stale activation safety: "If a run suspends on 10 tasks, it continues once all 10 have settled, each with a valid value"; docs/reference/06-tearing: "Bob | a1, a2 is never shown". */
        const s = c.signal(1);
        const loads = { a: [] as any[], b: [] as any[] };
        const seen: any[] = [];
        c.root((c) => {
            const a = c.task(s, (v, c) => {
                const d = deferred();
                loads.a.push([v, d]);
                c.suspend(d.promise, (x) => "a" + x);
            });
            const b = c.task(s, (v, c) => {
                const d = deferred();
                loads.b.push([v, d]);
                c.suspend(d.promise, (x) => "b" + x);
            });
            c.spawn((c) => {
                c.shield(true);
                c.suspend([a, b], (pair) => {
                    seen.push(pair.join(","));
                });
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

    test("a token that changes while its soft-shielded request is in flight re-runs the task even when that request fails", async () => {
        /** The token refresh case, where the old token's request is the one that fails: a soft shield re-runs a run that fails too. */
        const token = c.signal("t1");
        const calls: any[] = [];
        const loads: any[] = [];
        c.root((c) => {
            const data = c.task((c) => {
                const t = c.get(token);
                c.shield();
                calls.push(t);
                const d = deferred();
                loads.push(d);
                c.suspend(d.promise, (x) => x);
            });
            c.effect((c) => {
                c.error(data);
            });
        });
        c.set(token, "t2");
        loads[0].reject(new Error("401"));
        await settle();
        expect(calls).toEqual(["t1", "t2"]);
    });
});
