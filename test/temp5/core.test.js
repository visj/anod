import { describe, test, expect } from "#test-runner";
import {
  signal,
  root,
  batch,
  c,
  DEFER,
  STABLE,
  TRACKING,
  EAGER,
  DISPOSED,
  ERROR,
  PANIC,
} from "#anod";

/** Runs fn, and returns what it threw, or null. */
function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Seeded random graphs compared against an eager reference model.     */
/* ------------------------------------------------------------------ */

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Builds a random graph. Each node has a spec: (read) => value, where
 * read(index) reads node `index` (signals first, then computes). The
 * reference model evaluates every compute eagerly in topological order,
 * re-running a node only if a dep it tracks changed version.
 */
function buildGraph(seed, opts = {}) {
  const rnd = mulberry32(seed);
  const ri = (n) => Math.floor(rnd() * n);
  const NS = opts.signals ?? 4 + ri(4);
  const NC = opts.computes ?? 4 + ri(8);
  const NE = opts.effects ?? 2 + ri(4);
  const nodes = [];
  /** Outside state a node adds to its value: refresh() makes it re-read it. */
  const ext = new Array(NS + NC + NE).fill(0);
  const forced = new Set();
  const pending = new Set();
  for (let i = 0; i < NS; i++) {
    nodes.push({ kind: "signal", mutable: rnd() < 0.2, index: i });
  }
  for (let j = 0; j < NC; j++) {
    const index = NS + j;
    const r = rnd();
    let mode = "dynamic";
    if (r < 0.15) mode = "stable";
    else if (r < 0.3) mode = "bound";
    const eager = opts.eager !== false && rnd() < 0.15;
    const mod = 2 + ri(4);
    const cond = ri(index);
    const a = [];
    const b = [];
    const na = 1 + ri(3);
    const nb = ri(4);
    for (let k = 0; k < na; k++) a.push(ri(index));
    for (let k = 0; k < nb; k++) b.push(ri(index));
    const twice = rnd() < 0.3;
    let spec;
    if (mode === "bound") {
      spec = (read) => (read(cond) * 3 + 1) % mod;
    } else if (mode === "stable") {
      /** A stable node is meant for fixed reads: read all, every run. */
      spec = (read) => {
        let acc = read(cond);
        for (const d of a) acc += read(d);
        for (const d of b) acc += read(d);
        return acc % mod;
      };
    } else {
      spec = (read) => {
        const cv = read(cond);
        let acc = cv;
        const list = cv % 2 === 0 ? a : b;
        for (const d of list) {
          acc += read(d);
          if (twice) acc += read(d);
        }
        return acc % mod;
      };
    }
    const base = spec;
    spec = (read) => base(read) + ext[index];
    const defer = !eager && mode !== "bound" && index % 5 === 0;
    nodes.push({ kind: "compute", mode, eager, defer, spec, cond, index });
  }
  const effects = [];
  for (let k = 0; k < NE; k++) {
    const total = NS + NC;
    const r = rnd();
    const mode = r < 0.15 ? "stable" : r < 0.3 ? "bound" : "dynamic";
    const action = rnd() < 0.3;
    const cond = ri(total);
    const a = [];
    const b = [];
    for (let k2 = 0; k2 < 1 + ri(3); k2++) a.push(ri(total));
    for (let k2 = 0; k2 < ri(3); k2++) b.push(ri(total));
    let spec;
    if (mode === "bound") {
      spec = (read) => read(cond);
    } else if (mode === "stable") {
      spec = (read) => {
        let acc = read(cond);
        for (const d of a) acc += read(d);
        for (const d of b) acc += read(d);
        return acc;
      };
    } else {
      spec = (read) => {
        const cv = read(cond);
        let acc = cv;
        const list = cv % 2 === 0 ? a : b;
        for (const d of list) acc += read(d);
        return acc;
      };
    }
    const base = spec;
    const key = NS + NC + k;
    spec = (read) => base(read) + ext[key];
    effects.push({ mode, action, spec, cond, defer: mode === "bound" && k % 2 === 1 });
  }
  return { nodes, effects, NS, NC, rnd, ri, ext, forced, pending };
}

/** Eager reference model. */
function makeReference(graph, initial) {
  const { nodes, effects } = graph;
  const val = [];
  const ver = [];
  const tracked = []; // per compute / effect: [[index, version], ...]
  const runs = [];
  for (let i = 0; i < graph.NS; i++) {
    val[i] = initial[i];
    ver[i] = 0;
  }
  function run(spec, store) {
    const reads = [];
    const read = (i) => {
      if (store !== null && !store.some((r) => r[0] === i)) {
        // only first-run reads are tracked by a stable node; store is
        // its frozen dep list, reads are not recorded
      }
      reads.push([i, ver[i]]);
      return val[i];
    };
    const value = spec(read);
    return { value, reads };
  }
  function evalNode(n, k, first) {
    const res = run(n.spec, null);
    if (first || n.mode === "dynamic") {
      tracked[k] = dedupe(res.reads);
    } else {
      // stable or bound: keep frozen deps, update their versions
      tracked[k] = tracked[k].map(([i]) => [i, ver[i]]);
    }
    return res.value;
  }
  function dedupe(reads) {
    const seen = new Map();
    for (const [i, v] of reads) if (!seen.has(i)) seen.set(i, v);
    return [...seen];
  }
  function changed(k) {
    return graph.forced.has(k) || tracked[k].some(([i, v]) => ver[i] !== v);
  }
  for (let i = graph.NS; i < nodes.length; i++) {
    val[i] = evalNode(nodes[i], i, true);
    ver[i] = 0;
    runs[i] = 1;
  }
  const effSeen = [];
  for (let e = 0; e < effects.length; e++) {
    const k = nodes.length + e;
    if (effects[e].defer) {
      tracked[k] = [[effects[e].cond, ver[effects[e].cond]]];
      runs[k] = 0;
      continue;
    }
    const res = run(effects[e].spec, null);
    tracked[k] = dedupe(res.reads);
    effSeen[e] = res.value;
    runs[k] = 1;
  }
  function propagate() {
    for (let i = graph.NS; i < nodes.length; i++) {
      if (changed(i)) {
        const v = evalNode(nodes[i], i, false);
        runs[i]++;
        if (v !== val[i]) {
          val[i] = v;
          ver[i]++;
        }
      }
    }
    const ran = [];
    for (let e = 0; e < effects.length; e++) {
      const k = nodes.length + e;
      if (changed(k)) {
        const ef = effects[e];
        const res = run(ef.spec, null);
        if (ef.mode === "dynamic") tracked[k] = dedupe(res.reads);
        else tracked[k] = tracked[k].map(([i]) => [i, ver[i]]);
        effSeen[e] = res.value;
        runs[k]++;
        ran.push(e);
      }
    }
    return ran;
  }
  function write(i, v) {
    const n = nodes[i];
    if (n.mutable || val[i] !== v) {
      val[i] = v;
      ver[i]++;
    }
  }
  function poke(i) {
    ver[i]++;
  }
  return { val, ver, runs, effSeen, propagate, write, poke };
}

function buildAnod(graph, initial, owner, ref, fail) {
  const { nodes, effects } = graph;
  const anod = [];
  const runs = [];
  const errors = [];
  const effRuns = [];
  const effSeen = [];
  const snaps = [];
  const handles = [];
  /** Wraps a spec: checks every read against the reference (glitch-free),
   *  and that a re-run has a tracked dep that changed (no extra runs). */
  function wrap(k, mode, label, reader) {
    return () => {
      const prev = snaps[k];
      const wasForced = graph.pending.delete(k);
      if (prev !== void 0 && !wasForced && !prev.some(([i, v]) => ref.ver[i] !== v)) {
        fail(`${label} re-ran with no tracked dep changed (${JSON.stringify(prev)})`);
      }
      const reads = [];
      const read = (d) => {
        const v = reader(d);
        if (v !== ref.val[d]) fail(`${label} read node ${d} = ${v}, expected ${ref.val[d]} (glitch)`);
        if (!reads.some((r) => r[0] === d)) reads.push([d, ref.ver[d]]);
        return v;
      };
      return { read, done: () => {
        if (prev === void 0 || mode === "dynamic") snaps[k] = reads;
        else snaps[k] = prev.map(([i]) => [i, ref.ver[i]]);
      } };
    };
  }
  for (let i = 0; i < graph.NS; i++) {
    anod[i] = nodes[i].mutable ? signal(initial[i], false) : signal(initial[i]);
    runs[i] = 0;
  }
  for (let i = graph.NS; i < nodes.length; i++) {
    const n = nodes[i];
    runs[i] = 0;
    const opts = (n.mode === "stable" ? STABLE : 0) | (n.eager ? EAGER : 0) | (n.defer ? DEFER : 0);
    if (n.mode === "bound") {
      anod[i] = owner.compute(
        anod[n.cond],
        (v) => {
          runs[i]++;
          const w = wrap(i, n.mode, `compute ${i} (bound)`, () => v)();
          const out = n.spec(w.read);
          w.done();
          return out;
        },
        void 0,
        n.eager ? EAGER : 0
      );
    } else {
      anod[i] = owner.compute(
        (c) => {
          runs[i]++;
          const w = wrap(i, n.mode, `compute ${i} (${n.mode})`, (d) => c.val(anod[d]))();
          const out = n.spec(w.read);
          w.done();
          return out;
        },
        void 0,
        opts
      );
    }
  }
  for (let e = 0; e < effects.length; e++) {
    const ef = effects[e];
    const k = nodes.length + e;
    effRuns[e] = 0;
    const factory = ef.action ? owner.action : owner.effect;
    let handle;
    const label = `effect ${e} (${ef.mode}${ef.action ? " action" : ""})`;
    if (ef.mode === "bound") {
      handle = factory.call(owner, anod[ef.cond], (v) => {
        effRuns[e]++;
        const w = wrap(k, ef.mode, label, () => v)();
        effSeen[e] = ef.spec(w.read);
        w.done();
      }, ef.defer ? DEFER : 0);
      if (ef.defer) snaps[k] = [[ef.cond, ref.ver[ef.cond]]];
    } else {
      handle = factory.call(
        owner,
        (c) => {
          effRuns[e]++;
          const w = wrap(k, ef.mode, label, (d) => c.val(anod[d]))();
          effSeen[e] = ef.spec(w.read);
          w.done();
        },
        ef.mode === "stable" ? STABLE : 0
      );
    }
    handles[e] = handle;
  }
  return { anod, runs, effRuns, effSeen, errors, handles };
}

