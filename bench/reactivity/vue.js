/**
 * @vue/reactivity suite. Signals are `shallowRef` (no deep proxying),
 * reads and writes go through `.value`, Lifecycle uses `effectScope()`.
 *
 * Batching: Vue 3.5 keeps `startBatch`/`endBatch` internal and exports no
 * batch, so this follows the Vue adapter of js-reactivity-benchmark
 * (milomg): every effect is created with a `scheduler`, and `batch()`
 * queues the effects the scheduler hands it and drains the queue when the
 * batch ends. Two changes from that adapter, both to keep the counts
 * honest: outside a batch the scheduler runs the effect at once (the
 * adapter only ever writes inside a batch; here unbatched writes must
 * still run effects synchronously), and both paths run an effect only when
 * `effect.dirty` says a dependency really changed, which is what Vue's own
 * default trigger (`runIfDirty`) does. The adapter's unconditional `run()`
 * would rerun effects behind an unchanged computed, and rerun an effect once
 * per write when one batch writes several of its sources.
 *
 * Every effect in the suite uses the same `EFFECT` options, so the effect
 * overhead is uniform. The one shared `scheduler` reads the effect from
 * `this`: Vue calls it as `effect.scheduler()` and `effect()` copies the
 * options onto the ReactiveEffect, so no closure is made per effect.
 */
import { EXPECTED } from './expected.js';
import { shallowRef, computed, effect, effectScope } from '@vue/reactivity';
import { selectBenches, addBench, once, finish, fanSchedule, layeredSources, meshSources } from './shared.js';

let sink = 0;
let counter = 0;

const fib = (n) => {
    if (n < 2) return 1;
    return fib(n - 1) + fib(n - 2);
};
const hard = (n, _log) => n + fib(16);

/** Effects notified inside a batch, drained when it ends. */
const queue = [];
let batching = false;

/** @this {import('@vue/reactivity').ReactiveEffect} */
function scheduler() {
    if (batching) {
        queue.push(this);
    } else if (this.dirty) {
        this.run();
    }
}

const EFFECT = { scheduler };

function batch(fn) {
    if (batching) {
        fn();
        return;
    }
    batching = true;
    try {
        fn();
    } finally {
        batching = false;
        for (let i = 0; i < queue.length; i++) {
            const e = queue[i];
            if (e.dirty) {
                e.run();
            }
        }
        queue.length = 0;
    }
}

/* === Kairo Benchmarks === */

function setupDeep() {
    const len = 50;
    const head = shallowRef(0);
    let current = head;
    for (let i = 0; i < len; i++) {
        const prev = current;
        current = computed(() => {
            counter++;
            return prev.value + 1;
        });
    }
    const tail = current;
    effect(() => {
        counter++;
        sink += tail.value;
    }, EFFECT);
    let i = 0;
    return () => {
        head.value = ++i;
    };
}

function setupBroad() {
    const head = shallowRef(0);
    for (let i = 0; i < 50; i++) {
        const current = computed(() => {
            counter++;
            return head.value + i;
        });
        const current2 = computed(() => {
            counter++;
            return current.value + 1;
        });
        effect(() => {
            counter++;
            sink += current2.value;
        }, EFFECT);
    }
    let i = 0;
    return () => {
        head.value = ++i;
    };
}

function setupDiamond() {
    const width = 5;
    const head = shallowRef(0);
    const branches = [];
    for (let i = 0; i < width; i++) {
        branches.push(computed(() => {
            counter++;
            return head.value + 1;
        }));
    }
    const sum = computed(() => {
        counter++;
        return branches.reduce((a, b) => a + b.value, 0);
    });
    effect(() => {
        counter++;
        sink += sum.value;
    }, EFFECT);
    let i = 0;
    return () => {
        head.value = ++i;
    };
}

function setupTriangle() {
    const width = 10;
    const head = shallowRef(0);
    let current = head;
    const list = [];
    for (let i = 0; i < width - 1; i++) {
        const prev = current;
        list.push(current);
        current = computed(() => {
            counter++;
            return prev.value + 1;
        });
    }
    list.push(current);
    const sum = computed(() => {
        counter++;
        return list.reduce((a, b) => a + b.value, 0);
    });
    effect(() => {
        counter++;
        sink += sum.value;
    }, EFFECT);
    let i = 0;
    return () => {
        head.value = ++i;
    };
}

