/**
 * The closure compiler's `anod` namespace, for TypeScript: externs/anod.js
 * and externs/anod-async.js declare anod's public API as interfaces in it,
 * which the classes in src/ implement. Nothing here exists at run time,
 * and nothing outside the source's checkJs (tsconfig.src.json) reads it:
 * the public API's TypeScript types are types/*.d.ts. As in the externs,
 * the types are loose: these name the API. Keep it in step with both
 * externs files.
 */
declare global {
	namespace anod {
		/* Nodes. */

		interface ReadonlySignal<T = any> {
			is(status: any): boolean;
		}

		interface Signal<T = any> extends ReadonlySignal<T> {}

		interface Compute<T = any> extends ReadonlySignal<T> {}

		interface Root {
			is(status: any): boolean;
			recover(fn: any): void;
			cleanup(fn: any): void;
		}

		interface Effect extends Root {}

		interface Subscribe {
			is(status: any): boolean;
		}

		/** What a failure is: thrown, and passed to handlers. */
		interface Defect {
			error: any;
			type: number;
			inner: any;
		}

		/* Contexts. */

		interface Writer {
			peek(sender: any): any;
			set(sender: any, value: any): void;
			touch(sender: any, fn?: any): void;
			batch(fn: any): any;
		}

		interface Reader {
			get(sender: any): any;
		}

		interface Creator {
			signal(value: any): any;
			root(fn: any): any;
			/** anod-async.js */
			channel(value: any): any;
		}

		interface Context extends Writer {
			loading(senders?: any): boolean;
			error(sender: any): any;
			cleanup(fn: any): void;
			is(status: any): boolean;
			refresh(node?: any): void;
			dispose(node?: any): void;
			version(): number;
		}

		interface ComputeContext extends Context, Creator {
			equal(equal?: any): void;
			refuse(val: any): any;
			defer(fn: any): void;
		}

		interface ComputeReader extends ComputeContext, Reader {}

		/** Makes nodes: the global `c`, and every root and effect. */
		interface Factory extends Writer, Creator, Poster {
			dispose(node?: any): void;
			refresh(node?: any): void;
			get(sender: any): any;
			error(sender: any): any;
			loading(senders?: any): boolean;
			compute(depOrFn: any, fnOrSeed?: any, seedOrOpts?: any, opts?: any): any;
			effect(depOrFn: any, fnOrOpts?: any, optsOrArgs?: any, args?: any): any;
			subscribe(dep: any, fn: any, args?: any): any;
			/** anod-async.js */
			task(depOrFn: any, fnOrSeed?: any, seedOrOpts?: any, opts?: any): any;
			spawn(depOrFn: any, fnOrOpts?: any, optsOrArgs?: any, args?: any): any;
		}

		interface RootContext extends Factory {
			cleanup(fn: any): void;
			recover(fn: any): void;
			is(status: any): boolean;
		}

		interface EffectContext extends RootContext, Context {
			defer(fn: any): void;
			/** anod-async.js */
			shield(): void;
		}

		interface EffectReader extends EffectContext, Reader {}

		/* The async runtime: anod-async.js. */

		interface Poster {
			post(channel: any, fn: any, arg?: any): void;
		}

		interface Suspender {
			suspend(input: any, onResolve?: any, onReject?: any): any;
		}

		/** A post's context. */
		interface Post extends Writer, Poster, Creator, Suspender {
			version(): number;
		}

		interface TaskContext extends ComputeContext, Suspender {
			revoke(fn: any): void;
			shield(): void;
		}

		interface TaskReader extends TaskContext, Reader {}

		interface SpawnContext extends EffectContext, Suspender {
			revoke(fn: any): void;
		}

		interface SpawnReader extends SpawnContext, Reader {}
	}
}

export {};
