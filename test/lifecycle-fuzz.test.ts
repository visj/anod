// @ts-nocheck -- the fuzzer's model is dynamically typed: records, specs and tokens are plain objects.
/* oxlint-disable anod/no-context-escape -- the fuzzer keeps contexts as handles to their nodes, on purpose */
import { describeSrc, test, expect } from "#test-runner";
import { c, Status, Defect } from "#anod";

/*
 * A lifecycle fuzzer. The other fuzzers (test/*fuzz*.test.ts) check
 * values; this one checks ownership, teardown order, shields and where
 * errors go.
 *
 * Each seed builds random ownership trees: roots, nested c.root()s (each
 * disposed by a cleanup on the run that made it), effects, spawns,
 * computes, tasks and subscriptions, with cleanups, deferred fns
 * (c.defer()), revoke hooks (c.revoke()), recover handlers that return,
 * rethrow or throw a new error, soft c.shield(), chains of steps on
 * hand-made thenables (answered synchronously, in random order, resolved
 * or rejected), waits on sibling tasks, children made in steps, and throws
 * in fns, steps, cleanups, deferred fns, revoke hooks and handlers. Runs
 * write, dispose, refresh and post to a channel; kept contexts are used
 * from outside (cleanup, revoke, defer, set, version). The driver writes,
 * batches, answers thenables, refreshes, disposes, makes new roots, posts
 * and writes the channel; at the end it disposes every root and answers
 * whatever is left, posts included.
 *
 * After each driver step it checks the guide's promises against a plain
 * model:
 * - teardown (graph.md c.cleanup()): every cleanup and deferred fn runs
 *   exactly once per activation; the revoke hooks of a run still in flight
 *   run first, then its deferred fns, then its children are disposed (and
 *   their cleanups ran), then its cleanups, last registered first; a
 *   cleanup sees its own run's c.version();
 * - revoke hooks (async.md c.revoke()) run only for a run torn down before
 *   it settled, and a settled run drops them unrun; deferred fns
 *   (errors.md c.defer()) run when the run ends, before its own recover
 *   handlers see its failure;
 * - a node never runs, steps or cleans up after it is disposed; a stale or
 *   revoked step never runs; a re-run comes after the last run's teardown;
 *   a shielded spawn or task does not re-run while its run is in flight;
 *   a disposal from outside has finished when c.dispose() returns;
 * - kept contexts (async.md "A task's or spawn's c belongs to one run"),
 *   in the development build the sources are: a task's or a spawn's,
 *   ended, throws ENDED from cleanup(), defer(), revoke() and set(), and
 *   never runs the fn, and version() is -1; an effect's `c` is the node,
 *   which once disposed runs a cleanup or deferred fn at once and throws
 *   from set(); live, a cleanup joins the run, a revoke hook joins a run
 *   in flight and is dropped once it settled;
 * - every error reaches exactly one place (errors.md): the handler that
 *   takes it, or the caller ("nothing is dropped"); a handler sees a panic
 *   with inner null, and its own node's errors only from its own run; the
 *   caller gets one Defect of panics, inner single Defects, no error
 *   twice. A compute's or a task's error is its value: any number of
 *   readers may fail with it;
 * - posts (posts.md): a post's failure never reaches a handler or the
 *   caller, and its error is what the channel holds; a throw in a post's
 *   fn reaches its caller; the posts to a channel take turns (a request is
 *   sent and a step runs only once every earlier post has ended); every
 *   post runs to its end, whoever made it, and the channel stops loading;
 * - at the end every node is disposed and lets go of its engine fields
 *   (_owned, _deps, _dep1, _hooks, _owner, _fib, _fn), and no signal or
 *   channel keeps a subscriber.
 *
 * Debug a seed with runSeed(seed, { ...mode, trace: true }).log.
 */

type Kind = "root" | "nroot" | "effect" | "spawn" | "compute" | "task" | "sub";

const OWNERS = { root: 1, effect: 1, spawn: 1, nroot: 1 };
const DEFERS = { effect: 1, spawn: 1, compute: 1, task: 1 };
const ASYNC = { spawn: 1, task: 1 };

