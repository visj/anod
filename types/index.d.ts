/** anod: the sync engine and the async runtime. */
export {
	Mode,
	Status,
	Defect,
	c,
	signal,
	root
} from "./core.js";
export { channel } from "./async.js";

export type {
	DefectType,
	ReadonlySignal,
	Signal,
	Compute,
	Root,
	Effect,
	Subscribe,
	Context,
	ComputeContext,
	ComputeReader,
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
