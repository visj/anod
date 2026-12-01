/**
 * anod/core: the sync engine alone. Signals, computes, effects, roots,
 * subscribes and batches; no tasks, spawns or channels until
 * anod/async is loaded.
 */
export { Defect } from "./_nodes.js";
export {
	Mode,
	Status,
	c
} from "./_core.js";
