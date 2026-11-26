import { describe, test, expect } from "#test-runner";
import { signal, root, c, Status } from "#anod";
import { Action, Effect } from "#anod-internal";

describe("action", () => {
  test("c.on() runs fn with the dep's value and its args, now and on each change", () => {
    const s = signal(1);
    const seen = [];
    const args = { tag: "a" };
    c.on(s, (v, a) => { seen.push([v, a]); }, args);
    c.set(s, 2);
    expect(seen).toEqual([[1, args], [2, args]]);
  });

  test("fn gets no context: the args are its second argument", () => {
    const s = signal(1);
    const calls = [];
    c.on(s, function () { calls.push(arguments.length, arguments[1]); });
    expect(calls).toEqual([2, void 0]);
  });

  test("a shared fn with args needs no closure per binding", () => {
    const s = signal("x");
    const els = [{}, {}];
    function title(val, el) { el.title = val; }
    c.on(s, title, els[0]);
    c.on(s, title, els[1]);
    c.set(s, "y");
    expect(els).toEqual([{ title: "y" }, { title: "y" }]);
  });

  test("it does not run when a compute dep settles to the same value", () => {
    const s = signal(1);
    const parity = c.compute((cx) => cx.get(s) % 2);
    let runs = 0;
    c.on(parity, () => { runs++; });
    c.set(s, 3);
    expect(runs).toBe(1);
    c.set(s, 4);
    expect(runs).toBe(2);
  });

  test("it runs once per batch", () => {
    const s = signal(1);
    const seen = [];
    c.on(s, (v) => { seen.push(v); });
    c.batch(() => {
      c.set(s, 10);
      c.set(s, 20);
    });
    expect(seen).toEqual([1, 20]);
  });

  test("its reads in fn are not tracked", () => {
    const s = signal(1);
    const other = signal("a");
    const seen = [];
    c.on(s, (v) => { seen.push(v + c.peek(other)); });
    c.set(other, "b");
    expect(seen).toEqual(["1a"]);
    c.set(s, 2);
    expect(seen).toEqual(["1a", "2b"]);
  });

  test("has 7 fields; an Effect has 12", () => {
    const s = signal(1);
    const a = c.on(s, () => { });
    const e = c.effect(s, () => { });
    expect(a instanceof Action).toBe(true);
    expect(Object.keys(a).length).toBe(7);
    expect(Object.keys(e).length).toBe(12);
  });

  test("has dispose(), is() and refresh(), and no context methods", () => {
    const s = signal(1);
    const a = c.on(s, () => { });
    for (const name of [
      "get", "peek", "set", "touch", "loading", "error", "cleanup", "recover",
      "finalize", "fatal", "suspend", "controller", "defer", "guard",
      "compute", "task", "effect", "spawn", "on", "action"
    ]) {
      expect(typeof a[name]).toBe("undefined");
    }
    for (const name of ["dispose", "is", "refresh"]) {
      expect(typeof a[name]).toBe("function");
    }
  });

  test("c.action no longer exists", () => {
    expect(typeof c.action).toBe("undefined");
    root((cx) => {
      expect(typeof cx.action).toBe("undefined");
      expect(typeof cx.on).toBe("function");
    });
  });

  test("dispose() stops it", () => {
    const s = signal(1);
    let runs = 0;
    const a = c.on(s, () => { runs++; });
    a.dispose();
    expect(a.is(Status.Disposed)).toBe(true);
    c.set(s, 2);
    expect(runs).toBe(1);
  });

  test("it can dispose itself through its node", () => {
    const s = signal(1);
    const seen = [];
    const a = c.on(s, (v) => {
      seen.push(v);
      if (v === 2) {
        a.dispose();
      }
    });
    c.set(s, 2);
    c.set(s, 3);
    expect(seen).toEqual([1, 2]);
  });

  test("refresh() runs it again with the same value", () => {
    const s = signal(1);
    const seen = [];
    const a = c.on(s, (v) => { seen.push(v); });
    a.refresh();
    expect(seen).toEqual([1, 1]);
  });

  test("a write in fn is guarded: it flushes after the action", () => {
    const s = signal(1);
    const out = signal(0);
    const log = [];
    c.on(out, (v) => { log.push("out" + v); });
    c.on(s, (v) => {
      c.set(out, v * 10);
      log.push("s" + v);
    });
    c.set(s, 2);
    expect(log).toEqual(["out0", "s1", "out10", "s2", "out20"]);
  });
});

describe("action order", () => {
  test("in one pass, the effects run before the actions", () => {
    const s = signal(1);
    const log = [];
    c.on(s, (v) => { log.push("action" + v); });
    c.effect(s, (v) => { log.push("effect" + v); });
    c.set(s, 2);
    expect(log).toEqual(["action1", "effect1", "effect2", "action2"]);
  });

  test("actions run in the order they were notified", () => {
    const a = signal(1);
    const b = signal(1);
    const log = [];
    c.on(b, (v) => { log.push("b" + v); });
    c.on(a, (v) => { log.push("a" + v); });
    c.batch(() => {
      c.set(a, 2);
      c.set(b, 2);
    });
    expect(log).toEqual(["b1", "a1", "a2", "b2"]);
  });
});

