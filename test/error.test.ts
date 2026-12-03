import { describe, test, expect, thrown } from "#test-runner";
import { c, Mode, Status, Defect } from "#anod";
import {  } from "#anod-internal";
import type { Compute, Effect } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);


describe("error types", () => {
  describe("constants", () => {
    test("REJECT is 1, PANIC is 2", () => {
      expect(Defect.Reject).toBe(1);
      expect(Defect.Panic).toBe(2);
    });
  });

  describe("c.reject()", () => {
    test("sets error with type REJECT without throwing", () => {
      const s1 = c.signal(1);
      const c1 = c.compute((cx) => {
        let v = cx.get(s1);
        if (v > 10) {
          return cx.reject("too large");
        }
        return v;
      });
      expect(c.peek(c1)).toBe(1);
      expect(c1.is(Status.Error)).toBe(false);

      c.set(s1, 20);
      /** Compute is lazy — must pull to trigger re-run. */
      let caught;
      try {
        c.peek(c1);
      } catch (e) {
        caught = e;
      }
      expect(c1.is(Status.Error)).toBe(true);
      expect((c.peek(c1) as Defect).type).toBe(Defect.Reject);
      expect((c.peek(c1) as Defect).error).toBe("too large");
    });

    test("get() returns error POJO when rejected", () => {
      const c1 = c.compute((cx) => {
        return cx.reject("nope");
      });
      expect(c1.is(Status.Error)).toBe(true);
      expect((c.peek(c1) as Defect).type).toBe(Defect.Reject);
      expect((c.peek(c1) as Defect).error).toBe("nope");
    });

    test("reject propagates through bound compute", () => {
      const s1 = c.signal(0);
      const c1 = c.compute((cx) => {
        let v = cx.get(s1);
        if (v < 0) {
          return cx.reject("negative");
        }
        return v;
      });
      const c2 = c.compute(c1, (val) => val * 2);
      expect(c.peek(c2)).toBe(0);

      c.set(s1, -1);
      /** Pull to trigger re-run through the chain. */
      let caught;
      try {
        c.peek(c2);
      } catch (e) {
        caught = e;
      }
      expect(c2.is(Status.Error)).toBe(true);
      expect((c.peek(c2) as Defect).type).toBe(Defect.Reject);
    });

    test("reject recovers and compute re-runs on next change", () => {
      const s1 = c.signal(1);
      const c1 = c.compute((cx) => {
        let v = cx.get(s1);
        if (v > 10) {
          return cx.reject("too large");
        }
        return v;
      });
      expect(c.peek(c1)).toBe(1);

      c.set(s1, 20);
      try { c.peek(c1); } catch (e) { }
      expect(c1.is(Status.Error)).toBe(true);

      /** Fix the input — error clears, value updates. */
      c.set(s1, 5);
      expect(c.peek(c1)).toBe(5);
      expect(c1.is(Status.Error)).toBe(false);
    });
  });

  describe("a throw is a PANIC", () => {
    test("c.peek() gives the Defect of a compute that threw", () => {
      const c1 = c.compute((cx) => {
        throw "critical";
      });
      expect(c1.is(Status.Error)).toBe(true);
      expect(c.peek(c1).type).toBe(Defect.Panic);
      expect(c.peek(c1).error).toBe("critical");
    });

    test("panic in effect is caught by recover with correct type", () => {
      const s1 = c.signal(0);
      let recovered = null;
      c.root((r) => {
        r.recover((err) => {
          recovered = err;
          return true;
        });
        r.effect((cx) => {
          if (cx.get(s1) > 0) {
            throw "effect panic";
          }
        });
      });

      c.set(s1, 1);
      expect(recovered).not.toBeNull();
      expect(recovered!.type).toBe(Defect.Panic);
      expect(recovered!.error).toBe("effect panic");
    });

    test("a thrown error reaches recover as a PANIC too", () => {
      const s1 = c.signal(0);
      let types: number[] = [];
      c.root((r) => {
        r.effect((cx) => {
          cx.recover((err) => {
            types.push(err.type);
          });
          let v = cx.get(s1);
          if (v === 1) {
            throw "user panic";
          }
          if (v === 2) {
            throw new Error("unexpected");
          }
        });
      });

      c.set(s1, 1);
      c.set(s1, 0);
      c.set(s1, 2);
      expect(types).toEqual([Defect.Panic, Defect.Panic]);
    });

    test("panic in sync compute produces PANIC type", () => {
      const c1 = c.compute((cx) => {
        throw "sync panic";
      });
      expect(c1.is(Status.Error)).toBe(true);
      expect(c.peek(c1).type).toBe(Defect.Panic);
      expect(c.peek(c1).error).toBe("sync panic");
    });
  });

  describe("unexpected errors are PANIC", () => {
    test("an unexpected throw produces PANIC type", () => {
      const c1 = c.compute(() => {
        throw new Error("oops");
      });
      expect(c.peek(c1).type).toBe(Defect.Panic);
      expect((c.peek(c1).error as Error).message).toBe("oops");
    });

    test("throwing a non-Error produces PANIC wrapping the value", () => {
      const c1 = c.compute(() => {
        throw "string error";
      });
      expect(c.peek(c1).type).toBe(Defect.Panic);
      expect(c.peek(c1).error).toBe("string error");
    });

    test("an unexpected throw in an effect goes to recover", () => {
      const s1 = c.signal(0);
      let recovered = null;
      c.root((r) => {
        r.recover((err) => {
          recovered = err;
        });
        r.effect((cx) => {
          if (cx.get(s1) > 0) {
            throw new Error("crash");
          }
        });
      });

      c.set(s1, 1);
      expect(recovered!.type).toBe(Defect.Panic);
      expect(recovered!.error.message).toBe("crash");
    });
  });
});

