/**
 * S.js 0.4.9 benchmark. S is push-only and eager: a write runs every
 * computation downstream of it at once, with no pull-based dirty checking
 * and no equality cutoff, so counts follow EXPECTED_EAGER and the local
 * OVERRIDES below. A computation must be created under an S.root, so each
 * setup builds its graph inside one; an effect is a computation that bumps
 * the counter.
 */
import S from 's-js';
import { EXPECTED, EXPECTED_EAGER } from './expected.js';
import { selectBenches, addBench, once, finish, fanSchedule, layeredSources, meshSources } from './shared.js';

let sink = 0;
let counter = 0;

const fib = (n) => {
    if (n < 2) return 1;
    return fib(n - 1) + fib(n - 2);
};
const hard = (n, _log) => n + fib(16);

/* === Kairo Benchmarks === */

function setupDeep() {
    return S.root(() => {
        const len = 50;
        const head = S.data(0);
        let current = head;
        for (let i = 0; i < len; i++) {
            const prev = current;
            current = S(() => {
                counter++;
                return prev() + 1;
            });
        }
        const tail = current;
        S(() => {
            counter++;
            sink += tail();
        });
        let i = 0;
        return () => {
            head(++i);
        };
    });
}

function setupBroad() {
    return S.root(() => {
        const head = S.data(0);
        for (let i = 0; i < 50; i++) {
            const current = S(() => {
                counter++;
                return head() + i;
            });
            const current2 = S(() => {
                counter++;
                return current() + 1;
            });
            S(() => {
                counter++;
                sink += current2();
            });
        }
        let i = 0;
        return () => {
            head(++i);
        };
    });
}

function setupDiamond() {
    return S.root(() => {
        const width = 5;
        const head = S.data(0);
        const branches = [];
        for (let i = 0; i < width; i++) {
            branches.push(S(() => {
                counter++;
                return head() + 1;
            }));
        }
        const sum = S(() => {
            counter++;
            return branches.reduce((a, b) => a + b(), 0);
        });
        S(() => {
            counter++;
            sink += sum();
        });
        let i = 0;
        return () => {
            head(++i);
        };
    });
}

function setupTriangle() {
    return S.root(() => {
        const width = 10;
        const head = S.data(0);
        let current = head;
        const list = [];
        for (let i = 0; i < width - 1; i++) {
            const prev = current;
            list.push(current);
            current = S(() => {
                counter++;
                return prev() + 1;
            });
        }
        list.push(current);
        const sum = S(() => {
            counter++;
            return list.reduce((a, b) => a + b(), 0);
        });
        S(() => {
            counter++;
            sink += sum();
        });
        let i = 0;
        return () => {
            head(++i);
        };
    });
}

function setupMux() {
    return S.root(() => {
        const heads = new Array(100).fill(null).map(() => S.data(0));
        const mux = S(() => {
            counter++;
            return heads.map(h => h());
        });
        const split = heads
            .map((_, index) => S(() => {
                counter++;
                return mux()[index];
            }))
            .map(x => S(() => {
                counter++;
                return x() + 1;
            }));
        for (const x of split) {
            S(() => {
                counter++;
                sink += x();
            });
        }
        let i = 0;
        return () => {
            const idx = i % heads.length;
            heads[idx](++i);
        };
    });
}

function setupUnstable() {
    return S.root(() => {
        const head = S.data(0);
        const double = S(() => {
            counter++;
            return head() * 2;
        });
        const inverse = S(() => {
            counter++;
            return -head();
        });
        const current = S(() => {
            counter++;
            let result = 0;
            for (let i = 0; i < 20; i++) {
                result += head() % 2 ? double() : inverse();
            }
            return result;
        });
        S(() => {
            counter++;
            sink += current();
        });
        let i = 0;
        return () => {
            head(++i);
        };
    });
}

