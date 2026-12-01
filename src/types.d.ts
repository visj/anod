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
	_arr: any;
	_status: any;
}
export declare var IFiber: unknown;

/** What an owner needs to create nodes: Root, Effect and the global `c`. */
export interface Factory {
	_flag: number;
	_type: number;
	_level: number;
	_owner: Owner | null;
}
export declare var Factory: unknown;

/** Ownership boundary: Root and Effect. */
export interface Owner extends Disposer, Factory {
	_hooks: Hooks;
	_owned: Array<Receiver> | null;
	_fib: IFiber | null;
	_owner: Owner | null;
}
export declare var Owner: unknown;

/** Value-producing node: Signal and Compute. */
export interface Sender<T = any> {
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
export interface Receiver extends Disposer {
	_dep1: Sender | null;
	_dep1slot: number;
	_deps: Array<Sender | number> | null;
	_time: number;
	_fn: Function | null;
	_fib: IFiber | null;
	_hooks: Hooks;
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
}
export declare var ICompute: unknown;

/** An effect or a spawn: an owner and a receiver at once. */
export interface IEffect extends Owner, AsyncReceiver {
	_fib: IFiber | null;
	_owner: Owner | null;
	_args: any;
}
export declare var IEffect: unknown;

/** A subscription: the slimmest receiver, bound to one dep at creation. */
export interface ISubscribe extends Receiver {
	_args: any;
	/** What fn returned last: its next prev. */
	_value: any;
}
export declare var ISubscribe: unknown;

/**
 * A node's cleanups, deferred fns, revoke hooks and recover handlers:
 * null, a single fn, or [fn, kind] pairs from the second on.
 */
export type Hooks = Function | Array<Function | number> | null;
export declare var Hooks: unknown;
