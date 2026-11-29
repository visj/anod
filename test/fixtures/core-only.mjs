/**
 * Runs the sync engine alone, from the module URL in argv[2] (anod/core,
 * src or dist), through the paths that sit next to the async runtime's
 * hooks: errors, recover, fatal, forced disposal, guards, writable
 * computes, finalizers. The async runtime is never loaded, so a hook the
 * engine reached would throw on the null. Prints "ok" or the error.
 */
const { c, signal, root, Defect } = await import(process.argv[2]);

function check(cond, what) {
	if (!cond) {
		throw new Error("failed: " + what);
	}
}

try {
	check(c.task === void 0 && c.spawn === void 0 && c.post === void 0, "no async methods");

	let s = signal(1);
	let log = [];
	let d = c.compute((cx) => cx.get(s) * 2);
	let w = c.compute((cx) => cx.get(s) + 1);
	let r = root((cx) => {
		cx.effect((ex) => {
			log.push(ex.get(d));
			ex.cleanup(() => log.push("cleanup"));
		});
		cx.subscribe(d, (v) => log.push("sub " + v));
	});
	c.set(s, 2);
	check(c.peek(d) === 4, "compute");
	c.set(w, 10);
	check(c.peek(w) === 10, "writable compute");
	c.batch(() => {
		c.set(s, 3);
		c.set(s, 4);
	});
	check(c.peek(d) === 8, "batch");
	check(c.loading(d) === false && c.error(d) === null, "loading, error");

	/* A failing compute, a refused one, and an effect that recovers. */
	let bad = c.compute((cx) => {
		if (cx.get(s) > 4) {
			throw new Error("boom");
		}
		return cx.get(s);
	});
	let refused = c.compute((cx) => cx.refuse("no"));
	let caught = [];
	root((cx) => {
		cx.recover((err) => caught.push(err.type));
		cx.effect((ex) => {
			ex.get(bad);
		});
	});
	c.set(s, 5);
	check(c.error(bad) instanceof Defect, "error");
	check(c.error(refused).type === Defect.Refuse, "refuse");
	check(caught.length === 1, "recover");

	/* A finalizer, a guard, and an effect that ends its tree. */
	let fin = [];
	let f = root((cx) => {
		cx.effect((ex) => {
			ex.get(s);
			ex.finalize(() => fin.push("fin"));
		});
	});
	c.dispose(f);
	check(fin.length === 1, "finalize");

	let g = signal(0);
	let guarded = c.compute((cx) => {
		cx.guard((gx) => gx.set(g, 1));
		return cx.get(s);
	});
	check(c.peek(g) === 1 && c.peek(guarded) === 5, "guard");

	let fatal = false;
	try {
		root((cx) => {
			cx.effect((ex) => {
				ex.fatal(new Error("fatal"));
			});
		});
	} catch (err) {
		fatal = true;
	}
	check(fatal, "fatal");

	/* Forced and plain disposal, and a refresh. */
	c.refresh(d);
	c.dispose(r, true);
	c.dispose(d);
	c.set(s, 6);
	check(log.includes("cleanup"), "dispose");
	console.log("ok");
} catch (err) {
	console.log(String(err && err.stack || err));
}