function setupMux() {
    const heads = new Array(100).fill(null).map(() => shallowRef(0));
    const mux = computed(() => {
        counter++;
        return heads.map(h => h.value);
    });
    const split = heads
        .map((_, index) => computed(() => {
            counter++;
            return mux.value[index];
        }))
        .map(x => computed(() => {
            counter++;
            return x.value + 1;
        }));
    for (const x of split) {
        effect(() => {
            counter++;
            sink += x.value;
        }, EFFECT);
    }
    let i = 0;
    return () => {
        const idx = i % heads.length;
        heads[idx].value = ++i;
    };
}

function setupUnstable() {
    const head = shallowRef(0);
    const double = computed(() => {
        counter++;
        return head.value * 2;
    });
    const inverse = computed(() => {
        counter++;
        return -head.value;
    });
    const current = computed(() => {
        counter++;
        let result = 0;
        for (let i = 0; i < 20; i++) {
            result += head.value % 2 ? double.value : inverse.value;
        }
        return result;
    });
    effect(() => {
        counter++;
        sink += current.value;
    }, EFFECT);
    let i = 0;
    return () => {
        head.value = ++i;
    };
}

function setupAvoidable() {
    const head = shallowRef(0);
    const computed1 = computed(() => {
        counter++;
        return head.value;
    });
    const computed2 = computed(() => {
        counter++;
        computed1.value;
        return 0;
    });
    const computed3 = computed(() => {
        counter++;
        return computed2.value + 1;
    });
    const computed4 = computed(() => {
        counter++;
        return computed3.value + 2;
    });
    const computed5 = computed(() => {
        counter++;
        return computed4.value + 3;
    });
    effect(() => {
        counter++;
        sink += computed5.value;
    }, EFFECT);
    let i = 0;
    return () => {
        head.value = ++i;
    };
}

function setupRepeatedObservers() {
    const size = 30;
    const head = shallowRef(0);
    const current = computed(() => {
        counter++;
        let result = 0;
        for (let i = 0; i < size; i++) {
            result += head.value;
        }
        return result;
    });
    effect(() => {
        counter++;
        sink += current.value;
    }, EFFECT);
    let i = 0;
    return () => {
        head.value = ++i;
    };
}

/* === CellX Benchmark === */

function setupCellx(layers) {
    const start = {
        prop1: shallowRef(1),
        prop2: shallowRef(2),
        prop3: shallowRef(3),
        prop4: shallowRef(4),
    };
    let layer = start;
    for (let i = layers; i > 0; i--) {
        const m = layer;
        const s = {
            prop1: computed(() => {
                counter++;
                return m.prop2.value;
            }),
            prop2: computed(() => {
                counter++;
                return m.prop1.value - m.prop3.value;
            }),
            prop3: computed(() => {
                counter++;
                return m.prop2.value + m.prop4.value;
            }),
            prop4: computed(() => {
                counter++;
                return m.prop3.value;
            }),
        };
        effect(() => { counter++; sink += s.prop1.value; }, EFFECT);
        effect(() => { counter++; sink += s.prop2.value; }, EFFECT);
        effect(() => { counter++; sink += s.prop3.value; }, EFFECT);
        effect(() => { counter++; sink += s.prop4.value; }, EFFECT);
        effect(() => { counter++; sink += s.prop1.value; }, EFFECT);
        effect(() => { counter++; sink += s.prop2.value; }, EFFECT);
        effect(() => { counter++; sink += s.prop3.value; }, EFFECT);
        effect(() => { counter++; sink += s.prop4.value; }, EFFECT);
        layer = s;
    }
    const end = layer;
    let toggle = false;
    return () => {
        toggle = !toggle;
        batch(() => {
            start.prop1.value = toggle ? 4 : 1;
            start.prop2.value = toggle ? 3 : 2;
            start.prop3.value = toggle ? 2 : 3;
            start.prop4.value = toggle ? 1 : 4;
        });
        end.prop1.value;
        end.prop2.value;
        end.prop3.value;
        end.prop4.value;
    };
}

/* === $mol_wire Benchmark === */

