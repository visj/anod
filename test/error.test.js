import { describe, test, expect } from "#test-runner";
import { signal, root, REFUSE, PANIC, c, ERROR, EAGER } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

describe("error types", () => {
  describe("constants", () => {
    test("REFUSE is 1, PANIC is 2", () => {
      expect(REFUSE).toBe(1);
      expect(PANIC).toBe(2);
    });
  });

  describe("c.refuse()", () => {
    test("sets error with type REFUSE without throwing", () => {
      const s1 = signal(1);
      const c1 = c.compute((cx) => {
        let v = cx.val(s1);
        if (v > 10) {
          return cx.refuse("too large");
        }
        return v;
      });
      expect(c1.get()).toBe(1);
      expect(c1.is(ERROR)).toBe(false);

      c.set(s1, 20);
      /** Compute is lazy — must pull to trigger re-run. */
      let caught;
      try {
        c1.get();
      } catch (e) {
        caught = e;
      }
      expect(c1.is(ERROR)).toBe(true);
      expect(c1.get().type).toBe(REFUSE);
      expect(c1.get().error).toBe("too large");
    });

    test("get() returns error POJO when refused", () => {
      const c1 = c.compute((cx) => {
        return cx.refuse("nope");
      });
      expect(c1.is(ERROR)).toBe(true);
      expect(c1.get().type).toBe(REFUSE);
      expect(c1.get().error).toBe("nope");
    });

    test("refuse propagates through bound compute", () => {
      const s1 = signal(0);
      const c1 = c.compute((cx) => {
        let v = cx.val(s1);
        if (v < 0) {
          return cx.refuse("negative");
        }
        return v;
      });
      const c2 = c.compute(c1, (val) => val * 2);
      expect(c2.get()).toBe(0);

      c.set(s1, -1);
      /** Pull to trigger re-run through the chain. */
      let caught;
      try {
        c2.get();
      } catch (e) {
        caught = e;
      }
      expect(c2.is(ERROR)).toBe(true);
      expect(c2.get().type).toBe(REFUSE);
    });

    test("refuse recovers and compute re-runs on next change", () => {
      const s1 = signal(1);
      const c1 = c.compute((cx) => {
        let v = cx.val(s1);
        if (v > 10) {
          return cx.refuse("too large");
        }
        return v;
      });
      expect(c1.get()).toBe(1);

      c.set(s1, 20);
      try { c1.get(); } catch (e) { }
      expect(c1.is(ERROR)).toBe(true);

      /** Fix the input — error clears, value updates. */
      c.set(s1, 5);
      expect(c1.get()).toBe(5);
      expect(c1.is(ERROR)).toBe(false);
    });
  });

  describe("c.panic()", () => {
    test("get() returns error POJO when panicked", () => {
      const c1 = c.compute((cx) => {
        cx.panic("critical");
      });
      expect(c1.is(ERROR)).toBe(true);
      expect(c1.get().type).toBe(PANIC);
      expect(c1.get().error).toBe("critical");
    });

    test("panic in effect is caught by recover with correct type", () => {
      const s1 = signal(0);
      let recovered = null;
      root((r) => {
        r.recover((err) => {
          recovered = err;
          return true;
        });
        r.effect((cx) => {
          if (cx.val(s1) > 0) {
            cx.panic("effect panic");
          }
        });
      });

      c.set(s1, 1);
      expect(recovered).not.toBeNull();
      expect(recovered.type).toBe(PANIC);
      expect(recovered.error).toBe("effect panic");
    });

    test("a thrown error reaches recover as a PANIC too", () => {
      const s1 = signal(0);
      let types = [];
      root((r) => {
        r.effect((cx) => {
          cx.recover((err) => {
            types.push(err.type);
          });
          let v = cx.val(s1);
          if (v === 1) {
            cx.panic("user panic");
          }
          if (v === 2) {
            throw new Error("unexpected");
          }
        });
      });

      c.set(s1, 1);
      c.set(s1, 0);
      c.set(s1, 2);
      expect(types).toEqual([PANIC, PANIC]);
    });

    test("panic in sync compute produces PANIC type", () => {
      const c1 = c.compute((cx) => {
        cx.panic("sync panic");
      });
      expect(c1.is(ERROR)).toBe(true);
      expect(c1.get().type).toBe(PANIC);
      expect(c1.get().error).toBe("sync panic");
    });
  });

  describe("unexpected errors are PANIC", () => {
    test("an unexpected throw produces PANIC type", () => {
      const c1 = c.compute(() => {
        throw new Error("oops");
      });
      expect(c1.get().type).toBe(PANIC);
      expect(c1.get().error.message).toBe("oops");
    });

    test("throwing a non-Error produces PANIC wrapping the value", () => {
      const c1 = c.compute(() => {
        throw "string error";
      });
      expect(c1.get().type).toBe(PANIC);
      expect(c1.get().error).toBe("string error");
    });

    test("an unexpected throw in an effect goes to recover", () => {
      const s1 = signal(0);
      let recovered = null;
      root((r) => {
        r.recover((err) => {
          recovered = err;
        });
        r.effect((cx) => {
          if (cx.val(s1) > 0) {
            throw new Error("crash");
          }
        });
      });

      c.set(s1, 1);
      expect(recovered.type).toBe(PANIC);
      expect(recovered.error.message).toBe("crash");
    });
  });
});

