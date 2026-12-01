/**
 * The node classes' @extends and @implements, for TypeScript
 * (tsconfig.src.json): it reads neither tag on an ES5 constructor, nor
 * can it follow what the engine (_core.js) and the async runtime
 * (_async.js) assign to the prototypes through an alias
 * (`ComputeProto._update = ...`). Each interface merges into its class
 * and extends what its JSDoc names, so that the class has the members
 * the closure compiler checks it for: the engine's interfaces
 * (types.d.ts) and the public API (externs/anod.d.ts). Keep each
 * list the same as the class's tags in _nodes.js.
 *
 * Where an engine interface and a public one both declare a method
 * (get, error), the engine's type wins, and the public one is omitted.
 * Defect is left out: its type is the engine's number, and the public
 * declaration's DefectType.
 */
import type { ICompute, IEffect, ISubscribe, Owner, Scope, Sender } from "./types.js";

export {};

declare module "./_nodes.js" {
	interface Clock extends Owner, anod.Factory {}

	interface Root extends Clock, Scope, anod.RootContext, anod.Root {}

	interface Signal extends Sender, anod.Signal {}

	/* TaskReader includes ComputeReader, and SpawnReader EffectReader. */
	interface Compute extends ICompute, Omit<anod.TaskReader, "get" | "error">, anod.Compute {}

	interface Effect extends IEffect, Omit<anod.SpawnReader, "get" | "error">, anod.Effect {}

	interface Subscribe extends ISubscribe, anod.Subscribe {}
}