describe("action ownership", () => {
  test("disposing the root disposes its actions", () => {
    const s = signal(1);
    let runs = 0;
    let a;
    const r = root((cx) => { a = cx.on(s, () => { runs++; }); });
    r.dispose();
    expect(a.is(Status.Disposed)).toBe(true);
    c.set(s, 2);
    expect(runs).toBe(1);
  });

  test("an effect's re-run disposes the actions its last run created", () => {
    const outer = signal(0);
    const inner = signal("x");
    const actions = [];
    const seen = [];
    c.effect(outer, (o, cx) => {
      actions.push(cx.on(inner, (v, o) => { seen.push([o, v]); }, o));
    });
    c.set(outer, 1);
    expect(actions[0].is(Status.Disposed)).toBe(true);
    expect(actions[1].is(Status.Disposed)).toBe(false);
    c.set(inner, "y");
    expect(seen).toEqual([[0, "x"], [1, "x"], [1, "y"]]);
  });

  test("a disposal waiting on a shield freezes the actions under it", () => {
    const s = signal(1);
    const seen = [];
    let release;
    const r = root((cx) => {
      cx.spawn(async (cx) => {
        cx.shield();
        await cx.suspend(new Promise((res) => { release = res; }));
      });
      cx.on(s, (v) => { seen.push(v); });
    });
    r.dispose();
    c.set(s, 2);
    expect(seen).toEqual([1]);
    release();
  });

  test("an action created on c is not owned by the effect it is created in", () => {
    const outer = signal(0);
    const s = signal("a");
    let a;
    c.effect(outer, (o) => {
      if (o === 0) {
        a = c.on(s, () => { });
      }
    });
    c.set(outer, 1);
    expect(a.is(Status.Disposed)).toBe(false);
    expect(a instanceof Effect).toBe(false);
  });

  test("created on a disposed dep, its first run fails", () => {
    const k = c.compute(() => 1);
    k.dispose();
    let thrown = null;
    try {
      c.on(k, () => { });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).not.toBe(null);
  });
});

describe("action errors", () => {
  test("a throw on the first run reaches the creator's recover", () => {
    const s = signal(1);
    let caught = null;
    root((cx) => {
      cx.recover((err) => {
        caught = err;
      });
      cx.effect((cx) => {
        cx.on(s, () => { throw new Error("boom"); });
      });
    });
    expect(caught.error.message).toBe("boom");
  });

  test("an unhandled throw on the first run is thrown to the creator", () => {
    const s = signal(1);
    let thrown = null;
    try {
      c.on(s, () => { throw new Error("boom"); });
    } catch (err) {
      thrown = err;
    }
    expect(thrown.error.message).toBe("boom");
  });

  test("a throw on a re-run goes to the owner's recover, and disposes it", () => {
    const s = signal(1);
    let caught = null;
    let a;
    root((cx) => {
      cx.recover((err) => {
        caught = err;
      });
      a = cx.on(s, (v) => {
        if (v === 2) {
          throw new Error("boom");
        }
      });
    });
    c.set(s, 2);
    expect(caught.error.message).toBe("boom");
    expect(a.is(Status.Disposed)).toBe(true);
  });

  test("the error bubbles past owners that decline it", () => {
    const s = signal(1);
    const calls = [];
    root((cx) => {
      cx.recover(() => {
        calls.push("root");
      });
      cx.effect((cx) => {
        cx.recover((err) => {
          calls.push("effect");
          throw err;
        });
        cx.on(s, (v) => {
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
    const s = signal(1);
    const a = c.on(s, (v) => {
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
    const s = signal(1);
    const k = c.compute((cx) => {
      if (cx.get(s) === 2) {
        throw new Error("bad");
      }
      return cx.get(s);
    });
    const seen = [];
    let caught = null;
    let a;
    root((cx) => {
      cx.recover((err) => {
        caught = err;
      });
      a = cx.on(k, (v) => { seen.push(v); });
    });
    c.set(s, 2);
    expect(caught.error.message).toBe("bad");
    expect(a.is(Status.Disposed)).toBe(true);
    expect(seen).toEqual([1]);
  });

  test("one action's throw does not stop the others in the queue", () => {
    const s = signal(1);
    const seen = [];
    root((cx) => {
      cx.recover(() => { });
      cx.on(s, (v) => {
        if (v === 2) {
          throw new Error("boom");
        }
      });
      cx.on(s, (v) => { seen.push(v); });
    });
    c.set(s, 2);
    expect(seen).toEqual([1, 2]);
  });
});

describe("action reads", () => {
  test("bound to a task, it runs when the task settles", async () => {
    let resolve;
    const t = c.task(async (cx) => cx.suspend(new Promise((r) => { resolve = r; })), 0);
    const seen = [];
    const a = c.on(t, (v) => { seen.push(v); });
    let waited;
    c.spawn(async (cx) => { waited = await cx.suspend(t); });
    resolve(5);
    await new Promise((r) => setTimeout(r, 0));
    expect(waited).toBe(5);
    expect(seen).toEqual([0, 5]);
    expect(Object.keys(a).length).toBe(7);
  });
});
