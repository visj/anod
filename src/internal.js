/**
 * anod/internal: the engine's constructors, flags and factory steps, for
 * libraries built on anod. The sync engine only: it doesn't load the
 * async runtime. The engine's CORE object is its way in for the async
 * runtime (_async.js) and anod/dom, and not part of this.
 */
export {
	FLAG_STALE,
	FLAG_PENDING,
	FLAG_DISPOSED,
	FLAG_SETUP,
	FLAG_TRACKING,
	FLAG_ASYNC,
	FLAG_BOUND,
	FLAG_SHIELD,
	FLAG_DISPOSING,
	FLAG_SCOPE,
	TYPE_OWNER,
	FLAG_VISIT,
	TRACKING
} from "./_flags.js";
export {
	Defect,
	Clock,
	Root,
	Scope,
	Signal,
	Compute,
	Effect,
	Subscribe
} from "./_nodes.js";
export {
	Mode,
	Status,
	c,
	connect,
	addOwned,
	startRoot,
	startEffect,
	makeScope,
	disposeScope,
	flush
} from "./_core.js";
