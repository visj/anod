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
