import { EXPECTED } from './expected.js';
import { reactive, stabilize } from '@reactively/core';
import { selectBenches, addBench, once, finish, fanSchedule, layeredSources, meshSources } from './shared.js';

/**
 * Reactively 0.0.8 models effects as `reactive(fn, { effect: true })`
 * nodes that run only on `stabilize()`. A write marks the graph stale and
 * becomes visible to effects at the next `stabilize()`, so each benchmark
 * calls it where alien-signals' effects would have run: after creating
 * effects, and after each write or batch. There is no batch: writes are
 * already deferred until `stabilize()`, so a batch is the writes followed
 * by one `stabilize()`.
 */

let sink = 0;
let counter = 0;

const fib = (n) => {
    if (n < 2) return 1;
    return fib(n - 1) + fib(n - 2);
};
const hard = (n, _log) => n + fib(16);

/* === Kairo Benchmarks === */

function setupDeep() {
    const len = 50;
    const head = reactive(0);
    let current = head;
    for (let i = 0; i < len; i++) {
        const prev = current;
        current = reactive(() => {
            counter++;
            return prev.get() + 1;
        });
    }
    const tail = current;
    reactive(() => {
        counter++;
        sink += tail.get();
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        head.set(++i);
        stabilize();
    };
}

function setupBroad() {
    const head = reactive(0);
    for (let i = 0; i < 50; i++) {
        const current = reactive(() => {
            counter++;
            return head.get() + i;
        });
        const current2 = reactive(() => {
            counter++;
            return current.get() + 1;
        });
        reactive(() => {
            counter++;
            sink += current2.get();
        }, { effect: true });
    }
    stabilize();
    let i = 0;
    return () => {
        head.set(++i);
        stabilize();
    };
}

function setupDiamond() {
    const width = 5;
    const head = reactive(0);
    const branches = [];
    for (let i = 0; i < width; i++) {
        branches.push(reactive(() => {
            counter++;
            return head.get() + 1;
        }));
    }
    const sum = reactive(() => {
        counter++;
        return branches.reduce((a, b) => a + b.get(), 0);
    });
    reactive(() => {
        counter++;
        sink += sum.get();
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        head.set(++i);
        stabilize();
    };
}

function setupTriangle() {
    const width = 10;
    const head = reactive(0);
    let current = head;
    const list = [];
    for (let i = 0; i < width - 1; i++) {
        const prev = current;
        list.push(current);
        current = reactive(() => {
            counter++;
            return prev.get() + 1;
        });
    }
    list.push(current);
    const sum = reactive(() => {
        counter++;
        return list.reduce((a, b) => a + b.get(), 0);
    });
    reactive(() => {
        counter++;
        sink += sum.get();
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        head.set(++i);
        stabilize();
    };
}

function setupMux() {
    const heads = new Array(100).fill(null).map(() => reactive(0));
    const mux = reactive(() => {
        counter++;
        return heads.map(h => h.get());
    });
    const split = heads
        .map((_, index) => reactive(() => {
            counter++;
            return mux.get()[index];
        }))
        .map(x => reactive(() => {
            counter++;
            return x.get() + 1;
        }));
    for (const x of split) {
        reactive(() => {
            counter++;
            sink += x.get();
        }, { effect: true });
    }
    stabilize();
    let i = 0;
    return () => {
        const idx = i % heads.length;
        heads[idx].set(++i);
        stabilize();
    };
}

function setupUnstable() {
    const head = reactive(0);
    const double = reactive(() => {
        counter++;
        return head.get() * 2;
    });
    const inverse = reactive(() => {
        counter++;
        return -head.get();
    });
    const current = reactive(() => {
        counter++;
        let result = 0;
        for (let i = 0; i < 20; i++) {
            result += head.get() % 2 ? double.get() : inverse.get();
        }
        return result;
    });
    reactive(() => {
        counter++;
        sink += current.get();
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        head.set(++i);
        stabilize();
    };
}

function setupAvoidable() {
    const head = reactive(0);
    const computed1 = reactive(() => {
        counter++;
        return head.get();
    });
    const computed2 = reactive(() => {
        counter++;
        computed1.get();
        return 0;
    });
    const computed3 = reactive(() => {
        counter++;
        return computed2.get() + 1;
    });
    const computed4 = reactive(() => {
        counter++;
        return computed3.get() + 2;
    });
    const computed5 = reactive(() => {
        counter++;
        return computed4.get() + 3;
    });
    reactive(() => {
        counter++;
        sink += computed5.get();
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        head.set(++i);
        stabilize();
    };
}

function setupRepeatedObservers() {
    const size = 30;
    const head = reactive(0);
    const current = reactive(() => {
        counter++;
        let result = 0;
        for (let i = 0; i < size; i++) {
            result += head.get();
        }
        return result;
    });
    reactive(() => {
        counter++;
        sink += current.get();
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        head.set(++i);
        stabilize();
    };
}

/* === CellX Benchmark === */

function setupCellx(layers) {
    const start = {
        prop1: reactive(1),
        prop2: reactive(2),
        prop3: reactive(3),
        prop4: reactive(4),
    };
    let layer = start;
    for (let i = layers; i > 0; i--) {
        const m = layer;
        const s = {
            prop1: reactive(() => {
                counter++;
                return m.prop2.get();
            }),
            prop2: reactive(() => {
                counter++;
                return m.prop1.get() - m.prop3.get();
            }),
            prop3: reactive(() => {
                counter++;
                return m.prop2.get() + m.prop4.get();
            }),
            prop4: reactive(() => {
                counter++;
                return m.prop3.get();
            }),
        };
        reactive(() => { counter++; sink += s.prop1.get(); }, { effect: true });
        reactive(() => { counter++; sink += s.prop2.get(); }, { effect: true });
        reactive(() => { counter++; sink += s.prop3.get(); }, { effect: true });
        reactive(() => { counter++; sink += s.prop4.get(); }, { effect: true });
        reactive(() => { counter++; sink += s.prop1.get(); }, { effect: true });
        reactive(() => { counter++; sink += s.prop2.get(); }, { effect: true });
        reactive(() => { counter++; sink += s.prop3.get(); }, { effect: true });
        reactive(() => { counter++; sink += s.prop4.get(); }, { effect: true });
        layer = s;
    }
    const end = layer;
    stabilize();
    let toggle = false;
    return () => {
        toggle = !toggle;
        start.prop1.set(toggle ? 4 : 1);
        start.prop2.set(toggle ? 3 : 2);
        start.prop3.set(toggle ? 2 : 3);
        start.prop4.set(toggle ? 1 : 4);
        stabilize();
        end.prop1.get();
        end.prop2.get();
        end.prop3.get();
        end.prop4.get();
    };
}

/* === $mol_wire Benchmark === */

function setupMolWire() {
    const numbers = Array.from({ length: 5 }, (_, i) => i);
    const A = reactive(0);
    const B = reactive(0);
    const C = reactive(() => {
        counter++;
        return (A.get() % 2) + (B.get() % 2);
    });
    const D = reactive(() => {
        counter++;
        return numbers.map(i => ({ x: i + (A.get() % 2) - (B.get() % 2) }));
    });
    const E = reactive(() => {
        counter++;
        return hard(C.get() + A.get() + D.get()[0].x, 'E');
    });
    const F = reactive(() => {
        counter++;
        return hard(D.get()[2].x || B.get(), 'F');
    });
    const G = reactive(() => {
        counter++;
        return C.get() + (C.get() || E.get() % 2) + D.get()[4].x + F.get();
    });
    reactive(() => {
        counter++;
        sink += hard(G.get(), 'H');
    }, { effect: true });
    reactive(() => {
        counter++;
        sink += G.get();
    }, { effect: true });
    reactive(() => {
        counter++;
        sink += hard(F.get(), 'J');
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        i++;
        B.set(1);
        A.set(1 + i * 2);
        stabilize();
        A.set(2 + i * 2);
        B.set(2);
        stabilize();
    };
}

/* === Creation Benchmarks === */

function benchCreateSignals(count) {
    return () => {
        let signals = [];
        for (let i = 0; i < count; i++) {
            signals[i] = reactive(i);
        }
        return signals;
    };
}

function benchCreateComputations(count) {
    return () => {
        const src = reactive(0);
        for (let i = 0; i < count; i++) {
            const comp = reactive(() => {
                counter++;
                return src.get();
            });
            reactive(() => {
                counter++;
                sink += comp.get();
            }, { effect: true });
        }
        stabilize();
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
                sources[i] = reactive(i);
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
                    node = reactive(() => {
                        counter++;
                        return source.get();
                    });
                } else {
                    node = reactive(() => {
                        counter++;
                        let sum = 0;
                        for (let j = 0; j < fanIn; j++) {
                            sum += sources[offset + j].get();
                        }
                        return sum;
                    });
                }
                list[i] = node;
                sink += node.get();
            }
            return list;
        },
    };
}

/* === Fan Benchmarks === */

/** One source, a computed over it, and 96 effects split between the two. */
function setupFanEffects() {
    const head = reactive(0);
    const doubled = reactive(() => {
        counter++;
        return head.get() * 2;
    });
    for (let i = 0; i < 48; i++) {
        reactive(() => {
            counter++;
            sink += head.get();
        }, { effect: true });
    }
    for (let i = 0; i < 48; i++) {
        reactive(() => {
            counter++;
            sink += doubled.get();
        }, { effect: true });
    }
    stabilize();
    let i = 0;
    return () => {
        head.set(++i);
        stabilize();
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
        sources[i] = reactive(i);
    }
    const total = reactive(() => {
        counter++;
        let sum = 0;
        for (let i = 0; i < 128; i++) {
            sum += sources[i].get();
        }
        return sum;
    });
    reactive(() => {
        counter++;
        sink += total.get();
    }, { effect: true });
    reactive(() => {
        counter++;
        let sum = 0;
        for (let i = 0; i < 128; i += 16) {
            sum += sources[i].get();
        }
        sink += sum;
    }, { effect: true });
    stabilize();
    const writes = fanSchedule();
    const len = writes.length;
    let step = 0;
    let value = 128;
    return () => {
        for (let i = 0; i < 8; i++) {
            sources[writes[step++]].set(++value);
        }
        stabilize();
        if (step === len) {
            step = 0;
        }
    };
}

/* === Lifecycle Benchmark === */

/**
 * Create an owned graph of 32 computeds with an effect each, propagate one
 * write, dispose the graph, and write again: nothing may run after disposal.
 *
 * Reactively has no owner, scope or dispose. The closest public equivalent
 * is `node.set(value)` on a computed or effect node: it unlinks the node
 * from all its sources and turns it into a plain signal, so later writes
 * to `head` reach nothing. The nodes are kept in an array to dispose them,
 * effects first so the computeds have no observers left to notify.
 */
function setupLifecycle() {
    const width = 32;
    const head = reactive(0);
    let cycle = 0;
    return () => {
        const nodes = new Array(width);
        const effects = new Array(width);
        for (let i = 0; i < width; i++) {
            const node = reactive(() => {
                counter++;
                return head.get() + i;
            });
            nodes[i] = node;
            effects[i] = reactive(() => {
                counter++;
                sink += node.get();
            }, { effect: true });
        }
        stabilize();
        head.set(++cycle);
        stabilize();
        for (let i = 0; i < width; i++) {
            effects[i].set(void 0);
        }
        for (let i = 0; i < width; i++) {
            nodes[i].set(void 0);
        }
        head.set(++cycle);
        stabilize();
    };
}

/* === Object Publication Benchmarks === */

/** Write a new object to a signal every iteration. */
function setupObjectReplace() {
    const payload = reactive({ count: 0 });
    const derived = reactive(() => {
        counter++;
        return payload.get().count * 2;
    });
    reactive(() => {
        counter++;
        sink += derived.get();
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        payload.set({ count: ++i });
        stabilize();
    };
}

/** Mutate one object in place and publish it through a version signal. */
function setupObjectVersioned() {
    const shared = { count: 0 };
    const payload = reactive(shared);
    const version = reactive(0);
    const derived = reactive(() => {
        counter++;
        version.get();
        return payload.get().count * 2;
    });
    reactive(() => {
        counter++;
        sink += derived.get();
    }, { effect: true });
    stabilize();
    let i = 0;
    return () => {
        shared.count = ++i;
        version.set(i);
        stabilize();
    };
}

/* === Large Graph Benchmarks === */

/** A static 32x8 rectangular graph with an effect on every leaf. */
function setupPushRect() {
    const { sources, layers } = makeDynGraph(32, 8, 1, 4);
    const leaves = layers[layers.length - 1];
    for (let r = 0; r < leaves.length; r++) {
        const leaf = leaves[r];
        reactive(() => {
            counter++;
            sink += leaf.get();
        }, { effect: true });
    }
    stabilize();
    let iter = 0;
    return () => {
        iter++;
        const sourceDex = iter % 32;
        sources[sourceDex].set(iter + sourceDex);
        stabilize();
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
        sources[i] = reactive(i);
    }
    let prevRow = sources;
    for (let layer = 0; layer < 32; layer++) {
        const row = new Array(512);
        for (let nodeDex = 0; nodeDex < 512; nodeDex++) {
            const mySources = mesh
                ? meshSources(prevRow, nodeDex, fanIn, layer)
                : layeredSources(prevRow, nodeDex, fanIn, layer);
            row[nodeDex] = reactive(() => {
                counter++;
                let sum = 0;
                for (let s = 0; s < mySources.length; s++) {
                    sum += mySources[s].get();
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
 * read all 512 leaves. There are no effects, so no `stabilize()`: reads
 * pull the graph up to date.
 * @param {number} fanIn
 * @param {boolean} mesh
 * @param {number} burst
 */
function setupLayered(fanIn, mesh, burst) {
    const { sources, leaves } = makeLayeredGraph(fanIn, mesh);
    for (let r = 0; r < 512; r++) {
        sink += leaves[r].get();
    }
    let tick = 256;
    return () => {
        for (let k = 0; k < burst; k++) {
            const sourceDex = tick % 256;
            sources[sourceDex].set(tick + sourceDex);
            tick++;
        }
        for (let r = 0; r < 512; r++) {
            sink += leaves[r].get();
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
 * Build a rectangular reactive dependency graph using native reactively API.
 * @param {number} width
 * @param {number} totalLayers
 * @param {number} staticFraction
 * @param {number} nSources
 */
function makeDynGraph(width, totalLayers, staticFraction, nSources) {
    const sources = new Array(width);
    for (let i = 0; i < width; i++) {
        sources[i] = reactive(i);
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
                row[myDex] = reactive(() => {
                    counter++;
                    let sum = 0;
                    for (let s = 0; s < mySources.length; s++) {
                        sum += mySources[s].get();
                    }
                    return sum;
                });
            } else {
                const first = mySources[0];
                const tail = mySources.slice(1);
                row[myDex] = reactive(() => {
                    counter++;
                    let sum = first.get();
                    const shouldDrop = sum & 0x1;
                    const dropDex = sum % tail.length;
                    for (let i = 0; i < tail.length; i++) {
                        if (shouldDrop && i === dropDex) {
                            continue;
                        }
                        sum += tail[i].get();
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
            sink += leaves[r].get();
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
        sink += leaves[r].get();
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
        sources[sourceDex].set(iter + sourceDex);
        for (let r = 0; r < readLen; r++) {
            sink += readLeaves[r].get();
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

await finish('reactively');
