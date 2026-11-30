/**
 * The sync engine's fields and internal methods, added to the node and
 * context declarations of internal.d.ts by module augmentation. Only the
 * tests load this file (test/tsconfig.json): the package doesn't ship
 * it, so code built on anod never sees these. It mirrors the closure
 * compiler's interfaces in src/types.js and the constructors in
 * src/_nodes.js; _async.d.ts adds what the async runtime does.
 *
 * A context is its node at run time, except a task's or a spawn's,
 * which is an object of its own (_async.d.ts): the fields go on the
 * node interfaces, and on the contexts of nodes that are their own.
 */
import type { Defect } from "./internal.js";

export {};

declare module "./internal.js" {
	/** null, a single fn, or [fn, kind] pairs: a node's cleanups,
	 *  deferred fns and recover handlers. */
	type Hooks = Function | Array<Function | number> | null;

	/** The async state of a task or a spawn: _async.d.ts declares it. */
	interface Fiber {}

	/** What every node has: its flags, and its kind (TYPE_*). */
	interface NodeFields {
		_flag: number;
		_type: number;
	}

	/** A node that is disposed: what its disposal returns is the
	 *  teardown's first error, a Defect, or null. */
	interface DisposerFields extends NodeFields {
		_owner: OwnerFields | null;
		_dispose(): Defect | object | null;
	}

	/** Signal and Compute. */
	interface SenderFields<T = any> extends NodeFields {
		_value: T;
		_stamp: number;
		_sub1: ReceiverFields | null;
		_subs: Array<ReceiverFields | number> | null;
		_ctime: number;
		_fib: Fiber | null;
		_peek(): T;
		_refresh(): void;
		_update(): void;
	}

	/** Compute, Effect and Subscribe. */
	interface ReceiverFields extends DisposerFields {
		_dep1: SenderFields | null;
		_dep1slot: number;
		_deps: Array<SenderFields | number> | null;
		_time: number;
		_fn: Function | null;
		_fib: Fiber | null;
		_hooks: Hooks;
		_owned: Array<ReceiverFields> | null;
		_update(): void;
		_receive(depth?: number): void;
	}

	/** Root, Scope, Effect, and the global `c`. */
	interface OwnerFields extends DisposerFields {
		_hooks: Hooks;
		_owned: Array<ReceiverFields> | null;
		_level: number;
		_fib: Fiber | null;
	}

	interface ReadonlySignal<T = any> extends SenderFields<T> {}

	interface Compute<T = any> extends ReceiverFields {
		/** A channel's post log, while posts are in it; null otherwise. */
		_log: any;
		_read(sender: SenderFields, stamp: number): void;
	}

	interface Root extends OwnerFields {
		_owner: OwnerFields | null;
	}

	interface Scope extends OwnerFields {
		_args: unknown;
	}

	interface Effect extends OwnerFields, ReceiverFields {
		_args: unknown;
		_read(sender: SenderFields, stamp: number): void;
	}

	interface Subscribe extends ReceiverFields {
		_args: unknown;
		/** What fn returned last: its next prev. */
		_value: unknown;
	}

	interface Clock extends NodeFields {
		_level: number;
		_owner: null;
		_fib: null;
	}

	/* The contexts that are their nodes. */
	interface RootContext extends OwnerFields {}
	interface ComputeReader extends SenderFields, ReceiverFields {}
	interface EffectReader extends OwnerFields, ReceiverFields {
		_args: unknown;
	}
}