function fuzz(seed, steps, opts = {}) {
  const graph = buildGraph(seed, opts);
  const { rnd, ri, NS, nodes, effects } = graph;
  const initial = [];
  for (let i = 0; i < NS; i++) initial[i] = ri(5);
  const ref = makeReference(graph, initial);
  let A;
  let failure = null;
  const fail = (msg) => {
    if (failure === null) failure = new Error(`seed ${seed}: ${msg}`);
    throw failure;
  };
  const r = root((c) => {
    A = buildAnod(graph, initial, c, ref, fail);
  });
  if (failure) throw failure;
  // initial
  for (let e = 0; e < effects.length; e++) {
    if (A.effSeen[e] !== ref.effSeen[e]) fail(`initial effect ${e} saw ${A.effSeen[e]} vs ${ref.effSeen[e]}`);
    if (A.effRuns[e] !== (effects[e].defer ? 0 : 1)) fail(`initial effect ${e} runs ${A.effRuns[e]}`);
  }
  for (let step = 0; step < steps; step++) {
    const before = A.effRuns.slice();
    const beforeC = A.runs.slice();
    const refBeforeC = ref.runs.slice();
    const doBatch = rnd() < 0.4;
    const writes = [];
    const nw = doBatch ? 1 + ri(3) : 1;
    const used = new Set();
    const total = nodes.length + effects.length;
    for (let w = 0; w < nw; w++) {
      const r = rnd();
      if (opts.ops !== false && r < 0.1) {
        // notify a signal or a compute
        const i = ri(nodes.length);
        if (used.has(i)) continue;
        used.add(i);
        writes.push(["notify", i]);
      } else if (opts.ops !== false && r < 0.2) {
        const k = NS + ri(total - NS);
        if (used.has(k)) continue;
        used.add(k);
        writes.push(["refresh", k, ri(3)]);
      } else {
        const i = ri(NS);
        if (used.has(i)) continue;
        used.add(i);
        writes.push(["set", i, ri(5), rnd() < 0.3]);
      }
    }
    const apply = () => {
      for (const [op, i, v, upd] of writes) {
        if (op === "set") {
          if (upd) A.anod[i].set(() => v);
          else A.anod[i].set(v);
        } else if (op === "notify") {
          A.anod[i].notify();
        } else {
          graph.ext[i] = v;
          (i < nodes.length ? A.anod[i] : A.handles[i - nodes.length]).refresh();
        }
      }
    };
    graph.forced.clear();
    const saveExt = graph.ext.slice();
    for (const [op, i, v] of writes) {
      if (op === "set") ref.write(i, v);
      else if (op === "notify") ref.poke(i);
      else {
        graph.ext[i] = v;
        graph.forced.add(i);
        graph.pending.add(i);
      }
    }
    const ran = ref.propagate();
    for (let i = 0; i < saveExt.length; i++) graph.ext[i] = saveExt[i];
    try {
      if (doBatch) batch(apply);
      else apply();
    } catch (err) {
      throw failure ?? err;
    }
    if (failure) throw failure;
    graph.forced.clear();
    const desc = () => `step ${step} writes ${JSON.stringify(writes)}`;
    for (let e = 0; e < effects.length; e++) {
      const expectRuns = ran.includes(e) ? 1 : 0;
      const got = A.effRuns[e] - before[e];
      if (got !== expectRuns) fail(`${desc()}: effect ${e} (${effects[e].mode}${effects[e].action ? " action" : ""}) ran ${got}, expected ${expectRuns}`);
      if (A.effSeen[e] !== ref.effSeen[e]) fail(`${desc()}: effect ${e} saw ${A.effSeen[e]}, expected ${ref.effSeen[e]}`);
    }
    for (let i = NS; i < nodes.length; i++) {
      const got = A.runs[i] - beforeC[i];
      const max = ref.runs[i] - refBeforeC[i];
      if (nodes[i].eager && got !== max) fail(`${desc()}: eager compute ${i} ran ${got}, ref ${max}`);
    }
    if (rnd() < 0.3) {
      for (let i = NS; i < nodes.length; i++) {
        let v;
        try { v = A.anod[i].get(); } catch (err) { throw failure ?? err; }
        if (failure) throw failure;
        if (v !== ref.val[i]) fail(`${desc()}: compute ${i} (${nodes[i].mode}) = ${v}, expected ${ref.val[i]}`);
        // after a get, the lazy compute is caught up: align counts
      }
    }
  }
  r.dispose();
}

describe("fuzz: random sync graphs vs reference", () => {
  test("300 random graphs, 60 steps each", () => {
    for (let seed = 1; seed <= 300; seed++) {
      fuzz(seed, 60);
    }
  });
  test("large graphs", () => {
    for (let seed = 1000; seed <= 1040; seed++) {
      fuzz(seed, 80, { signals: 8, computes: 30, effects: 10 });
    }
  });
});

/* ------------------------------------------------------------------ */
/* Targeted scenarios                                                   */
/* ------------------------------------------------------------------ */

describe("signals", () => {
  test("an updater sees the current value at idle and the queued value in a batch", () => {
    const s = signal(1);
    const seen = [];
    s.set((v) => { seen.push(v); return v + 1; });
    batch(() => {
      s.set(10);
      s.set((v) => { seen.push(v); return v + 1; });
      s.set((v) => { seen.push(v); return v * 2; });
    });
    expect(seen).toEqual([1, 10, 11]);
    expect(s.get()).toBe(22);
  });

  test("a mutable updater returning void keeps the object and still notifies", () => {
    const obj = { n: 1 };
    const s = signal(obj, false);
    let runs = 0;
    let seen;
    c.effect(s, (v) => { runs++; seen = v.n; });
    s.set((o) => { o.n = 2; });
    expect(s.get()).toBe(obj);
    expect(runs).toBe(2);
    expect(seen).toBe(2);
    batch(() => {
      s.set((o) => { o.n = 3; });
      s.set((o) => { o.n++; });
    });
    expect(s.get()).toBe(obj);
    expect(runs).toBe(3);
    expect(seen).toBe(4);
  });

  test("a mutable signal notifies on an equal write, an immutable one does not", () => {
    const m = signal(1, false);
    const i = signal(1);
    let mr = 0, ir = 0;
    c.effect(m, () => mr++);
    c.effect(i, () => ir++);
    expect(m.set(1)).toBe(true);
    expect(i.set(1)).toBe(false);
    expect(mr).toBe(2);
    expect(ir).toBe(1);
  });

  test("an immutable updater returning undefined writes undefined", () => {
    const s = signal(1);
    s.set(() => {});
    expect(s.get()).toBe(void 0);
  });

  test("a write to a signal nobody reads still stores the value", () => {
    const s = signal(1);
    expect(s.set(2)).toBe(true);
    expect(s.get()).toBe(2);
    const d = c.compute((c) => c.val(s) * 10);
    expect(d.get()).toBe(20);
    s.set(3);
    expect(d.get()).toBe(30);
  });

  test("a signal read with get() inside a node is not tracked", () => {
    const s = signal(1);
    let runs = 0;
    c.effect(() => { runs++; s.get(); });
    s.set(2);
    expect(runs).toBe(1);
  });

  test("notify() on a signal re-runs every reader, a compute's readers only if it changes", () => {
    const s = signal(1);
    let er = 0, cr = 0, dr = 0;
    const d = c.compute(s, (v) => { cr++; return v > 0; });
    c.effect(s, () => er++);
    c.effect(d, () => dr++);
    s.notify();
    expect(er).toBe(2);
    expect(cr).toBe(2);
    expect(dr).toBe(1);
  });
});