function setupAvoidable() {
    return S.root(() => {
        const head = S.data(0);
        const computed1 = S(() => {
            counter++;
            return head();
        });
        const computed2 = S(() => {
            counter++;
            computed1();
            return 0;
        });
        const computed3 = S(() => {
            counter++;
            return computed2() + 1;
        });
        const computed4 = S(() => {
            counter++;
            return computed3() + 2;
        });
        const computed5 = S(() => {
            counter++;
            return computed4() + 3;
        });
        S(() => {
            counter++;
            sink += computed5();
        });
        let i = 0;
        return () => {
            head(++i);
        };
    });
}

function setupRepeatedObservers() {
    return S.root(() => {
        const size = 30;
        const head = S.data(0);
        const current = S(() => {
            counter++;
            let result = 0;
            for (let i = 0; i < size; i++) {
                result += head();
            }
            return result;
        });
        S(() => {
            counter++;
            sink += current();
        });
        let i = 0;
        return () => {
            head(++i);
        };
    });
}

/* === CellX Benchmark === */

function setupCellx(layers) {
    return S.root(() => {
        const start = {
            prop1: S.data(1),
            prop2: S.data(2),
            prop3: S.data(3),
            prop4: S.data(4),
        };
        let layer = start;
        for (let i = layers; i > 0; i--) {
            const m = layer;
            const s = {
                prop1: S(() => {
                    counter++;
                    return m.prop2();
                }),
                prop2: S(() => {
                    counter++;
                    return m.prop1() - m.prop3();
                }),
                prop3: S(() => {
                    counter++;
                    return m.prop2() + m.prop4();
                }),
                prop4: S(() => {
                    counter++;
                    return m.prop3();
                }),
            };
            S(() => { counter++; sink += s.prop1(); });
            S(() => { counter++; sink += s.prop2(); });
            S(() => { counter++; sink += s.prop3(); });
            S(() => { counter++; sink += s.prop4(); });
            S(() => { counter++; sink += s.prop1(); });
            S(() => { counter++; sink += s.prop2(); });
            S(() => { counter++; sink += s.prop3(); });
            S(() => { counter++; sink += s.prop4(); });
            layer = s;
        }
        const end = layer;
        let toggle = false;
        return () => {
            toggle = !toggle;
            S.freeze(() => {
                start.prop1(toggle ? 4 : 1);
                start.prop2(toggle ? 3 : 2);
                start.prop3(toggle ? 2 : 3);
                start.prop4(toggle ? 1 : 4);
            });
            end.prop1();
            end.prop2();
            end.prop3();
            end.prop4();
        };
    });
}

/* === $mol_wire Benchmark === */

function setupMolWire() {
    return S.root(() => {
        const numbers = Array.from({ length: 5 }, (_, i) => i);
        const A = S.data(0);
        const B = S.data(0);
        const C = S(() => {
            counter++;
            return (A() % 2) + (B() % 2);
        });
        const D = S(() => {
            counter++;
            return numbers.map(i => ({ x: i + (A() % 2) - (B() % 2) }));
        });
        const E = S(() => {
            counter++;
            return hard(C() + A() + D()[0].x, 'E');
        });
        const F = S(() => {
            counter++;
            return hard(D()[2].x || B(), 'F');
        });
        const G = S(() => {
            counter++;
            return C() + (C() || E() % 2) + D()[4].x + F();
        });
        S(() => {
            counter++;
            sink += hard(G(), 'H');
        });
        S(() => {
            counter++;
            sink += G();
        });
        S(() => {
            counter++;
            sink += hard(F(), 'J');
        });
        let i = 0;
        return () => {
            i++;
            S.freeze(() => {
                B(1);
                A(1 + i * 2);
            });
            S.freeze(() => {
                A(2 + i * 2);
                B(2);
            });
        };
    });
}

/* === Creation Benchmarks === */

function benchCreateSignals(count) {
    return () => {
        let signals = [];
        for (let i = 0; i < count; i++) {
            signals[i] = S.data(i);
        }
        return signals;
    };
}

