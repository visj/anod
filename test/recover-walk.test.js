import { spawnSync } from "node:child_process";
import { describe, test, expect } from "#test-runner";
import { signal, root, c } from "#anod";

/**
 * How an error walks the owner chain's c.recover() handlers when a
 * handler throws, registers another handler, or a shield's replay
 * throws once a handler has taken the run's error.
 */

describe("the recover walk", () => {
  test("a replay that throws after a handler took the run's error reaches the platform as its own error", () => {
    const src = new URL("../src/index.js", import.meta.url).href;
    const script = `
      import { root, signal, c } from ${JSON.stringify(src)};
      let seen = null;
      process.on("unhandledRejection", (reason) => {
        seen = reason instanceof TypeError ? "TypeError" : reason && reason.error;
      });
      const s = signal(0);
      let release;
      const gate = new Promise((r) => { release = r; });
      root((r) => {
        r.recover((err) => {
          if (err.error !== "late") {
            throw err;
          }
        });
        r.effect((cx) => {
          if (cx.get(s) === 1) {
            throw "boom";
          }
          cx.spawn((cy) => {
            cy.shield(true);
            cy.suspend(gate, () => {
              throw "late";
            });
          });
        });
      });
      c.set(s, 1);
      release();
      setTimeout(() => console.log(JSON.stringify({ seen })), 20);
    `;
    const args = process.versions.bun !== void 0 ? ["-e", script] : ["--input-type=module", "-e", script];
    const out = spawnSync(process.execPath, args, { encoding: "utf8" });
    expect(JSON.parse(out.stdout.trim())).toEqual({ seen: "boom" });
  });

  test("an owner is asked about the error a declined creation error's late handler threw instead", () => {
    const log = [];
    let thrown = null;
    try {
      root((r) => {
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
        root((r) => {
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
      const s = signal(0);
      try {
        root((r) => {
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
