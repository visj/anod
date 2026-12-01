/**
 * What the engine (_core.js) and the async runtime (_async.js) assign to
 * the node classes' prototypes, for TypeScript (tsconfig.src.json): it
 * can't follow an assignment through an alias (`ComputeProto._update =
 * ...`) into another module, nor read @extends and @implements on an
 * ES5 constructor. The closure compiler reads both, and needs none of
 * this. Each interface merges into its class, and lists the interfaces
 * the class implements (types.d.ts): the engine's own fields and
 * methods are typed there. The public methods are typed loosely: their
 * types are the public declarations, in types/.
 */
import type { Factory, ICompute, IEffect, ISubscribe, Owner, Sender } from "./types.js";

export {};

/** A context method, as the engine calls it: anod's public types are in types/. */
type Method = (...args: any[]) => any;

/** The methods every context has: the global `c`, a root's, an effect's. */
interface ClockMethods {
	signal: Method;
	root: Method;
	compute: Method;
	effect: Method;
	subscribe: Method;
	task: Method;
	spawn: Method;
	channel: Method;
	post: Method;
	get: Method;
	peek: Method;
	set: Method;
	touch: Method;
	batch: Method;
	refresh: Method;
	dispose: Method;
	loading: Method;
	error: Method;
}

/** What a node's own context adds: an owner's and a receiver's. */
interface NodeMethods {
	is: Method;
	cleanup: Method;
	defer: Method;
	recover: Method;
	version: Method;
	revoke: Method;
	shield: Method;
	suspend: Method;
	equal: Method;
	refuse: Method;
}

declare module "./_nodes.js" {
	interface Clock extends Factory, ClockMethods {}

	interface Root extends Clock, Owner {
		is: Method;
		cleanup: Method;
		recover: Method;
	}

	interface Signal extends Sender {
		is: Method;
	}

	/* get() and error() are typed in AsyncReceiver. */
	interface Compute extends ICompute, Omit<ClockMethods, "get" | "error" | "compute" | "effect" | "subscribe" | "task" | "spawn" | "post">, Omit<NodeMethods, "recover"> {}

	interface Effect extends IEffect, Omit<ClockMethods, "get" | "error">, Omit<NodeMethods, "equal" | "refuse"> {}

	interface Subscribe extends ISubscribe {
		is: Method;
	}
}
