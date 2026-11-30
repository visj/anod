/**
 * @fileoverview What the async runtime (anod/async) adds to the public
 * API in externs/anod.js, as types/async.d.ts augments the declarations:
 * read only by the build that includes src/_async.js.
 * @externs
 */

/**
 * @param {?} value
 * @return {?}
 */
anod.Creator.prototype.channel = function (value) {};

/** @return {void} */
anod.EffectContext.prototype.shield = function () {};

/** @interface */
anod.Poster = function () {};
/**
 * @param {?} channel
 * @param {?} fn
 * @param {?=} arg
 * @return {void}
 */
anod.Poster.prototype.post = function (channel, fn, arg) {};

/**
 * @param {?} depOrFn
 * @param {?=} fnOrSeed
 * @param {?=} seedOrOpts
 * @param {?=} opts
 * @return {?}
 */
anod.Factory.prototype.task = function (depOrFn, fnOrSeed, seedOrOpts, opts) {};
/**
 * @param {?} depOrFn
 * @param {?=} fnOrOpts
 * @param {?=} optsOrArgs
 * @param {?=} args
 * @return {?}
 */
anod.Factory.prototype.spawn = function (depOrFn, fnOrOpts, optsOrArgs, args) {};
/**
 * @param {?} channel
 * @param {?} fn
 * @param {?=} arg
 * @return {void}
 */
anod.Factory.prototype.post = function (channel, fn, arg) {};

/** @interface */
anod.Suspender = function () {};
/**
 * @param {?} input
 * @param {?=} onResolve
 * @param {?=} onReject
 * @return {?}
 */
anod.Suspender.prototype.suspend = function (input, onResolve, onReject) {};

/**
 * A post's context.
 * @interface
 * @extends {anod.Writer}
 * @extends {anod.Poster}
 * @extends {anod.Creator}
 * @extends {anod.Suspender}
 */
anod.Post = function () {};
/** @return {number} */
anod.Post.prototype.version = function () {};

/**
 * @interface
 * @extends {anod.ComputeContext}
 * @extends {anod.Suspender}
 */
anod.TaskContext = function () {};
/** @return {boolean} */
anod.TaskContext.prototype.current = function () {};
/**
 * @param {function(): void} fn
 * @return {void}
 */
anod.TaskContext.prototype.revoke = function (fn) {};
/** @return {void} */
anod.TaskContext.prototype.shield = function () {};

/**
 * @interface
 * @extends {anod.TaskContext}
 * @extends {anod.Reader}
 */
anod.TaskReader = function () {};

/**
 * @interface
 * @extends {anod.EffectContext}
 * @extends {anod.Suspender}
 */
anod.SpawnContext = function () {};
/** @return {boolean} */
anod.SpawnContext.prototype.current = function () {};
/**
 * @param {function(): void} fn
 * @return {void}
 */
anod.SpawnContext.prototype.revoke = function (fn) {};

/**
 * @interface
 * @extends {anod.SpawnContext}
 * @extends {anod.Reader}
 */
anod.SpawnReader = function () {};
