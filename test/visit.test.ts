import { describe, describeSrc, test, expect } from "#test-runner";
import { c, FLAG_VISIT } from "#anod-internal";
/** anod/internal is the sync engine alone: anod loads the async runtime. */
import "#anod";
import type { NodeFields } from "#anod-internal";
import type { Task } from "#anod";

/**
 * FLAG_VISIT is a scratch mark: every pass that sets it clears it again
 * before it returns. A mark left behind would make a later pass skip
 * the node. These run against the source, where _flag is readable.
 */

/** @returns {Promise<void>} */
function tick() {
  return new Promise((r) => setTimeout(r, 0));
}

/** A promise and its resolve. */
function later<T = unknown>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function marked(nodes: NodeFields[]) {
  return nodes.filter((node) => (node._flag & FLAG_VISIT) !== 0);
}

describeSrc("FLAG_VISIT", () => {
  test("a task settling to subscribers and waiters leaves no mark", async () => {
    const gate = later<number>();
    const s = c.signal(1);
    const t = c.task<number>((cx) => {
      const v = cx.get(s);
      cx.suspend(gate.promise, (g) => v + g);
    }, 0);
    const nodes: NodeFields[] = [s, t];
    const seen = [];
    c.root((cx) => {
      nodes.push(cx.effect(t, (v) => { seen.push(v); }));
      nodes.push(cx.subscribe(t, (v) => { seen.push(v); }));
      nodes.push(cx.compute((cx) => cx.get(t) * 2));
      /** A waiter only, and one that is a subscriber too. */
      nodes.push(cx.spawn((cx) => { cx.suspend(t, (v) => { seen.push(v); }); }));
      nodes.push(cx.spawn((cx) => {
        cx.get(s);
        cx.suspend(t, (v) => {
          seen.push(v);
          cx.get(t);
        });
      }));
      nodes.push(cx.task((cx) => { cx.suspend(t, (v) => v + 1); }, 0));
    });
    gate.resolve(10);
    await tick();
    expect(seen.length).toBeGreaterThan(0);
    expect(marked(nodes)).toEqual([]);
  });

  test("a quiet settle leaves no mark", async () => {
    let gate = later();
    const s = c.signal(1);
    const t = c.task((cx) => {
      cx.get(s);
      return gate.promise;
    }, 0);
    const nodes: NodeFields[] = [s, t];
    c.root((cx) => {
      nodes.push(cx.effect(t, () => { }));
      nodes.push(cx.spawn((cx) => { cx.suspend(t, () => { }); }));
    });
    gate.resolve(5);
    await tick();
    gate = later();
    c.set(s, 2);
    c.root((cx) => {
      nodes.push(cx.spawn((cx) => { cx.suspend(t, () => { }); }));
    });
    /** The same value again: the waiters resolve, the subscribers are not marked stale. */
    gate.resolve(5);
    await tick();
    expect(marked(nodes)).toEqual([]);
  });

  test("an array suspend and an error leave no mark", async () => {
    const a = later<number>();
    const b = later<void>();
    const t1 = c.task((cx) => a.promise, 0);
    const t2 = c.task((cx) => {
      cx.suspend(b.promise, () => {
        throw new Error("bad");
      });
    }, 0);
    const nodes: NodeFields[] = [t1, t2];
    let got;
    c.root((cx) => {
      cx.recover(() => true);
      nodes.push(cx.spawn((cx) => {
        cx.suspend([t1, t2], (v) => { got = v; }, (err) => { got = err; });
      }));
      nodes.push(cx.effect(t1, () => { }));
    });
    a.resolve(1);
    await tick();
    b.resolve();
    await tick();
    expect(got !== void 0).toBe(true);
    expect(marked(nodes)).toEqual([]);
  });

  test("a callback settle inside another node's run leaves no mark", () => {
    let resolveT!: (value: number) => void;
    const t = c.task((cx) => {
      cx.suspend((resolve) => { resolveT = resolve; });
    }, 0);
    const k = c.signal(0);
    const nodes: NodeFields[] = [t, k];
    c.root((cx) => {
      nodes.push(cx.effect(t, () => { }));
      nodes.push(cx.spawn((cx) => { cx.suspend(t, () => { }); }));
      nodes.push(cx.effect(k, (v) => {
        if (v === 1) {
          resolveT(3);
        }
      }));
    });
    c.set(k, 1);
    expect(c.peek(t)).toBe(3);
    expect(marked(nodes)).toEqual([]);
  });

  test("settling deps with duplicates leaves no mark", async () => {
    const gate = later<void>();
    const s = c.signal(1);
    const d1 = c.signal("a");
    const t = c.task((cx) => {
      let v = cx.get(s);
      const x = cx.get(d1);
      cx.suspend(gate.promise, () => {
        /** Read again in the step: duplicates in _deps. */
        v += cx.get(s);
        return v + x + cx.get(d1);
      });
    }, 0);
    const nodes: NodeFields[] = [s, d1, t];
    c.root((cx) => { nodes.push(cx.effect(t, () => { })); });
    gate.resolve();
    await tick();
    expect(c.peek(t)).toBe("2aa");
    expect(marked(nodes)).toEqual([]);
    c.set(d1, "z");
    expect(marked(nodes)).toEqual([]);
  });

  test("a detected suspend cycle leaves no mark", async () => {
    const gate = later<void>();
    let t2!: Task<number>;
    const t1 = c.task((cx) => {
      cx.suspend(gate.promise, () => {
        cx.suspend(t2, (v) => v);
      });
    }, 0);
    t2 = c.task((cx) => { cx.suspend(t1, (v) => v); }, 0);
    const nodes = [t1, t2];
    gate.resolve();
    await tick();
    expect(t1.is(1 << 4) || t2.is(1 << 4)).toBe(true);
    expect(marked(nodes)).toEqual([]);
  });
});
