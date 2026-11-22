/**
 * Solid 2.0 (@solidjs/signals) benchmark. Uses deferred writes via
 * setSignal() + flush(), matching Solid's native scheduling model: a write
 * becomes visible, and effects run, at the flush() that follows it, so each
 * benchmark flushes where the other suites make a write (or a batch) visible.
 * Memos are eager, and an effect is split into a tracked compute and a side
 * effect, which is where the counter is bumped.
 */
import { EXPECTED, EXPECTED_SOLID } from './expected.js';
import { createSignal, createMemo, createRoot, createEffect, flush } from '@solidjs/signals';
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
    let run;
    createRoot(() => {
        const len = 50;
        const [head, setHead] = createSignal(0);
        let current = head;
        for (let i = 0; i < len; i++) {
            const prev = current;
            current = createMemo(() => { counter++; return prev() + 1; });
        }
        const tail = current;
        createEffect(() => tail(), (val) => { counter++; sink += val; });
        flush();
        let i = 0;
        run = () => { setHead(++i); flush(); };
    });
    return run;
}

function setupBroad() {
    let run;
    createRoot(() => {
        const [head, setHead] = createSignal(0);
        for (let i = 0; i < 50; i++) {
            const current = createMemo(() => { counter++; return head() + i; });
            const current2 = createMemo(() => { counter++; return current() + 1; });
            createEffect(() => current2(), (val) => { counter++; sink += val; });
        }
        flush();
        let i = 0;
        run = () => { setHead(++i); flush(); };
    });
    return run;
}

function setupDiamond() {
    let run;
    createRoot(() => {
        const width = 5;
        const [head, setHead] = createSignal(0);
        const branches = [];
        for (let i = 0; i < width; i++) {
            branches.push(createMemo(() => { counter++; return head() + 1; }));
        }
        const sum = createMemo(() => { counter++; return branches.reduce((a, b) => a + b(), 0); });
        createEffect(() => sum(), (val) => { counter++; sink += val; });
        flush();
        let i = 0;
        run = () => { setHead(++i); flush(); };
    });
    return run;
}

function setupTriangle() {
    let run;
    createRoot(() => {
        const width = 10;
        const [head, setHead] = createSignal(0);
        let current = head;
        const list = [];
        for (let i = 0; i < width - 1; i++) {
            const prev = current;
            list.push(current);
            current = createMemo(() => { counter++; return prev() + 1; });
        }
        list.push(current);
        const sum = createMemo(() => { counter++; return list.reduce((a, b) => a + b(), 0); });
        createEffect(() => sum(), (val) => { counter++; sink += val; });
        flush();
        let i = 0;
        run = () => { setHead(++i); flush(); };
    });
    return run;
}

function setupMux() {
    let run;
    createRoot(() => {
        const heads = new Array(100).fill(null).map(() => createSignal(0));
        const mux = createMemo(() => { counter++; return heads.map(([h]) => h()); });
        const split = heads
            .map((_, index) => createMemo(() => { counter++; return mux()[index]; }))
            .map(x => createMemo(() => { counter++; return x() + 1; }));
        for (const x of split) {
            createEffect(() => x(), (val) => { counter++; sink += val; });
        }
        flush();
        let i = 0;
        run = () => { const idx = i % heads.length; heads[idx][1](++i); flush(); };
    });
    return run;
}

function setupUnstable() {
    let run;
    createRoot(() => {
        const [head, setHead] = createSignal(0);
        const double = createMemo(() => { counter++; return head() * 2; });
        const inverse = createMemo(() => { counter++; return -head(); });
        const current = createMemo(() => {
            counter++;
            let result = 0;
            for (let i = 0; i < 20; i++) {
                result += head() % 2 ? double() : inverse();
            }
            return result;
        });
        createEffect(() => current(), (val) => { counter++; sink += val; });
        flush();
        let i = 0;
        run = () => { setHead(++i); flush(); };
    });
    return run;
}

function setupAvoidable() {
    let run;
    createRoot(() => {
        const [head, setHead] = createSignal(0);
        const computed1 = createMemo(() => { counter++; return head(); });
        const computed2 = createMemo(() => { counter++; computed1(); return 0; });
        const computed3 = createMemo(() => { counter++; return computed2() + 1; });
        const computed4 = createMemo(() => { counter++; return computed3() + 2; });
        const computed5 = createMemo(() => { counter++; return computed4() + 3; });
        createEffect(() => computed5(), (val) => { counter++; sink += val; });
        flush();
        let i = 0;
        run = () => { setHead(++i); flush(); };
    });
    return run;
}

