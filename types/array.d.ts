/**
 * anod/array: changes an array held in a signal or a compute in place,
 * as a write. Importing it installs its methods on every context but a
 * post's, so its declarations add them to the engine's (internal.d.ts)
 * once a program imports "anod/array".
 *
 * Each lands as c.set() does: at once from outside any run, and in a
 * run when its writes land, in order with them, so no run in the tick
 * sees the array change. They return nothing, since the change may not
 * have happened yet. A change that changes nothing notifies no one. A
 * value that is not an array is left alone, and so is a disposed
 * compute, a task and a channel.
 */
import type { Writable } from "./internal.js";

export {};

declare module "./internal.js" {
	interface Toucher {
		/** Adds the items at the end. */
		push<T>(sender: Writable<T[]>, ...items: T[]): void;
		/** Removes the last item. */
		pop(sender: Writable<unknown[]>): void;
		/** Removes the first item. */
		shift(sender: Writable<unknown[]>): void;
		/** Adds the items at the start, in order. */
		unshift<T>(sender: Writable<T[]>, ...items: T[]): void;
		/**
		 * As Array's splice: removes deleteCount items at start, the rest
		 * without it, and puts the items there.
		 */
		splice<T>(sender: Writable<T[]>, start: number, deleteCount?: number, ...items: T[]): void;
		/** As Array's sort. compare runs when the change lands. */
		sort<T>(sender: Writable<T[]>, compare?: (a: T, b: T) => number): void;
		/** Reverses the items. */
		reverse(sender: Writable<unknown[]>): void;
		/** As Array's fill. */
		fill<T>(sender: Writable<T[]>, value: T, start?: number, end?: number): void;
		/**
		 * list[index] = value, for an index in the array or the one past
		 * its end. Any other index is ignored, and so is a value `===` the
		 * one there.
		 */
		put<T>(sender: Writable<T[]>, index: number, value: T): void;
	}
}
