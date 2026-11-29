import { describe, test, expect } from 'bun:test';
import { Defect } from '#anod';
export { deferred, msg, thrown } from './shared.js';

export { describe, test, expect };

/**
 * Whether "#anod" resolved to the source files, not the minified build.
 * The build renames the engine's fields, so tests that read them only
 * run against src.
 */
export const SRC = import.meta.resolve('#anod').endsWith('/src/index.js');

/** A describe whose tests read engine fields: skipped against dist. */
export const describeSrc = SRC ? describe : describe.skip;

/**
 * Whether "#anod" is a development build, with its checks (src/_dev.js):
 * the source files, or dist/dev/ under the "development" condition.
 */
export const DEV = SRC || import.meta.resolve('#anod').includes('/dist/dev/');

/** A describe whose tests need the development build's checks: skipped against the production builds. */
export const describeDev = DEV ? describe : describe.skip;
/** A describe for what misuse does in production, where the development build throws: skipped there. */
export const describeProd = DEV ? describe.skip : describe;

/** Whether `err` is a Defect of type FATAL, what a c.fatal() throws. */
export function isFatal(err) {
    return err !== null && typeof err === 'object' && err.type === Defect.Fatal;
}

/** What each error a Defect holds was given: its own, then its inner ones. */
export function errorsOf(err) {
    return [err.error].concat((err.inner || []).map((e) => e.error));
}

/** Forces a full stop-the-world GC via Bun's native API. */
export function forceGC() {
    Bun.gc(true);
}

/**
 * Lets the microtask queue drain, then forces GC and calls back.
 * @param {() => void} callback
 */
export function collect(callback) {
    setTimeout(() => {
        forceGC();
        callback();
    }, 10);
}

/**
 * Promise-based version of collect(). Two passes with setTimeout
 * between them to ensure all stack frames are unwound and WeakRef
 * targets are finalized before asserting.
 */
export async function collectAsync() {
    await new Promise((resolve) => collect(() => resolve()));
    await new Promise((resolve) => collect(() => resolve()));
}

/**
 * Anti-flake GC helper. Forces GC, then polls up to 50 times, a 10ms
 * timer and a full GC each, until every WeakRef clears. JSC scans the
 * native stack conservatively: a stale pointer left in a live stack slot
 * or register keeps an object alive, most often one a settled async fn
 * referenced, for a few GC cycles and now and then for hundreds of
 * milliseconds. Plain JS shows it without anod; Node's precise GC never
 * does. A node that is truly leaked is never collected, however long it
 * waits, so the test still fails, only later.
 * @param {WeakRef[]} refs
 */
export async function expectCollected(refs) {
    await collectAsync();
    for (let i = 0; i < 50; i++) {
        if (refs.every((ref) => ref.deref() === void 0)) {
            return;
        }
        await new Promise((r) => setTimeout(r, 10));
        forceGC();
    }
    /** Still held after every pass: a leak. */
    expect(refs.filter((ref) => ref.deref() !== void 0).length).toBe(0);
}
