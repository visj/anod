/**
 * Expected counter values for each benchmark. The counter tracks the total
 * number of reactive node evaluations (computes + effects) per single
 * benchmark iteration.
 *
 * All frameworks except S.js should produce identical counts.
 *
 * To regenerate: run `bun bench/reactivity/_validate_split.js`
 */
export const EXPECTED = {
    deep: 51,
    broad: 150,
    diamond: 7,
    triangle: 11,
    mux: 103,
    unstable: 3,
    avoidable: 2,
    repeatedObservers: 2,
    cellx10: 120,
    cellx1000: 12000,
    cellx2500: 30000,
    molWire: 13,
    createSignals1k: 0,
    createComputations1k: 2000,
    create1to1: 1000,
    create4to1: 250,
    create1000to1: 1,
    create1to4: 1000,
    fanEffects: 97,
    fanSources: 3,
    lifecycle: 128,
    objectReplace: 2,
    objectVersioned: 2,
    pushRect: 113,
    layeredDrain: 1960,
    layeredBurst: 15928,
    diamondMesh: 256,
    dynUpdateDashboard: 13,
    dynBuildSimple: 40,
    dynBuildLargeWebApp: 11000,
    dynUpdateSimple: 4,
    dynUpdateDynamic: 77,
    dynUpdateLargeWebApp: 209,
    dynUpdateWideDense: 244,
    dynUpdateDeep: 2493,
    dynUpdateVeryDynamic: 539,
};

/**
 * S.js is pure push — all computes re-evaluate eagerly on notification.
 * No pull-based dirty checking, so diamond-shaped graphs (mux) and
 * constant-collapsing chains (avoidable) can't skip unnecessary work.
 */
export const EXPECTED_EAGER = {
    deep: 51,
    broad: 150,
    diamond: 7,
    triangle: 11,
    mux: 301,
    unstable: 4,
    avoidable: 6,
    repeatedObservers: 2,
    cellx10: 120,
    molWire: 16,
    createSignals1k: 0,
    createComputations1k: 2000,
    dynBuildSimple: 40,
    dynBuildLargeWebApp: 11000,
    dynUpdateSimple: 14,
    dynUpdateDynamic: 86,
    dynUpdateLargeWebApp: 209,
    dynUpdateWideDense: 244,
    dynUpdateDeep: 2493,
    dynUpdateVeryDynamic: 539,
};

/**
 * usignal does not skip propagation when a compute returns a value equal to
 * its previous output — it always re-evaluates downstream subscribers. This
 * inflates counts in diamond-shaped graphs (mux), in chains that collapse to
 * a constant (avoidable), and in molWire where two computes temporarily
 * recover their prior values across the two batches.
 */
export const OVERRIDES_USIGNAL = {
    mux: 301,
    avoidable: 6,
    molWire: 15,
};

/**
 * Solid 2.0 eagerly evaluates all dirty memos during flush(), even when
 * no downstream subscriber reads them. This inflates counters on sparse-read
 * dynamic graphs (dynUpdate*). Also has an extra evaluation on unstable and
 * molWire due to dynamic dep handling differences. Keys missing here use
 * the shared EXPECTED value.
 */
export const EXPECTED_SOLID = {
    deep: 51,
    broad: 150,
    diamond: 7,
    triangle: 11,
    mux: 103,
    unstable: 4,
    avoidable: 2,
    repeatedObservers: 2,
    cellx10: 120,
    molWire: 14,
    createSignals1k: 0,
    createComputations1k: 2000,
    dynBuildSimple: 40,
    dynBuildLargeWebApp: 11000,
    dynUpdateSimple: 14,
    dynUpdateDynamic: 86,
    dynUpdateLargeWebApp: 209,
    dynUpdateWideDense: 244,
    dynUpdateDeep: 2493,
    dynUpdateVeryDynamic: 539,
    // flush() recomputes the whole dirty cone (50 memos, as when every leaf is read), not just the 12% of leaves read
    dynUpdateDashboard: 50,
};

/**
 * thane 0.2.0 has no glitch-free propagation: a computed with subscribers
 * evaluates and notifies as soon as a source notifies it, so a node is
 * reached once per path from the write, not once per write. Each diamond on
 * the way doubles the work below it (a chain of 16 diamonds runs 131,072
 * evaluations and its effect 32,768 times for one write). Shallow graphs
 * finish with a few extra evaluations; the deep ones (CellX 1000/2500,
 * Layered, Diamond mesh, Dynamic update: deep and very dynamic) don't finish
 * at all and are left out of thane.js. Keys missing here use the shared
 * EXPECTED value.
 */
export const EXPECTED_THANE = {
    diamond: 15,
    triangle: 20,
    unstable: 5,
    cellx10: 1822,
    molWire: 29,
    fanSources: 10,
    pushRect: 16739,
    dynUpdateSimple: 14,
    dynUpdateDynamic: 492115,
    dynUpdateLargeWebApp: 595528,
    dynUpdateWideDense: 1996,
    dynUpdateDashboard: 164,
};