function benchCreateComputations(count) {
    return () => {
        S.root(() => {
            const src = S.data(0);
            for (let i = 0; i < count; i++) {
                const comp = S(() => {
                    counter++;
                    return src();
                });
                S(() => {
                    counter++;
                    sink += comp();
                });
            }
        });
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
                sources[i] = S.data(i);
            }
            return sources;
        },
        run(sources) {
            return S.root(() => {
                const list = new Array(nodes);
                for (let i = 0; i < nodes; i++) {
                    const offset = Math.floor(i / fanOut) * fanIn;
                    let node;
                    if (fanIn === 1) {
                        const source = sources[offset];
                        node = S(() => {
                            counter++;
                            return source();
                        });
                    } else {
                        node = S(() => {
                            counter++;
                            let sum = 0;
                            for (let j = 0; j < fanIn; j++) {
                                sum += sources[offset + j]();
                            }
                            return sum;
                        });
                    }
                    list[i] = node;
                    sink += node();
                }
                return list;
            });
        },
    };
}

/* === Fan Benchmarks === */

/** One source, a computed over it, and 96 effects split between the two. */
function setupFanEffects() {
    return S.root(() => {
        const head = S.data(0);
        const doubled = S(() => {
            counter++;
            return head() * 2;
        });
        for (let i = 0; i < 48; i++) {
            S(() => {
                counter++;
                sink += head();
            });
        }
        for (let i = 0; i < 48; i++) {
            S(() => {
                counter++;
                sink += doubled();
            });
        }
        let i = 0;
        return () => {
            head(++i);
        };
    });
}

/**
 * 128 sources summed by one computed with an effect, plus an effect that
 * reads every 16th source directly. Each iteration writes 8 distinct
 * sources in one batch.
 */
function setupFanSources() {
    return S.root(() => {
        const sources = new Array(128);
        for (let i = 0; i < 128; i++) {
            sources[i] = S.data(i);
        }
        const total = S(() => {
            counter++;
            let sum = 0;
            for (let i = 0; i < 128; i++) {
                sum += sources[i]();
            }
            return sum;
        });
        S(() => {
            counter++;
            sink += total();
        });
        S(() => {
            counter++;
            let sum = 0;
            for (let i = 0; i < 128; i += 16) {
                sum += sources[i]();
            }
            sink += sum;
        });
        const writes = fanSchedule();
        const len = writes.length;
        let step = 0;
        let value = 128;
        return () => {
            S.freeze(() => {
                for (let i = 0; i < 8; i++) {
                    sources[writes[step++]](++value);
                }
            });
            if (step === len) {
                step = 0;
            }
        };
    });
}

/* === Lifecycle Benchmark === */

/**
 * Create an owned graph of 32 computeds with an effect each, propagate one
 * write, dispose the graph, and write again: nothing may run after disposal.
 */
function setupLifecycle() {
    const width = 32;
    const head = S.data(0);
    let cycle = 0;
    return () => {
        const dispose = S.root((dispose) => {
            for (let i = 0; i < width; i++) {
                const node = S(() => {
                    counter++;
                    return head() + i;
                });
                S(() => {
                    counter++;
                    sink += node();
                });
            }
            return dispose;
        });
        head(++cycle);
        dispose();
        head(++cycle);
    };
}

/* === Object Publication Benchmarks === */

/** Write a new object to a signal every iteration. */
function setupObjectReplace() {
    return S.root(() => {
        const payload = S.data({ count: 0 });
        const derived = S(() => {
            counter++;
            return payload().count * 2;
        });
        S(() => {
            counter++;
            sink += derived();
        });
        let i = 0;
        return () => {
            payload({ count: ++i });
        };
    });
}

/** Mutate one object in place and publish it through a version signal. */
function setupObjectVersioned() {
    return S.root(() => {
        const shared = { count: 0 };
        const payload = S.data(shared);
        const version = S.data(0);
        const derived = S(() => {
            counter++;
            version();
            return payload().count * 2;
        });
        S(() => {
            counter++;
            sink += derived();
        });
        let i = 0;
        return () => {
            shared.count = ++i;
            version(i);
        };
    });
}

/* === Large Graph Benchmarks === */