describe("computes", () => {
  test("a compute runs at creation, then only on read after a change", () => {
    const s = signal(1);
    let runs = 0;
    const d = c.compute((c) => { runs++; return c.val(s) * 2; });
    expect(runs).toBe(1);
    s.set(2);
    s.set(3);
    expect(runs).toBe(1);
    expect(d.get()).toBe(6);
    expect(runs).toBe(2);
    expect(d.get()).toBe(6);
    expect(runs).toBe(2);
  });

  test("a DEFER compute runs on its first read, with the seed as prev", () => {
    const s = signal(1);
    let prevs = [];
    const d = c.compute((c, prev) => { prevs.push(prev); return c.val(s) + prev; }, 100, DEFER);
    expect(prevs).toEqual([]);
    expect(d.is(DEFER)).toBe(true);
    expect(d.get()).toBe(101);
    s.set(2);
    expect(d.get()).toBe(103);
    expect(prevs).toEqual([100, 101]);
  });

  test("a DEFER compute read by an effect runs inside the effect's run", () => {
    const s = signal(1);
    const d = c.compute((c) => c.val(s) * 2, void 0, DEFER);
    const seen = [];
    c.effect((c) => seen.push(c.val(d)));
    s.set(5);
    expect(seen).toEqual([2, 10]);
  });

  test("diamond: an effect over two computes of one signal runs once per write, never mixed", () => {
    const s = signal(1);
    const a = c.compute((c) => c.val(s) + 1);
    const b = c.compute((c) => c.val(s) * 2);
    const seen = [];
    c.effect((c) => seen.push([c.val(a), c.val(b)]));
    s.set(2);
    s.set(3);
    expect(seen).toEqual([[2, 2], [3, 4], [4, 6]]);
  });

  test("deep diamond with a cut-off branch", () => {
    const s = signal(0);
    const parity = c.compute((c) => c.val(s) % 2);
    const p2 = c.compute((c) => c.val(parity) * 10);
    const direct = c.compute((c) => c.val(s));
    let runs = 0;
    const seen = [];
    c.effect((c) => { runs++; seen.push(c.val(p2) + c.val(direct)); });
    s.set(2);
    s.set(3);
    expect(seen).toEqual([0, 2, 13]);
    expect(runs).toBe(3);
  });

  test("a compute whose value does not change does not re-run its readers", () => {
    const s = signal(1);
    let mid = 0, end = 0;
    const pos = c.compute((c) => { mid++; return c.val(s) > 0; });
    const out = c.compute((c) => { end++; return c.val(pos) ? "yes" : "no"; });
    c.effect((c) => c.val(out));
    s.set(2);
    s.set(3);
    expect(mid).toBe(3);
    expect(end).toBe(1);
    s.set(-1);
    expect(end).toBe(2);
  });

  test("reading the same dep many times subscribes it once", () => {
    const s = signal(1);
    let runs = 0;
    const d = c.compute((c) => {
      runs++;
      let sum = 0;
      for (let i = 0; i < 50; i++) sum += c.val(s);
      return sum;
    });
    c.effect((c) => c.val(d));
    s.set(2);
    expect(d.get()).toBe(100);
    expect(runs).toBe(2);
    s.set(3);
    expect(d.get()).toBe(150);
    expect(runs).toBe(3);
  });

  test("reading many deps, then fewer, then many again", () => {
    const sigs = Array.from({ length: 40 }, (_, i) => signal(i));
    const n = signal(40);
    let runs = 0;
    const d = c.compute((c) => {
      runs++;
      let sum = 0;
      const k = c.val(n);
      for (let i = 0; i < k; i++) sum += c.val(sigs[i]);
      return sum;
    });
    const seen = [];
    c.effect((c) => seen.push(c.val(d)));
    n.set(3);
    expect(d.get()).toBe(0 + 1 + 2);
    const before = runs;
    sigs[10].set(1000); // no longer read
    expect(runs).toBe(before);
    sigs[1].set(100);
    expect(d.get()).toBe(0 + 100 + 2);
    n.set(40);
    sigs[39].set(0);
    let expected = 0;
    for (let i = 0; i < 40; i++) expected += sigs[i].get();
    expect(d.get()).toBe(expected);
    expect(seen[seen.length - 1]).toBe(expected);
  });

  test("conditional reads switch subscriptions", () => {
    const flag = signal(true);
    const a = signal("a");
    const b = signal("b");
    let runs = 0;
    const d = c.compute((c) => { runs++; return c.val(flag) ? c.val(a) : c.val(b); });
    const seen = [];
    c.effect((c) => seen.push(c.val(d)));
    b.set("b2");
    expect(runs).toBe(1);
    flag.set(false);
    expect(seen).toEqual(["a", "b2"]);
    a.set("a2");
    expect(runs).toBe(2);
    b.set("b3");
    expect(seen).toEqual(["a", "b2", "b3"]);
  });

  test("a compute that throws stores a Defect and recovers on the next change", () => {
    const s = signal(1);
    const d = c.compute((c) => {
      if (c.val(s) < 0) throw new Error("neg");
      return c.val(s);
    });
    s.set(-1);
    expect(d.is(ERROR)).toBe(false); // lazy: not run yet
    expect(() => d.get()).not.toThrow();
    expect(d.is(ERROR)).toBe(true);
    expect(d.get().error.message).toBe("neg");
    s.set(2);
    expect(d.get()).toBe(2);
    expect(d.is(ERROR)).toBe(false);
  });

  test("a compute that throws the same way twice keeps telling its readers", () => {
    const s = signal(1);
    const d = c.compute((c) => {
      if (c.val(s) < 0) throw "neg";
      return c.val(s);
    });
    const log = [];
    c.effect((c) => log.push(c.rejected(d) ? "err" : c.val(d)));
    s.set(-1);
    s.set(-2);
    s.set(3);
    expect(log[0]).toBe(1);
    expect(log[log.length - 1]).toBe(3);
    expect(log.includes("err")).toBe(true);
  });

  test("version() grows with each run", () => {
    const s = signal(0);
    const versions = [];
    const d = c.compute((c) => { c.val(s); versions.push(c.version()); return 0; });
    s.set(1); d.get();
    s.set(2); d.get();
    s.set(3); d.get();
    for (let i = 1; i < versions.length; i++) {
      expect(versions[i]).toBeGreaterThan(versions[i - 1]);
    }
  });

  test("version() of an effect grows with each run, also with several runs in one batch-free sequence", () => {
    const s = signal(0);
    const versions = [];
    c.effect((c) => { c.val(s); versions.push(c.version()); });
    s.set(1);
    s.set(2);
    expect(versions.length).toBe(3);
    expect(versions[1]).toBeGreaterThan(versions[0]);
    expect(versions[2]).toBeGreaterThan(versions[1]);
  });
});

/* ------------------------------------------------------------------ */
/* Property fuzz with nested effects: no reference model, only truth.   */
/* ------------------------------------------------------------------ */

/**
 * Truth is recomputed from the signals: every compute is a pure fn of
 * what it reads. Each run checks (a) every read equals the truth, (b)
 * a re-run has a dep whose value changed since its last run. After each
 * step, (c) every live node's last reads still equal the truth.
 */
