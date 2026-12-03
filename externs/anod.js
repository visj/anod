/**
 * @fileoverview The public API of anod, for the closure compiler. ADVANCED
 * mode renames every property it doesn't find in externs, and removes
 * every prototype method that nothing in the build reads: the methods
 * named here keep their names, and stay. The node classes and contexts
 * in src implement these interfaces, so a public method a class lacks
 * is a warning. The interfaces mirror types/*.d.ts, as far as the
 * closure compiler's types go: no overloads, so a factory's arguments
 * are `?`, and its return type is what every form returns. A node
 * passed in is `?` too: the engine's methods take its own Sender, a
 * narrower type than a public interface, which the closure compiler
 * would flag on every implementation.
 *
 * The async runtime adds its methods to the same interfaces in
 * externs/anod-async.js, which only the build that includes it reads.
 * Nothing here exists at run time: `anod` is a namespace for the
 * compiler only.
 * @externs
 */

/** @const */
var anod = {};

/**
 * What the closure build hands the outside: scripts/closure.js turns it
 * into the ES module's exports.
 * @type {!Object<string, ?>}
 */
var ANOD_EXPORTS;

/* Nodes. */

/**
 * A node whose value can be read: a signal or a compute. T is its
 * value's type, which the closure compiler checks invariantly.
 * @interface
 * @template T
 */
anod.ReadonlySignal = function () {};
/**
 * @param {number} status - a Status
 * @return {boolean}
 */
anod.ReadonlySignal.prototype.is = function (status) {};

/**
 * @interface
 * @template T
 * @extends {anod.ReadonlySignal<T>}
 */
anod.Signal = function () {};

/**
 * @interface
 * @template T
 * @extends {anod.ReadonlySignal<T>}
 */
anod.Compute = function () {};

/** @interface */
anod.Root = function () {};
/**
 * @param {number} status - a Status
 * @return {boolean}
 */
anod.Root.prototype.is = function (status) {};
/**
 * @param {function(!anod.Defect): void} fn
 * @return {void}
 */
anod.Root.prototype.recover = function (fn) {};
/**
 * @param {function(): void} fn
 * @return {void}
 */
anod.Root.prototype.cleanup = function (fn) {};

/**
 * @interface
 * @extends {anod.Root}
 */
anod.Effect = function () {};

/** @interface */
anod.Subscribe = function () {};
/**
 * @param {number} status - a Status
 * @return {boolean}
 */
anod.Subscribe.prototype.is = function (status) {};

/**
 * What a failure is: thrown, and passed to handlers.
 * @interface
 */
anod.Defect = function () {};
/** @type {?} */
anod.Defect.prototype.error;
/** @type {number} */
anod.Defect.prototype.type;
/** @type {?} */
anod.Defect.prototype.inner;

/* Contexts. */

/** @interface */
anod.Writer = function () {};
/**
 * @param {?} sender - a node of anod's: the engine takes its own
 * @return {?}
 */
anod.Writer.prototype.peek = function (sender) {};
/**
 * @param {?} sender
 * @param {*} value - or an updater, fn(prev)
 * @return {void}
 */
anod.Writer.prototype.set = function (sender, value) {};
/**
 * @param {?} sender
 * @param {(function(?): void)=} fn
 * @return {void}
 */
anod.Writer.prototype.touch = function (sender, fn) {};
/**
 * @template R
 * @param {function(?): R} fn
 * @return {R}
 */
anod.Writer.prototype.batch = function (fn) {};

/** @interface */
anod.Reader = function () {};
/**
 * @param {?} sender
 * @return {?}
 */
anod.Reader.prototype.get = function (sender) {};

/** @interface */
anod.Creator = function () {};
/**
 * @template T
 * @param {T} value
 * @return {!anod.Signal<T>}
 */
anod.Creator.prototype.signal = function (value) {};
/**
 * @param {function(!anod.RootContext): void} fn
 * @return {!anod.Root}
 */
anod.Creator.prototype.root = function (fn) {};

/**
 * @interface
 * @extends {anod.Writer}
 */
anod.Context = function () {};
/**
 * @param {?=} senders
 * @return {boolean}
 */
anod.Context.prototype.loading = function (senders) {};
/**
 * @param {?} sender
 * @return {anod.Defect | null}
 */
anod.Context.prototype.error = function (sender) {};
/**
 * @param {function(): void} fn
 * @return {void}
 */
