/**
 * The production build's _dev.js: no checks. DEV is false, and the
 * helpers are undefined: each is only called under `if (DEV)`, which
 * folds away, so nothing of them is left in a production chunk.
 */

/**
 * @const {boolean}
 */
export const DEV = false;

/** @type {function(Object): number} */
export const enterRun = /** @type {?} */ (void 0);

/** @type {function(number): void} */
export const leaveRun = /** @type {?} */ (void 0);

/** @type {function(Object, Function, *, ?=): ?} */
export const devRun = /** @type {?} */ (void 0);

/** @type {function(*): void} */
export const checkCurrent = /** @type {?} */ (void 0);

/** @type {function(Object): void} */
export const devGlobal = /** @type {?} */ (void 0);

/** @type {function(Function, ?=, ?=): ?} */
export const devCall = /** @type {?} */ (void 0);

/** @type {function(Function, *, ?=): ?} */
export const devFree = /** @type {?} */ (void 0);

/** @type {function(Object, Object): void} */
export const devOwn = /** @type {?} */ (void 0);

/** @type {function(Object): void} */
export const devWritable = /** @type {?} */ (void 0);

/** @type {function(Object): void} */
export const checkWritable = /** @type {?} */ (void 0);

/** @type {function(Object, boolean, boolean): void} */
export const checkTouch = /** @type {?} */ (void 0);
