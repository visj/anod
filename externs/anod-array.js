/**
 * @fileoverview What anod/array adds to the public API in
 * externs/anod.js, as types/array.d.ts augments the declarations: the
 * methods it installs on every context but a post's. anod.Context is a
 * compute's, a task's and a spawn's context; anod.Factory the global
 * `c`'s, a root's and an effect's. Read only by a build that includes
 * src/array.js. The types are loose, as in externs/anod.js: they name
 * the API, and the declarations type it.
 * @externs
 */

/**
 * @param {?} sender
 * @param {...?} items
 * @return {void}
 */
anod.Context.prototype.push = function (sender, items) {};
/**
 * @param {?} sender
 * @return {void}
 */
anod.Context.prototype.pop = function (sender) {};
/**
 * @param {?} sender
 * @return {void}
 */
anod.Context.prototype.shift = function (sender) {};
/**
 * @param {?} sender
 * @param {...?} items
 * @return {void}
 */
anod.Context.prototype.unshift = function (sender, items) {};
/**
 * @param {?} sender
 * @param {?} start
 * @param {?=} deleteCount
 * @param {...?} items
 * @return {void}
 */
anod.Context.prototype.splice = function (sender, start, deleteCount, items) {};
/**
 * @param {?} sender
 * @param {?=} compare
 * @return {void}
 */
anod.Context.prototype.sort = function (sender, compare) {};
/**
 * @param {?} sender
 * @return {void}
 */
anod.Context.prototype.reverse = function (sender) {};
/**
 * @param {?} sender
 * @param {?} value
 * @param {?=} start
 * @param {?=} end
 * @return {void}
 */
anod.Context.prototype.fill = function (sender, value, start, end) {};
/**
 * @param {?} sender
 * @param {?} index
 * @param {?} value
 * @return {void}
 */
anod.Context.prototype.put = function (sender, index, value) {};

/**
 * @param {?} sender
 * @param {...?} items
 * @return {void}
 */
anod.Factory.prototype.push = function (sender, items) {};
/**
 * @param {?} sender
 * @return {void}
 */
anod.Factory.prototype.pop = function (sender) {};
/**
 * @param {?} sender
 * @return {void}
 */
anod.Factory.prototype.shift = function (sender) {};
/**
 * @param {?} sender
 * @param {...?} items
 * @return {void}
 */
anod.Factory.prototype.unshift = function (sender, items) {};
/**
 * @param {?} sender
 * @param {?} start
 * @param {?=} deleteCount
 * @param {...?} items
 * @return {void}
 */
anod.Factory.prototype.splice = function (sender, start, deleteCount, items) {};
/**
 * @param {?} sender
 * @param {?=} compare
 * @return {void}
 */
anod.Factory.prototype.sort = function (sender, compare) {};
/**
 * @param {?} sender
 * @return {void}
 */
anod.Factory.prototype.reverse = function (sender) {};
/**
 * @param {?} sender
 * @param {?} value
 * @param {?=} start
 * @param {?=} end
 * @return {void}
 */
anod.Factory.prototype.fill = function (sender, value, start, end) {};
/**
 * @param {?} sender
 * @param {?} index
 * @param {?} value
 * @return {void}
 */
anod.Factory.prototype.put = function (sender, index, value) {};
