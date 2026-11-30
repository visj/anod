import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Compute, Post } from "#anod";

/** Branches of guards and posts that only unusual code reaches. */

const tick = () => Promise.resolve();
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) {
    await tick();
  }
};


function catching(fn: () => void): unknown {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

describe("a post's context at idle", () => {
  test("c.touch() in the reaction of a thenable a post returns is a write from outside: it lands at once", async () => {
    const m = c.signal({ n: 0 });
    const x = c.signal(0);
    const seen: number[][] = [];
    const r = c.root((r) => {
      r.effect((c) => {
        seen.push([c.get(m).n, c.get(x)]);
      });
    });
    const ch = c.channel(0);
    const d = deferred();
    let between;
    /** The post waits on the thenable it returns: the reaction is no
     *  step of the post, and its context writes there as from outside. */
    c.post(ch, (pc) => d.promise.then(() => {
      c.peek(m).n = 1;
      pc.touch(m);
      between = seen.length;
      pc.set(x, 1);
    }));
    d.resolve();
    await settle();
    /** Each write lands before the next one is made. */
    expect(between).toBe(2);
    expect(seen).toEqual([[0, 0], [1, 0], [1, 1]]);
    c.dispose(r);
  });

  test("c.touch() through a post's context once the post has ended touches at once", async () => {
    const m = c.signal({ n: 0 });
    const seen: number[] = [];
    const r = c.root((r) => {
      r.effect((c) => {
        seen.push(c.get(m).n);
      });
    });
    const ch = c.channel(0);
    let kept!: Post;
    c.post(ch, (pc) => {
      // oxlint-disable-next-line anod/no-context-escape -- what an ended post's kept context does
      kept = pc;
    });
    await settle();
    c.peek(m).n = 1;
    kept.touch(m);
    expect(seen).toEqual([0, 1]);
    c.dispose(r);
  });

  test("c.suspend(request) through a post's context once the post has ended throws, and sends nothing", async () => {
    const ch = c.channel(0);
    let kept!: Post;
    c.post(ch, (pc) => {
      // oxlint-disable-next-line anod/no-context-escape -- what an ended post's kept context does
      kept = pc;
    });
    await settle();
    let sent = false;
    const err = catching(() => kept.suspend(() => {
      sent = true;
    }));
    expect(err !== null && (err as Error).message).toBe("Cannot use a context outside its run");
    await settle();
    expect(sent).toBe(false);
  });
});

describe("a guard whose fn only disposes", () => {
  test("the writer is released once the disposal has drained: a later change runs it again", () => {
    const s = c.signal(0);
    const runs: number[] = [];
    let cleaned = 0;
    const other = c.root((r) => {
      r.cleanup(() => {
        cleaned++;
      });
    });
    const r = c.root((r) => {
      r.effect((c) => {
        runs.push(c.get(s));
        if (runs.length === 1) {
          c.guard(() => c.dispose(other));
        }
      });
    });
    expect(cleaned).toBe(1);
    expect(runs).toEqual([0]);
    c.set(s, 1);
    expect(runs).toEqual([0, 1]);
    c.dispose(r);
  });
});

describe("a guard whose writer reads a compute in a linked cycle", () => {
  test("the cycle met while the writer's deps are brought up to date is thrown by the write that started the flush, and the writer is released", async () => {
    const message = (err: unknown) => {
      const e = err !== null && typeof err === "object" && "error" in err && err.error !== void 0 ? err.error : err;
      return e instanceof Error ? e.message : String(e);
    };
    const s = c.signal(0);
    const z = c.signal(0);
    /** Recomputes to the same value: what reads it only checks, never re-runs. */
    const k = c.compute((cx) => (cx.get(s), 1));
    let b!: Compute<number>;
    /** a's step waits on b, which already read a: the link closes
     *  with neither node running. */
    const a = c.task((cx) => {
      cx.get(k);
      cx.suspend(tick(), () => {
        cx.suspend(b, () => {
          cx.suspend(new Promise(() => {}), () => { });
        });
      });
    });
    /** Two deps, so that bringing b up to date walks it (checkRun). */
    b = c.compute((cx) => (cx.get(z), cx.loading(a), 1));
    const go = c.signal(false);
    const w = c.signal(0);
    const seen: unknown[] = [];
    const errors: string[] = [];
    const r = c.root((r) => {
      r.recover((err) => {
        errors.push(message(err));
      });
      r.effect((cx) => {
        cx.get(w);
        seen.push(cx.get(b));
        if (cx.get(go)) {
          cx.guard(() => cx.set(s, 1));
        }
      });
    });
    await settle();
    let thrown = null;
    try {
      c.set(go, true);
    } catch (err) {
      thrown = message(err);
    }
    expect(thrown).toBe("Cycle detected");
    /** The walk unwound its stack: an unrelated chain still updates. */
    const x = c.signal(1);
    const y = c.compute((cx) => cx.get(x) * 2);
    c.set(x, 2);
    expect(c.peek(y)).toBe(4);
    /** The guard did not run the writer, and its error went to the
     *  write, not to the writer's owners. */
    expect([seen, errors]).toEqual([[1, 1], []]);
    /** A change from elsewhere runs it: its read of b meets the cycle. */
    c.set(w, 1);
    expect([seen, errors]).toEqual([[1, 1], ["Cycle detected"]]);
    c.dispose(r);
  });
});
