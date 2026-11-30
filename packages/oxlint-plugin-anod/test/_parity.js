/**
 * Runs a snippet against anod's development build and says which of its
 * checks threw: "inside", "outer", "outside", or null.
 */
const DEV_ERRORS = {
	inside: "Cannot use the global c inside a callback anod runs",
	outer: "Cannot use an outer context inside an inner run",
	outside: "Cannot use a root's or a scope's context from a run outside its tree",
};

function find(err, seen = new Set()) {
	if (err == null || typeof err !== "object" || seen.has(err)) {
		return null;
	}
	seen.add(err);
	const msg = String(err.message || "");
	for (const [k, v] of Object.entries(DEV_ERRORS)) if (msg.includes(v)) return k;
	for (const key of ["error", "cause"]) {
		const r = find(err[key], seen);
		if (r) return r;
	}
	if (Array.isArray(err.inner)) for (const e of err.inner) {
		const r = find(e, seen);
		if (r) return r;
	}
	return null;
}

/**
 * @param {any} anod The module.
 * @param {string} code Code that imports c from "anod", in plain JS.
 * @returns {string | null}
 */
export function devThrows(anod, code) {
	const body = code.replace(/^\s*import[^;]*;\s*/gm, "");
	const found = [];
	const prev = globalThis.reportError;
	const fn = new Function("c", "Mode", "found", body);
	try {
		fn(anod.c, anod.Mode, found);
	} catch (err) {
		const k = find(err);
		if (k) return k;
		if (!(err && typeof err === "object")) throw err;
	}
	for (const f of found) {
		const k = find(f);
		if (k) return k;
	}
	return null;
}