function setupRepeatedObservers() {
    let run;
    createRoot(() => {
        const size = 30;
        const [head, setHead] = createSignal(0);
        const current = createMemo(() => {
            counter++;
            let result = 0;
            for (let i = 0; i < size; i++) result += head();
            return result;
        });
        createEffect(() => current(), (val) => { counter++; sink += val; });
        flush();
        let i = 0;
        run = () => { setHead(++i); flush(); };
    });
    return run;
}

/* === CellX Benchmark === */

function setupCellx(layers) {
    let run;
    createRoot(() => {
        const start = {
            prop1: createSignal(1),
            prop2: createSignal(2),
            prop3: createSignal(3),
            prop4: createSignal(4),
        };
        let layer = start;
        for (let i = layers; i > 0; i--) {
            const m = layer;
            const r = (x) => typeof x === 'function' ? x() : x[0]();
            const s = {
                prop1: createMemo(() => { counter++; return r(m.prop2); }),
                prop2: createMemo(() => { counter++; return r(m.prop1) - r(m.prop3); }),
                prop3: createMemo(() => { counter++; return r(m.prop2) + r(m.prop4); }),
                prop4: createMemo(() => { counter++; return r(m.prop3); }),
            };
            createEffect(() => s.prop1(), (val) => { counter++; sink += val; });
            createEffect(() => s.prop2(), (val) => { counter++; sink += val; });
            createEffect(() => s.prop3(), (val) => { counter++; sink += val; });
            createEffect(() => s.prop4(), (val) => { counter++; sink += val; });
            createEffect(() => s.prop1(), (val) => { counter++; sink += val; });
            createEffect(() => s.prop2(), (val) => { counter++; sink += val; });
            createEffect(() => s.prop3(), (val) => { counter++; sink += val; });
            createEffect(() => s.prop4(), (val) => { counter++; sink += val; });
            layer = s;
        }
        const end = layer;
        flush();
        let toggle = false;
        run = () => {
            toggle = !toggle;
            start.prop1[1](toggle ? 4 : 1);
            start.prop2[1](toggle ? 3 : 2);
            start.prop3[1](toggle ? 2 : 3);
            start.prop4[1](toggle ? 1 : 4);
            flush();
            end.prop1();
            end.prop2();
            end.prop3();
            end.prop4();
        };
    });
    return run;
}

/* === $mol_wire Benchmark === */

function setupMolWire() {
    let run;
    createRoot(() => {
        const numbers = Array.from({ length: 5 }, (_, i) => i);
        const [A, setA] = createSignal(0);
        const [B, setB] = createSignal(0);
        const C = createMemo(() => { counter++; return (A() % 2) + (B() % 2); });
        const D = createMemo(() => { counter++; return numbers.map(i => ({ x: i + (A() % 2) - (B() % 2) })); });
        const E = createMemo(() => { counter++; return hard(C() + A() + D()[0].x, 'E'); });
        const F = createMemo(() => { counter++; return hard(D()[2].x || B(), 'F'); });
        const G = createMemo(() => { counter++; return C() + (C() || E() % 2) + D()[4].x + F(); });
        createEffect(() => G(), (val) => { counter++; sink += hard(val, 'H'); });
        createEffect(() => G(), (val) => { counter++; sink += val; });
        createEffect(() => F(), (val) => { counter++; sink += hard(val, 'J'); });
        flush();
        let i = 0;
        run = () => {
            i++;
            setB(1); setA(1 + i * 2); flush();
            setA(2 + i * 2); setB(2); flush();
        };
    });
    return run;
}

/* === Creation Benchmarks === */

function benchCreateSignals(count) {
    return () => {
        let signals = [];
        for (let i = 0; i < count; i++) {
            signals[i] = createSignal(i);
        }
        return signals;
    };
}

function benchCreateComputations(count) {
    let run;
    createRoot(() => {
        run = () => {
            const [src, setSrc] = createSignal(0);
            for (let i = 0; i < count; i++) {
                const comp = createMemo(() => { counter++; return src(); });
                createEffect(() => comp(), (val) => { counter++; sink += val; });
            }
            flush();
        };
    });
    return run;
}

/* === S.js Creation Benchmarks === */

/**
 * Create memos over sources made fresh for each iteration (outside the
 * timing), and read each one once. The memos are owned by a root, as Solid
 * expects: an unowned memo read from outside is detached from its sources.
 * @param {number} nodes
 * @param {number} fanIn - sources each memo reads
 * @param {number} fanOut - memos that share one source group
 */