function setupMolWire() {
    const numbers = Array.from({ length: 5 }, (_, i) => i);
    const A = shallowRef(0);
    const B = shallowRef(0);
    const C = computed(() => {
        counter++;
        return (A.value % 2) + (B.value % 2);
    });
    const D = computed(() => {
        counter++;
        return numbers.map(i => ({ x: i + (A.value % 2) - (B.value % 2) }));
    });
    const E = computed(() => {
        counter++;
        return hard(C.value + A.value + D.value[0].x, 'E');
    });
    const F = computed(() => {
        counter++;
        return hard(D.value[2].x || B.value, 'F');
    });
    const G = computed(() => {
        counter++;
        return C.value + (C.value || E.value % 2) + D.value[4].x + F.value;
    });
    effect(() => {
        counter++;
        sink += hard(G.value, 'H');
    }, EFFECT);
    effect(() => {
        counter++;
        sink += G.value;
    }, EFFECT);
    effect(() => {
        counter++;
        sink += hard(F.value, 'J');
    }, EFFECT);
    let i = 0;
    return () => {
        i++;
        batch(() => {
            B.value = 1;
            A.value = 1 + i * 2;
        });
        batch(() => {
            A.value = 2 + i * 2;
            B.value = 2;
        });
    };
}

/* === Creation Benchmarks === */

function benchCreateSignals(count) {
    return () => {
        let signals = [];
        for (let i = 0; i < count; i++) {
            signals[i] = shallowRef(i);
        }
        return signals;
    };
}

function benchCreateComputations(count) {
    return () => {
        const src = shallowRef(0);
        for (let i = 0; i < count; i++) {
            const comp = computed(() => {
                counter++;
                return src.value;
            });
            effect(() => {
                counter++;
                sink += comp.value;
            }, EFFECT);
        }
    };
}

/* === S.js Creation Benchmarks === */

/**
 * Create computeds over sources made fresh for each iteration (outside the
 * timing), and read each one once so lazy frameworks evaluate it too.
 * @param {number} nodes
 * @param {number} fanIn - sources each computed reads
 * @param {number} fanOut - computeds that share one source group
 */
function setupCreateFan(nodes, fanIn, fanOut) {
    const count = (nodes / fanOut) * fanIn;
    return {
        prepare() {
            const sources = new Array(count);
            for (let i = 0; i < count; i++) {
                sources[i] = shallowRef(i);
            }
            return sources;
        },
        run(sources) {
            const list = new Array(nodes);
            for (let i = 0; i < nodes; i++) {
                const offset = Math.floor(i / fanOut) * fanIn;
                let node;
                if (fanIn === 1) {
                    const source = sources[offset];
                    node = computed(() => {
                        counter++;
                        return source.value;
                    });
                } else {
                    node = computed(() => {
                        counter++;
                        let sum = 0;
                        for (let j = 0; j < fanIn; j++) {
                            sum += sources[offset + j].value;
                        }
                        return sum;
                    });
                }
                list[i] = node;
                sink += node.value;
            }
            return list;
        },
    };
}

/* === Fan Benchmarks === */

/** One source, a computed over it, and 96 effects split between the two. */
function setupFanEffects() {
    const head = shallowRef(0);
    const doubled = computed(() => {
        counter++;
        return head.value * 2;
    });
    for (let i = 0; i < 48; i++) {
        effect(() => {
            counter++;
            sink += head.value;
        }, EFFECT);
    }
    for (let i = 0; i < 48; i++) {
        effect(() => {
            counter++;
            sink += doubled.value;
        }, EFFECT);
    }
    let i = 0;
    return () => {
        head.value = ++i;
    };
}

/**
 * 128 sources summed by one computed with an effect, plus an effect that
 * reads every 16th source directly. Each iteration writes 8 distinct
 * sources in one batch.
 */
function setupFanSources() {
    const sources = new Array(128);
    for (let i = 0; i < 128; i++) {
        sources[i] = shallowRef(i);
    }
    const total = computed(() => {
        counter++;
        let sum = 0;
        for (let i = 0; i < 128; i++) {
            sum += sources[i].value;
        }
        return sum;
    });
    effect(() => {
        counter++;
        sink += total.value;
    }, EFFECT);
    effect(() => {
        counter++;
        let sum = 0;
        for (let i = 0; i < 128; i += 16) {
            sum += sources[i].value;
        }
        sink += sum;
    }, EFFECT);
    const writes = fanSchedule();
    const len = writes.length;
    let step = 0;
    let value = 128;
    return () => {
        batch(() => {
            for (let i = 0; i < 8; i++) {
                sources[writes[step++]].value = ++value;
            }
        });
        if (step === len) {
            step = 0;
        }
    };
}

/* === Lifecycle Benchmark === */

/**
 * Create an owned graph of 32 computeds with an effect each, propagate one
 * write, dispose the graph, and write again: nothing may run after disposal.
 */