function nestedFuzz(seed, steps) {
  const rnd = mulberry32(seed);
  const ri = (n) => Math.floor(rnd() * n);
  const NS = 3 + ri(4);
  const sigs = [];
  const vals = [];
  for (let i = 0; i < NS; i++) {
    vals[i] = ri(4);
    sigs[i] = signal(vals[i]);
  }
  // shared computes over signals
  const shared = [];
  const sharedSpec = [];
  const NC = 2 + ri(5);
  for (let j = 0; j < NC; j++) {
    const cond = ri(NS + j);
    const a = [ri(NS + j), ri(NS + j)];
    const b = [ri(NS + j)];
    const mod = 2 + ri(3);
    sharedSpec.push((read) => {
      const cv = read(cond);
      let acc = cv;
      for (const d of cv % 2 ? a : b) acc += read(d);
      return acc % mod;
    });
  }
  const truth = (i) => (i < NS ? vals[i] : sharedSpec[i - NS](truth));
  let failure = null;
  const fail = (m) => {
    if (failure === null) failure = new Error(`nested seed ${seed}: ${m}`);
    throw failure;
  };
  const live = new Set();
  /** A tracked run: checks reads, and that a re-run had a changed dep. */
  function tracked(rec, reader) {
    if (!rec.lazy && rec.last !== null && !rec.last.some(([d, v]) => truth(d) !== v)) {
      fail(`${rec.label} re-ran with nothing changed ${JSON.stringify(rec.last)}`);
    }
    const reads = [];
    rec.runs++;
    return (d) => {
      const v = reader(d);
      if (v !== truth(d)) fail(`${rec.label} read ${d} = ${v}, truth ${truth(d)}`);
      if (!reads.some((r) => r[0] === d)) reads.push([d, v]);
      rec.last = reads;
      return v;
    };
  }
  function nodeOf(d) {
    return d < NS ? sigs[d] : shared[d - NS];
  }
  // templates: effect with children
  function makeTemplate(depth) {
    const cond = ri(NS + NC);
    const a = [ri(NS + NC), ri(NS + NC)];
    const b = [ri(NS + NC)];
    const kids = [];
    if (depth < 3) {
      const nk = ri(3);
      for (let k = 0; k < nk; k++) kids.push(makeTemplate(depth + 1));
    }
    return { cond, a, b, kids, action: rnd() < 0.25 && depth > 0, stable: rnd() < 0.1, id: Math.floor(rnd() * 1e9) };
  }
  const tops = [];
  for (let k = 0; k < 2 + ri(3); k++) tops.push(makeTemplate(0));
  function spawnEffect(owner, tpl, label) {
    const rec = { label, last: null, runs: 0, disposed: false, stable: tpl.stable };
    const body = (c) => {
      const read = tracked(rec, (d) => c.val(nodeOf(d)));
      const cv = read(tpl.cond);
      if (tpl.stable) {
        for (const d of tpl.a) read(d);
        for (const d of tpl.b) read(d);
      } else {
        for (const d of cv % 2 ? tpl.a : tpl.b) read(d);
      }
      if (!tpl.action) {
        tpl.kids.forEach((kid, i) => spawnEffect(c, kid, `${label}.${i}`));
        c.cleanup(() => {});
      }
    };
    const node = tpl.action ? owner.action(body, tpl.stable ? STABLE : 0) : owner.effect(body, tpl.stable ? STABLE : 0);
    rec.node = node;
    live.add(rec);
    return rec;
  }
  const r = root((c) => {
    for (let j = 0; j < NC; j++) {
      /** Lazy: a dep may change and change back between its runs. */
      const rec = { label: `C${j}`, last: null, runs: 0, lazy: true };
      shared[j] = c.compute((c) => {
        const read = tracked(rec, (d) => c.val(nodeOf(d)));
        return sharedSpec[j](read);
      });
    }
    tops.forEach((t, i) => spawnEffect(c, t, `E${i}`));
  });
  if (failure) throw failure;
  for (let step = 0; step < steps; step++) {
    const writes = [];
    const n = rnd() < 0.4 ? 1 + ri(3) : 1;
    const used = new Set();
    for (let w = 0; w < n; w++) {
      const i = ri(NS);
      if (used.has(i)) continue;
      used.add(i);
      writes.push([i, ri(4)]);
    }
    for (const [i, v] of writes) vals[i] = v;
    try {
      if (writes.length > 1) batch(() => writes.forEach(([i, v]) => sigs[i].set(v)));
      else sigs[writes[0][0]].set(writes[0][1]);
    } catch (err) {
      throw failure ?? err;
    }
    if (failure) throw failure;
    for (const rec of live) {
      if (rec.node.is(DISPOSED)) {
        live.delete(rec);
        continue;
      }
      if (rec.stable) continue;
      for (const [d, v] of rec.last ?? []) {
        if (truth(d) !== v) fail(`step ${step} ${JSON.stringify(writes)}: ${rec.label} last read ${d} = ${v}, truth ${truth(d)} (missed update)`);
      }
    }
  }
  r.dispose();
}

describe("fuzz: nested effects against the truth", () => {
  test("400 seeds", () => {
    for (let seed = 1; seed <= 400; seed++) nestedFuzz(seed, 50);
  });
});

describe("effects and actions", () => {
  test("owner effects run before leaf effects, leaves in notify order", () => {
    const s = signal(0);
    const log = [];
    root((c) => {
      c.effect((c) => { c.val(s); log.push("A"); });
      c.effect((c) => { c.val(s); log.push("B"); c.effect(() => {}); });
      c.action((c) => { c.val(s); log.push("C"); });
    });
    log.length = 0;
    s.set(1);
    expect(log).toEqual(["B", "A", "C"]);
  });

  test("a parent re-run disposes the old child before it can run with the new value", () => {
    const s = signal(0);
    const log = [];
    root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        log.push("parent " + v);
        c.effect((c) => { log.push("child " + v + " sees " + c.val(s)); });
      });
    });
    s.set(1);
    expect(log).toEqual(["parent 0", "child 0 sees 0", "parent 1", "child 1 sees 1"]);
  });

  test("a grandchild queued at a deeper level is disposed by its grandparent's re-run", () => {
    const s = signal(0);
    const log = [];
    root((c) => {
      c.effect((c) => {
        const v = c.val(s);
        c.effect((c) => {
          c.effect((c) => { log.push(`gc ${v} ${c.val(s)}`); });
          c.effect(() => {});
        });
      });
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual(["gc 0 0", "gc 1 1", "gc 2 2"]);
  });

  test("a child created in a flush reads computes up to date", () => {
    const s = signal(0);
    const log = [];
    root((c) => {
      const d = c.compute((c) => c.val(s) * 2);
      c.effect((c) => {
        const v = c.val(s);
        c.effect((c) => log.push([v, c.val(d)]));
      });
    });
    s.set(1);
    s.set(2);
    expect(log).toEqual([[0, 0], [1, 2], [2, 4]]);
  });

  test("an effect's write in a flush reaches a later effect in the next pass", () => {
    const s = signal(0), t = signal(0);
    const log = [];
    c.effect((c) => { c.set(t, c.val(s) * 10); });
    c.effect((c) => log.push([c.val(s), c.val(t)]));
    s.set(1);
    expect(log).toEqual([[0, 0], [1, 0], [1, 10]]);
  });

  test("writes in a flush queue behind earlier writes, updaters see them", () => {
    const s = signal(0), t = signal(0);
    const log = [];
    c.effect((c) => { if (c.val(s) === 1) { t.set(1); t.set((v) => v + 1); } });
    c.effect((c) => log.push(c.val(t)));
    s.set(1);
    expect(log).toEqual([0, 2]);
  });

  test("an effect that refreshes itself in its run runs once more each time", () => {
    let n = 0;
    c.effect((c) => { n++; if (n < 3) c.refresh(); });
    expect(n).toBe(3);
  });

  test("an effect that always writes what it reads with set() hits Cycle detected and the graph still works", () => {
    const s = signal(0);
    let err;
    try {
      c.effect((c) => { s.set(c.val(s) + 1); });
    } catch (e) {
      err = e;
    }
    expect(err.type).toBe(PANIC);
    expect(err.error.message).toBe("Cycle detected");
    expect(err.inner).toBe(null);
    const t = signal(0);
    const log = [];
    c.effect((c) => log.push(c.val(t)));
    t.set(1);
    expect(log).toEqual([0, 1]);
  });

  test("two effects ping-ponging through c.set end in Cycle detected, other effects keep working", () => {
    const x = signal(0), y = signal(0), z = signal(0);
    const log = [];
    root((c) => {
      c.effect((c) => { const v = c.val(x); if (v > 0) c.set(y, v + 1); });
      c.effect((c) => { const v = c.val(y); if (v > 0) c.set(x, v + 1); });
      c.effect((c) => log.push(c.val(z)));
    });
    const err = thrown(() => x.set(1));
    expect(err.type).toBe(PANIC);
    expect(err.error.message).toBe("Cycle detected");
    expect(err.inner).toBe(null);
    z.set(1);
    z.set(2);
    expect(log).toEqual([0, 1, 2]);
  });

  test("an action is not run by a dep that did not change value", () => {
    const s = signal(1);
    const d = c.compute(s, (v) => v > 0);
    let runs = 0;
    c.action(d, () => runs++);
    s.set(2);
    s.set(3);
    expect(runs).toBe(1);
    s.set(-1);
    expect(runs).toBe(2);
  });

  test("an action's error disposes it and goes to the owner's recover", () => {
    const s = signal(0);
    const errors = [];
    let a;
    let runs = 0;
    root((c) => {
      c.recover((e) => errors.push(e.error));
      a = c.action((c) => { runs++; if (c.val(s) === 1) throw "boom"; });
    });
    s.set(1);
    expect(errors).toEqual(["boom"]);
    expect(a.is(DISPOSED)).toBe(true);
    s.set(2);
    expect(runs).toBe(2);
  });

  test("an effect created by the global c inside a run is not owned by the run", () => {
    const s = signal(0), t = signal(0);
    const log = [];
    let made = false;
    c.effect((cx) => {
      cx.val(s);
      if (!made) {
        made = true;
        c.effect((c) => log.push(c.val(t)));
      }
    });
    s.set(1);
    t.set(1);
    expect(log).toEqual([0, 1]);
  });

  test("a STABLE effect keeps the deps of its first run", () => {
    const flag = signal(false), a = signal(1);
    const log = [];
    c.effect((c) => { log.push(c.val(flag) ? c.val(a) : -1); }, STABLE);
    flag.set(true);
    a.set(2); // not tracked
    flag.set(false);
    flag.set(true);
    expect(log).toEqual([-1, 1, -1, 2]);
  });

  test("a bound DEFER effect runs on the first change of its dep only", () => {
    const s = signal(0);
    const log = [];
    c.effect(s, (v) => log.push(v), DEFER);
    expect(log).toEqual([]);
    s.set(0);
    s.set(1);
    expect(log).toEqual([1]);
  });

  test("a bound DEFER effect over a stale compute runs only when the compute changes later", () => {
    const s = signal(0);
    const d = c.compute(s, (v) => v * 2);
    s.set(3);
    const log = [];
    c.effect(d, (v) => log.push(v), DEFER);
    s.set(3);
    expect(log).toEqual([]);
    s.set(4);
    expect(log).toEqual([8]);
  });

  test("a bound DEFER action works as a bound DEFER effect", () => {
    const s = signal(0);
    const d = c.compute(s, (v) => v > 1);
    const log = [];
    c.action(d, (v) => log.push(v), DEFER);
    s.set(1);
    s.set(2);
    s.set(3);
    expect(log).toEqual([true]);
  });

  test("DEFER on an unbound effect is masked: it runs at once", () => {
    const s = signal(0);
    const log = [];
    const e = c.effect((c) => log.push(c.val(s)), DEFER);
    expect(log).toEqual([0]);
    expect(e.is(DEFER)).toBe(false);
  });

  test("refresh() on an effect runs it once, even when it is also notified in the same batch", () => {
    const s = signal(0);
    let runs = 0;
    const e = c.effect((c) => { c.val(s); runs++; });
    batch(() => { s.set(1); e.refresh(); e.refresh(); });
    expect(runs).toBe(2);
  });
});

