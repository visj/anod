/**
 * src/types.js for TypeScript. The closure compiler reads types.js, whose
 * interfaces extend several others, which a TypeScript class can't: a
 * module's .d.ts takes the place of its .js for TypeScript, so this file
 * declares the same interfaces as TypeScript's, for the source's checkJs
 * (tsconfig.src.json). Each is declared as a value too, as JavaScript
 * imports it by name. Keep the two in step.
 */

/** A node that is disposed: Root, Compute, Effect and Subscribe. */
export interface Disposer {
	_flag: number;
	_type: number;
	_owner: Owner | null;
	/** The teardown's first error: a Defect. */
	_dispose(): object | null;
}
export declare var Disposer: unknown;

/** A node that keeps hooks: a scope and a receiver. */
export interface Hooked {
	_flag: number;
	_hooks: Hooks;
}
export declare var Hooked: unknown;

/** Waiters on a task: what settles them. */
export interface Resolver {
	_wait1: AsyncReceiver | null;
	_waiters: Array<AsyncReceiver> | null;
}
export declare var Resolver: unknown;

/** The async state of a task or a spawn, in its _fib: Fiber. */
export interface IFiber extends Resolver {
	_res1: ICompute | null;
	_responds: Array<ICompute> | null;
	_run: number;
	/** Set in the development build only. */
	_ctx?: Context | null;
	_step: any;
	_arg: any;
	_wseq: number;
	_arr: IArrayWait | null;
	/** A Signal, made on first use (statusOf). */
	_status: Sender | null;
}
export declare var IFiber: unknown;

/**
 * What makes nodes, and what a node's _owner is: the global `c` (Clock),
 * a root and an effect.
 */
export interface Owner {
	_flag: number;
	/** TYPE_OWNER on a Scope, 0 on the global `c`. */
	_type: number;
	/** -1 on the global `c` and a root made on it. */
	_level: number;
	_owner: Owner | null;
	_fib: IFiber | null;
}
export declare var Owner: unknown;

/**
 * An owner that holds what it made, and is disposed: Root and Effect,
 * the owners with TYPE_OWNER.
 */
export interface Scope extends Owner, Disposer, Hooked {
	_owned: Array<Receiver> | null;
}
export declare var Scope: unknown;

/** Value-producing node: Signal and Compute. */
export interface Sender<T = any> extends anod.ReadonlySignal<T> {
	_flag: number;
	_type: number;
	_value: T;
	_stamp: number;
	_sub1: Receiver | null;
	_subs: Array<Receiver | number> | null;
	_ctime: number;
	_fib: IFiber | null;
	_peek(): T;
	_refresh(): void;
	_update(): void;
}
export declare var Sender: unknown;

/** Async coordination for a task or a spawn: settles a run, and fails it. */
export interface AsyncDisposer extends Disposer {
	_time: number;
	_fib: IFiber | null;
	_settle(value: any): void;
	_error(err: any): void;
}
export declare var AsyncDisposer: unknown;

/** Async-capable sender: a task or a channel. */
export interface AsyncSender<T = any> extends Sender<T>, AsyncDisposer {}
export declare var AsyncSender: unknown;

/** Value-consuming node: Compute, Effect and Subscribe. */
export interface Receiver extends Disposer, Hooked {
	_dep1: Sender | null;
	_dep1slot: number;
	_deps: Array<Sender | number> | null;
	_time: number;
	_fn: Function | null;
	_fib: IFiber | null;
	_owned: Array<Receiver> | null;
	/** Null on a compute, from its prototype. */
	_owner: Owner | null;
	_update(): void;
	/** depth: how much deeper notify() may recurse. */
	_receive(depth?: number): void;
}
export declare var Receiver: unknown;

/** Async-capable receiver: a task and a spawn. */
export interface AsyncReceiver extends Receiver, AsyncDisposer {
	_fib: IFiber | null;
	get(sender: Sender): any;
	error(sender: Sender): any;
	_read(sender: Sender, stamp: number): void;
	_readAsync(sender: Sender): any;
}
export declare var AsyncReceiver: unknown;

/**
 * The `c` of one activation of a task or a spawn, in the development
 * build: TaskContext and SpawnContext.
 */
export interface Context {
	/** Null once the activation has ended. */
	_node: AsyncReceiver | null;
}
export declare var Context: unknown;

/** A compute or a task: a sender and a receiver at once. */
export interface ICompute<T = any> extends AsyncSender<T>, AsyncReceiver {
	_fib: IFiber | null;
	_update(): void;
	/** A channel's post log, while posts are in it: null on every other compute. */
	_log: any[] | null;
}
export declare var ICompute: unknown;

/** An effect or a spawn: a scope and a receiver at once. */
export interface IEffect extends Scope, AsyncReceiver {
	_fib: IFiber | null;
	_owner: Owner | null;
	_args: any;
	/** None: a spawn settles with nothing. */
	_settle(value?: any): void;
}
export declare var IEffect: unknown;

/** A subscription: the slimmest receiver, bound to one dep at creation. */
export interface ISubscribe extends Receiver {
	_args: any;
	/** What fn returned last: its next prev. */
	_value: any;
}
export declare var ISubscribe: unknown;

/** The state of a node's array waits (ArrayWait), kept in its fiber. */
export interface IArrayWait {
	_node: AsyncReceiver;
	_tasks: Array<ICompute | boolean | null> | null;
	_results: any[] | null;
	_blocked: number;
	_left: number;
}
export declare var IArrayWait: unknown;

/** The hooks of an activation a write took the place of, off its task. */
export interface Husk extends Hooked {
	/** Always null: a task owns no children. */
	_owned: Array<Receiver> | null;
	_node: AsyncReceiver;
	_run: number;
	/** Set in the development build only. */
	_ctx?: Context | null;
}
export declare var Husk: unknown;

/**
 * A node's cleanups, deferred fns, revoke hooks and recover handlers:
 * null, a single fn, or [fn, kind] pairs from the second on.
 */
export type Hooks = Function | Array<Function | number> | null;
export declare var Hooks: unknown;
