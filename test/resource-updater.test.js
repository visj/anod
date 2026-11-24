import { describe, test, expect } from "#test-runner";
import { resource, batch } from "#anod";

describe("resource.set(updater, save)", () => {
  test("an optimistic save at idle writes what the updater returns, a function included, as a queued one does", () => {
    const f = () => "called";
    const idle = resource(0);
    idle.set(() => f, async () => {});
    const queued = resource(0);
    batch(() => {
      queued.set(() => f, async () => {});
    });
    expect(queued.get()).toBe(f);
    expect(idle.get()).toBe(f);
  });
});
