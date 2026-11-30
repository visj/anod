import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Compute, Post } from "#anod";

/** Branches of posts that only unusual code reaches. */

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