describe("Defect identity", () => {
  test("c.reject() of a PANIC keeps the PANIC as it is", () => {
    const a = c.compute((cx) => { throw "p"; });
    const b = c.compute((cx) => cx.reject(cx.error(a)));
    expect(c.peek(b)).toBe(c.peek(a));
    expect((c.peek(b) as Defect).type).toBe(Defect.Panic);
  });

  test("a PANIC keeps its identity through a compute chain to an effect's handler", () => {
    const s = c.signal(0);
    let seen = null;
    let a!: Compute<number>;
    c.root((r) => {
      a = r.compute((cx) => {
        if (cx.get(s) === 1) {
          throw "deep";
        }
        return 0;
      });
      const b = r.compute((cx) => cx.get(a) + 1);
      const d = r.compute((cx) => cx.get(b) + 1);
      r.recover((err) => {
        seen = err;
      });
      r.effect((cx) => {
        cx.get(d);
      });
    });
    c.set(s, 1);
    expect((c.peek(a) as Defect).type).toBe(Defect.Panic);
    expect(seen).toBe(c.peek(a));
  });

  test("a REJECT two computes down: they hold the same Defect, and an effect's handler sees a PANIC with its error", () => {
    const s = c.signal(0);
    const a = c.compute((cx) => (cx.get(s) === 1 ? cx.reject("deep") : 1));
    const b = c.compute((cx) => cx.get(a) + 1);
    const d = c.compute((cx) => cx.get(b) + 1);
    const seen: Defect<unknown>[] = [];
    c.root((r) => {
      r.effect((cx) => {
        cx.recover((err) => seen.push(err));
        cx.get(d);
      });
    });
    c.set(s, 1);
    expect(c.peek(d)).toBe(c.peek(a));
    expect((c.peek(d) as Defect).type).toBe(Defect.Reject);
    expect(seen.length).toBe(1);
    expect(seen[0].type).toBe(Defect.Panic);
    expect(seen[0].error).toBe("deep");
  });

  test("an effect that catches a PANIC and throws it again keeps its identity", () => {
    const k = c.compute((cx) => { throw "id"; });
    let seen;
    c.root((r) => {
      r.recover((e) => {
        seen = e;
      });
      r.effect((cx) => {
        try {
          cx.get(k);
        } catch (e) {
          throw e;
        }
      });
    });
    expect(seen).toBe(c.peek(k));
  });
});

