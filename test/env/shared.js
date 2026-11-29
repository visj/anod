/**
 * Helpers that don't depend on the runner: bun.js and node.js both
 * re-export them, so "#test-runner" has them under either.
 */

/**
 * A promise with its resolve and reject, for a test to settle by hand.
 * @template T
 * @returns {{ promise: Promise<T>, resolve: (value?: T | PromiseLike<T>) => void, reject: (error?: unknown) => void }}
 */
export function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * What fn throws. A test that calls this expects a throw, so it fails
 * if fn returns: to pin that fn returns, use expect(fn).not.toThrow().
 * @param {function(): *} fn
 * @returns {*}
 */
export function thrown(fn) {
	try {
		fn();
	} catch (err) {
		return err;
	}
	throw new Error("expected a throw, but the fn returned");
}

/**
 * What an error says: a Defect's error, and an error's message.
 * @param {*} err
 * @returns {*}
 */
export function msg(err) {
	const e = err !== null && typeof err === "object" && err.error !== void 0 ? err.error : err;
	return e !== null && typeof e === "object" && e.message !== void 0 ? e.message : e;
}