/** A static 32x8 rectangular graph with an effect on every leaf. */
function setupPushRect() {
    return S.root(() => {
        const { sources, layers } = makeDynGraph(32, 8, 1, 4);
        const leaves = layers[layers.length - 1];
        for (let r = 0; r < leaves.length; r++) {
            const leaf = leaves[r];
            S(() => {
                counter++;
                sink += leaf();
            });
        }
        let iter = 0;
        return () => {
            iter++;
            const sourceDex = iter % 32;
            sources[sourceDex](iter + sourceDex);
        };
    });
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
        sources[i] = S.data(i);
    }
    let prevRow = sources;
    for (let layer = 0; layer < 32; layer++) {
        const row = new Array(512);
        for (let nodeDex = 0; nodeDex < 512; nodeDex++) {
            const mySources = mesh
                ? meshSources(prevRow, nodeDex, fanIn, layer)
                : layeredSources(prevRow, nodeDex, fanIn, layer);
            row[nodeDex] = S(() => {
                counter++;
                let sum = 0;
                for (let s = 0; s < mySources.length; s++) {
                    sum += mySources[s]();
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
    return S.root(() => {
        const { sources, leaves } = makeLayeredGraph(fanIn, mesh);
        for (let r = 0; r < 512; r++) {
            sink += leaves[r]();
        }
        let tick = 256;
        const write = () => {
            for (let k = 0; k < burst; k++) {
                const sourceDex = tick % 256;
                sources[sourceDex](tick + sourceDex);
                tick++;
            }
        };
        return () => {
            if (burst === 1) {
                write();
            } else {
                S.freeze(write);
            }
            for (let r = 0; r < 512; r++) {
                sink += leaves[r]();
            }
        };
    });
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
 * Build a rectangular reactive dependency graph using native S.js API.
 * Must be called under an S.root.
 * @param {number} width
 * @param {number} totalLayers
 * @param {number} staticFraction
 * @param {number} nSources
 */
function makeDynGraph(width, totalLayers, staticFraction, nSources) {
    const sources = new Array(width);
    for (let i = 0; i < width; i++) {
        sources[i] = S.data(i);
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
                row[myDex] = S(() => {
                    counter++;
                    let sum = 0;
                    for (let s = 0; s < mySources.length; s++) {
                        sum += mySources[s]();
                    }
                    return sum;
                });
            } else {
                const first = mySources[0];
                const tail = mySources.slice(1);
                row[myDex] = S(() => {
                    counter++;
                    let sum = first();
                    const shouldDrop = sum & 0x1;
                    const dropDex = sum % tail.length;
                    for (let i = 0; i < tail.length; i++) {
                        if (shouldDrop && i === dropDex) {
                            continue;
                        }
                        sum += tail[i]();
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
        return S.root(() => {
            const { layers } = makeDynGraph(width, totalLayers, staticFraction, nSources);
            const leaves = layers[layers.length - 1];
            const len = leaves.length;
            for (let r = 0; r < len; r++) {
                sink += leaves[r]();
            }
            return layers;
        });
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
    return S.root(() => {
        const { sources, layers } = makeDynGraph(width, totalLayers, staticFraction, nSources);
        const leaves = layers[layers.length - 1];
        /** Force-read all leaves so lazy frameworks fully materialize the graph. */
        for (let r = 0; r < leaves.length; r++) {
            sink += leaves[r]();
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
            sources[sourceDex](iter + sourceDex);
            for (let r = 0; r < readLen; r++) {
                sink += readLeaves[r]();
            }
        };
    });
}

/* === Validation === */

/**
 * Counts for the newer benchmarks that EXPECTED_EAGER does not list, where
 * S's eager push differs from the shared EXPECTED value. Every other new
 * benchmark matches EXPECTED, with the same leaf values as alien-signals.
 */
const OVERRIDES = {
    // A write runs every computation downstream of it (the whole dirty cone:
    // 4 + 7 + 10 + 13 + 16 = 50 nodes over five rows), not only the cones of
    // the 12% of leaves that are read. The leaf values read are the same.
    dynUpdateDashboard: 50,
};

function validate(name, setupFn) {
    const expected = OVERRIDES[name] ?? EXPECTED_EAGER[name] ?? EXPECTED[name];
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

await finish('s-js');
