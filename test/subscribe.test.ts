import { describe, test, expect } from "#test-runner";
import { c, Status } from "#anod";
import type { RootContext } from "#anod";
import { Subscribe, Effect } from "#anod-internal";

describe("subscribe", () => {
  test("c.subscribe() runs fn with the dep's value and its args, now and on each change", () => {
    const s = c.signal(1);
    const seen: ((number | { tag: string; })[])[] = [];
    const args = { tag: "a" };
    c.subscribe(s, (v, a) => { seen.push([v, a]); }, args);
    c.set(s, 2);
    expect(seen).toEqual([[1, args], [2, args]]);
  });

  test("fn gets no context: the args are its second argument, prev its third", () => {
    const s = c.signal(1);
    const calls: unknown[] = [];
    c.subscribe(s, function () { calls.push(arguments.length, arguments[1], arguments[2]); });
    expect(calls).toEqual([3, void 0, void 0]);
  });

  test("what fn returns is its prev the next time: undefined the first time", () => {
    const s = c.signal(1);
    const seen: (void | undefined)[] = [];
    c.subscribe(s, (v, args, prev) => {
      seen.push(prev);
      return v * 10;
    });
    c.set(s, 2);
    c.set(s, 3);
    expect(seen).toEqual([void 0, 10, 20]);
  });

  test("a shared fn keeps per-binding state in prev, with args, and no closure", () => {
    const s = c.signal("a");
    const els = [{ log: [] as string[] }, { log: [] as string[] }];
    function swap(val: string, el: { log: string[] }, prev: string | undefined) {
      el.log.push((prev === void 0 ? "" : prev + ">") + val);
      return val;
    }
    c.subscribe(s, swap, els[0]);
    c.set(s, "b");
    c.subscribe(s, swap, els[1]);
    c.set(s, "c");
    expect(els[0].log).toEqual(["a", "a>b", "b>c"]);
    expect(els[1].log).toEqual(["b", "b>c"]);
  });

  test("a run that throws keeps the prev it had: the subscription is disposed", () => {
    const s = c.signal(1);
    const seen: (void | undefined)[] = [];
    let sub!: Subscribe;
    c.root((r) => {
      r.recover(() => true);
      sub = r.subscribe(s, (v, args, prev) => {
        seen.push(prev);
        if (v === 2) {
          throw new Error("boom");
        }
        return v;
      });
    });
    c.set(s, 2);
    expect(seen).toEqual([void 0, 1]);
    expect(sub.is(Status.Disposed)).toBe(true);
  });

  test("a shared fn with args needs no closure per binding", () => {
    const s = c.signal("x");
    const els: { title?: string }[] = [{}, {}];
    function title(val: string, el: { title?: string }) { el.title = val; }
    c.subscribe(s, title, els[0]);
    c.subscribe(s, title, els[1]);
    c.set(s, "y");
    expect(els).toEqual([{ title: "y" }, { title: "y" }]);
  });

  test("it does not run when a compute dep settles to the same value", () => {
    const s = c.signal(1);
    const parity = c.compute((cx) => cx.get(s) % 2);
    let runs = 0;
    c.subscribe(parity, () => { runs++; });
    c.set(s, 3);
    expect(runs).toBe(1);
    c.set(s, 4);
    expect(runs).toBe(2);
  });

  test("it runs once per batch", () => {
    const s = c.signal(1);
    const seen: number[] = [];
    c.subscribe(s, (v) => { seen.push(v); });
    c.batch(() => {
      c.set(s, 10);
      c.set(s, 20);
    });
    expect(seen).toEqual([1, 20]);
  });

  test("its reads in fn are not tracked", () => {
    const s = c.signal(1);
    const other = c.signal("a");
    const seen: string[] = [];
    c.subscribe(s, (v) => { seen.push(v + c.peek(other)); });
    c.set(other, "b");
    expect(seen).toEqual(["1a"]);
    c.set(s, 2);
    expect(seen).toEqual(["1a", "2b"]);
  });

  test("has 8 fields; an Effect has 12", () => {
    const s = c.signal(1);
    const a = c.subscribe(s, () => { });
    const e = c.effect(s, () => { });
    expect(a instanceof Subscribe).toBe(true);
    expect(Object.keys(a).length).toBe(8);
    expect(Object.keys(e).length).toBe(12);
  });

  test("has is(), and no context methods", () => {
    const s = c.signal(1);
    const a = c.subscribe(s, () => { });
    for (const name of [
      "get", "peek", "set", "touch", "loading", "error", "cleanup", "recover",
      "finalize", "fatal", "suspend", "controller", "defer", "guard",
      "compute", "task", "effect", "spawn", "subscribe", "on", "action", "dispose", "refresh"
    ]) {
      expect(typeof (a as unknown as Record<string, unknown>)[name]).toBe("undefined");
    }
    expect(typeof a.is).toBe("function");
  });

  test("c.on and c.action no longer exist: c.subscribe() is the factory", () => {
    // @ts-expect-error: not a method of this context; this pins that it's absent
    expect(typeof c.action).toBe("undefined");
    // @ts-expect-error: not a method of this context; this pins that it's absent
    expect(typeof c.on).toBe("undefined");
    c.root((cx) => {
      // @ts-expect-error: not a method of this context; this pins that it's absent
      expect(typeof cx.action).toBe("undefined");
      // @ts-expect-error: not a method of this context; this pins that it's absent
      expect(typeof cx.on).toBe("undefined");
      expect(typeof cx.subscribe).toBe("function");
    });
  });

  test("dispose() stops it", () => {
    const s = c.signal(1);
    let runs = 0;
    const a = c.subscribe(s, () => { runs++; });
    c.dispose(a);
    expect(a.is(Status.Disposed)).toBe(true);
    c.set(s, 2);
    expect(runs).toBe(1);
  });

  test("it can dispose itself through its node", () => {
    const s = c.signal(1);
    const seen: number[] = [];
    const a = c.subscribe(s, (v) => {
      seen.push(v);
      if (v === 2) {
        c.dispose(a);
      }
    });
    c.set(s, 2);
    c.set(s, 3);
    expect(seen).toEqual([1, 2]);
  });

  test("refresh() runs it again with the same value", () => {
    const s = c.signal(1);
    const seen: number[] = [];
    const a = c.subscribe(s, (v) => { seen.push(v); });
    c.refresh(a);
    expect(seen).toEqual([1, 1]);
  });

  test("a write in fn is guarded: it flushes after the subscription", () => {
    const s = c.signal(1);
    const out = c.signal(0);
    const log: string[] = [];
    c.subscribe(out, (v) => { log.push("out" + v); });
    c.subscribe(s, (v) => {
      c.set(out, v * 10);
      log.push("s" + v);
    });
    c.set(s, 2);
    expect(log).toEqual(["out0", "s1", "out10", "s2", "out20"]);
  });
});

