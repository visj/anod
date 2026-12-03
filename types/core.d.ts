/**
 * anod/core: the sync engine alone, without tasks, spawns, channels or
 * posts, for a smaller bundle. Import "anod" for both.
 * @packageDocumentation
 */
export {
	Mode,
	Status,
	Defect,
	c
} from "./internal.js";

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
} from "./internal.js";
