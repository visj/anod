import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Spawn, Task } from "#anod";

/**
 * Branches that only a disposal racing a run reaches: a disposal asked
 * for while a settle runs.
 */

const tick = () => Promise.resolve();
const settle = async (n = 20) => {
  for (let i = 0; i < n; i++) {
    await tick();
  }
};


describe("a disposal asked for while a settle runs", () => {
  test("a task disposed by a dep its settle pulls is disposed after the settle: it finalizes once", async () => {
    const s = c.signal(1);
    const d = deferred();
    const log: string[] = [];
    let t!: Task<unknown>;
    const r = c.root((r) => {
      const k = r.compute((cx) => {
        if (cx.get(s) === 2) {
          cx.dispose(t);
        }
        return 0;
      });
      t = r.task((cx) => {
        cx.get(k);
        cx.finalize(() => log.push("final"));
        return d.promise;
      });
    });
    c.set(s, 2);
    d.resolve("a");
    await settle();
    expect(t.is(Status.Disposed)).toBe(true);
    expect(log).toEqual(["final"]);
    c.dispose(r);
  });
});