anod.Context.prototype.cleanup = function (fn) {};
/**
 * @param {number} status - a Status
 * @return {boolean}
 */
anod.Context.prototype.is = function (status) {};
/**
 * @param {?=} node
 * @return {void}
 */
anod.Context.prototype.refresh = function (node) {};
/**
 * @param {?=} node
 * @return {void}
 */
anod.Context.prototype.dispose = function (node) {};
/** @return {number} */
anod.Context.prototype.version = function () {};

/**
 * A compute's or a task's context.
 * @interface
 * @extends {anod.Context}
 * @extends {anod.Creator}
 */
anod.DerivedContext = function () {};
/**
 * @param {boolean=} equal
 * @return {void}
 */
anod.DerivedContext.prototype.equal = function (equal) {};
/**
 * @param {*} val
 * @return {void}
 */
anod.DerivedContext.prototype.refuse = function (val) {};
/**
 * @param {function(): void} fn
 * @return {void}
 */
anod.DerivedContext.prototype.defer = function (fn) {};

/**
 * @interface
 * @extends {anod.DerivedContext}
 */
anod.ComputeContext = function () {};
/**
 * @return {void}
 */
anod.ComputeContext.prototype.pending = function () {};

/**
 * @interface
 * @extends {anod.ComputeContext}
 * @extends {anod.Reader}
 */
anod.ComputeReader = function () {};

/**
 * Makes nodes: the global `c`, and every root and effect.
 * @interface
 * @extends {anod.Writer}
 * @extends {anod.Creator}
 */
anod.Factory = function () {};
/**
 * @param {?=} node
 * @return {void}
 */
anod.Factory.prototype.dispose = function (node) {};
/**
 * @param {?=} node
 * @return {void}
 */
anod.Factory.prototype.refresh = function (node) {};
/**
 * @param {?} sender
 * @return {?}
 */
anod.Factory.prototype.get = function (sender) {};
/**
 * @param {?} sender
 * @return {anod.Defect | null}
 */
anod.Factory.prototype.error = function (sender) {};
/**
 * @param {?=} senders
 * @return {boolean}
 */
anod.Factory.prototype.loading = function (senders) {};
/**
 * @param {?} depOrFn
 * @param {?=} fnOrSeed
 * @param {?=} seedOrOpts
 * @param {number=} opts
 * @return {!anod.Compute<?>}
 */
anod.Factory.prototype.compute = function (depOrFn, fnOrSeed, seedOrOpts, opts) {};
/**
 * A compute that c.set() may write: a Compute to the closure compiler.
 * @param {?} depOrFn
 * @param {?=} fnOrSeed
 * @param {?=} seedOrOpts
 * @param {number=} opts
 * @return {!anod.Compute<?>}
 */
anod.Factory.prototype.draft = function (depOrFn, fnOrSeed, seedOrOpts, opts) {};
/**
 * @param {?} depOrFn
 * @param {?=} fnOrOpts
 * @param {?=} optsOrArgs
 * @param {*=} args
 * @return {!anod.Effect}
 */
anod.Factory.prototype.effect = function (depOrFn, fnOrOpts, optsOrArgs, args) {};
/**
 * @param {?} dep
 * @param {function(?, ?, ?): ?} fn - fn(value, args, prev)
 * @param {*=} args
 * @return {!anod.Subscribe}
 */
anod.Factory.prototype.subscribe = function (dep, fn, args) {};

/**
 * @interface
 * @extends {anod.Factory}
 */
anod.RootContext = function () {};
/**
 * @param {function(): void} fn
 * @return {void}
 */
anod.RootContext.prototype.cleanup = function (fn) {};
/**
 * @param {function(!anod.Defect): void} fn
 * @return {void}
 */
anod.RootContext.prototype.recover = function (fn) {};
/**
 * @param {number} status - a Status
 * @return {boolean}
 */
anod.RootContext.prototype.is = function (status) {};

/**
 * @interface
 * @extends {anod.RootContext}
 * @extends {anod.Context}
 */
anod.EffectContext = function () {};
/**
 * @param {function(): void} fn
 * @return {void}
 */
anod.EffectContext.prototype.defer = function (fn) {};

/**
 * @interface
 * @extends {anod.EffectContext}
 * @extends {anod.Reader}
 */
anod.EffectReader = function () {};
