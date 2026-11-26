/**
 * Anod eager-compute benchmark. Same as anod-post but all compute
 * nodes are created with EAGER — push-based like Solid 2.0's memos.
 * This measures the cost of anod when every memo re-evaluates
 * immediately on notification instead of waiting to be pulled.
 */
import { bench, run } from 'mitata';
import { EXPECTED_EAGER } from './expected.js';
import { signal, root, batch, c, EAGER } from '../../dist/index.js';
import { flush } from '../../dist/internal.js';
import { saveRun } from './save-run.js';

let sink = 0;
let counter = 0;

/** Every compute in this file is eager. */
const eager = (r, fn, seed) => r.compute(fn, seed, EAGER);


const fib = (n) => {
    if (n < 2) return 1;
    return fib(n - 1) + fib(n - 2);
};
const hard = (n, _log) => n + fib(16);

/* === Kairo Benchmarks === */

function setupDeep() {
    let run;
    root((r) => {
        const len = 50;
        const head = signal(0);
        let current = head;
        for (let i = 0; i < len; i++) {
            const prev = current;
            current = eager(r, cx => { counter++; return cx.get(prev) + 1; });
        }
        const tail = current;
        r.effect(cx => { counter++; sink += cx.get(tail); });
        let i = 0;
        run = () => { head.post(++i); flush(); };
    });
    return run;
}

function setupBroad() {
    let run;
    root((r) => {
        const head = signal(0);
        for (let i = 0; i < 50; i++) {
            const current = eager(r, cx => { counter++; return cx.get(head) + i; });
            const current2 = eager(r, cx => { counter++; return cx.get(current) + 1; });
            r.effect(cx => { counter++; sink += cx.get(current2); });
        }
        let i = 0;
        run = () => { head.post(++i); flush(); };
    });
    return run;
}

function setupDiamond() {
    let run;
    root((r) => {
        const width = 5;
        const head = signal(0);
        const branches = [];
        for (let i = 0; i < width; i++) {
            const b = eager(r, cx => { counter++; return cx.get(head) + 1; });
            branches.push(b);
        }
        const sum = eager(r, cx => { counter++; return branches.reduce((a, b) => a + cx.get(b), 0); });
        r.effect(cx => { counter++; sink += cx.get(sum); });
        let i = 0;
        run = () => { head.post(++i); flush(); };
    });
    return run;
}

function setupTriangle() {
    let run;
    root((r) => {
        const width = 10;
        const head = signal(0);
        let current = head;
        const list = [];
        for (let i = 0; i < width - 1; i++) {
            const prev = current;
            list.push(current);
            current = eager(r, cx => { counter++; return cx.get(prev) + 1; });
        }
        list.push(current);
        const sum = eager(r, cx => { counter++; return list.reduce((a, b) => a + cx.get(b), 0); });
        r.effect(cx => { counter++; sink += cx.get(sum); });
        let i = 0;
        run = () => { head.post(++i); flush(); };
    });
    return run;
}

function setupMux() {
    let run;
    root((r) => {
        const heads = new Array(100).fill(null).map(() => signal(0));
        const mux = eager(r, cx => { counter++; return heads.map(h => cx.get(h)); });
        const split = heads
            .map((_, index) => { const n = eager(r, cx => { counter++; return cx.get(mux)[index]; }); return n; })
            .map(x => { const n = eager(r, cx => { counter++; return cx.get(x) + 1; }); return n; });
        for (const x of split) {
            r.effect(cx => { counter++; sink += cx.get(x); });
        }
        let i = 0;
        run = () => { const idx = i % heads.length; heads[idx].post(++i); flush(); };
    });
    return run;
}

function setupUnstable() {
    let run;
    root((r) => {
        const head = signal(0);
        const double = eager(r, cx => { counter++; return cx.get(head) * 2; });
        const inverse = eager(r, cx => { counter++; return -cx.get(head); });
        const current = eager(r, cx => {
            counter++;
            let result = 0;
            for (let i = 0; i < 20; i++) {
                result += cx.get(head) % 2 ? cx.get(double) : cx.get(inverse);
            }
            return result;
        });
        r.effect(cx => { counter++; sink += cx.get(current); });
        let i = 0;
        run = () => { head.post(++i); flush(); };
    });
    return run;
}

function setupAvoidable() {
    let run;
    root((r) => {
        const head = signal(0);
        const computed1 = eager(r, cx => { counter++; return cx.get(head); });
        const computed2 = eager(r, cx => { counter++; cx.get(computed1); return 0; });
        const computed3 = eager(r, cx => { counter++; return cx.get(computed2) + 1; });
        const computed4 = eager(r, cx => { counter++; return cx.get(computed3) + 2; });
        const computed5 = eager(r, cx => { counter++; return cx.get(computed4) + 3; });
        r.effect(cx => { counter++; sink += cx.get(computed5); });
        let i = 0;
        run = () => { head.post(++i); flush(); };
    });
    return run;
}