describe("c.error()", () => {
  test("null while healthy, the Defect once failed, null again once recovered, a new Defect at the next failure", () => {
    const s = c.signal(-1);
    const a = c.compute((cx) => {
      const v = cx.get(s);
      return v < 0 ? cx.reject("neg") : v;
    });
    const seen: (Defect | null)[] = [];
    c.effect((cx) => {
      seen.push(cx.error(a));
    });
    c.set(s, 1);
    c.set(s, -2);
    expect(seen.length).toBe(3);
    expect(seen[0]!.type).toBe(Defect.Reject);
    expect(seen[1]).toBe(null);
    expect(seen[2]!.error).toBe("neg");
    expect(seen[2]).not.toBe(seen[0]);
  });

  test("returns the Defect without throwing, the one c.get() throws, and the reader lives on", () => {
    const seen: unknown[] = [];
    let e!: Effect;
    c.root((r) => {
      const bad = r.compute(() => {
        throw "boom";
      });
      e = r.effect((cx) => {
        const d = cx.error(bad);
        let thrownVal = null;
        try {
          cx.get(bad);
        } catch (err) {
          thrownVal = err;
        }
        seen.push(d === thrownVal, d!.type, d!.error);
      });
    });
    expect(seen).toEqual([true, Defect.Panic, "boom"]);
    expect(e.is(Status.Error)).toBe(false);
  });

  test("is a read: on a disposed sender it fails the reader", () => {
    const s = c.signal(0);
    const a = c.compute((cx) => cx.get(s));
    c.dispose(a);
    const b = c.compute((cx) => cx.error(a));
    expect(b.is(Status.Error)).toBe(true);
    expect(c.peek(b)!.type).toBe(Defect.Panic);
  });
});

