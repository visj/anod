/**
 * anod/core: the sync engine alone. Signals, computes, effects, roots,
 * subscribes, batches and guards; no tasks, spawns or channels until
 * anod/async is loaded.
 */
export { Defect } from "./_nodes.js";
export {
	Mode,
	Status,
	c,
	signal,
	root
} from "./_core.js";