describe("Defect identity", () => {
  test("c.refuse() of a PANIC keeps the PANIC as it is", () => {
    const a = c.compute((cx) => cx.panic("p"));
    const b = c.compute((cx) => cx.refuse(cx.rejected(a)));
    expect(b.get()).toBe(a.get());
    expect(b.get().type).toBe(PANIC);
  });

  test("a PANIC keeps its identity through a compute chain to an effect's handler", () => {
    const s = signal(0);
    let seen = null;
    let a;
    root((r) => {
      a = r.compute((cx) => {
        if (cx.val(s) === 1) {
          cx.panic("deep");
        }
        return 0;
      });
      const b = r.compute((cx) => cx.val(a) + 1);
      const d = r.compute((cx) => cx.val(b) + 1);
      r.recover((err) => {
        seen = err;
      });
      r.effect((cx) => {
        cx.val(d);
      });
    });
    c.set(s, 1);
    expect(a.get().type).toBe(PANIC);
    expect(seen).toBe(a.get());
  });

  test("a REFUSE two computes down: they hold the same Defect, and an effect's handler sees a PANIC with its error", () => {
    const s = signal(0);
    const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("deep") : 1));
    const b = c.compute((cx) => cx.val(a) + 1);
    const d = c.compute((cx) => cx.val(b) + 1);
    const seen = [];
    root((r) => {
      r.effect((cx) => {
        cx.recover((err) => seen.push(err));
        cx.val(d);
      });
    });
    c.set(s, 1);
    expect(d.get()).toBe(a.get());
    expect(d.get().type).toBe(REFUSE);
    expect(seen.length).toBe(1);
    expect(seen[0].type).toBe(PANIC);
    expect(seen[0].error).toBe("deep");
  });

  test("an effect that catches a PANIC and throws it again keeps its identity", () => {
    const k = c.compute((cx) => cx.panic("id"));
    let seen;
    root((r) => {
      r.recover((e) => {
        seen = e;
      });
      r.effect((cx) => {
        try {
          cx.val(k);
        } catch (e) {
          throw e;
        }
      });
    });
    expect(seen).toBe(k.get());
  });
});

describe("c.rejected()", () => {
  test("null while healthy, the Defect once failed, null again once recovered, a new Defect at the next failure", () => {
    const s = signal(-1);
    const a = c.compute((cx) => {
      const v = cx.val(s);
      return v < 0 ? cx.refuse("neg") : v;
    });
    const seen = [];
    c.effect((cx) => {
      seen.push(cx.rejected(a));
    });
    c.set(s, 1);
    c.set(s, -2);
    expect(seen.length).toBe(3);
    expect(seen[0].type).toBe(REFUSE);
    expect(seen[1]).toBe(null);
    expect(seen[2].error).toBe("neg");
    expect(seen[2]).not.toBe(seen[0]);
  });

  test("returns the Defect without throwing, the one c.val() throws, and the reader lives on", () => {
    const seen = [];
    let e;
    root((r) => {
      const bad = r.compute(() => {
        throw "boom";
      });
      e = r.effect((cx) => {
        const d = cx.rejected(bad);
        let thrownVal = null;
        try {
          cx.val(bad);
        } catch (err) {
          thrownVal = err;
        }
        seen.push(d === thrownVal, d.type, d.error);
      });
    });
    expect(seen).toEqual([true, PANIC, "boom"]);
    expect(e.is(ERROR)).toBe(false);
  });

  test("is a read: on a disposed sender it fails the reader", () => {
    const s = signal(0);
    const a = c.compute((cx) => cx.val(s));
    a.dispose();
    const b = c.compute((cx) => cx.rejected(a));
    expect(b.is(ERROR)).toBe(true);
    expect(b.get().type).toBe(PANIC);
  });
});