function setupLifecycle() {
    const width = 32;
    const head = shallowRef(0);
    let cycle = 0;
    return () => {
        const scope = effectScope();
        scope.run(() => {
            for (let i = 0; i < width; i++) {
                const node = computed(() => {
                    counter++;
                    return head.value + i;
                });
                effect(() => {
                    counter++;
                    sink += node.value;
                }, EFFECT);
            }
        });
        head.value = ++cycle;
        scope.stop();
        head.value = ++cycle;
    };
}

/* === Object Publication Benchmarks === */

/** Write a new object to a signal every iteration. */
function setupObjectReplace() {
    const payload = shallowRef({ count: 0 });
    const derived = computed(() => {
        counter++;
        return payload.value.count * 2;
    });
    effect(() => {
        counter++;
        sink += derived.value;
    }, EFFECT);
    let i = 0;
    return () => {
        payload.value = { count: ++i };
    };
}

/** Mutate one object in place and publish it through a version signal. */
function setupObjectVersioned() {
    const shared = { count: 0 };
    const payload = shallowRef(shared);
    const version = shallowRef(0);
    const derived = computed(() => {
        counter++;
        version.value;
        return payload.value.count * 2;
    });
    effect(() => {
        counter++;
        sink += derived.value;
    }, EFFECT);
    let i = 0;
    return () => {
        shared.count = ++i;
        version.value = i;
    };
}

/* === Large Graph Benchmarks === */

/** A static 32x8 rectangular graph with an effect on every leaf. */
function setupPushRect() {
    const { sources, layers } = makeDynGraph(32, 8, 1, 4);
    const leaves = layers[layers.length - 1];
    for (let r = 0; r < leaves.length; r++) {
        const leaf = leaves[r];
        effect(() => {
            counter++;
            sink += leaf.value;
        }, EFFECT);
    }
    let iter = 0;
    return () => {
        iter++;
        const sourceDex = iter % 32;
        sources[sourceDex].value = iter + sourceDex;
    };
}

/**
 * Build 32 layers of 512 static computeds over 256 sources, each reading
 * `fanIn` nodes of the previous layer.
 * @param {number} fanIn
 * @param {boolean} mesh - overlapping clusters instead of strided sources
 */
function makeLayeredGraph(fanIn, mesh) {
    const sources = new Array(256);
    for (let i = 0; i < 256; i++) {
        sources[i] = shallowRef(i);
    }
    let prevRow = sources;
    for (let layer = 0; layer < 32; layer++) {
        const row = new Array(512);
        for (let nodeDex = 0; nodeDex < 512; nodeDex++) {
            const mySources = mesh
                ? meshSources(prevRow, nodeDex, fanIn, layer)
                : layeredSources(prevRow, nodeDex, fanIn, layer);
            row[nodeDex] = computed(() => {
                counter++;
                let sum = 0;
                for (let s = 0; s < mySources.length; s++) {
                    sum += mySources[s].value;
                }
                return sum;
            });
        }
        prevRow = row;
    }
    return { sources, leaves: prevRow };
}

/**
 * Write `burst` distinct sources (in one batch when more than one), then
 * read all 512 leaves.
 * @param {number} fanIn
 * @param {boolean} mesh
 * @param {number} burst
 */
function setupLayered(fanIn, mesh, burst) {
    const { sources, leaves } = makeLayeredGraph(fanIn, mesh);
    for (let r = 0; r < 512; r++) {
        sink += leaves[r].value;
    }
    let tick = 256;
    const write = () => {
        for (let k = 0; k < burst; k++) {
            const sourceDex = tick % 256;
            sources[sourceDex].value = tick + sourceDex;
            tick++;
        }
    };
    return () => {
        if (burst === 1) {
            write();
        } else {
            batch(write);
        }
        for (let r = 0; r < 512; r++) {
            sink += leaves[r].value;
        }
    };
}

/* === Dynamic Graph Benchmarks === */

/**
 * Seeded PRNG using xmur3a hash + sfc32.
 * Adapted from https://github.com/bryc/code/blob/master/jshash/PRNGs.md (Public Domain)
 * @param {string} seed
 * @returns {() => number} returns values in [0, 1)
 */