describe("reading a failed compute", () => {
  test("an effect that catches the read is not failed: it stays subscribed and runs when the compute recovers", () => {
    const s = c.signal(0);
    const comp = c.compute((cx) => {
      const v = cx.get(s);
      if (v === 1) {
        return cx.reject("odd");
      }
      return v;
    });
    const log: (number | string)[] = [];
    c.root((r) => {
      r.effect((cx) => {
        try {
          log.push(cx.get(comp));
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
    const s = c.signal(0);
    const log: (string | number)[] = [];
    const a = c.compute((cx) => (cx.get(s) === 1 ? cx.reject("a") : cx.get(s)));
    const safe = c.compute((cx) => {
      try {
        return cx.get(a);
      } catch (e) {
        return "fallback:" + e.error;
      }
    });
    c.root((r) => {
      r.effect((cx) => {
        log.push(cx.get(safe));
      });
    });
    c.set(s, 1);
    c.set(s, 2);
    expect(log).toEqual([0, "fallback:a", 2]);
    expect(safe.is(Status.Error)).toBe(false);
  });

  test("a bound compute on a failed dep is not called, holds the dep's Defect, and recovers with it", () => {
    const s = c.signal(0);
    let calls = 0;
    const a = c.compute((cx) => (cx.get(s) === 1 ? cx.reject("a") : 1));
    const b = c.compute(a, (v) => {
      calls++;
      return v + 1;
    });
    expect(c.peek(b)).toBe(2);
    c.set(s, 1);
    expect(c.peek(b)).toBe(c.peek(a));
    expect(calls).toBe(1);
    c.set(s, 2);
    expect(c.peek(b)).toBe(2);
    expect(calls).toBe(2);
  });

  test("reading a failed compute twice in one run throws both times", () => {
    const bad = c.compute(() => {
      throw new Error("boom");
    });
    const reader = c.compute((cx) => {
      const out: string[] = [];
      for (let i = 0; i < 2; i++) {
        try {
          cx.get(bad);
          out.push("value");
        } catch (e) {
          out.push("threw");
        }
      }
      return out;
    });
    expect(c.peek(reader)).toEqual(["threw", "threw"]);
  });

  test("STABLE and plain computes whose first run threw keep their dep, and recover once it stops throwing", () => {
    const s = c.signal(-1);
    const make = (mode: number) => c.compute((cx) => {
      const v = cx.get(s);
      if (v < 0) {
        throw new Error("neg");
      }
      return v * 10;
    }, void 0, mode);
    const stable = make(Mode.Stable);
    const plain = make(0);
    expect(stable.is(Status.Error)).toBe(true);
    expect(plain.is(Status.Error)).toBe(true);
    c.set(s, 2);
    expect(c.peek(stable)).toBe(20);
    expect(stable.is(Status.Error)).toBe(false);
    expect(c.peek(plain)).toBe(20);
    const seen: number[] = [];
    const e = c.effect(plain, (v) => { seen.push(v); });
    c.dispose(e);
    /** Unobserved again, it fails again on read, then recovers. */
    c.set(s, -1);
    expect((c.peek(plain) as Defect<Error>).error.message).toBe("neg");
    c.set(s, 3);
    expect(c.peek(plain)).toBe(30);
    expect(seen).toEqual([20]);
  });

  test("an EAGER compute that panics on a write: the writer gets nothing, its reader's handler gets the same Defect", () => {
    const s = c.signal(0);
    const seen: Defect<unknown>[] = [];
    let comp!: Compute<number>;
    c.root((r) => {
      comp = r.compute((cx) => {
        if (cx.get(s) === 1) {
          throw "eager";
        }
        return cx.get(s);
      }, void 0, Mode.Eager);
      r.effect((cx) => {
        cx.recover((err) => seen.push(err));
        cx.get(comp);
      });
    });
    expect(() => c.set(s, 1)).not.toThrow();
    expect(seen.length).toBe(1);
    expect(seen[0]).toBe(c.peek(comp));
    expect(seen[0].error).toBe("eager");
  });

  test("two computes reading each other: the reader's handler sees a PANIC holding Error('Cycle detected')", () => {
    const s = c.signal(0);
    const log: string[] = [];
    c.root((r) => {
      let b!: Compute<number>;
      const a = r.compute((cx) => (cx.get(s) === 1 ? cx.get(b) : 0));
      b = r.compute((cx) => cx.get(a));
      r.effect((cx) => {
        cx.recover((err) => log.push(err.type + " " + (err.error instanceof Error ? err.error.message : err.error)));
        cx.get(b);
      });
    });
    expect(() => c.set(s, 1)).not.toThrow();
    expect(log).toEqual([Defect.Panic + " Cycle detected"]);
  });

  test("a compute created in root() that fails does not make root() throw", () => {
    let comp!: Compute<never>;
    expect(() =>
      c.root((r) => {
        comp = r.compute((cx) => { throw "x"; });
      })
    ).not.toThrow();
    expect(comp.is(Status.Error)).toBe(true);
    expect(c.peek(comp).error).toBe("x");
  });
});

describe("whose handlers a compute's error goes to", () => {
  test("a compute of root A read by an effect of root B fails: B's handler is asked, A's is not", () => {
    const s = c.signal(0);
    const log: string[] = [];
    let comp!: Compute<number>;
    c.root((a) => {
      a.recover((err) => log.push("A:" + err.error));
      comp = a.compute((cx) => {
        if (cx.get(s) === 1) throw "bad";
        return 1;
      });
    });
    c.root((b) => {
      b.recover((err) => log.push("B:" + err.error));
      b.effect((cx) => {
        cx.get(comp);
      });
    });
    c.set(s, 1);
    expect(log).toEqual(["B:bad"]);
  });

  test("a compute whose cleanup throws when another tree pulls it: the reader's handler sees it, its owner's is not asked", () => {
    const s = c.signal(0);
    const log: string[] = [];
    let comp!: Compute<number>;
    c.root((a) => {
      a.effect((e1) => {
        e1.recover((err) => log.push("E1:" + err.error));
        comp = e1.compute((cx) => {
          const v = cx.get(s);
          cx.cleanup(() => {
            if (v === 0) {
              throw "cleanup";
            }
          });
          return v;
        });
      });
    });
    c.root((b) => {
      b.effect((cx) => {
        cx.recover((err) => log.push("reader:" + err.error));
        cx.get(comp);
      });
    });
    c.set(s, 1);
    expect(log).toEqual(["reader:cleanup"]);
    c.set(s, 2);
    expect(c.peek(comp)).toBe(2);
  });
});

describe("reject and panic edge cases", () => {
  test("a compute that rejects and then throws: the throw wins, as a PANIC", () => {
    const comp = c.compute((cx) => {
      cx.reject("first");
      throw "second";
    });
    expect(c.peek(comp).type).toBe(Defect.Panic);
    expect(c.peek(comp).error).toBe("second");
  });

  test("a compute that returns a Defect without rejecting holds it as a plain value", () => {
    const bad = c.compute((cx) => cx.reject("x"));
    const plain = c.compute(() => c.peek(bad));
    expect(plain.is(Status.Error)).toBe(false);
    let read;
    c.effect((cx) => {
      read = cx.get(plain);
    });
    expect(read).toBe(c.peek(bad));
  });
});