describe("subscription order", () => {
  test("in one pass, the effects run before the subscriptions", () => {
    const s = c.signal(1);
    const log: string[] = [];
    c.subscribe(s, (v) => { log.push("action" + v); });
    c.effect(s, (v) => { log.push("effect" + v); });
    c.set(s, 2);
    expect(log).toEqual(["action1", "effect1", "effect2", "action2"]);
  });

  test("subscriptions run in the order they were notified", () => {
    const a = c.signal(1);
    const b = c.signal(1);
    const log: string[] = [];
    c.subscribe(b, (v) => { log.push("b" + v); });
    c.subscribe(a, (v) => { log.push("a" + v); });
    c.batch(() => {
      c.set(a, 2);
      c.set(b, 2);
    });
    expect(log).toEqual(["b1", "a1", "a2", "b2"]);
  });
});

describe("subscription ownership", () => {
  test("disposing the root disposes its subscriptions", () => {
    const s = c.signal(1);
    let runs = 0;
    let a!: Subscribe;
    const r = c.root((cx) => { a = cx.subscribe(s, () => { runs++; }); });
    c.dispose(r);
    expect(a.is(Status.Disposed)).toBe(true);
    c.set(s, 2);
    expect(runs).toBe(1);
  });

  test("an effect's re-run disposes the subscriptions its last run created", () => {
    const outer = c.signal(0);
    const inner = c.signal("x");
    const subscriptions: Subscribe[] = [];
    const seen: ((string | number)[])[] = [];
    c.effect(outer, (o, cx) => {
      subscriptions.push(cx.subscribe(inner, (v, o) => { seen.push([o, v]); }, o));
    });
    c.set(outer, 1);
    expect(subscriptions[0].is(Status.Disposed)).toBe(true);
    expect(subscriptions[1].is(Status.Disposed)).toBe(false);
    c.set(inner, "y");
    expect(seen).toEqual([[0, "x"], [1, "x"], [1, "y"]]);
  });

  test("a disposal waiting on a shield freezes the subscriptions under it", () => {
    const s = c.signal(1);
    const seen: number[] = [];
    let release!: () => void;
    const r = c.root((cx) => {
      cx.spawn((cx) => {
        cx.shield(true);
        cx.suspend(new Promise<void>((res) => { release = res; }), () => { });
      });
      cx.subscribe(s, (v) => { seen.push(v); });
    });
    c.dispose(r);
    c.set(s, 2);
    expect(seen).toEqual([1]);
    release();
  });

  test("a subscription created on a root's c is not owned by the effect it is created in", () => {
    const outer = c.signal(0);
    const s = c.signal("a");
    let a!: Subscribe;
    /** The global c can't be used in the effect: a root that isn't
     *  running makes the subscription there instead. */
    let rc!: RootContext;
    const r = c.root((r) => { rc = r; });
    c.effect(outer, (o) => {
      if (o === 0) {
        a = rc.subscribe(s, () => { });
      }
    });
    c.set(outer, 1);
    expect(a.is(Status.Disposed)).toBe(false);
    expect(a instanceof Effect).toBe(false);
    c.dispose(r);
    expect(a.is(Status.Disposed)).toBe(true);
  });

  test("created on a disposed dep, its first run fails", () => {
    const k = c.compute(() => 1);
    c.dispose(k);
    let thrown = null;
    try {
      c.subscribe(k, () => { });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).not.toBe(null);
  });
});