function pseudoRandom(seed) {
    let h = 2166136261 >>> 0;
    for (let k, i = 0; i < seed.length; i++) {
        k = Math.imul(seed.charCodeAt(i), 3432918353);
        k = (k << 15) | (k >>> 17);
        h ^= Math.imul(k, 461845907);
        h = (h << 13) | (h >>> 19);
        h = (Math.imul(h, 5) + 3864292196) | 0;
    }
    h ^= seed.length;
    function nextHash() {
        h ^= h >>> 16;
        h = Math.imul(h, 2246822507);
        h ^= h >>> 13;
        h = Math.imul(h, 3266489909);
        h ^= h >>> 16;
        return h >>> 0;
    }
    let a = nextHash(), b = nextHash(), c = nextHash(), d = nextHash();
    return function () {
        a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
        let t = (a + b) | 0;
        a = b ^ (b >>> 9);
        b = (c + (c << 3)) | 0;
        c = (c << 21) | (c >>> 11);
        d = (d + 1) | 0;
        t = (t + d) | 0;
        c = (c + t) | 0;
        return (t >>> 0) / 4294967296;
    };
}

/** @param {any[]} src @param {number} rmCount @param {() => number} rand */
function removeElems(src, rmCount, rand) {
    const copy = src.slice();
    for (let i = 0; i < rmCount; i++) {
        const rmDex = Math.floor(rand() * copy.length);
        copy.splice(rmDex, 1);
    }
    return copy;
}

/**
 * Build a rectangular reactive dependency graph using native Vue API.
 * @param {number} width
 * @param {number} totalLayers
 * @param {number} staticFraction
 * @param {number} nSources
 */
function makeDynGraph(width, totalLayers, staticFraction, nSources) {
    const sources = new Array(width);
    for (let i = 0; i < width; i++) {
        sources[i] = shallowRef(i);
    }
    const random = pseudoRandom('seed');
    let prevRow = sources;
    const layers = [];
    for (let l = 0; l < totalLayers - 1; l++) {
        const row = new Array(width);
        for (let myDex = 0; myDex < width; myDex++) {
            const mySources = new Array(nSources);
            for (let s = 0; s < nSources; s++) {
                mySources[s] = prevRow[(myDex + s) % width];
            }
            if (random() < staticFraction) {
                row[myDex] = computed(() => {
                    counter++;
                    let sum = 0;
                    for (let s = 0; s < mySources.length; s++) {
                        sum += mySources[s].value;
                    }
                    return sum;
                });
            } else {
                const first = mySources[0];
                const tail = mySources.slice(1);
                row[myDex] = computed(() => {
                    counter++;
                    let sum = first.value;
                    const shouldDrop = sum & 0x1;
                    const dropDex = sum % tail.length;
                    for (let i = 0; i < tail.length; i++) {
                        if (shouldDrop && i === dropDex) {
                            continue;
                        }
                        sum += tail[i].value;
                    }
                    return sum;
                });
            }
        }
        layers.push(row);
        prevRow = row;
    }
    return { sources, layers };
}

/**
 * Build a fresh graph and return a function that reads all leaves to force materialization.
 * Measures graph construction + initial evaluation cost.
 * @param {number} width
 * @param {number} totalLayers
 * @param {number} staticFraction
 * @param {number} nSources
 */
function setupDynBuild(width, totalLayers, staticFraction, nSources) {
    return () => {
        const { layers } = makeDynGraph(width, totalLayers, staticFraction, nSources);
        const leaves = layers[layers.length - 1];
        const len = leaves.length;
        for (let r = 0; r < len; r++) {
            sink += leaves[r].value;
        }
        return layers;
    };
}

/**
 * Build the graph once, force-read all leaves to materialize, then return a
 * function that writes one source and reads selected leaves per call.
 * @param {number} width
 * @param {number} totalLayers
 * @param {number} staticFraction
 * @param {number} nSources
 * @param {number} readFraction
 */
function setupDynUpdate(width, totalLayers, staticFraction, nSources, readFraction) {
    const { sources, layers } = makeDynGraph(width, totalLayers, staticFraction, nSources);
    const leaves = layers[layers.length - 1];
    /** Force-read all leaves so lazy frameworks fully materialize the graph. */
    for (let r = 0; r < leaves.length; r++) {
        sink += leaves[r].value;
    }
    const rand = pseudoRandom('seed');
    const skipCount = Math.round(leaves.length * (1 - readFraction));
    const readLeaves = removeElems(leaves, skipCount, rand);
    const readLen = readLeaves.length;
    const srcLen = sources.length;
    /** Persistent counter across mitata calls so each write triggers propagation. */
    let iter = 0;
    return () => {
        iter++;
        const sourceDex = iter % srcLen;
        sources[sourceDex].value = iter + sourceDex;
        for (let r = 0; r < readLen; r++) {
            sink += readLeaves[r].value;
        }
    };
}

