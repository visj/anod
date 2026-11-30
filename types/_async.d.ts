/**
 * The async runtime's fields and internal methods, added by module
 * augmentation as _core.d.ts adds the sync engine's. Only the tests load
 * this file. It mirrors src/types.js (IFiber, AsyncDisposer,
 * AsyncReceiver, Context) and the constructors in src/_async.js.
 */
import type { AsyncFields, Compute, Effect, ReceiverFields, SenderFields } from "./internal.js";

export {};

declare module "./internal.js" {
	/** Fiber: the async state of a task or a spawn, in its _fib. */
	interface Fiber {
		/** The waiters on a task: what settles them. */
		_wait1: ReceiverFields | null;
		_waiters: Array<ReceiverFields> | null;
		_res1: Compute | null;
		_responds: Array<Compute> | null;
		_controller: AbortController | null;
		_run: number;
		_ctx: object | null;
		_step: Function | null | undefined;
		_arg: unknown;
		_wseq: number;
		_arr: unknown;
	}

	/** A task or a spawn: settles a run, and fails it. */
	interface AsyncFields {
		_fiber(): Fiber;
		_settle(value: unknown): void;
		_error(err: unknown): void;
		_readAsync(sender: SenderFields): unknown;
	}

	interface Compute<T = any> extends AsyncFields {}
	interface Effect extends AsyncFields {}
	interface ComputeReader extends AsyncFields {}
	interface EffectReader extends AsyncFields {}
}

declare module "./async.js" {
	/** The `c` of one activation of a task or a spawn: null once it has ended. */
	interface TaskContext {
		_node: Compute | null;
	}

	interface SpawnContext {
		_node: Effect | null;
	}

	interface Post {
		_flag: number;
		_target: Compute | null;
		_time: number;
		_pending: unknown[] | null;
		_send: unknown;
		_resolve: Function | null;
		_reject: Function | null;
	}

	interface Channel<T = any> extends AsyncFields {
		/** Its post log, while posts are in it; null otherwise. */
		_log: any;
	}
}
