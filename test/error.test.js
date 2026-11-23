import { describe, test, expect } from "#test-runner";
import { signal, root, REFUSE, PANIC, c, ERROR } from "#anod";

const tick = () => Promise.resolve();
const settle = () => tick().then(tick).then(tick);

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