function setupCreateFan(nodes, fanIn, fanOut) {
    const count = (nodes / fanOut) * fanIn;
    return {
        prepare() {
            const sources = new Array(count);
            for (let i = 0; i < count; i++) {
                sources[i] = createSignal(i)[0];
            }
            return sources;
        },
        run(sources) {
            return createRoot(() => {
                const list = new Array(nodes);
                for (let i = 0; i < nodes; i++) {
                    const offset = Math.floor(i / fanOut) * fanIn;
                    let node;
                    if (fanIn === 1) {
                        const source = sources[offset];
                        node = createMemo(() => {
                            counter++;
                            return source();
                        });
                    } else {
                        node = createMemo(() => {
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

/** One source, a memo over it, and 96 effects split between the two. */
function setupFanEffects() {
    let run;
    createRoot(() => {
        const [head, setHead] = createSignal(0);
        const doubled = createMemo(() => {
            counter++;
            return head() * 2;
        });
        for (let i = 0; i < 48; i++) {
            createEffect(() => head(), (val) => {
                counter++;
                sink += val;
            });
        }
        for (let i = 0; i < 48; i++) {
            createEffect(() => doubled(), (val) => {
                counter++;
                sink += val;
            });
        }
        flush();
        let i = 0;
        run = () => {
            setHead(++i);
            flush();
        };
    });
    return run;
}

/**
 * 128 sources summed by one memo with an effect, plus an effect that reads
 * every 16th source directly. Each iteration writes 8 distinct sources and
 * flushes once.
 */
function setupFanSources() {
    let run;
    createRoot(() => {
        const sources = new Array(128);
        for (let i = 0; i < 128; i++) {
            sources[i] = createSignal(i);
        }
        const total = createMemo(() => {
            counter++;
            let sum = 0;
            for (let i = 0; i < 128; i++) {
                sum += sources[i][0]();
            }
            return sum;
        });
        createEffect(() => total(), (val) => {
            counter++;
            sink += val;
        });
        createEffect(() => {
            let sum = 0;
            for (let i = 0; i < 128; i += 16) {
                sum += sources[i][0]();
            }
            return sum;
        }, (sum) => {
            counter++;
            sink += sum;
        });
        flush();
        const writes = fanSchedule();
        const len = writes.length;
        let step = 0;
        let value = 128;
        run = () => {
            for (let i = 0; i < 8; i++) {
                sources[writes[step++]][1](++value);
            }
            flush();
            if (step === len) {
                step = 0;
            }
        };
    });
    return run;
}

/* === Lifecycle Benchmark === */

/**
 * Create a root of 32 memos with an effect each, propagate one write,
 * dispose the root, and write again: nothing may run after disposal. The
 * first flush runs the new effects, as creating them does elsewhere.
 */
function setupLifecycle() {
    const width = 32;
    const [head, setHead] = createSignal(0);
    let cycle = 0;
    return () => {
        const dispose = createRoot((dispose) => {
            for (let i = 0; i < width; i++) {
                const node = createMemo(() => {
                    counter++;
                    return head() + i;
                });
                createEffect(() => node(), (val) => {
                    counter++;
                    sink += val;
                });
            }
            return dispose;
        });
        flush();
        setHead(++cycle);
        flush();
        dispose();
        setHead(++cycle);
        flush();
    };
}

/* === Object Publication Benchmarks === */

/** Write a new object to a signal every iteration. */
function setupObjectReplace() {
    let run;
    createRoot(() => {
        const [payload, setPayload] = createSignal({ count: 0 });
        const derived = createMemo(() => {
            counter++;
            return payload().count * 2;
        });
        createEffect(() => derived(), (val) => {
            counter++;
            sink += val;
        });
        flush();
        let i = 0;
        run = () => {
            setPayload({ count: ++i });
            flush();
        };
    });
    return run;
}

/** Mutate one object in place and publish it through a version signal. */
function setupObjectVersioned() {
    let run;
    createRoot(() => {
        const shared = { count: 0 };
        const [payload] = createSignal(shared);
        const [version, setVersion] = createSignal(0);
        const derived = createMemo(() => {
            counter++;
            version();
            return payload().count * 2;
        });
        createEffect(() => derived(), (val) => {
            counter++;
            sink += val;
        });
        flush();
        let i = 0;
        run = () => {
            shared.count = ++i;
            setVersion(i);
            flush();
        };
    });
    return run;
}

/* === Large Graph Benchmarks === */

/** A static 32x8 rectangular graph with an effect on every leaf. */
function setupPushRect() {
    let run;
    createRoot(() => {
        const { sources, layers } = makeDynGraph(32, 8, 1, 4);
        const leaves = layers[layers.length - 1];
        for (let r = 0; r < leaves.length; r++) {
            const leaf = leaves[r];
            createEffect(() => leaf(), (val) => {
                counter++;
                sink += val;
            });
        }
        flush();
        let iter = 0;
        run = () => {
            iter++;
            const sourceDex = iter % 32;
            sources[sourceDex][1](iter + sourceDex);
            flush();
        };
    });
    return run;
}

/**
 * Build 32 layers of 512 static memos over 256 sources, each reading
 * `fanIn` nodes of the previous layer.
 * @param {number} fanIn
 * @param {boolean} mesh - overlapping clusters instead of strided sources
 */
function makeLayeredGraph(fanIn, mesh) {
    const sources = new Array(256);
    for (let i = 0; i < 256; i++) {
        sources[i] = createSignal(i);
    }
    let prevRow = sources.map(([get]) => get);
    for (let layer = 0; layer < 32; layer++) {
        const row = new Array(512);
        for (let nodeDex = 0; nodeDex < 512; nodeDex++) {
            const mySources = mesh
                ? meshSources(prevRow, nodeDex, fanIn, layer)
                : layeredSources(prevRow, nodeDex, fanIn, layer);
            row[nodeDex] = createMemo(() => {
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
 * Write `burst` distinct sources and flush once, then read all 512 leaves.
 * @param {number} fanIn
 * @param {boolean} mesh
 * @param {number} burst
 */
function setupLayered(fanIn, mesh, burst) {
    let run;
    createRoot(() => {
        const { sources, leaves } = makeLayeredGraph(fanIn, mesh);
        for (let r = 0; r < 512; r++) {
            sink += leaves[r]();
        }
        let tick = 256;
        run = () => {
            for (let k = 0; k < burst; k++) {
                const sourceDex = tick % 256;
                sources[sourceDex][1](tick + sourceDex);
                tick++;
            }
            flush();
            for (let r = 0; r < 512; r++) {
                sink += leaves[r]();
            }
        };
    });
    return run;
}

/* === Dynamic Graph Benchmarks === */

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

function removeElems(src, rmCount, rand) {
    const copy = src.slice();
    for (let i = 0; i < rmCount; i++) {
        const rmDex = Math.floor(rand() * copy.length);
        copy.splice(rmDex, 1);
    }
    return copy;
}

function makeDynGraph(width, totalLayers, staticFraction, nSources) {
    const sources = new Array(width);
    for (let i = 0; i < width; i++) {
        sources[i] = createSignal(i);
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
            const r = (x) => typeof x === 'function' ? x() : x[0]();
            if (random() < staticFraction) {
                row[myDex] = createMemo(() => {
                    counter++;
                    let sum = 0;
                    for (let s = 0; s < mySources.length; s++) {
                        sum += r(mySources[s]);
                    }
                    return sum;
                });
            } else {
                const first = mySources[0];
                const tail = mySources.slice(1);
                row[myDex] = createMemo(() => {
                    counter++;
                    let sum = r(first);
                    const shouldDrop = sum & 0x1;
                    const dropDex = sum % tail.length;
                    for (let i = 0; i < tail.length; i++) {
                        if (shouldDrop && i === dropDex) continue;
                        sum += r(tail[i]);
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

function setupDynBuild(width, totalLayers, staticFraction, nSources) {
    let run;
    createRoot(() => {
        run = () => {
            const { layers } = makeDynGraph(width, totalLayers, staticFraction, nSources);
            const leaves = layers[layers.length - 1];
            for (let r = 0; r < leaves.length; r++) {
                sink += leaves[r]();
            }
        };
    });
    return run;
}

function setupDynUpdate(width, totalLayers, staticFraction, nSources, readFraction) {
    let run;
    createRoot(() => {
        const { sources, layers } = makeDynGraph(width, totalLayers, staticFraction, nSources);
        const leaves = layers[layers.length - 1];
        for (let r = 0; r < leaves.length; r++) {
            sink += leaves[r]();
        }
        const rand = pseudoRandom('seed');
        const skipCount = Math.round(leaves.length * (1 - readFraction));
        const readLeaves = removeElems(leaves, skipCount, rand);
        const readLen = readLeaves.length;
        const srcLen = sources.length;
        let iter = 0;
        run = () => {
            iter++;
            const sourceDex = iter % srcLen;
            sources[sourceDex][1](iter + sourceDex);
            flush();
            for (let r = 0; r < readLen; r++) {
                sink += readLeaves[r]();
            }
        };
    });
    return run;
}

/* === Validation === */

function validate(name, setupFn) {
    const expected = name in EXPECTED_SOLID ? EXPECTED_SOLID[name] : EXPECTED[name];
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

await finish('solid');