describe("batch", () => {
  test("one flush, last write wins", () => {
    const a = signal(0), b = signal(0);
    const log = [];
    c.effect((c) => log.push([c.val(a), c.val(b)]));
    batch(() => {
      a.set(1); b.set(1); a.set(2); b.set((v) => v + 5);
    });
    expect(log).toEqual([[0, 0], [2, 6]]);
  });

  test("nested batches flush once at the end of the outermost", () => {
    const a = signal(0);
    const log = [];
    c.effect((c) => log.push(c.val(a)));
    batch(() => {
      a.set(1);
      batch(() => { a.set(2); });
      expect(log).toEqual([0]);
      a.set(3);
    });
    expect(log).toEqual([0, 3]);
  });

  test("a throw inside a batch commits the writes before it and rethrows it as a PANIC", () => {
    const s = signal(0), t = signal(0);
    const log = [];
    c.effect((c) => log.push([c.val(s), c.val(t)]));
    const err = thrown(() => batch(() => { s.set(1); throw new Error("x"); }));
    expect(err.type).toBe(PANIC);
    expect(err.error.message).toBe("x");
    expect(err.inner).toBe(null);
    expect(log).toEqual([[0, 0], [1, 0]]);
    t.set(1);
    expect(log).toEqual([[0, 0], [1, 0], [1, 1]]);
  });

  test("a throw in an inner batch caught inside the outer one keeps every write", () => {
    const s = signal(0), t = signal(0), u = signal(0);
    const log = [];
    c.effect((c) => log.push([c.val(s), c.val(t), c.val(u)]));
    batch(() => {
      s.set(1);
      try { batch(() => { t.set(1); throw "x"; }); } catch (e) {}
      u.set(1);
    });
    expect(log).toEqual([[0, 0, 0], [1, 1, 1]]);
  });

  test("an updater that throws in a batch only loses its own write", () => {
    const s = signal(0), t = signal(0);
    const log = [];
    c.effect((c) => log.push([c.val(s), c.val(t)]));
    const err = thrown(() => batch(() => {
      s.set(() => { throw new Error("u"); });
      t.set(1);
    }));
    expect(err.type).toBe(PANIC);
    expect(err.error.message).toBe("u");
    expect(err.inner).toBe(null);
    expect(log).toEqual([[0, 0], [0, 1]]);
    expect(s.get()).toBe(0);
  });

  test("a compute read inside a batch sees the values before the batch", () => {
    const s = signal(1);
    const d = c.compute((c) => c.val(s) * 2);
    let inside;
    batch(() => { s.set(5); inside = d.get(); });
    expect(inside).toBe(2);
    expect(d.get()).toBe(10);
  });

  test("refresh in a batch runs once, after the batch", () => {
    let ext = 1, runs = 0;
    const d = c.compute(() => { runs++; return ext; });
    const seen = [];
    c.effect((c) => seen.push(c.val(d)));
    batch(() => { ext = 2; d.refresh(); d.refresh(); });
    expect(runs).toBe(2);
    expect(seen).toEqual([1, 2]);
  });

  /** UNSURE: a batch that writes a signal and writes it back to its first value still re-runs its readers. Why unsure: README says "A write notifies subscribers when the new value is not === the current one" and "the last write wins", so the net write is no change; but the README never promises a batch compares against the value before the batch, and each queued write is compared one by one (assign()), so the first one notifies. Asserts the current behaviour (re-run). */
  test("a batch that writes a signal back to its value still re-runs readers (current behaviour)", () => {
    const s = signal(1);
    let runs = 0;
    c.effect(s, () => runs++);
    batch(() => { s.set(2); s.set(1); });
    expect(runs).toBe(2);
  });
});