describe("reading a failed compute", () => {
  test("an effect that catches the read is not failed: it stays subscribed and runs when the compute recovers", () => {
    const s = signal(0);
    const comp = c.compute((cx) => {
      const v = cx.val(s);
      if (v === 1) {
        return cx.refuse("odd");
      }
      return v;
    });
    const log = [];
    root((r) => {
      r.effect((cx) => {
        try {
          log.push(cx.val(comp));
        } catch (e) {
          log.push("err:" + e.error);
        }
      });
    });
    c.set(s, 1);
    c.set(s, 2);
    expect(log).toEqual([0, "err:odd", 2]);
  });

  test("a compute that catches the read returns its fallback and is not failed", () => {
    const s = signal(0);
    const log = [];
    const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("a") : cx.val(s)));
    const safe = c.compute((cx) => {
      try {
        return cx.val(a);
      } catch (e) {
        return "fallback:" + e.error;
      }
    });
    root((r) => {
      r.effect((cx) => {
        log.push(cx.val(safe));
      });
    });
    c.set(s, 1);
    c.set(s, 2);
    expect(log).toEqual([0, "fallback:a", 2]);
    expect(safe.is(ERROR)).toBe(false);
  });

  test("a bound compute on a failed dep is not called, holds the dep's Defect, and recovers with it", () => {
    const s = signal(0);
    let calls = 0;
    const a = c.compute((cx) => (cx.val(s) === 1 ? cx.refuse("a") : 1));
    const b = c.compute(a, (v) => {
      calls++;
      return v + 1;
    });
    expect(b.get()).toBe(2);
    c.set(s, 1);
    expect(b.get()).toBe(a.get());
    expect(calls).toBe(1);
    c.set(s, 2);
    expect(b.get()).toBe(2);
    expect(calls).toBe(2);
  });

  test("an EAGER compute that panics on a write: the writer gets nothing, its reader's handler gets the same Defect", () => {
    const s = signal(0);
    const seen = [];
    let comp;
    root((r) => {
      comp = r.compute((cx) => {
        if (cx.val(s) === 1) {
          throw "eager";
        }
        return cx.val(s);
      }, void 0, EAGER);
      r.effect((cx) => {
        cx.recover((err) => seen.push(err));
        cx.val(comp);
      });
    });
    expect(thrown(() => c.set(s, 1))).toBe(null);
    expect(seen.length).toBe(1);
    expect(seen[0]).toBe(comp.get());
    expect(seen[0].error).toBe("eager");
  });

  test("two computes reading each other: the reader's handler sees a PANIC holding Error('Cycle detected')", () => {
    const s = signal(0);
    const log = [];
    root((r) => {
      let b;
      const a = r.compute((cx) => (cx.val(s) === 1 ? cx.val(b) : 0));
      b = r.compute((cx) => cx.val(a));
      r.effect((cx) => {
        cx.recover((err) => log.push(err.type + " " + (err.error instanceof Error ? err.error.message : err.error)));
        cx.val(b);
      });
    });
    expect(thrown(() => c.set(s, 1))).toBe(null);
    expect(log).toEqual([PANIC + " Cycle detected"]);
  });

  test("a compute created in root() that fails does not make root() throw", () => {
    let comp;
    const err = thrown(() =>
      root((r) => {
        comp = r.compute((cx) => cx.panic("x"));
      })
    );
    expect(err).toBe(null);
    expect(comp.is(ERROR)).toBe(true);
    expect(comp.get().error).toBe("x");
  });
});

describe("whose handlers a compute's error goes to", () => {
  test("a compute of root A read by an effect of root B fails: B's handler is asked, A's is not", () => {
    const s = signal(0);
    const log = [];
    let comp;
    root((a) => {
      a.recover((err) => log.push("A:" + err.error));
      comp = a.compute((cx) => (cx.val(s) === 1 ? cx.panic("bad") : 1));
    });
    root((b) => {
      b.recover((err) => log.push("B:" + err.error));
      b.effect((cx) => {
        cx.val(comp);
      });
    });
    c.set(s, 1);
    expect(log).toEqual(["B:bad"]);
  });

  test("a compute whose cleanup throws when another tree pulls it: the reader's handler sees it, its owner's is not asked", () => {
    const s = signal(0);
    const log = [];
    let comp;
    root((a) => {
      a.effect((e1) => {
        e1.recover((err) => log.push("E1:" + err.error));
        comp = e1.compute((cx) => {
          const v = cx.val(s);
          cx.cleanup(() => {
            if (v === 0) {
              throw "cleanup";
            }
          });
          return v;
        });
      });
    });
    root((b) => {
      b.effect((cx) => {
        cx.recover((err) => log.push("reader:" + err.error));
        cx.val(comp);
      });
    });
    c.set(s, 1);
    expect(log).toEqual(["reader:cleanup"]);
    c.set(s, 2);
    expect(comp.get()).toBe(2);
  });
});

describe("refuse and panic edge cases", () => {
  test("a compute that refuses and then throws: the throw wins, as a PANIC", () => {
    const comp = c.compute((cx) => {
      cx.refuse("first");
      throw "second";
    });
    expect(comp.get().type).toBe(PANIC);
    expect(comp.get().error).toBe("second");
  });

  test("a compute that returns a Defect without refusing holds it as a plain value", () => {
    const bad = c.compute((cx) => cx.refuse("x"));
    const plain = c.compute(() => bad.get());
    expect(plain.is(ERROR)).toBe(false);
    let read;
    c.effect((cx) => {
      read = cx.val(plain);
    });
    expect(read).toBe(bad.get());
  });
});