function setupRepeatedObservers() {
    let run;
    root((r) => {
        const size = 30;
        const head = signal(0);
        const current = eager(r, cx => {
            counter++;
            let result = 0;
            for (let i = 0; i < size; i++) result += cx.get(head);
            return result;
        });
        r.effect(cx => { counter++; sink += cx.get(current); });
        let i = 0;
        run = () => { head.post(++i); flush(); };
    });
    return run;
}

/* === CellX Benchmark === */

function setupCellx(layers) {
    let run;
    root((r) => {
        const start = {
            prop1: signal(1),
            prop2: signal(2),
            prop3: signal(3),
            prop4: signal(4),
        };
        let layer = start;
        for (let i = layers; i > 0; i--) {
            const m = layer;
            const p1 = eager(r, cx => { counter++; return cx.get(m.prop2); });
            const p2 = eager(r, cx => { counter++; return cx.get(m.prop1) - cx.get(m.prop3); });
            const p3 = eager(r, cx => { counter++; return cx.get(m.prop2) + cx.get(m.prop4); });
            const p4 = eager(r, cx => { counter++; return cx.get(m.prop3); });
            const s = { prop1: p1, prop2: p2, prop3: p3, prop4: p4 };
            r.effect(cx => { counter++; sink += cx.get(s.prop1); });
            r.effect(cx => { counter++; sink += cx.get(s.prop2); });
            r.effect(cx => { counter++; sink += cx.get(s.prop3); });
            r.effect(cx => { counter++; sink += cx.get(s.prop4); });
            r.effect(cx => { counter++; sink += cx.get(s.prop1); });
            r.effect(cx => { counter++; sink += cx.get(s.prop2); });
            r.effect(cx => { counter++; sink += cx.get(s.prop3); });
            r.effect(cx => { counter++; sink += cx.get(s.prop4); });
            layer = s;
        }
        const end = layer;
        let toggle = false;
        run = () => {
            toggle = !toggle;
            start.prop1.post(toggle ? 4 : 1);
            start.prop2.post(toggle ? 3 : 2);
            start.prop3.post(toggle ? 2 : 3);
            start.prop4.post(toggle ? 1 : 4);
            flush();
            c.peek(end.prop1);
            c.peek(end.prop2);
            c.peek(end.prop3);
            c.peek(end.prop4);
        };
    });
    return run;
}

/* === $mol_wire Benchmark === */

function setupMolWire() {
    let run;
    root((r) => {
        const numbers = Array.from({ length: 5 }, (_, i) => i);
        const A = signal(0);
        const B = signal(0);
        const C = eager(r, cx => { counter++; return (cx.get(A) % 2) + (cx.get(B) % 2); });
        const D = eager(r, cx => { counter++; return numbers.map(i => ({ x: i + (cx.get(A) % 2) - (cx.get(B) % 2) })); });
        const E = eager(r, cx => { counter++; return hard(cx.get(C) + cx.get(A) + cx.get(D)[0].x, 'E'); });
        const F = eager(r, cx => { counter++; return hard(cx.get(D)[2].x || cx.get(B), 'F'); });
        const G = eager(r, cx => { counter++; return cx.get(C) + (cx.get(C) || cx.get(E) % 2) + cx.get(D)[4].x + cx.get(F); });
        r.effect(cx => { counter++; sink += hard(cx.get(G), 'H'); });
        r.effect(cx => { counter++; sink += cx.get(G); });
        r.effect(cx => { counter++; sink += hard(cx.get(F), 'J'); });
        let i = 0;
        run = () => {
            i++;
            B.post(1); A.post(1 + i * 2); flush();
            A.post(2 + i * 2); B.post(2); flush();
        };
    });
    return run;
}

/* === Creation Benchmarks === */

function benchCreateSignals(count) {
    return () => {
        let signals = [];
        for (let i = 0; i < count; i++) {
            signals[i] = signal(i);
        }
        return signals;
    };
}