describe("contextual writes: c.set()", () => {
  test("the writer is not re-run by its own write, but a change from another dep still re-runs it", () => {
    const s = signal(0), t = signal(0);
    const log = [];
    c.effect((c) => {
      const tv = c.val(t);
      const sv = c.val(s);
      log.push([tv, sv]);
      if (tv > 0 && sv !== tv * 10) c.set(s, tv * 10);
    });
    t.set(1);
    expect(log).toEqual([[0, 0], [1, 0]]);
    expect(s.get()).toBe(10);
    s.set(3);
    expect(log).toEqual([[0, 0], [1, 0], [1, 3]]);
    expect(s.get()).toBe(10);
  });

  test("a later write by another node in the same drain still re-runs the writer", () => {
    const s = signal(0), go = signal(0);
    const log = [];
    c.effect((c) => {
      const sv = c.val(s);
      log.push("A " + sv);
      if (c.val(go) === 1) c.set(s, 1);
    });
    c.effect((c) => { if (c.val(go) === 1) c.set(s, 2); });
    go.set(1);
    /** B's 2 re-runs A, which writes 1 again, and is not re-run by that. */
    expect(log).toEqual(["A 0", "A 0", "A 2"]);
    expect(s.get()).toBe(1);
  });

  test("a guarded write that reaches the writer through a compute does not re-run it", () => {
    const t = signal(0), s = signal(0);
    const d = c.compute((c) => c.val(s) * 2);
    const log = [];
    c.effect((c) => {
      const tv = c.val(t);
      log.push([tv, c.val(d)]);
      if (tv > 0) c.set(s, tv);
    });
    t.set(1);
    expect(log).toEqual([[0, 0], [1, 0]]);
    expect(d.get()).toBe(2);
  });

  test("other readers of the compute a guarded write reaches do re-run", () => {
    const t = signal(0), s = signal(0);
    const d = c.compute((c) => c.val(s) * 2);
    const other = [];
    c.effect((c) => { const tv = c.val(t); c.val(d); if (tv > 0) c.set(s, tv); });
    c.effect((c) => other.push(c.val(d)));
    t.set(1);
    expect(other).toEqual([0, 2]);
  });

  /** BUG (CONFIRMED): after a guarded write that reaches the writer through a compute, a later notification of that compute that does not change it re-runs the writer, which then re-runs because of its own earlier write. Reading the signal directly, it never re-runs. README: "c.set(signal, value) writes to a signal while preventing the current node from re-triggering itself." Cause: unguard() brings the receiver's stale dep compute up to date (dep._refresh()), which stamps the compute's _ctime with the drain's time, later than the receiver's _time; it only clears the receiver's flags, so the next PENDING notice through that compute makes needsUpdate()/checkRun() see dep._ctime > node._time and run the writer. */
  test("a no-op change of the compute a guarded write went through does not re-run the writer", () => {
    const t = signal(0), s = signal(0), w = signal(0);
    const d = c.compute((c) => c.val(s) + (c.val(w) > 100 ? 1 : 0));
    const log = [];
    c.effect((c) => {
      const tv = c.val(t);
      log.push([tv, c.val(d)]);
      if (tv > 0) c.set(s, tv * 10);
    });
    t.set(1);
    expect(log).toEqual([[0, 0], [1, 0]]);
    w.set(1); // d stays 10
    expect(d.get()).toBe(10);
    expect(log).toEqual([[0, 0], [1, 0]]);
  });

  /** BUG (CONFIRMED): same as above, with a compute as the writer: a no-op change of its dep compute re-runs it because of its own earlier write. README: "c.set(signal, value) writes to a signal while preventing the current node from re-triggering itself." Cause: unguard() refreshes the dep compute (its _ctime becomes the drain time) without the writer catching up, so checkRun() sees the dep as changed on the next pull. */
  test("a compute writer is not re-run later by its own guarded write", () => {
    const t = signal(0), s = signal(0), w = signal(0);
    const d = c.compute((c) => c.val(s) + (c.val(w) > 100 ? 1 : 0));
    let runs = 0;
    const writer = c.compute((c) => {
      runs++;
      const tv = c.val(t);
      c.val(d);
      if (tv > 0) c.set(s, tv * 10);
      return tv;
    });
    c.effect((c) => c.val(writer));
    t.set(1);
    expect(runs).toBe(2);
    w.set(1); // d stays 10
    expect(runs).toBe(2);
  });

  test("the same no-op change does not re-run a writer that reads the signal directly", () => {
    const t = signal(0), s = signal(0), w = signal(0);
    const log = [];
    c.effect((c) => {
      const tv = c.val(t);
      log.push([tv, c.val(s)]);
      if (tv > 0) c.set(s, tv * 10);
    });
    t.set(1);
    w.set(1);
    expect(log).toEqual([[0, 0], [1, 0]]);
  });

  test("c.set with an updater sees the queued value", () => {
    const s = signal(1), go = signal(0);
    c.effect((c) => {
      if (c.val(go)) {
        c.set(s, (v) => v + 1);
        c.set(s, (v) => v * 10);
      }
    });
    go.set(1);
    expect(s.get()).toBe(20);
  });

  test("c.set to a mutable signal with a void updater notifies other readers", () => {
    const obj = { n: 0 };
    const s = signal(obj, false), go = signal(0);
    const seen = [];
    c.effect((c) => { if (c.val(go)) c.set(s, (o) => { o.n++; }); });
    c.effect((c) => seen.push(c.val(s).n));
    go.set(1);
    expect(seen).toEqual([0, 1]);
    expect(s.get()).toBe(obj);
  });

  test("c.set from a cleanup is guarded too", () => {
    const s = signal(0), t = signal(0);
    const log = [];
    c.effect((c) => {
      const tv = c.val(t);
      const sv = c.val(s);
      log.push([tv, sv]);
      c.cleanup(() => c.set(s, sv + 1));
    });
    t.set(1);
    expect(log).toEqual([[0, 0], [1, 0]]);
    expect(s.get()).toBe(1);
  });

  test("a compute can read and c.set the same signal while pulled", () => {
    const s = signal(0), out = signal(0);
    let runs = 0;
    const d = c.compute((c) => { runs++; const v = c.val(s); c.set(out, v * 2); return v; });
    const seen = [];
    c.effect((c) => seen.push(c.val(out)));
    s.set(5);
    expect(d.get()).toBe(5);
    expect(out.get()).toBe(10);
    expect(seen).toEqual([0, 10]);
    expect(runs).toBe(2);
  });

  test("writes from cleanups during a root disposal reach readers outside the root, not inside", () => {
    const s = signal(0);
    const log = [];
    const r = root((c) => {
      c.effect((c) => { log.push("in " + c.val(s)); });
      c.effect(() => { c.cleanup(() => s.set(1)); });
    });
    c.effect((c) => log.push("out " + c.val(s)));
    r.dispose();
    expect(log).toEqual(["in 0", "out 0", "out 1"]);
  });
});

/* ------------------------------------------------------------------ */
/* Fuzz with writers: effects that c.set() sink signals.                */
/* ------------------------------------------------------------------ */

function writerFuzz(seed, steps) {
  const rnd = mulberry32(seed);
  const ri = (n) => Math.floor(rnd() * n);
  const NS = 3 + ri(3);
  const vals = [];
  const nodes = [];
  const specs = [];
  for (let i = 0; i < NS; i++) {
    vals[i] = ri(4);
    specs.push(null);
  }
  const mkSpec = (lim) => {
    const cond = ri(lim);
    const a = [ri(lim), ri(lim)];
    const b = [ri(lim)];
    const mod = 2 + ri(4);
    return (read) => {
      const cv = read(cond);
      let acc = cv;
      for (const d of cv % 2 ? a : b) acc += read(d);
      return acc % mod;
    };
  };
  const NC1 = 1 + ri(4);
  for (let j = 0; j < NC1; j++) specs.push({ kind: "compute", spec: mkSpec(NS + j) });
  const L1 = NS + NC1;
  const NW = 1 + ri(3);
  const writers = [];
  for (let k = 0; k < NW; k++) {
    // the sink signal T_k is node L1 + k
    specs.push({ kind: "sink", writer: k });
    writers.push({ spec: mkSpec(L1), self: rnd() < 0.5, updater: rnd() < 0.3, kind: rnd() < 0.3 ? "compute" : rnd() < 0.5 ? "action" : "effect" });
  }
  const L2 = L1 + NW;
  const ND = 1 + ri(4);
  for (let j = 0; j < ND; j++) specs.push({ kind: "compute", spec: mkSpec(L2 + j) });
  const total = L2 + ND;
  const truth = (i) => {
    if (i < NS) return vals[i];
    const s = specs[i];
    if (s.kind === "sink") return writers[s.writer].spec(truth);
    return s.spec(truth);
  };
  let failure = null;
  const fail = (m) => {
    if (failure === null) failure = new Error(`writer seed ${seed}: ${m}`);
    throw failure;
  };
  const recs = [];
  const r = root((c) => {
    for (let i = 0; i < total; i++) {
      if (i < NS) nodes[i] = signal(vals[i]);
      else if (specs[i].kind === "sink") nodes[i] = signal(-1);
      else {
        const sp = specs[i].spec;
        nodes[i] = c.compute((c) => sp((d) => c.val(nodes[d])));
      }
    }
    writers.forEach((w, k) => {
      const target = L1 + k;
      const rec = { label: `W${k}`, last: null, own: target, node: null, runs: 0 };
      recs.push(rec);
      const body = (c) => {
        rec.runs++;
        const reads = [];
        const read = (d) => {
          const v = c.val(nodes[d]);
          if (!reads.some((x) => x[0] === d)) reads.push([d, v]);
          return v;
        };
        if (w.self) read(target);
        const v = w.spec(read);
        rec.last = reads;
        c.set(nodes[target], w.updater ? () => v : v);
        return v;
      };
      if (w.kind === "compute") {
        const node = c.compute(body);
        rec.node = node;
        // keep the compute pulled
        c.effect((c) => { c.val(node); });
      } else {
        rec.node = w.kind === "action" ? c.action(body) : c.effect(body);
      }
    });
    const NE = 2 + ri(4);
    for (let e = 0; e < NE; e++) {
      const sp = mkSpec(total);
      const rec = { label: `E${e}`, last: null, own: -1, runs: 0, check: true };
      recs.push(rec);
      rec.node = c.effect((c) => {
        if (rec.last !== null && !rec.last.some(([d, v]) => nodes[d].get() !== v)) {
          fail(`${rec.label} re-ran with nothing changed ${JSON.stringify(rec.last)}`);
        }
        const reads = [];
        sp((d) => {
          const v = c.val(nodes[d]);
          if (!reads.some((x) => x[0] === d)) reads.push([d, v]);
          return v;
        });
        rec.last = reads;
      });
    }
  });
  if (failure) throw failure;
  const verify = (where) => {
    for (let i = 0; i < total; i++) {
      if (specs[i] !== null && specs[i].kind === "sink" && nodes[i].get() !== truth(i)) {
        fail(`${where}: sink ${i} = ${nodes[i].get()}, truth ${truth(i)}`);
      }
    }
    for (const rec of recs) {
      for (const [d, v] of rec.last) {
        if (d === rec.own) continue;
        if (truth(d) !== v) fail(`${where}: ${rec.label} last read ${d} = ${v}, truth ${truth(d)}`);
      }
    }
  };
  verify("initial");
  for (let step = 0; step < steps; step++) {
    const ops = [];
    const n = rnd() < 0.4 ? 1 + ri(3) : 1;
    const used = new Set();
    for (let w = 0; w < n; w++) {
      const x = rnd();
      if (x < 0.1) ops.push(["refresh", ri(recs.length)]);
      else {
        const i = ri(NS);
        if (used.has(i)) continue;
        used.add(i);
        ops.push(["set", i, ri(4)]);
      }
    }
    for (const op of ops) if (op[0] === "set") vals[op[1]] = op[2];
    const apply = () => {
      for (const op of ops) {
        if (op[0] === "set") nodes[op[1]].set(op[2]);
        else {
          // a refresh may make the effect's check see "nothing changed"
          const rec = recs[op[1]];
          rec.last = rec.check ? null : rec.last;
          rec.node.refresh();
        }
      }
    };
    try {
      if (ops.length > 1) batch(apply);
      else apply();
    } catch (err) {
      throw failure ?? err;
    }
    if (failure) throw failure;
    verify(`step ${step} ${JSON.stringify(ops)}`);
  }
  r.dispose();
}

