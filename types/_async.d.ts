/// <reference path="./_core.d.ts" />
/**
 * The async runtime's fields and internal methods, added by module
 * augmentation as _core.d.ts adds the sync engine's, which this builds
 * on. Only the tests load this file. It mirrors src/types.js (IFiber,
 * AsyncDisposer, AsyncReceiver, Context) and the constructors in
 * src/_async.js.
 *
 * TypeScript has no members that exist under a flag: a field that only
 * the development build sets (DEV, src/_dev.js) is optional here, and
 * says so. The tests run against both builds, so they check for it.
 */
import type { AsyncFields, Compute, Effect, ReceiverFields, SenderFields, Signal } from "./internal.js";
import type { SpawnContext, TaskContext } from "./async.js";

export {};

declare module "./internal.js" {
	/** Fiber: the async state of a task or a spawn, in its _fib. */
	interface Fiber {
		/** The first task the node waits on, and the others. */
		_res1: Compute | null;
		_responds: Array<Compute> | null;
		/** The nodes that wait on this task: what settles them. */
		_wait1: ReceiverFields | null;
		_waiters: Array<ReceiverFields> | null;
		/** The node's own wait while it has one, 0 once it has ended. */
		_wseq: number;
		/** The state of its array waits, kept for the next. */
		_arr: ArrayWait | null;
		/** The node's activation: when its run started, or a write took its place. */
		_run: number;
		/**
		 * The current activation's context. Development build only:
		 * production has no contexts, as a run's `c` is the node.
		 */
		_ctx?: TaskContext | SpawnContext | null;
		/** The run's next step: a function, undefined or null once a
		 *  delivery is held, or the engine's REGRET object when there is none. */
		_step: Function | object | null | undefined;
		_arg: unknown;
		/** A task's loading state as a sender of its own: made on first use. */
		_status: Signal<undefined> | null;
	}

	/** The state of a run's array waits (c.suspend([...])). */
	interface ArrayWait {
		_node: ReceiverFields;
		/** A pair per slot: its task, null for a thenable or a plain
		 *  value, and whether the task has the node as a waiter. */
		_tasks: Array<Compute | boolean | null> | null;
		_results: unknown[] | null;
		/** The first loading task, or -1. */
		_blocked: number;
		/** The thenables that have not resolved yet. */
		_left: number;
	}

	/** A task or a spawn: settles a run, and fails it. */
	interface AsyncFields {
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
	/**
	 * The `c` of one activation of a task or a spawn. Development build
	 * only: there it is an object of its own, and _node is null once the
	 * activation has ended. In production `c` is the node, which has no
	 * _node.
	 */
	interface TaskContext {
		_node?: Compute | null;
	}

	interface SpawnContext {
		_node?: Effect | null;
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