function benchCreateComputations(count) {
    let run;
    root((r) => {
        run = () => {
            const src = signal(0);
            for (let i = 0; i < count; i++) {
                const comp = eager(r, cx => { counter++; return cx.get(src); });
                r.effect(cx => { counter++; sink += cx.get(comp); });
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
    let a = nextHash(), b = nextHash(), cc = nextHash(), d = nextHash();
    return function () {
        a >>>= 0; b >>>= 0; cc >>>= 0; d >>>= 0;
        let t = (a + b) | 0;
        a = b ^ (b >>> 9);
        b = (cc + (cc << 3)) | 0;
        cc = (cc << 21) | (cc >>> 11);
        d = (d + 1) | 0;
        t = (t + d) | 0;
        cc = (cc + t) | 0;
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

function makeDynGraph(r, width, totalLayers, staticFraction, nSources) {
    const sources = new Array(width);
    for (let i = 0; i < width; i++) {
        sources[i] = signal(i);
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
                const node = eager(r, cx => {
                    counter++;
                    let sum = 0;
                    for (let s = 0; s < mySources.length; s++) {
                        sum += cx.get(mySources[s]);
                    }
                    return sum;
                });
                row[myDex] = node;
            } else {
                const first = mySources[0];
                const tail = mySources.slice(1);
                const node = eager(r, cx => {
                    counter++;
                    let sum = cx.get(first);
                    const shouldDrop = sum & 0x1;
                    const dropDex = sum % tail.length;
                    for (let i = 0; i < tail.length; i++) {
                        if (shouldDrop && i === dropDex) continue;
                        sum += cx.get(tail[i]);
                    }
                    return sum;
                });
                row[myDex] = node;
            }
        }
        layers.push(row);
        prevRow = row;
    }
    return { sources, layers };
}

function setupDynBuild(width, totalLayers, staticFraction, nSources) {
    let run;
    root((r) => {
        run = () => {
            const { layers } = makeDynGraph(r, width, totalLayers, staticFraction, nSources);
            const leaves = layers[layers.length - 1];
            for (let i = 0; i < leaves.length; i++) {
                sink += c.peek(leaves[i]);
            }
            return layers;
        };
    });
    return run;
}

function setupDynUpdate(width, totalLayers, staticFraction, nSources, readFraction) {
    let run;
    root((r) => {
        const { sources, layers } = makeDynGraph(r, width, totalLayers, staticFraction, nSources);
        const leaves = layers[layers.length - 1];
        for (let i = 0; i < leaves.length; i++) {
            sink += c.peek(leaves[i]);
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
            sources[sourceDex].post(iter + sourceDex);
            flush();
            for (let i = 0; i < readLen; i++) {
                sink += c.peek(readLeaves[i]);
            }
        };
    });
    return run;
}

/* === Validation === */

function validate(name, setupFn) {
    const expected = EXPECTED_EAGER[name];
    const run = setupFn();
    counter = 0;
    run();
    if (counter !== expected) {
        throw new Error(`"${name}": expected counter=${expected}, got ${counter}`);
    }
    counter = 0;
}

validate('deep', setupDeep);
validate('broad', setupBroad);
validate('diamond', setupDiamond);
validate('triangle', setupTriangle);
validate('mux', setupMux);
validate('unstable', setupUnstable);
validate('avoidable', setupAvoidable);
validate('repeatedObservers', setupRepeatedObservers);
validate('cellx10', () => setupCellx(10));
validate('molWire', setupMolWire);
validate('createComputations1k', () => benchCreateComputations(1000));
validate('dynBuildSimple', () => setupDynBuild(10, 5, 1, 2));
validate('dynBuildLargeWebApp', () => setupDynBuild(1000, 12, 0.95, 4));
validate('dynUpdateSimple', () => setupDynUpdate(10, 5, 1, 2, 0.2));
validate('dynUpdateDynamic', () => setupDynUpdate(10, 10, 0.75, 6, 0.2));
validate('dynUpdateLargeWebApp', () => setupDynUpdate(1000, 12, 0.95, 4, 1));
validate('dynUpdateWideDense', () => setupDynUpdate(1000, 5, 1, 25, 1));
validate('dynUpdateDeep', () => setupDynUpdate(5, 500, 1, 3, 1));
validate('dynUpdateVeryDynamic', () => setupDynUpdate(100, 15, 0.5, 6, 1));

/* === Run === */

bench('Kairo: deep propagation', setupDeep());
bench('Kairo: broad propagation', setupBroad());
bench('Kairo: diamond', setupDiamond());
bench('Kairo: triangle', setupTriangle());
bench('Kairo: mux', setupMux());
bench('Kairo: unstable', setupUnstable());
bench('Kairo: avoidable propagation', setupAvoidable());
bench('Kairo: repeated observers', setupRepeatedObservers());
bench('CellX 10 layers', setupCellx(10));
bench('$mol_wire', setupMolWire());
bench('Create 1k signals', benchCreateSignals(1_000));
bench('Create 1k computations', benchCreateComputations(1_000));

bench('Dynamic build: simple component', setupDynBuild(10, 5, 1, 2));
bench('Dynamic build: large web app', setupDynBuild(1000, 12, 0.95, 4));
bench('Dynamic build: wide dense', setupDynBuild(1000, 5, 1, 25));
bench('Dynamic update: simple component', setupDynUpdate(10, 5, 1, 2, 0.2));
bench('Dynamic update: dynamic component', setupDynUpdate(10, 10, 0.75, 6, 0.2));
bench('Dynamic update: large web app', setupDynUpdate(1000, 12, 0.95, 4, 1));
bench('Dynamic update: wide dense', setupDynUpdate(1000, 5, 1, 25, 1));
bench('Dynamic update: deep', setupDynUpdate(5, 500, 1, 3, 1));
bench('Dynamic update: very dynamic', setupDynUpdate(100, 15, 0.5, 6, 1));

const results = await run();

saveRun('anod-eager', results);