describe("fuzz: writers through c.set", () => {
  test("300 seeds", () => {
    for (let seed = 1; seed <= 300; seed++) writerFuzz(seed, 50);
  });
});

describe("refresh, notify, equal, EAGER, TRACKING", () => {
  test("refresh() on a compute: readers run only if its value changes", () => {
    let ext = 1, runs = 0;
    const d = c.compute(() => { runs++; return ext; });
    const seen = [];
    c.effect((c) => seen.push(c.val(d)));
    d.refresh();
    expect(runs).toBe(2);
    expect(seen).toEqual([1]);
    ext = 2;
    d.refresh();
    expect(seen).toEqual([1, 2]);
  });

  test("refresh() on a compute with no readers makes it stale; it runs on its next read", () => {
    let ext = 1, runs = 0;
    const d = c.compute(() => { runs++; return ext; });
    ext = 2;
    d.refresh();
    expect(runs).toBe(1);
    expect(d.get()).toBe(2);
    expect(runs).toBe(2);
  });

  test("c.refresh() in a compute's run, pulled by an effect, runs it once more after the run", () => {
    let n = 0;
    const seen = [];
    const d = c.compute((c) => { n++; if (n < 3) c.refresh(); return n; });
    c.effect((c) => seen.push(c.val(d)));
    expect(seen).toEqual([2, 3]);
    expect(n).toBe(3);
  });

  test("refresh() on an EAGER compute runs it at once", () => {
    let ext = 1, runs = 0;
    const d = c.compute(() => { runs++; return ext; }, void 0, EAGER);
    ext = 2;
    d.refresh();
    expect(runs).toBe(2);
    const seen = [];
    c.effect((c) => seen.push(c.val(d)));
    ext = 3;
    d.refresh();
    expect(seen).toEqual([2, 3]);
  });

  test("refresh() on a STABLE compute re-reads its untracked deps too", () => {
    const a = signal(1), b = signal(10);
    const d = c.compute((c) => c.val(a) + (c.val(a) > 1 ? c.val(b) : 0), void 0, STABLE);
    const seen = [];
    c.effect((c) => seen.push(c.val(d)));
    a.set(2);
    b.set(20); // untracked
    d.refresh();
    expect(seen).toEqual([1, 12, 22]);
  });

  test("refresh() on a disposed node throws", () => {
    let d, e, a;
    const r = root((c) => {
      d = c.compute(() => 1);
      e = c.effect(() => {});
      a = c.action(() => {});
    });
    r.dispose();
    expect(() => d.refresh()).toThrow();
    expect(() => e.refresh()).toThrow();
    expect(() => a.refresh()).toThrow();
  });

  test("notify() on a compute re-runs its readers even with the same value", () => {
    const s = signal(1);
    let runs = 0;
    const d = c.compute((c) => c.val(s));
    c.effect((c) => { c.val(d); runs++; });
    d.notify();
    batch(() => d.notify());
    expect(runs).toBe(3);
  });

  test("notify() on a stale compute in a batch: readers see the new value once", () => {
    const s = signal(1);
    const seen = [];
    const d = c.compute((c) => c.val(s) * 2);
    const e2 = c.compute((c) => c.val(d) + 1);
    c.effect((c) => seen.push(c.val(e2)));
    batch(() => { s.set(5); d.notify(); });
    expect(seen).toEqual([3, 11]);
  });

  test("c.equal(true) stores the value without telling readers", () => {
    const s = signal(1);
    const seen = [];
    const d = c.compute((c) => { const v = c.val(s); c.equal(v < 10); return v; });
    c.effect((c) => seen.push(c.val(d)));
    s.set(2);
    s.set(3);
    expect(d.get()).toBe(3);
    s.set(20);
    expect(seen).toEqual([1, 20]);
  });

  test("c.equal(false) on a bound compute tells readers every run", () => {
    const s = signal(1);
    let runs = 0;
    const d = c.compute(s, (v, c) => { c.equal(false); return v > 0; });
    c.effect(d, () => runs++);
    s.set(2);
    s.set(3);
    expect(runs).toBe(3);
  });

  test("c.equal(true) on an EAGER compute cuts its readers off", () => {
    const s = signal(1);
    let runs = 0, eruns = 0;
    const d = c.compute((c) => { eruns++; c.equal(true); return c.val(s); }, void 0, EAGER);
    c.effect((c) => { c.val(d); runs++; });
    s.set(2);
    s.set(3);
    expect(eruns).toBe(3);
    expect(runs).toBe(1);
    expect(d.get()).toBe(3);
  });

  test("an EAGER compute with dynamic deps runs only when a current dep changes", () => {
    const f = signal(true), a = signal(1), b = signal(2);
    let runs = 0;
    const e = c.compute((c) => { runs++; return c.val(f) ? c.val(a) : c.val(b); }, void 0, EAGER);
    a.set(10);
    expect(runs).toBe(2);
    f.set(false);
    expect(runs).toBe(3);
    a.set(11);
    expect(runs).toBe(3);
    b.set(20);
    expect(runs).toBe(4);
    expect(e.get()).toBe(20);
  });

  test("an EAGER compute over a lazy compute runs only when that changes", () => {
    const s = signal(0);
    let runs = 0;
    const a = c.compute((c) => c.val(s) % 3);
    const e = c.compute((c) => { runs++; return c.val(a) * 2; }, void 0, EAGER);
    s.set(3);
    expect(runs).toBe(1);
    s.set(4);
    expect(runs).toBe(2);
    expect(e.get()).toBe(2);
  });

  test("TRACKING: dynamic nodes track, STABLE, bound and disposed nodes do not", () => {
    const s = signal(0);
    const inside = [];
    let nodes;
    const r = root((c) => {
      nodes = [
        c.compute((c) => c.val(s)),
        c.compute((c) => c.val(s), void 0, STABLE),
        c.compute(s, (v) => v),
        c.effect((c) => { c.val(s); }),
        c.effect((c) => { c.val(s); }, STABLE),
        c.effect(s, () => {}),
        c.action((c) => { c.val(s); }),
        c.action((c) => { c.val(s); }, STABLE),
      ];
      c.effect((c) => { inside.push(c.is(TRACKING)); }, STABLE);
      c.effect((c) => { inside.push(c.is(TRACKING)); });
    });
    expect(nodes.map((n) => n.is(TRACKING))).toEqual([true, false, false, true, false, false, true, false]);
    expect(nodes[1].is(STABLE)).toBe(false);
    expect(nodes[0].is(STABLE)).toBe(true);
    expect(inside).toEqual([false, true]);
    r.dispose();
    expect(nodes.map((n) => n.is(TRACKING))).toEqual(nodes.map(() => false));
    expect(s.is(TRACKING)).toBe(false);
  });

  test("is() reads EAGER and DEFER as options, any other bit as false", () => {
    const d = c.compute(() => 1, void 0, EAGER);
    const e = c.compute(() => 1, void 0, DEFER);
    expect(d.is(EAGER)).toBe(true);
    expect(d.is(DEFER)).toBe(false);
    expect(e.is(DEFER)).toBe(true);
    expect(d.is(1 << 2)).toBe(false);
    expect(d.is(1 << 0)).toBe(false);
  });

  test("a compute left pending by an unchanged get() still passes later changes on", () => {
    const s = signal(0);
    const seen = [];
    const C = c.compute((c) => c.val(s) % 2);
    const D = c.compute((c) => c.val(C) + 100);
    D.get();
    s.set(2);
    D.get();
    c.effect(D, (v) => seen.push(v), DEFER);
    s.set(3);
    s.set(5);
    s.set(4);
    expect(seen).toEqual([101, 100]);
  });
});

describe("cycles", () => {
  /** UNSURE: a cycle closed through a compute that is running is not detected: it reads the running compute's old value, and the graph is left inconsistent (b.get() is 1 while a is 2 and b = a + 1), with no error. Why unsure: bugs/05 says "anod does not have to support cycles, but it must never hang", and this terminates; but the README lists "Cycle detected" as an engine error, and a silent wrong value is worse than a throw. Cause: a compute clears FLAG_STALE at the start of ComputeProto._update and has no running mark, so val() of it from inside its own run (through b) sees a clean node and returns its old _value; checkCycle() only runs on deep descents. Asserts what a detection would give (an error on one of them). */
  test("a cycle between two computes, closed by a write, is reported", () => {
    const s = signal(false);
    let b;
    const a = c.compute((c) => (c.val(s) ? c.val(b) + 1 : 0));
    b = c.compute((c) => c.val(a) + 1);
    s.set(true);
    a.get();
    b.get();
    expect(a.is(ERROR) || b.is(ERROR)).toBe(true);
  });

  test("a self read throws inside the run and is stored as the compute's error", () => {
    let d;
    const s = signal(0);
    d = c.compute((c) => (c.val(s) > 0 ? c.val(d) : 0));
    s.set(1);
    expect(d.get().error.message).toBe("Cannot read a disposed node or yourself");
  });

  test("a long acyclic chain is not mistaken for a cycle", () => {
    const s = signal(0);
    let prev = s;
    const nodes = [];
    for (let i = 0; i < 2500; i++) {
      const p = prev;
      prev = c.compute((c) => c.val(p) + 1);
      nodes.push(prev);
    }
    s.set(1);
    expect(prev.get()).toBe(2501);
    s.set(2);
    expect(prev.get()).toBe(2502);
  });
});

