/**
 * The node classes' @extends and @implements, for TypeScript
 * (tsconfig.src.json): it reads neither tag on an ES5 constructor, nor
 * can it follow what the engine (_core.js) and the async runtime
 * (_async.js) assign to the prototypes through an alias
 * (`ComputeProto._update = ...`). Each interface merges into its class
 * and extends what its JSDoc names, so that the class has the members
 * the closure compiler checks it for: the engine's interfaces
 * (types.d.ts) and the public API (anod.d.ts, the externs). Keep each
 * list the same as the class's tags in _nodes.js.
 *
 * Where an engine interface and a public one both declare a method
 * (get, error), the engine's type wins, and the public one is omitted.
 */
import type { Factory, ICompute, IEffect, ISubscribe, Owner, Sender } from "./types.js";

export {};

declare module "./_nodes.js" {
	interface Defect extends anod.Defect {}

	interface Clock extends Factory, anod.Factory {}

	interface Root extends Clock, Owner, anod.RootContext, anod.Root {}

	interface Signal extends Sender, anod.Signal {}

	interface Compute extends ICompute, Omit<anod.ComputeReader, "get" | "error">, Omit<anod.TaskReader, "get" | "error">, anod.Compute {}

	interface Effect extends IEffect, Omit<anod.EffectReader, "get" | "error">, Omit<anod.SpawnReader, "get" | "error">, anod.Effect {}

	interface Subscribe extends ISubscribe, anod.Subscribe {}
}
