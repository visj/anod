import { describe, test, expect } from "#test-runner";
import { spawnSync } from "node:child_process";
import path from "node:path";

/**
 * anod/core without anod/async: in a process of its own, since loading
 * any other entry installs the async runtime for the whole process.
 */
describe("anod/core alone", () => {
    test("runs the sync engine without the async runtime", () => {
        const fixture = path.resolve(import.meta.dirname, "fixtures/core-only.mjs");
        const url = import.meta.resolve("#anod-core");
        const out = spawnSync(process.execPath, [fixture, url], { encoding: "utf8" });
        expect((out.stdout + out.stderr).trim()).toBe("ok");
    });
});
