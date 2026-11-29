/**
 * Reference benchmark using only c.compute() and c.effect() — the "dumb" API
 * that matches what other frameworks expose. No derive/watch/bound
 * optimizations. This measures anod's baseline performance when used the
 * same way as alien-signals, preact-signals, etc.
 *
 * Set ANOD_DIST to a built index.js to measure another build.
 */
import { EXPECTED } from './expected.js';
import { selectBenches, addBench, once, finish, fanSchedule, layeredSources, meshSources } from './shared.js';

const { c } = await import(process.env.ANOD_DIST || '../../dist/index.js');

let sink = 0;
let counter = 0;

const fib = (n) => {
    if (n < 2) {
        return 1;
    }
    return fib(n - 1) + fib(n - 2);
};
const hard = (n, _log) => n + fib(16);

/* === Kairo Benchmarks === */

function setupDeep() {
    const len = 50;
    const head = c.signal(0);
    let current = head;
    for (let i = 0; i < len; i++) {
        const prev = current;
        current = c.compute(cx => {
            counter++;
            return cx.get(prev) + 1;
        });
    }
    const tail = current;
    c.effect(cx => {
        counter++;
        sink += cx.get(tail);
    });
    let i = 0;
    return () => {
        c.set(head, ++i);
    };
}

function setupBroad() {
    const head = c.signal(0);
    for (let i = 0; i < 50; i++) {
        const current = c.compute(cx => {
            counter++;
            return cx.get(head) + i;
        });
        const current2 = c.compute(cx => {
            counter++;
            return cx.get(current) + 1;
        });
        c.effect(cx => {
            counter++;
            sink += cx.get(current2);
        });
    }
    let i = 0;
    return () => {
        c.set(head, ++i);
    };
}

function setupDiamond() {
    const width = 5;
    const head = c.signal(0);
    const branches = [];
    for (let i = 0; i < width; i++) {
        branches.push(c.compute(cx => {
            counter++;
            return cx.get(head) + 1;
        }));
    }
    const sum = c.compute(cx => {
        counter++;
        return branches.reduce((a, b) => a + cx.get(b), 0);
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(sum);
    });
    let i = 0;
    return () => {
        c.set(head, ++i);
    };
}

function setupTriangle() {
    const width = 10;
    const head = c.signal(0);
    let current = head;
    const list = [];
    for (let i = 0; i < width - 1; i++) {
        const prev = current;
        list.push(current);
        current = c.compute(cx => {
            counter++;
            return cx.get(prev) + 1;
        });
    }
    list.push(current);
    const sum = c.compute(cx => {
        counter++;
        return list.reduce((a, b) => a + cx.get(b), 0);
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(sum);
    });
    let i = 0;
    return () => {
        c.set(head, ++i);
    };
}

function setupMux() {
    const heads = new Array(100).fill(null).map(() => c.signal(0));
    const mux = c.compute(cx => {
        counter++;
        return heads.map(h => cx.get(h));
    });
    const split = heads
        .map((_, index) => c.compute(cx => {
            counter++;
            return cx.get(mux)[index];
        }))
        .map(x => c.compute(cx => {
            counter++;
            return cx.get(x) + 1;
        }));
    for (const x of split) {
        c.effect(cx => {
            counter++;
            sink += cx.get(x);
        });
    }
    let i = 0;
    return () => {
        const idx = i % heads.length;
        c.set(heads[idx], ++i);
    };
}

function setupUnstable() {
    const head = c.signal(0);
    const double = c.compute(cx => {
        counter++;
        return cx.get(head) * 2;
    });
    const inverse = c.compute(cx => {
        counter++;
        return -cx.get(head);
    });
    const current = c.compute(cx => {
        counter++;
        let result = 0;
        for (let i = 0; i < 20; i++) {
            result += cx.get(head) % 2 ? cx.get(double) : cx.get(inverse);
        }
        return result;
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(current);
    });
    let i = 0;
    return () => {
        c.set(head, ++i);
    };
}