function runSeed(seed: number, opts: any = {}) {
	const steps = opts.steps ?? 30;
	const trace = opts.trace ?? false;
	let x = seed >>> 0 || 1;
	const R = () => {
		x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
		return x / 4294967296;
	};
	const ri = (n: number) => Math.floor(R() * n);
	const pick = (p: number) => R() < p;
	const prob = () => (pick(0.6) ? 0 : 0.1 + R() * 0.3);

	const V: string[] = [];
	let opName = "start";
	const bad = (s: string) => { if (V.length < 20) V.push("[" + opName + "] " + s); };
	const log: string[] = [];
	let seq = 0;
	const S = [c.signal(0), c.signal(0), c.signal(0), c.signal(0), c.signal(0)];
	const NS = 4; /* S[4] is the sink: written in runs, never by a node that reads it */
	const CH = opts.posts ? c.channel(0) : null;
	/* what a node may read: the signals, and the channel when posts are on */
	const SENDERS = CH ? S.concat([CH]) : S;

	/* ---- the program ---- */
	let specId = 0;
	function gen(kind: Kind, depth: number): any {
		const spec: any = {
			id: specId++, kind,
			reads: [], comp: -1, children: [],
			cleanups: ri(3), finals: DEFERS[kind] ? ri(2) : 0, revokes: ASYNC[kind] ? ri(2) : 0, recovers: [],
			pThrow: prob(), pCleanupThrow: prob() * 0.5, pFinalThrow: prob() * 0.5, pRevokeThrow: prob() * 0.3,
			shield: false, steps: 0, pStepThrow: prob(), pStepHook: 0.4,
		};
		const nr = kind === "root" || kind === "nroot" ? 0 : ri(3);
		for (let i = 0; i < nr; i++) spec.reads.push(ri(SENDERS.length));
		if (kind === "sub") spec.reads = [ri(SENDERS.length)];
		spec.pAct = (kind === "effect" || kind === "spawn" || kind === "root" || kind === "nroot") && !opts.noActs ? (pick(opts.busy ? 0.4 : 0.7) ? 0 : 0.5) : 0;
		if (OWNERS[kind]) {
			const nrec = ri(3);
			for (let i = 0; i < nrec; i++) spec.recovers.push(ri(3));
			const nch = depth >= 3 ? 0 : ri(depth === 0 ? 4 : 3);
			for (let i = 0; i < nch; i++) {
				const r = R();
				let k: Kind = r < 0.27 ? "effect" : r < 0.54 ? "spawn" : r < 0.69 ? "compute" : r < 0.8 ? "task" : r < 0.93 ? "sub" : "nroot";
				if (k === "nroot" && (opts.noNested || spec.kind === "nroot")) k = "sub";
				const ch = gen(k, depth + 1);
				/* a later sibling may read an earlier compute or task */
				if ((k === "effect" || k === "spawn" || k === "sub") && pick(0.4)) {
					const prev = spec.children.map((s: any, j: number) => (s.kind === "compute" || s.kind === "task") ? j : -1).filter((j: number) => j >= 0);
					if (prev.length) ch.comp = prev[ri(prev.length)];
				}
				/* a spawn often waits on an earlier task */
				if (k === "spawn" && ch.comp < 0 && pick(0.5)) {
					const tasks = spec.children.map((s: any, j: number) => (s.kind === "task" ? j : -1)).filter((j: number) => j >= 0);
					if (tasks.length) { ch.comp = tasks[ri(tasks.length)]; ch.waitTask = true; if (ch.steps === 0) ch.steps = 1; }
				}
				spec.children.push(ch);
			}
			/* a run that writes the sink reads it neither itself nor through the sibling it reads */
			for (const ch of spec.children) {
				const sib = ch.comp >= 0 ? spec.children[ch.comp] : null;
				ch.canWrite = ch.reads.indexOf(NS) === -1 && !(sib && sib.reads.indexOf(NS) !== -1);
			}
		}
		if (kind === "spawn" || kind === "task") {
			spec.steps = ri(3);
			spec.shield = pick(0.4);
			spec.observe = pick(0.5);
		}
		if (kind === "spawn" && depth < 3 && pick(0.3)) {
			spec.stepChild = gen(pick(0.5) ? "effect" : "spawn", depth + 1);
		}
		if (kind === "spawn") spec.waitTask = pick(0.5);
		if (kind === "sub") spec.cleanups = 0;
		spec.canWrite = spec.reads.indexOf(NS) === -1;
		return spec;
	}

	/* ---- the runtime model ---- */
	const recs: any[] = [];
	const tokens = new Map<any, any>();
	const pend: any[] = [];
	let tokN = 0;

	/* engine errors the program can cause: a waiter of a disposed task, and a
	 * reader of a compute or task the driver disposed on its own */
	let disposedSender = false;
	function legit(d: any) {
		const m = d && d.error && d.error.message;
		return m === "Awaited task was disposed" || (disposedSender && m === "Cannot read a disposed node or yourself");
	}
	function newRec(spec: any, owner: any, ownerAct: any) {
		const rec = { uid: recs.length, spec, kind: spec.kind, node: void 0, owner, ownerAct, acts: [], dead: false, failedCreate: false };
		recs.push(rec);
		if (ownerAct) ownerAct.children.push(rec);
		return rec;
	}
	const name = (rec: any) => (rec ? rec.kind + "#" + rec.uid : "outside");
	function token(where: string, rec: any, act: any, must = true) {
		/* a compute's or a task's error is its value: any number of readers may fail with it */
		const shared = rec !== null && (rec.kind === "compute" || rec.kind === "task");
		if (shared && (where === "final" || where === "cleanup" || where === "revoke")) must = gone(rec);
		const t = { tok: ++tokN, where, rec: rec ? rec.uid : -1, act, must, shared, state: "live", toString() { return "tok" + this.tok + "@" + where + ":" + name(rec); } };
		tokens.set(t, t);
		if (trace) log.push("   throw " + t);
		return t;
	}
	function ev(rec: any, what: string) {
		seq++;
		if (trace) log.push(seq + " " + name(rec) + " " + what);
		if (rec.dead) bad("event '" + what + "' on dead " + name(rec));
	}
	const cur = (rec: any) => rec.acts[rec.acts.length - 1];
	function gone(rec: any) {
		return rec.node === void 0 ? rec.failedCreate : rec.node.is(Status.Disposed);
	}
	/* the run has not settled: it waits, and was neither revoked nor replaced */
	const loading = (act: any) => act.inFlight && !act.revoked;
	function beginAct(rec: any, ctx: any) {
		ev(rec, "run");
		if (rec.node !== void 0 && gone(rec)) bad(name(rec) + " ran while disposed");
		const prev = cur(rec);
		if (prev) {
			if (loading(prev) && prev.shield && !prev.replacing && (rec.kind === "spawn" || rec.kind === "task")) bad(name(rec) + " re-ran while its shielded run was in flight");
			if (rec.kind !== "sub") {
				prev.cleanups.forEach((n: number, k: number) => { if (n !== 1) bad(name(rec) + " re-ran before cleanup " + k + " of its last run ran (" + n + ")"); });
				prev.finals.forEach((n: number, k: number) => { if (n !== 1) bad(name(rec) + " re-ran before deferred fn " + k + " of its last run ran (" + n + ")"); });
				for (const ch of prev.children) if (ch.kind !== "nroot" && !gone(ch)) bad(name(rec) + " re-ran with child " + name(ch) + " alive");
			}
			prev.inFlight = false;
		}
		const act = { rec, n: rec.acts.length, cleanups: [], finals: [], revokes: [], dropped: [], children: [], ver: -2, inFlight: false, revoked: false, shield: false, done: false, ctx };
		rec.acts.push(act);
		return act;
	}

	/* the order the teardown of `act` must have reached when hook `what` runs */
	function teardownAt(rec: any, act: any, what: string) {
		const ranRevokes = act.revokes.every((n: number) => n === 1);
		const noRevokes = act.revokes.every((n: number) => n === 0);
		if (act.inFlight || act.revoked || act.replacing) {
			if (!ranRevokes) bad(name(rec) + " " + what + " of a run torn down in flight ran before its revoke hooks");
		} else if (!noRevokes) {
			bad(name(rec) + " ran revoke hooks of a run that settled");
		}
	}
	function addCleanup(rec: any, act: any, cx: any) {
		const k = act.cleanups.length;
		act.cleanups.push(0);
		cx.cleanup(() => {
			ev(rec, "cleanup " + act.n + "." + k);
			cleanupChecks(rec, act, k);
			if (act.ver !== -2) {
				const v = cx.version();
				if (v !== act.ver) bad(name(rec) + " cleanup saw version " + v + ", run was " + act.ver);
			}
			if (rec.spec.pAct && pick(0.2)) bump(cx);
			if (pick(rec.spec.pCleanupThrow)) throw token("cleanup", rec, act);
		});
	}
	function cleanupChecks(rec: any, act: any, k: number) {
		const n = ++act.cleanups[k];
		if (n > 1) bad(name(rec) + " cleanup " + act.n + "." + k + " ran " + n + " times");
		for (let j = k + 1; j < act.cleanups.length; j++) if (act.cleanups[j] !== 1) bad(name(rec) + " cleanup " + act.n + "." + k + " ran before later cleanup " + j);
		act.finals.forEach((m: number, j: number) => { if (m !== 1) bad(name(rec) + " cleanup ran before deferred fn " + j + " of run " + act.n); });
		teardownAt(rec, act, "cleanup");
		for (const ch of act.children) {
			if (ch.kind === "nroot") continue;
			if (!gone(ch)) bad(name(rec) + " cleanup ran before child " + name(ch) + " was disposed");
			for (const a of ch.acts) a.cleanups.forEach((m: number) => { if (m !== 1) bad(name(rec) + " cleanup ran before child " + name(ch) + "'s cleanups"); });
		}
	}
	function addFinal(rec: any, act: any, cx: any) {
		const k = act.finals.length;
		act.finals.push(0);
		cx.defer(() => {
			ev(rec, "defer " + act.n + "." + k);
			const n = ++act.finals[k];
			if (n > 1) bad(name(rec) + " deferred fn ran " + n + " times");
			for (let j = k + 1; j < act.finals.length; j++) if (act.finals[j] !== 1) bad(name(rec) + " deferred fn " + act.n + "." + k + " ran before later deferred fn " + j);
			act.cleanups.forEach((m: number, j: number) => { if (m !== 0) bad(name(rec) + " deferred fn ran after cleanup " + j); });
			teardownAt(rec, act, "deferred fn");
			if (pick(rec.spec.pFinalThrow)) throw token("final", rec, act);
		});
	}
	function addRevoke(rec: any, act: any, cx: any) {
		const k = act.revokes.length;
		act.revokes.push(0);
		cx.revoke(() => {
			ev(rec, "revoke " + act.n + "." + k);
			const n = ++act.revokes[k];
			if (n > 1) bad(name(rec) + " revoke hook ran " + n + " times");
			if (!act.inFlight && !act.revoked && !act.replacing) bad(name(rec) + " revoke hook ran for a run that settled");
			act.finals.forEach((m: number) => { if (m !== 0) bad(name(rec) + " revoke hook ran after a deferred fn"); });
			act.cleanups.forEach((m: number) => { if (m !== 0) bad(name(rec) + " revoke hook ran after a cleanup"); });
			act.revoked = true;
			if (pick(rec.spec.pRevokeThrow)) throw token("revoke", rec, act);
		});
	}
	function handler(rec: any, act: any, b: number) {
		return (err: any) => {
			ev(rec, "recover b" + b);
			if (!(err instanceof Defect)) bad("handler got a non-Defect");
			else {
				if (err.type !== Defect.Panic) bad("handler got type " + err.type);
				if (err.inner !== null) bad("handler got a joined Defect");
			}
			const t = tokens.get(err && err.error);
			if (t) {
				if (t.state === "post") bad("a post's failure " + t + " reached the handler of " + name(rec));
				else if (t.state !== "live" && !t.shared) bad("handler of " + name(rec) + " got " + t + " already " + t.state);
				if (t.rec === rec.uid && t.act !== act && !t.shared) bad("handler of " + name(rec) + " run " + act.n + " got " + t + " of run " + t.act.n);
				if ((t.where === "fn" || t.where === "step") && t.rec === rec.uid && t.act === act) {
					act.finals.forEach((m: number, j: number) => { if (m !== 1) bad(name(rec) + " own handler ran before deferred fn " + j); });
				}
			} else if (!legit(err)) {
				bad("handler got a foreign error: " + String(err && err.error && (err.error.message || err.error)));
			}
			if (b === 0) { if (t && t.state === "live") t.state = "taken"; return; }
			if (b === 1) throw err;
			if (t && t.state === "live") t.state = "taken";
			throw token("handler", rec, act);
		};
	}
	/* a hand-made thenable: answered once, by the driver; a then() after the answer calls back at once */
	function thenable(owner: any, act: any, post: any) {
		const d: any = { owner, act, post, listeners: [], answer: null, answered: false };
		d.res = (v: any) => d.settle(false, v);
		d.rej = (e: any) => d.settle(true, e);
		d.settle = (failed: boolean, v: any) => {
			d.answered = true;
			d.answer = { failed, v };
			for (const [res, rej] of d.listeners.splice(0)) failed ? rej(v) : res(v);
		};
		d.thenable = {
			then(res: any, rej: any) {
				if (d.answered) d.answer.failed ? rej(d.answer.v) : res(d.answer.v);
				else d.listeners.push([res, rej]);
			},
		};
		pend.push(d);
		return d;
	}
	function stepHooks(rec: any, act: any, cx: any) {
		if (!pick(rec.spec.pStepHook)) return;
		const r = R();
		if (r < 0.5) addCleanup(rec, act, cx);
		else if (r < 0.75) addFinal(rec, act, cx);
		else addRevoke(rec, act, cx);
	}
	function suspendChain(rec: any, act: any, cx: any, left: number) {
		act.inFlight = true;
		const d = thenable(rec, act, null);
		return cx.suspend(d.thenable, (v: any) => {
			ev(rec, "step " + act.n + " left " + left);
			if (cur(rec) !== act) bad(name(rec) + " stale step ran");
			if (act.revoked) bad(name(rec) + " revoked step ran");
			if (gone(rec)) bad(name(rec) + " step ran while disposed");
			stepHooks(rec, act, cx);
			if (rec.spec.pAct && pick(0.3)) bump(cx);
			if (rec.spec.stepChild && pick(0.5)) {
				try { create(rec.spec.stepChild, rec, act, cx); } catch (e) { act.inFlight = false; throw e; }
			}
			if (pick(rec.spec.pStepThrow)) { act.inFlight = false; throw token("step", rec, act); }
			if (left > 1) return suspendChain(rec, act, cx, left - 1);
			act.inFlight = false;
			return v;
		});
	}
	function sibling(rec: any) {
		const spec = rec.spec;
		if (spec.comp < 0 || !rec.ownerAct) return null;
		const sib = rec.ownerAct.children.find((r: any) => r.spec === rec.owner.spec.children[spec.comp]);
		return sib && sib.node && !sib.node.is(Status.Disposed) ? sib : null;
	}

	function ownerBody(rec: any, cx: any) {
		const spec = rec.spec;
		const act = beginAct(rec, cx);
		try {
			for (const i of spec.reads) cx.get(SENDERS[i]);
			const sib = sibling(rec);
			if (sib) cx.get(sib.node);
			if (rec.kind === "spawn" || rec.kind === "effect") act.ver = cx.version();
			for (const b of spec.recovers) cx.recover(handler(rec, act, b));
			for (const ch of spec.children) create(ch, rec, act, cx);
			for (let k = 0; k < spec.cleanups; k++) addCleanup(rec, act, cx);
			for (let k = 0; k < spec.finals; k++) addFinal(rec, act, cx);
			for (let k = 0; k < spec.revokes; k++) addRevoke(rec, act, cx);
			if (rec.kind === "spawn" && spec.shield) {
				cx.shield();
				act.shield = true;
			}
			if (pick(spec.pThrow)) throw token("fn", rec, act);
			if (spec.pAct && pick(spec.pAct)) inRun(rec, act, cx);
			if (rec.kind === "spawn" && spec.steps > 0) {
				const sib = spec.waitTask ? sibling(rec) : null;
				if (sib && sib.kind === "task") {
					act.inFlight = true;
					cx.suspend(sib.node, () => {
						ev(rec, "task wait step " + act.n);
						if (cur(rec) !== act) bad(name(rec) + " stale task wait step ran");
						if (act.revoked) bad(name(rec) + " revoked task wait step ran");
						return suspendChain(rec, act, cx, spec.steps);
					}, (err: any) => {
						ev(rec, "task wait reject " + act.n);
						act.inFlight = false;
						throw err;
					});
				} else {
					suspendChain(rec, act, cx, spec.steps);
				}
			}
			if (rec.kind === "spawn" || rec.kind === "effect") kept.push({ rec, act, cx });
		} finally {
			act.done = true;
		}
	}
	/* a write that changes a signal at most once per driver write: to odd */
	function bump(cx: any) {
		const i = ri(S.length - 1);
		if (trace) log.push("   bump S" + i);
		cx.set(S[i], (v: number) => (v % 2 === 0 ? v + 1 : v));
	}
	function inRun(rec: any, act: any, cx: any) {
		const r = R();
		const sibs = act.children.filter((x: any) => x.node && !x.node.is(Status.Disposed) && x.kind !== "nroot");
		if (r < 0.2) {
			bump(cx);
		} else if (r < 0.3 && rec.spec.canWrite) {
			cx.set(S[NS], (v: number) => v + 1);
		} else if (r < 0.45 && CH) {
			makePost(cx, rec, act);
		} else if (r < (opts.busy ? 0.6 : 0.72) && sibs.length) {
			const t = sibs[ri(sibs.length)];
			if (trace) log.push("   in-run dispose " + name(t));
			if (t.kind === "compute" || t.kind === "task") disposedSender = true;
			cx.dispose(t.node);
		} else if (sibs.length) {
			const t = sibs[ri(sibs.length)];
			if (trace) log.push("   in-run refresh " + name(t));
			cx.refresh(t.node);
		}
	}
	function computeBody(rec: any, cx: any, task: boolean) {
		const spec = rec.spec;
		const act = beginAct(rec, cx);
		try {
			let v = 0;
			for (const i of spec.reads) v += cx.get(SENDERS[i]);
			act.ver = cx.version();
			for (let k = 0; k < spec.cleanups; k++) addCleanup(rec, act, cx);
			for (let k = 0; k < spec.finals; k++) addFinal(rec, act, cx);
			for (let k = 0; k < spec.revokes; k++) addRevoke(rec, act, cx);
			/* a lazy task's run is revoked by a change while nothing reads it: the
			 * model learns of it from a revoke hook, or is blind to it */
			if (task && spec.revokes === 0) {
				if (spec.observe) cx.revoke(() => { act.revoked = true; });
				else act.blind = true;
			}
			if (task && spec.shield) { cx.shield(); act.shield = true; }
			if (pick(spec.pThrow)) throw token("cfn", rec, act, false);
			if (task) kept.push({ rec, act, cx });
			if (task && spec.steps > 0) {
				act.inFlight = true;
				const d = thenable(rec, act, null);
				return cx.suspend(d.thenable, () => {
					ev(rec, "task step " + act.n);
					if (cur(rec) !== act) bad(name(rec) + " stale task step ran");
					if (act.revoked) bad(name(rec) + " revoked task step ran");
					stepHooks(rec, act, cx);
					act.inFlight = false;
					if (pick(spec.pStepThrow)) throw token("cstep", rec, act, false);
					return v + 1;
				});
			}
			return v;
		} finally {
			act.done = true;
		}
	}
	function depOf(rec: any) {
		const sib = sibling(rec);
		return sib ? sib.node : SENDERS[rec.spec.reads[0]];
	}
	function create(spec: any, owner: any, ownerAct: any, cx: any) {
		const rec = newRec(spec, owner, ownerAct);
		try {
			switch (spec.kind) {
				case "effect":
					rec.node = cx.effect((e: any) => { rec.node = e; ownerBody(rec, e); });
					break;
				case "spawn":
					rec.node = cx.spawn((s: any) => { rec.node = s._node; ownerBody(rec, s); });
					break;
				case "compute":
					rec.node = cx.compute((k: any) => { rec.node = k; return computeBody(rec, k, false); });
					break;
				case "task":
					rec.node = cx.task((k: any) => { rec.node = k._node; return computeBody(rec, k, true); });
					break;
				case "sub":
					rec.node = cx.subscribe(depOf(rec), (val: any) => {
						const act = beginAct(rec, null);
						if (pick(spec.pThrow)) throw token("sub", rec, act);
						return val;
					});
					break;
				case "nroot": {
					/* whoever made a nested root disposes it (basics.md Root): a cleanup
					 * of the run that made it, registered first, as its fn may throw */
					const k = ownerAct.cleanups.length;
					ownerAct.cleanups.push(0);
					cx.cleanup(() => {
						ev(owner, "nroot-dispose cleanup " + ownerAct.n + "." + k);
						cleanupChecks(owner, ownerAct, k);
						if (rec.node !== void 0) cx.dispose(rec.node);
					});
					rec.node = cx.root((r: any) => { rec.node = r; ownerBody(rec, r); });
					break;
				}
			}
		} catch (e) {
			if (rec.node === void 0) rec.failedCreate = true;
			throw e;
		}
		return rec;
	}

	/* ---- posts ---- */
	const posts: any[] = [];
	let failedThisOp: any = null;
	let chWrites = 0;
	function earlierEnded(p: any, what: string) {
		for (const q of posts) {
			if (q.id >= p.id) break;
			if (!q.thrown && !q.ended) bad("post#" + p.id + " " + what + " before post#" + q.id + " ended");
		}
	}
	function endPost(p: any, failed: any) {
		if (p.ended) bad("post#" + p.id + " ended twice");
		p.ended = true;
		if (failed) {
			failed.state = "post";
			failedThisOp = failed;
		}
		if (trace) log.push("   post#" + p.id + (failed ? " failed with " + failed : " settled"));
		/* the next post's answer, if it came before its turn, ends it now */
		const next = posts.find((q: any) => !q.thrown && !q.ended);
		if (next && next.early) endPost(next, next.early.failed);
	}
	/* an answer that ends a post: at once in its turn, else when its turn comes */
	function endOnTurn(p: any, failed: any) {
		if (posts.every((q: any) => q.id >= p.id || q.thrown || q.ended)) endPost(p, failed);
		else p.early = { failed };
	}
	function postStep(p: any, pc: any, left: number) {
		const viaSetup = pick(0.6);
		const callbacks = pick(0.7);
		const rejecter = callbacks && pick(0.6) ? (pick(0.5) ? 0 : 1) : -1;
		const onResolve = (v: any) => {
			if (trace) log.push("   post#" + p.id + " step left " + left);
			if (p.ended) bad("post#" + p.id + " stepped after it ended");
			earlierEnded(p, "stepped");
			if (pick(0.6)) { chWrites++; pc.set(CH, (v: number) => v + 1); }
			if (pick(0.2)) bump(pc);
			if (pick(p.pStepThrow)) { const t = token("postfail", null, null, false); endPost(p, t); throw t; }
			if (left > 1) return postStep(p, pc, left - 1);
			endPost(p, null);
			return v;
		};
		const onReject = (err: any) => {
			if (trace) log.push("   post#" + p.id + " onReject");
			if (p.ended) bad("post#" + p.id + " stepped after it ended");
			earlierEnded(p, "took its answer");
			const t = tokens.get(err && err.error);
			if (!t || t.state !== "post-req") bad("post#" + p.id + " onReject got " + String(err && err.error));
			if (t) t.state = "taken";
			if (rejecter === 0) { endPost(p, null); return; }
			const n = token("postfail", null, null, false);
			endPost(p, n);
			throw n;
		};
		p.req = { callbacks, rejecter };
		if (viaSetup) {
			let sent = false;
			pc.suspend((res: any, rej: any) => {
				if (trace) log.push("   post#" + p.id + " sends");
				if (sent) bad("post#" + p.id + " request sent twice");
				sent = true;
				earlierEnded(p, "sent its request");
				const d = thenable(null, null, p);
				d.thenable.then(res, rej);
			}, callbacks ? onResolve : void 0, rejecter >= 0 ? onReject : void 0);
		} else {
			const d = thenable(null, null, p);
			pc.suspend(d.thenable, callbacks ? onResolve : void 0, rejecter >= 0 ? onReject : void 0);
		}
	}
	function makePost(cx: any, rec: any, act: any) {
		const p: any = { id: posts.length, ended: false, thrown: false, pStepThrow: prob(), req: null };
		posts.push(p);
		const shape = R();
		const pThrowFn = pick(0.15);
		if (trace) log.push("   post#" + p.id + " by " + name(rec));
		cx.post(CH, (pc: any) => {
			if (pick(0.7)) { chWrites++; pc.set(CH, (v: number) => v + 1); }
			if (pick(0.2)) bump(pc);
			if (pThrowFn) {
				p.thrown = true;
				throw token(rec ? "fn" : "postfn", rec, act);
			}
			if (shape < 0.3) { endPost(p, null); return; }
			postStep(p, pc, 1 + ri(2));
		});
	}

	/* ---- the caller ---- */
	function caller(e: any, what: string) {
		if (!(e instanceof Defect)) {
			bad(what + ": caller got a non-Defect: " + String(e && (e.message || e)));
			return;
		}
		const list = [e];
		if (e.inner !== null) {
			if (!Array.isArray(e.inner) || e.inner.length === 0) bad(what + ": inner is empty, not null");
			for (const d of e.inner) {
				list.push(d);
				if (!(d instanceof Defect)) bad(what + ": inner holds a non-Defect");
				else if (d.inner !== null) bad(what + ": an inner Defect has inner");
			}
		}
		const seen = new Set();
		for (const d of list) {
			if (d instanceof Defect && d.type !== Defect.Panic) bad(what + ": caller got type " + d.type + ", not a panic");
			const t = tokens.get(d && d.error);
			if (!t) {
				if (!legit(d)) bad(what + ": caller got a foreign error: " + String(d && d.error && (d.error.message || d.error)));
				continue;
			}
			if (seen.has(t)) bad(what + ": " + t + " twice in one Defect");
			seen.add(t);
			if (t.state === "post") bad(what + ": a post's failure " + t + " reached the caller");
			else if (t.state === "live" || t.shared) t.state = "done";
			else bad(what + ": caller got " + t + " already " + t.state);
		}
	}

	const roots: any[] = [];
	const kept: any[] = [];
	function makeRoot() {
		const spec = gen("root", 0);
		const rec = newRec(spec, null, null);
		roots.push(rec);
		op("root", () => {
			c.root((r: any) => { rec.node = r; ownerBody(rec, r); });
		});
		if (rec.node === void 0) rec.failedCreate = true;
	}
	function check(what: string) {
		for (const rec of recs) {
			if (rec.dead) continue;
			if (gone(rec)) {
				rec.dead = true;
				for (const a of rec.acts) {
					a.cleanups.forEach((n: number, k: number) => { if (n !== 1) bad(what + ": disposed " + name(rec) + " ran cleanup " + a.n + "." + k + " " + n + " times"); });
					a.finals.forEach((n: number, k: number) => { if (n !== 1) bad(what + ": disposed " + name(rec) + " ran deferred fn " + a.n + "." + k + " " + n + " times"); });
				}
				continue;
			}
			/* a run that ended has run its deferred fns (errors.md c.defer()) */
			const a = cur(rec);
			if (a && a.done && !a.inFlight && !a.revoked && !a.blind) {
				a.finals.forEach((n: number, k: number) => { if (n !== 1) bad(what + ": " + name(rec) + " run " + a.n + " ended without deferred fn " + k + " (" + n + ")"); });
				a.revokes.forEach((n: number, k: number) => { if (n !== 0) bad(what + ": " + name(rec) + " run " + a.n + " settled and ran revoke hook " + k); });
			}
		}
		if (CH) {
			const err = c.error(CH);
			if (err !== null) {
				const t = tokens.get(err.error);
				if (!t || (t.state !== "post" && t.state !== "taken")) bad(what + ": the channel holds " + String(t || (err.error && (err.error.message || err.error))) + ", not a post's failure");
			}
			if (failedThisOp && chWrites === 0 && (err === null || err.error !== failedThisOp)) bad(what + ": the channel holds " + (err && tokens.get(err.error)) + ", not the failure " + failedThisOp);
		}
	}
	function op(what: string, fn: () => void) {
		if (trace) log.push("== " + what);
		opName = what;
		failedThisOp = null;
		chWrites = 0;
		try {
			fn();
		} catch (e) {
			caller(e, what);
		}
		check(what);
	}
	const live = () => recs.filter((r) => !r.dead && r.node !== void 0);
	function answer(d: any, rej: boolean, late: boolean) {
		const what = (late ? "late " : "") + (rej ? "reject " : "resolve ") + (d.post ? "post#" + d.post.id : name(d.owner));
		if (d.post) {
			const p = d.post;
			if (rej) {
				const t = token("postrej", null, null, false);
				/* without onReject the rejection fails the post */
				if (p.req && p.req.rejecter >= 0) t.state = "post-req";
				else { op(what, () => { endOnTurn(p, t); d.rej(t); }); return; }
				op(what, () => d.rej(t));
			} else if (p.req && !p.req.callbacks) {
				op(what, () => { endOnTurn(p, null); d.res(1); });
			} else {
				op(what, () => d.res(1));
			}
			return;
		}
		const isLive = cur(d.owner) === d.act && !d.owner.dead && !gone(d.owner) && !d.act.revoked;
		if (rej) {
			const t = token("reject", d.owner, d.act, isLive && d.owner.kind === "spawn");
			if (isLive) d.act.inFlight = false;
			op(what, () => d.rej(t));
		} else {
			op(what, () => d.res(1));
		}
	}

	makeRoot();
	if (pick(0.5)) makeRoot();
	const pRefresh = opts.busy ? 0.18 : 0.08;
	for (let i = 0; i < steps; i++) {
		let r = R();
		if (r < 0.3) {
			const s = ri(S.length);
			op("set S" + s, () => c.set(S[s], (v: number) => v + 1));
		} else if (r < 0.36) {
			const a = ri(S.length), b = ri(S.length);
			op("batch S" + a + " S" + b, () => c.batch(() => { c.set(S[a], (v: number) => v + 1); c.set(S[b], (v: number) => v + 1); }));
		} else if (r < 0.56) {
			if (pend.length === 0) continue;
			const d = pend.splice(ri(pend.length), 1)[0];
			answer(d, pick(0.25), false);
		} else if (r < 0.56 + pRefresh) {
			const l = live().filter((r) => r.kind !== "root" && r.kind !== "nroot");
			if (!l.length) continue;
			const t = l[ri(l.length)];
			if (t.kind === "task" && pick(0.4)) writeTask(t);
			else op("refresh " + name(t), () => c.refresh(t.node));
		} else if (r < 0.74) {
			const l = live();
			if (!l.length) continue;
			const t = l[ri(l.length)];
			if (t.kind === "compute" || t.kind === "task") disposedSender = true;
			op("dispose " + name(t), () => c.dispose(t.node));
			if (!gone(t)) bad("dispose " + name(t) + " left it alive");
		} else if (r < 0.79) {
			makeRoot();
		} else if (r < 0.88 && CH) {
			if (pick(0.75)) {
				op("post", () => makePost(c, null, null));
			} else {
				op("set CH", () => c.set(CH, (v: number) => v + 10));
				if (c.error(CH) !== null && failedThisOp === null) bad("a plain write left the channel's error " + tokens.get(c.error(CH).error));
			}
		} else if (r < 0.95 && kept.length && !opts.noKept) {
			keptOp(kept[ri(kept.length)]);
		}
	}
	/* c.set(task, v) takes the place of a load in flight: the run is revoked
	 * and torn down, and its c ends (async.md Task, "A task's or spawn's c
	 * belongs to one run"); on a settled task it is a value, and ends nothing */
	function writeTask(t: any) {
		const act = cur(t);
		const replaces = t.node.is(Status.Loading);
		if (replaces && act) act.replacing = true;
		op("write " + name(t) + (replaces ? " in flight" : ""), () => c.set(t.node, 100 + ri(5)));
		if (!replaces || !act) return;
		act.replacing = false;
		act.revokes.forEach((n: number, k: number) => { if (n !== 1) bad(name(t) + " write in flight left revoke hook " + k + " at " + n); });
		act.finals.forEach((n: number, k: number) => { if (n !== 1) bad(name(t) + " write in flight left deferred fn " + k + " at " + n); });
		act.cleanups.forEach((n: number, k: number) => { if (n !== 1) bad(name(t) + " write in flight left cleanup " + k + " at " + n); });
		if (act.ctx.version() !== -1) bad(name(t) + " write in flight left its run's c live");
		act.inFlight = false;
		act.revoked = true;
	}
	function keptOp(k: any) {
		const async = k.rec.kind === "spawn" || k.rec.kind === "task";
		/* a task's or a spawn's context ends with its run; an effect's c is the node */
		const ended = async ? k.cx._node === null : gone(k.rec);
		/* what an ended task's or spawn's context throws from every method but peek() and version() */
		const isEnded = (e: any) => e !== null && !(e instanceof Defect) && String(e.message).indexOf("ended") !== -1;
		const act = async ? k.act : cur(k.rec);
		if (trace) log.push("== kept " + name(k.rec) + " run " + act.n + (ended ? " ended" : " live"));
		opName = "kept " + name(k.rec);
		const r2 = R();
		failedThisOp = null;
		chWrites = 0;
		if (r2 < 0.3) {
			/* a cleanup through a kept context: ENDED once a task's or a spawn's
			 * has ended, at once on a disposed effect, else it joins the run */
			let ran = 0;
			let threw: any = null;
			const idx = act.cleanups.length;
			if (!ended) act.cleanups.push(0);
			try {
				k.cx.cleanup(() => { ran++; if (!ended) { ev(k.rec, "kept cleanup"); cleanupChecks(k.rec, act, idx); } });
			} catch (e) { threw = e; }
			if (ended && async) {
				if (!isEnded(threw)) bad("kept cleanup on an ended context of " + name(k.rec) + (threw === null ? " did not throw" : " threw " + (threw.message || threw)));
				if (ran !== 0) bad("kept cleanup on an ended context of " + name(k.rec) + " ran " + ran + " times");
			} else {
				if (threw !== null) bad("kept cleanup threw: " + (threw.message || threw));
				if (ended && ran !== 1) bad("kept cleanup on a disposed " + name(k.rec) + " ran " + ran + " times at once");
				if (!ended && ran !== 0) bad("kept cleanup on a live context of " + name(k.rec) + " ran at once");
			}
		} else if (r2 < 0.45) {
			const v = k.cx.version();
			if (ended && v !== -1) bad("kept version on an ended context of " + name(k.rec) + " gave " + v);
			if (!ended && v !== act.ver) bad("kept version on a live context of " + name(k.rec) + " gave " + v + ", run was " + act.ver);
		} else if (r2 < 0.7) {
			if (!k.rec.spec.canWrite) return;
			let threw: any = null;
			try { k.cx.set(S[NS], (v: number) => v + 1); } catch (e) { threw = e; }
			if (ended) {
				if (threw === null) bad("kept set on an ended context of " + name(k.rec) + " did not throw");
				else if (threw instanceof Defect) caller(threw, "kept set");
				else if (String(threw.message).indexOf("ended") === -1) bad("kept set threw " + (threw.message || threw));
			} else if (threw !== null) {
				caller(threw, "kept set");
			}
			check("kept set");
		} else if (r2 < 0.85 && async && !act.blind && (ended || !act.revoked)) {
			/* (a run revoked but not yet torn down, a lazy task's, is neither settled
			 * nor ended: the guide doesn't say what a revoke hook added then does) */
			/* a revoke hook: ENDED once ended, joins a run in flight, dropped once it settled */
			let ran = 0;
			let threw: any = null;
			const inFlight = !ended && loading(act);
			const idx = inFlight ? act.revokes.length : -1;
			if (inFlight) act.revokes.push(0);
			try {
				k.cx.revoke(() => {
					ran++;
					if (ended) return;
					ev(k.rec, "kept revoke");
					if (!inFlight) { bad("kept revoke hook on a settled run of " + name(k.rec) + " ran"); return; }
					act.revokes[idx]++;
					if (!act.inFlight && !act.revoked) bad(name(k.rec) + " kept revoke hook ran for a run that settled");
					act.revoked = true;
				});
			} catch (e) { threw = e; }
			if (ended) {
				if (!isEnded(threw)) bad("kept revoke on an ended context of " + name(k.rec) + (threw === null ? " did not throw" : " threw " + (threw.message || threw)));
				if (ran !== 0) bad("kept revoke on an ended context of " + name(k.rec) + " ran " + ran + " times");
			} else {
				if (threw !== null) bad("kept revoke threw: " + (threw.message || threw));
				if (ran !== 0) bad("kept revoke on a live context of " + name(k.rec) + " ran at once");
			}
		} else if (ended) {
			/* a deferred fn: ENDED on an ended task's or spawn's context, at once on a disposed effect */
			let ran = 0;
			let threw: any = null;
			try { k.cx.defer(() => { ran++; }); } catch (e) { threw = e; }
			if (async) {
				if (!isEnded(threw)) bad("kept defer on an ended context of " + name(k.rec) + (threw === null ? " did not throw" : " threw " + (threw.message || threw)));
				if (ran !== 0) bad("kept defer on an ended context of " + name(k.rec) + " ran " + ran + " times");
			} else {
				if (threw !== null) bad("kept defer threw: " + (threw.message || threw));
				if (ran !== 1) bad("kept defer on a disposed " + name(k.rec) + " ran " + ran + " times at once");
			}
		}
	}
	/* end: dispose every root, then answer what is left */
	opName = "end";
	for (const rec of roots) {
		if (rec.node !== void 0 && !gone(rec)) {
			op("final dispose " + name(rec), () => c.dispose(rec.node));
			if (!gone(rec)) bad("final dispose " + name(rec) + " left it alive");
		}
	}
	for (let round = 0; round < 50 && pend.length; round++) {
		for (const d of pend.splice(0)) answer(d, false, true);
	}
	if (pend.length) bad("end: thenables still asked for after 50 rounds");
	for (const rec of recs) {
		if (!rec.dead && !rec.failedCreate) bad("end: " + name(rec) + " not disposed");
		if (rec.node && opts.fields !== false) {
			const n = rec.node;
			if (n._owned != null && n._owned.length) bad("end: " + name(rec) + " keeps _owned");
			for (const f of ["_deps", "_dep1", "_hooks", "_owner", "_fib", "_fn"]) {
				if (n[f] != null) bad("end: " + name(rec) + " keeps " + f);
			}
		}
	}
	for (const s of SENDERS) {
		if (s._sub1 !== null) bad("end: a " + (s === CH ? "channel" : "signal") + " keeps _sub1");
		if (s._subs !== null && s._subs.length) bad("end: a " + (s === CH ? "channel" : "signal") + " keeps " + s._subs.length / 2 + " subs");
	}
	for (const p of posts) {
		if (!p.thrown && !p.ended) bad("end: post#" + p.id + " never ended");
	}
	if (CH && CH.is(Status.Loading)) bad("end: the channel is still loading");
	for (const [, t] of tokens) {
		if (t.must && t.state === "live") bad("end: " + t + " never reached a handler or the caller");
	}
	if (trace) for (const r of recs) log.push("rec " + name(r) + " owner " + name(r.owner) + " reads " + JSON.stringify(r.spec.reads) + " comp " + r.spec.comp + " shield " + r.spec.shield + " steps " + r.spec.steps + " rec " + JSON.stringify(r.spec.recovers));
	return { V, log };
}

/** Runs `count` seeds from `from` with `opts`: the failing seeds, each with its first violations. */
function sweep(from: number, count: number, opts: object) {
	const fails: string[] = [];
	for (let s = from; s < from + count; s++) {
		let v: string[];
		try {
			v = runSeed(s, { ...opts }).V;
		} catch (e) {
			v = ["the fuzzer threw: " + (e && e.stack)];
		}
		if (v.length) {
			fails.push("seed " + s + ": " + v.slice(0, 2).join(" | "));
		}
	}
	return fails;
}

const SEEDS = 1500;

describeSrc("lifecycle fuzzer", () => {
	test("plain: trees, teardown, shields and errors", () => {
		expect(sweep(1, SEEDS, {})).toEqual([]);
	});

	test("busy: posts, and runs that refresh, dispose and post", () => {
		expect(sweep(1, SEEDS, { posts: true, busy: true })).toEqual([]);
	});

	test("everything: posts, nested roots and kept contexts", () => {
		expect(sweep(1, SEEDS, { posts: true, steps: 45 })).toEqual([]);
	});
});
