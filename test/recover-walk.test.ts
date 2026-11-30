import { spawnSync } from "node:child_process";
import { describe, test, expect } from "#test-runner";
import { c } from "#anod";

/**
 * How an error walks the owner chain's c.recover() handlers when a
 * handler throws, or registers another handler.
 */

describe("the recover walk", () => {

  test("an owner is asked about the error a declined creation error's late handler threw instead", () => {
    const log: string[] = [];
    let thrown = null;
    try {
      c.root((r) => {
        r.recover((err) => {
          log.push("root:" + err.error);
          throw err;
        });
        r.effect((cx) => {
          try {
            cx.effect(() => {
              throw "child";
            });
          } catch (e) {
            cx.recover((err) => {
              log.push("late:" + err.error);
              throw "replaced";
            });
            throw e;
          }
        });
      });
    } catch (err) {
      thrown = err.error;
    }
    expect(log).toEqual(["root:child", "late:child", "root:replaced"]);
    expect(thrown).toBe("replaced");
  });

  test("a handler registered during the walk is asked once, whether the owner had one handler or several", () => {
    for (const several of [false, true]) {
      const log = [];
      try {
        c.root((r) => {
          r.effect((cx) => {
            if (several) {
              cx.recover((err) => {
                log.push("first");
                throw err;
              });
            }
            cx.recover((err) => {
              log.push("second");
              cx.recover((e) => {
                log.push("added:" + e.error);
                throw e;
              });
              throw err;
            });
            cx.effect(() => {
              throw "child";
            });
          });
        });
      } catch (err) {
        log.push("threw:" + err.error);
      }
      const expected = several ? ["first", "second", "added:child", "threw:child"] : ["second", "added:child", "threw:child"];
      expect(log).toEqual(expected);
    }
  });

  test("a handler registered during a run error's walk is not asked in that walk", () => {
    for (const several of [false, true]) {
      const log = [];
      const s = c.signal(0);
      try {
        c.root((r) => {
          r.effect((cx) => {
            if (several) {
              cx.recover((err) => {
                log.push("first");
                throw err;
              });
            }
            cx.recover((err) => {
              log.push("second");
              cx.recover(() => {
                log.push("added");
              });
              throw err;
            });
            if (cx.get(s) === 1) {
              throw "run";
            }
          });
        });
        c.set(s, 1);
      } catch (err) {
        log.push("threw:" + err.error);
      }
      const expected = several ? ["first", "second", "threw:run"] : ["second", "threw:run"];
      expect(log).toEqual(expected);
    }
  });
});