/* === Validation === */

function validate(name, setupFn) {
    const expected = EXPECTED[name];
    const run = once(setupFn());
    counter = 0;
    run();
    if (counter !== expected) {
        throw new Error(`"${name}": expected counter=${expected}, got ${counter}`);
    }
    counter = 0;
}

/* === Run === */

/** `[name, expected counter key, setup]`; a null key skips validation. */
const BENCHES = [
    ['Kairo: deep propagation', 'deep', setupDeep],
    ['Kairo: broad propagation', 'broad', setupBroad],
    ['Kairo: diamond', 'diamond', setupDiamond],
    ['Kairo: triangle', 'triangle', setupTriangle],
    ['Kairo: mux', 'mux', setupMux],
    ['Kairo: unstable', 'unstable', setupUnstable],
    ['Kairo: avoidable propagation', 'avoidable', setupAvoidable],
    ['Kairo: repeated observers', 'repeatedObservers', setupRepeatedObservers],
    ['CellX 10 layers', 'cellx10', () => setupCellx(10)],
    ['CellX 1000 layers', 'cellx1000', () => setupCellx(1000)],
    ['CellX 2500 layers', 'cellx2500', () => setupCellx(2500)],
    ['$mol_wire', 'molWire', setupMolWire],
    ['Create 1k signals', null, () => benchCreateSignals(1_000)],
    ['Create 1k computations', 'createComputations1k', () => benchCreateComputations(1_000)],
    ['Create 1k computations: 1 to 1', 'create1to1', () => setupCreateFan(1000, 1, 1)],
    ['Create 1k computations: 4 to 1', 'create4to1', () => setupCreateFan(250, 4, 1)],
    ['Create 1k computations: 1000 to 1', 'create1000to1', () => setupCreateFan(1, 1000, 1)],
    ['Create 1k computations: 1 to 4', 'create1to4', () => setupCreateFan(1000, 1, 4)],
    ['Fan: 96 effects on one source', 'fanEffects', setupFanEffects],
    ['Fan: 128 sources, 8 writes per batch', 'fanSources', setupFanSources],
    ['Lifecycle: create, update, dispose 32', 'lifecycle', setupLifecycle],
    ['Object: immutable replacement', 'objectReplace', setupObjectReplace],
    ['Object: in-place versioned', 'objectVersioned', setupObjectVersioned],
    ['Push: 32x8 graph, effect per leaf', 'pushRect', setupPushRect],
    ['Layered: full drain, fan-in 4', 'layeredDrain', () => setupLayered(4, false, 1)],
    ['Layered: burst of 16 writes, fan-in 8', 'layeredBurst', () => setupLayered(8, false, 16)],
    ['Diamond mesh: fan-in 8', 'diamondMesh', () => setupLayered(8, true, 1)],
    ['Dynamic build: simple component', 'dynBuildSimple', () => setupDynBuild(10, 5, 1, 2)],
    ['Dynamic build: large web app', 'dynBuildLargeWebApp', () => setupDynBuild(1000, 12, 0.95, 4)],
    ['Dynamic build: wide dense', null, () => setupDynBuild(1000, 5, 1, 25)],
    ['Dynamic update: simple component', 'dynUpdateSimple', () => setupDynUpdate(10, 5, 1, 2, 0.2)],
    ['Dynamic update: dynamic component', 'dynUpdateDynamic', () => setupDynUpdate(10, 10, 0.75, 6, 0.2)],
    ['Dynamic update: large web app', 'dynUpdateLargeWebApp', () => setupDynUpdate(1000, 12, 0.95, 4, 1)],
    ['Dynamic update: wide dense', 'dynUpdateWideDense', () => setupDynUpdate(1000, 5, 1, 25, 1)],
    ['Dynamic update: deep', 'dynUpdateDeep', () => setupDynUpdate(5, 500, 1, 3, 1)],
    ['Dynamic update: dashboard selective reads', 'dynUpdateDashboard', () => setupDynUpdate(64, 6, 0.95, 4, 0.12)],
    ['Dynamic update: very dynamic', 'dynUpdateVeryDynamic', () => setupDynUpdate(100, 15, 0.5, 6, 1)],
];

for (const [name, key, setup] of selectBenches(BENCHES)) {
    if (key !== null) {
        validate(key, setup);
    }
    addBench(name, setup());
}

await finish('vue');