function setupAvoidable() {
    const head = c.signal(0);
    const computed1 = c.compute(cx => {
        counter++;
        return cx.get(head);
    });
    const computed2 = c.compute(cx => {
        counter++;
        cx.get(computed1);
        return 0;
    });
    const computed3 = c.compute(cx => {
        counter++;
        return cx.get(computed2) + 1;
    });
    const computed4 = c.compute(cx => {
        counter++;
        return cx.get(computed3) + 2;
    });
    const computed5 = c.compute(cx => {
        counter++;
        return cx.get(computed4) + 3;
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(computed5);
    });
    let i = 0;
    return () => {
        c.set(head, ++i);
    };
}

function setupRepeatedObservers() {
    const size = 30;
    const head = c.signal(0);
    const current = c.compute(cx => {
        counter++;
        let result = 0;
        for (let i = 0; i < size; i++) {
            result += cx.get(head);
        }
        return result;
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(current);
    });
    let i = 0;
    return () => {
        c.set(head, ++i);
    };
}

/* === CellX Benchmark === */

function setupCellx(layers) {
    const start = {
        prop1: c.signal(1),
        prop2: c.signal(2),
        prop3: c.signal(3),
        prop4: c.signal(4),
    };
    let layer = start;
    for (let i = layers; i > 0; i--) {
        const m = layer;
        const s = {
            prop1: c.compute(cx => {
                counter++;
                return cx.get(m.prop2);
            }),
            prop2: c.compute(cx => {
                counter++;
                return cx.get(m.prop1) - cx.get(m.prop3);
            }),
            prop3: c.compute(cx => {
                counter++;
                return cx.get(m.prop2) + cx.get(m.prop4);
            }),
            prop4: c.compute(cx => {
                counter++;
                return cx.get(m.prop3);
            }),
        };
        c.effect(cx => { counter++; sink += cx.get(s.prop1); });
        c.effect(cx => { counter++; sink += cx.get(s.prop2); });
        c.effect(cx => { counter++; sink += cx.get(s.prop3); });
        c.effect(cx => { counter++; sink += cx.get(s.prop4); });
        c.effect(cx => { counter++; sink += cx.get(s.prop1); });
        c.effect(cx => { counter++; sink += cx.get(s.prop2); });
        c.effect(cx => { counter++; sink += cx.get(s.prop3); });
        c.effect(cx => { counter++; sink += cx.get(s.prop4); });
        layer = s;
    }
    const end = layer;
    let toggle = false;
    return () => {
        toggle = !toggle;
        c.batch(() => {
            c.set(start.prop1, toggle ? 4 : 1);
            c.set(start.prop2, toggle ? 3 : 2);
            c.set(start.prop3, toggle ? 2 : 3);
            c.set(start.prop4, toggle ? 1 : 4);
        });
        c.peek(end.prop1);
        c.peek(end.prop2);
        c.peek(end.prop3);
        c.peek(end.prop4);
    };
}

/* === $mol_wire Benchmark === */

function setupMolWire() {
    const numbers = Array.from({ length: 5 }, (_, i) => i);
    const A = c.signal(0);
    const B = c.signal(0);
    const C = c.compute(cx => {
        counter++;
        return (cx.get(A) % 2) + (cx.get(B) % 2);
    });
    const D = c.compute(cx => {
        counter++;
        return numbers.map(i => ({ x: i + (cx.get(A) % 2) - (cx.get(B) % 2) }));
    });
    const E = c.compute(cx => {
        counter++;
        return hard(cx.get(C) + cx.get(A) + cx.get(D)[0].x, 'E');
    });
    const F = c.compute(cx => {
        counter++;
        return hard(cx.get(D)[2].x || cx.get(B), 'F');
    });
    const G = c.compute(cx => {
        counter++;
        return cx.get(C) + (cx.get(C) || cx.get(E) % 2) + cx.get(D)[4].x + cx.get(F);
    });
    c.effect(cx => {
        counter++;
        sink += hard(cx.get(G), 'H');
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(G);
    });
    c.effect(cx => {
        counter++;
        sink += hard(cx.get(F), 'J');
    });
    let i = 0;
    return () => {
        i++;
        c.batch(() => {
            c.set(B, 1);
            c.set(A, 1 + i * 2);
        });
        c.batch(() => {
            c.set(A, 2 + i * 2);
            c.set(B, 2);
        });
    };
}