describe("errors in the sync graph", () => {
  /** BUG (CONFIRMED): a compute that recovers from an error with c.equal(true) in its recovering run does not tell its readers: they stay on the error forever, though get() returns the value. README: "c.equal() or c.equal(true) — 'my result is equal to the previous one, don't notify subscribers'": the previous result was a Defect, not a value it can be equal to; and the engine already treats the other direction (value to error) as a change whatever c.equal() says, as it does a task's settle ("must see it end"). Cause: the tail of ComputeProto._update tests FLAG_ERROR on the new flags only; after an error run this._value is the Defect, so `value !== this._value` holds and FLAG_EQUAL suppresses the _ctime bump, though the run left the error state. */
  test("a compute leaving the error state tells its readers even when it calls c.equal(true)", () => {
    const s = signal(1);
    const log = [];
    const d = c.compute((c) => {
      const v = c.val(s);
      if (v < 0) throw "neg";
      c.equal(v < 10); // "close enough to before"
      return v;
    });
    c.effect((c) => log.push(c.rejected(d) ? "err" : c.val(d)));
    s.set(-1);
    s.set(5);
    expect(d.get()).toBe(5);
    expect(log).toEqual([1, "err", 5]);
  });

  test("a compute entering the error state tells its readers even with c.equal(true)", () => {
    const s = signal(1);
    const log = [];
    const d = c.compute((c) => {
      c.equal(true);
      const v = c.val(s);
      if (v < 0) throw "neg";
      return v;
    });
    c.effect((c) => log.push(c.rejected(d) ? "err" : c.val(d)));
    s.set(-1);
    expect(log).toEqual([1, "err"]);
  });

  test("an effect whose run throws without recover is disposed, the rest of the queue still runs", () => {
    const s = signal(0);
    const log = [];
    let bad;
    root((c) => {
      bad = c.effect((c) => { if (c.val(s) === 1) throw new Error("bad"); });
      c.effect((c) => log.push(c.val(s)));
    });
    let thrown;
    try { s.set(1); } catch (e) { thrown = e; }
    expect(thrown.error.message).toBe("bad");
    expect(log).toEqual([0, 1]);
    expect(bad.is(DISPOSED)).toBe(true);
    s.set(2);
    expect(log).toEqual([0, 1, 2]);
  });

  test("a bound effect on an errored compute fails without calling its fn", () => {
    const s = signal(1);
    const log = [];
    const d = c.compute((c) => { if (c.val(s) < 0) throw "neg"; return c.val(s); });
    root((c) => {
      c.recover((e) => log.push("rec " + e.error));
      c.effect(d, (v) => log.push(v));
    });
    s.set(-1);
    s.set(3);
    expect(log).toEqual([1, "rec neg"]);
  });

  test("a compute's re-run that throws keeps only the deps read before the throw", () => {
    const a = signal(0), b = signal(0);
    let runs = 0;
    const d = c.compute((c) => {
      runs++;
      if (c.val(a) === 1) throw "x";
      return c.val(b);
    });
    c.effect((c) => { c.rejected(d); });
    a.set(1);
    expect(runs).toBe(2);
    b.set(1); // no longer read
    expect(runs).toBe(2);
    a.set(0);
    expect(runs).toBe(3);
    expect(d.get()).toBe(1);
  });
});

describe("more scheduling", () => {
  /** BUG (CONFIRMED): bound variant of the guarded-write bug: a bound effect over a compute that writes the compute's input with c.set() is run again by any later notice of the compute that leaves it unchanged, with the value its own write produced. README: "c.set(signal, value) writes to a signal while preventing the current node from re-triggering itself." Cause: unguard() refreshes the bound dep (its _ctime becomes the drain time, later than the effect's _time); on the next PENDING notice needsUpdate() sees dep._ctime > node._time. */
  test("a bound effect is not re-run later by the guarded write it made through its dep", () => {
    const s = signal(0), w = signal(0);
    const d = c.compute((c) => c.val(s) + (c.val(w) > 100 ? 1 : 0));
    const log = [];
    let n = 0;
    c.effect(d, (v, c) => {
      log.push(v);
      if (n++ === 0) c.set(s, 5);
    });
    w.set(1); // d stays 5
    expect(log).toEqual([0]);
  });

  /** UNSURE: an effect disposed from a sibling's run in the same flush still runs once more, with the new values, before the disposal lands. Why unsure: README says a dispose() "called while anod is busy, inside a run ... is scheduled as dispose() is: the run that called it finishes first", so the deferral is by design; but it only promises that the caller finishes first, and running a node its owner code has just disposed (often because what it touches is gone) is surprising. Cause: dispose() queues onto DISPOSES while not IDLE; the disposal drains at the start of the next pass, and the already queued effect runs in this one. Asserts the current behaviour. */
  test("an effect disposed by a sibling's run still runs in that flush (current behaviour)", () => {
    const s = signal(0);
    const log = [];
    let e2;
    root((c) => {
      c.effect((c) => { if (c.val(s) === 1) e2.dispose(); log.push("e1"); });
      e2 = c.effect((c) => { log.push("e2 " + c.val(s)); });
    });
    s.set(1);
    expect(log).toEqual(["e1", "e2 0", "e1", "e2 1"]);
    expect(e2.is(DISPOSED)).toBe(true);
  });

  test("refresh() of a bound DEFER effect runs it with its dep's value", () => {
    const s = signal(3);
    const log = [];
    const e = c.effect(s, (v) => log.push(v), DEFER);
    e.refresh();
    s.set(4);
    expect(log).toEqual([3, 4]);
  });

  test("refresh() of a DEFER compute never read leaves it for its first read", () => {
    const s = signal(3);
    let runs = 0;
    const d = c.compute((c) => { runs++; return c.val(s); }, void 0, DEFER);
    d.refresh();
    expect(runs).toBe(0);
    expect(d.get()).toBe(3);
    expect(runs).toBe(1);
  });

  test("get() inside an effect reads without subscribing", () => {
    const s = signal(1);
    const d = c.compute((c) => c.val(s));
    let runs = 0;
    c.effect(() => { runs++; d.get(); });
    s.set(2);
    expect(runs).toBe(1);
    expect(d.get()).toBe(2);
  });

  test("an effect created in a batch sees the old value, then the batch's write", () => {
    const s = signal(1);
    const log = [];
    const d = c.compute((c) => c.val(s) * 2);
    batch(() => { s.set(2); c.effect((c) => log.push(c.val(d))); });
    expect(log).toEqual([2, 4]);
  });

  test("a compute dropping from many deps to one unsubscribes the rest", () => {
    const sigs = Array.from({ length: 300 }, (_, i) => signal(i));
    const few = signal(false);
    let runs = 0;
    const d = c.compute((c) => {
      runs++;
      if (c.val(few)) return c.val(sigs[150]);
      let sum = 0;
      for (const s of sigs) sum += c.val(s);
      return sum;
    });
    c.effect((c) => c.val(d));
    few.set(true);
    const before = runs;
    for (let i = 0; i < 300; i += 7) if (i !== 150) sigs[i].set(-1);
    expect(runs).toBe(before);
    sigs[150].set(1000);
    expect(d.get()).toBe(1000);
    few.set(false);
    let sum = 0;
    for (const s of sigs) sum += s.get();
    expect(d.get()).toBe(sum);
    sigs[299].set(0);
    expect(d.get()).toBe(sum - 299);
  });

  test("a signal shared by many dynamic readers that come and go keeps notifying the right ones", () => {
    const s = signal(0);
    const gates = Array.from({ length: 30 }, () => signal(false));
    const runs = new Array(30).fill(0);
    for (let i = 0; i < 30; i++) {
      c.effect((c) => { if (c.val(gates[i])) { c.val(s); } runs[i]++; });
    }
    const rnd = mulberry32(7);
    for (let step = 0; step < 200; step++) {
      const i = Math.floor(rnd() * 30);
      gates[i].set(!gates[i].get());
      const before = runs.slice();
      s.set(s.get() + 1);
      for (let k = 0; k < 30; k++) {
        expect(runs[k] - before[k]).toBe(gates[k].get() ? 1 : 0);
      }
    }
  });
});
