/**
 * anod: a reactive graph of signals, computes and effects, with tasks,
 * spawns and channels for async work.
 *
 * Every callback anod calls gets a context, `c`: it reads, writes and
 * creates nodes. The `c` exported here is the global one, for code
 * outside any callback; inside one, use the context it is given.
 *
 * @example
 * ```ts
 * import { c } from "anod";
 *
 * const count = c.signal(0);
 * const app = c.root((c) => {
 *     const double = c.compute(count, (n) => n * 2);
 *     c.effect(double, (d) => console.log(d)); // prints 0
 * });
 * c.set(count, 1); // prints 2
 * ```
 * @packageDocumentation
 */
export {
	Mode,
	Status,
	Defect,
	c
} from "./core.js";

export type {
	DefectType,
	ReadonlySignal,
	Signal,
	Compute,
	Draft,
	Writable,
	Root,
	Effect,
	Subscribe,
	Context,
	DerivedContext,
	ComputeContext,
	ComputeReader,
	Creator,
	RootContext,
	EffectContext,
	EffectReader
} from "./core.js";
export type {
	Channel,
	Task,
	Spawn,
	Step,
	Post,
	TaskContext,
	TaskReader,
	SpawnContext,
	SpawnReader
} from "./async.js";