/* === Creation Benchmarks === */

function benchCreateSignals(count) {
    return () => {
        let signals = [];
        for (let i = 0; i < count; i++) {
            signals[i] = c.signal(i);
        }
        return signals;
    };
}

function benchCreateComputations(count) {
    return () => {
        const src = c.signal(0);
        for (let i = 0; i < count; i++) {
            const comp = c.compute(cx => {
                counter++;
                return cx.get(src);
            });
            c.effect(cx => {
                counter++;
                sink += cx.get(comp);
            });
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
                sources[i] = c.signal(i);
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
                    node = c.compute(cx => {
                        counter++;
                        return cx.get(source);
                    });
                } else {
                    node = c.compute(cx => {
                        counter++;
                        let sum = 0;
                        for (let j = 0; j < fanIn; j++) {
                            sum += cx.get(sources[offset + j]);
                        }
                        return sum;
                    });
                }
                list[i] = node;
                sink += c.peek(node);
            }
            return list;
        },
    };
}

/* === Fan Benchmarks === */

/** One source, a computed over it, and 96 effects split between the two. */
function setupFanEffects() {
    const head = c.signal(0);
    const doubled = c.compute(cx => {
        counter++;
        return cx.get(head) * 2;
    });
    for (let i = 0; i < 48; i++) {
        c.effect(cx => {
            counter++;
            sink += cx.get(head);
        });
    }
    for (let i = 0; i < 48; i++) {
        c.effect(cx => {
            counter++;
            sink += cx.get(doubled);
        });
    }
    let i = 0;
    return () => {
        c.set(head, ++i);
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
        sources[i] = c.signal(i);
    }
    const total = c.compute(cx => {
        counter++;
        let sum = 0;
        for (let i = 0; i < 128; i++) {
            sum += cx.get(sources[i]);
        }
        return sum;
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(total);
    });
    c.effect(cx => {
        counter++;
        let sum = 0;
        for (let i = 0; i < 128; i += 16) {
            sum += cx.get(sources[i]);
        }
        sink += sum;
    });
    const writes = fanSchedule();
    const len = writes.length;
    let step = 0;
    let value = 128;
    return () => {
        c.batch(() => {
            for (let i = 0; i < 8; i++) {
                c.set(sources[writes[step++]], ++value);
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
    const head = c.signal(0);
    let cycle = 0;
    return () => {
        const owner = c.root(r => {
            for (let i = 0; i < width; i++) {
                const node = r.compute(cx => {
                    counter++;
                    return cx.get(head) + i;
                });
                r.effect(cx => {
                    counter++;
                    sink += cx.get(node);
                });
            }
        });
        c.set(head, ++cycle);
        c.dispose(owner);
        c.set(head, ++cycle);
    };
}

/* === Object Publication Benchmarks === */

/** Write a new object to a signal every iteration. */
function setupObjectReplace() {
    const payload = c.signal({ count: 0 });
    const derived = c.compute(cx => {
        counter++;
        return cx.get(payload).count * 2;
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(derived);
    });
    let i = 0;
    return () => {
        c.set(payload, { count: ++i });
    };
}

/** Mutate one object in place and publish it through a version signal. */
function setupObjectVersioned() {
    const shared = { count: 0 };
    const payload = c.signal(shared);
    const version = c.signal(0);
    const derived = c.compute(cx => {
        counter++;
        cx.get(version);
        return cx.get(payload).count * 2;
    });
    c.effect(cx => {
        counter++;
        sink += cx.get(derived);
    });
    let i = 0;
    return () => {
        shared.count = ++i;
        c.set(version, i);
    };
}

/* === Large Graph Benchmarks === */

/** A static 32x8 rectangular graph with an effect on every leaf. */
function setupPushRect() {
    const { sources, layers } = makeDynGraph(32, 8, 1, 4);
    const leaves = layers[layers.length - 1];
    for (let r = 0; r < leaves.length; r++) {
        const leaf = leaves[r];
        c.effect(cx => {
            counter++;
            sink += cx.get(leaf);
        });
    }
    let iter = 0;
    return () => {
        iter++;
        const sourceDex = iter % 32;
        c.set(sources[sourceDex], iter + sourceDex);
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
        sources[i] = c.signal(i);
    }
    let prevRow = sources;
    for (let layer = 0; layer < 32; layer++) {
        const row = new Array(512);
        for (let nodeDex = 0; nodeDex < 512; nodeDex++) {
            const mySources = mesh
                ? meshSources(prevRow, nodeDex, fanIn, layer)
                : layeredSources(prevRow, nodeDex, fanIn, layer);
            row[nodeDex] = c.compute(cx => {
                counter++;
                let sum = 0;
                for (let s = 0; s < mySources.length; s++) {
                    sum += cx.get(mySources[s]);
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
        sink += c.peek(leaves[r]);
    }
    let tick = 256;
    const write = () => {
        for (let k = 0; k < burst; k++) {
            const sourceDex = tick % 256;
            c.set(sources[sourceDex], tick + sourceDex);
            tick++;
        }
    };
    return () => {
        if (burst === 1) {
            write();
        } else {
            c.batch(write);
        }
        for (let r = 0; r < 512; r++) {
            sink += c.peek(leaves[r]);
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
 * Build a rectangular reactive dependency graph.
 * All nodes use c.compute() — no derive optimizations.
 * @param {number} width
 * @param {number} totalLayers
 * @param {number} staticFraction - fraction of static nodes [0, 1]
 * @param {number} nSources
 */
function makeDynGraph(width, totalLayers, staticFraction, nSources) {
    const sources = new Array(width);
    for (let i = 0; i < width; i++) {
        sources[i] = c.signal(i);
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
                row[myDex] = c.compute(cx => {
                    counter++;
                    let sum = 0;
                    for (let s = 0; s < mySources.length; s++) {
                        sum += cx.get(mySources[s]);
                    }
                    return sum;
                });
            } else {
                const first = mySources[0];
                const tail = mySources.slice(1);
                row[myDex] = c.compute(cx => {
                    counter++;
                    let sum = cx.get(first);
                    const shouldDrop = sum & 0x1;
                    const dropDex = sum % tail.length;
                    for (let i = 0; i < tail.length; i++) {
                        if (shouldDrop && i === dropDex) {
                            continue;
                        }
                        sum += cx.get(tail[i]);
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
 * Benchmark graph construction: each mitata call builds a fresh graph and
 * reads all leaves to force materialization (so lazy frameworks do the same
 * work as push frameworks).
 */
function setupDynBuild(width, totalLayers, staticFraction, nSources) {
    return () => {
        const { layers } = makeDynGraph(width, totalLayers, staticFraction, nSources);
        const leaves = layers[layers.length - 1];
        for (let r = 0; r < leaves.length; r++) {
            sink += c.peek(leaves[r]);
        }
        return layers;
    };
}

/**
 * Benchmark graph propagation: setup builds the graph and force-reads all
 * leaves (materializing for lazy frameworks). The runner then writes one
 * source and reads selected leaves — measuring pure propagation cost.
 */
function setupDynUpdate(width, totalLayers, staticFraction, nSources, readFraction) {
    const { sources, layers } = makeDynGraph(width, totalLayers, staticFraction, nSources);
    const leaves = layers[layers.length - 1];
    /** Force-read ALL leaves so lazy frameworks fully materialize the graph. */
    for (let r = 0; r < leaves.length; r++) {
        sink += c.peek(leaves[r]);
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
        c.set(sources[sourceDex], iter + sourceDex);
        for (let r = 0; r < readLen; r++) {
            sink += c.peek(readLeaves[r]);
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

await finish('anod-ref');
