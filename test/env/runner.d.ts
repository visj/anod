import type { Defect } from "#anod";

/**
 * Types for "#test-runner": what bun.js and node.js both export. The
 * matchers are the ones node.js implements, so a test typed against them
 * runs in both.
 */

type Body = () => void | Promise<unknown>;

interface Suite {
	(name: string, body: () => void): void;
	skip(name: string, body: () => void): void;
}

interface Test {
	(name: string, body: Body, timeout?: number): void;
	skip(name: string, body: Body, timeout?: number): void;
}

interface Matchers {
	readonly not: Matchers;
	toBe(expected: unknown): void;
	toEqual(expected: unknown): void;
	toBeInstanceOf(expected: Function): void;
	toBeNull(): void;
	toBeUndefined(): void;
	toBeTruthy(): void;
	toBeGreaterThan(expected: number): void;
	toBeLessThanOrEqual(expected: number): void;
	toMatch(expected: string | RegExp): void;
	toContain(expected: unknown): void;
	toContainEqual(expected: unknown): void;
	toThrow(expected?: string | RegExp | Function): void;
}

export declare const describe: Suite;
export declare const test: Test;
export declare function expect(actual: unknown): Matchers;

/** Whether "#anod" resolved to the source files, not the minified build. */
export declare const SRC: boolean;
/** A describe whose tests read engine fields: skipped against dist. */
export declare const describeSrc: Suite;
/** Whether "#anod" is a development build, with its checks: src or dist/dev. */
export declare const DEV: boolean;
/** A describe whose tests need the development build's checks: skipped against the production builds. */
export declare const describeDev: Suite;
/** A describe for what misuse does in production, where the development build throws: skipped there. */
export declare const describeProd: Suite;
/** Whether `err` is a Defect of type FATAL, what a c.fatal() throws. */
export declare function isFatal(err: unknown): boolean;
/** What each error a Defect holds was given: its own, then its inner ones. */
export declare function errorsOf(err: unknown): unknown[];
/** Forces a full garbage collection. */
export declare function forceGC(): void;
/** Lets the microtask queue drain, then forces GC and calls back. */
export declare function collect(callback: () => void): void;
/** collect(), twice, as a promise. */
export declare function collectAsync(): Promise<void>;
/** Forces GC until every ref is cleared, or gives up. */
export declare function expectCollected(refs: WeakRef<object>[]): Promise<void>;

/** A promise with its resolve and reject, for a test to settle by hand. */
export interface Deferred<T> {
	promise: Promise<T>;
	resolve(value?: T | PromiseLike<T>): void;
	reject(error?: unknown): void;
}
export declare function deferred<T = unknown>(): Deferred<T>;
/**
 * The Defect fn throws; fails the test if fn returns. E is what the
 * Defect holds: an Error unless named.
 */
export declare function thrown<E = Error>(fn: () => unknown): Defect<E>;
/** What an error says: a Defect's error, and an error's message. */
export declare function msg(err: unknown): unknown;