describe("subscription errors", () => {
  test("a throw on the first run reaches the creator's recover", () => {
    const s = c.signal(1);
    let caught = null;
    c.root((cx) => {
      cx.recover((err) => {
        caught = err;
      });
      cx.effect((cx) => {
        cx.subscribe(s, () => { throw new Error("boom"); });
      });
    });
    expect(caught!.error.message).toBe("boom");
  });

  test("an unhandled throw on the first run is thrown to the creator", () => {
    const s = c.signal(1);
    let thrown = null;
    try {
      c.subscribe(s, () => { throw new Error("boom"); });
    } catch (err) {
      thrown = err;
    }
    expect(thrown.error.message).toBe("boom");
  });

  test("a throw on a re-run goes to the owner's recover, and disposes it", () => {
    const s = c.signal(1);
    let caught = null;
    let a!: Subscribe;
    c.root((cx) => {
      cx.recover((err) => {
        caught = err;
      });
      a = cx.subscribe(s, (v) => {
        if (v === 2) {
          throw new Error("boom");
        }
      });
    });
    c.set(s, 2);
    expect(caught!.error.message).toBe("boom");
    expect(a.is(Status.Disposed)).toBe(true);
  });

  test("the error bubbles past owners that decline it", () => {
    const s = c.signal(1);
    const calls: string[] = [];
    c.root((cx) => {
      cx.recover(() => {
        calls.push("root");
      });
      cx.effect((cx) => {
        cx.recover((err) => {
          calls.push("effect");
          throw err;
        });
        cx.subscribe(s, (v) => {
          if (v === 2) {
            throw new Error("boom");
          }
        });
      });
    });
    c.set(s, 2);
    expect(calls).toEqual(["effect", "root"]);
  });

  test("an unhandled throw on a re-run disposes it and escapes the write", () => {
    const s = c.signal(1);
    const a = c.subscribe(s, (v) => {
      if (v === 2) {
        throw new Error("boom");
      }
    });
    let thrown = null;
    try {
      c.set(s, 2);
    } catch (err) {
      thrown = err;
    }
    expect(thrown.error.message).toBe("boom");
    expect(a.is(Status.Disposed)).toBe(true);
  });

  test("a compute dep that throws reaches the owner's recover, and fn is not called", () => {
    const s = c.signal(1);
    const k = c.compute((cx) => {
      if (cx.get(s) === 2) {
        throw new Error("bad");
      }
      return cx.get(s);
    });
    const seen: number[] = [];
    let caught = null;
    let a!: Subscribe;
    c.root((cx) => {
      cx.recover((err) => {
        caught = err;
      });
      a = cx.subscribe(k, (v) => { seen.push(v); });
    });
    c.set(s, 2);
    expect(caught!.error.message).toBe("bad");
    expect(a.is(Status.Disposed)).toBe(true);
    expect(seen).toEqual([1]);
  });

  test("one subscription's throw does not stop the others in the queue", () => {
    const s = c.signal(1);
    const seen: number[] = [];
    c.root((cx) => {
      cx.recover(() => { });
      cx.subscribe(s, (v) => {
        if (v === 2) {
          throw new Error("boom");
        }
      });
      cx.subscribe(s, (v) => { seen.push(v); });
    });
    c.set(s, 2);
    expect(seen).toEqual([1, 2]);
  });
});

describe("subscription reads", () => {
  test("bound to a task, it runs when the task settles", async () => {
    let resolve!: (value: number) => void;
    const t = c.task((cx) => new Promise<number>((r) => { resolve = r; }), 0);
    const seen: number[] = [];
    const a = c.subscribe(t, (v) => { seen.push(v); });
    let waited;
    c.spawn((cx) => { cx.suspend(t, (v) => { waited = v; }); });
    resolve(5);
    await new Promise((r) => setTimeout(r, 0));
    expect(waited).toBe(5);
    expect(seen).toEqual([0, 5]);
    expect(Object.keys(a).length).toBe(8);
  });
});
