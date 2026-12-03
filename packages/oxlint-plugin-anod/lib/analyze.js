/**
 * The analysis behind every rule. It works out, for one file:
 *
 * - Which values are anod contexts: the global `c` imported from anod,
 *   the context each run's fn is given, and every alias of either
 *   (`const alias = c`, `c as RootContext`, `cond ? a : b`, a parameter
 *   of a local helper that is passed one).
 * - Which run each function executes in. A fn given to c.effect() is a
 *   run of its own. A cleanup runs as the node it was registered on. A
 *   fn given to forEach(), c.batch() or an unknown function runs where
 *   it was made. A fn given to setTimeout() or addEventListener() runs
 *   later, outside any run. A named helper runs wherever it is called,
 *   so what it uses is checked at each call site.
 * - Where a context is used in a run it doesn't belong to: the rules
 *   of the development build (INSIDE, OUTER, OUTSIDE), plus the
 *   pitfalls no runtime check can see.
 *
 * Flow-insensitive: a variable holds every value assigned to it anywhere.
 * A use is wrong only if it is wrong for every run it may execute in, so
 * the analysis errs toward silence where it can't tell.
 */

/** Where the global c comes from, unless settings.anod.modules says. */
const DEFAULT_MODULES = ["anod", "anod/core", "anod/async", "anod/dom", "anod/internal"];

/** Methods the development build doesn't check: they work anywhere. */
const UNCHECKED = new Set(["peek", "is", "version"]);

/** Methods that make a node owned by the context's node. */
const OWNED = new Set([
	"compute", "draft", "effect", "task", "spawn", "subscribe",
	"html", "text", "show", "prop", "attr", "style", "class",
	"each", "match", "when", "on", "submit", "model",
]);

/** Every method a context has, for the detached-method rule. */
const METHODS = new Set([
	"peek", "set", "touch", "batch", "loading", "error", "cleanup", "is",
	"refresh", "dispose", "version", "get", "signal", "root",
	"equal", "reject", "pending", "defer", "recover", "compute", "draft", "effect",
	"subscribe", "task", "spawn", "post", "channel", "suspend",
	"shield", "revoke", "mount", "el", "text", "html", "show", "prop",
	"attr", "style", "class", "on", "submit", "model", "each", "match", "when",
]);

/** The contexts that have a method, where only some do. */
const AVAILABLE = {
	suspend: new Set(["task", "spawn", "post"]),
	recover: new Set(["root", "scope", "effect", "spawn"]),
	cleanup: new Set(["root", "scope", "effect", "compute", "task", "spawn"]),
	defer: new Set(["effect", "compute", "task", "spawn"]),
	reject: new Set(["compute", "task"]),
	pending: new Set(["compute"]),
	equal: new Set(["compute", "task"]),
	shield: new Set(["effect", "task", "spawn"]),
	revoke: new Set(["task", "spawn"]),
};

/**
 * The calls that decide how a run goes on, and the contexts they do it
 * in: what follows them in the same fn still runs, and does no good.
 */
const TERMINAL = {
	reject: new Set(["compute", "task"]),
	pending: new Set(["compute"]),
	suspend: new Set(["task", "spawn", "post"]),
};

/** Loops: the end of a loop's body runs it again. */
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

/** What each kind of context is called in messages. */
const KIND_NAMES = {
	global: "the global c",
	root: "a root's context",
	scope: "a scope's context",
	effect: "an effect's context",
	compute: "a compute's context",
	task: "a task's context",
	spawn: "a spawn's context",
	post: "a post's context",
};

/** A root's and a scope's context is for code anywhere in its tree. */
const ROOT_LIKE = new Set(["root", "scope"]);

/** The kinds of context whose node owns: a root made through one has it as its owner. */
const OWNER_KINDS = new Set(["root", "scope", "effect", "spawn"]);

/** Runs that may not be async: their context ends with their fn. */
const SYNC_KINDS = new Set(["root", "scope", "effect", "compute"]);

/** Nodes that wrap an expression and give it back as it is. */
const WRAPPERS = new Set(["ParenthesizedExpression", "TSAsExpression", "TSNonNullExpression", "TSSatisfiesExpression", "TSTypeAssertion", "ChainExpression"]);

/** Array methods that call their fn before they return. */
const SYNC_METHODS = new Set([
	"forEach", "map", "filter", "reduce", "reduceRight", "some", "every",
	"find", "findIndex", "findLast", "findLastIndex", "flatMap", "sort",
	"toSorted",
]);

/** Functions that call their fn later, outside any run. */
const DEFERRED_FUNCTIONS = new Set([
	"setTimeout", "setInterval", "setImmediate", "queueMicrotask",
	"requestAnimationFrame", "requestIdleCallback",
]);

/** Methods that call their fn later, outside any run. */
const DEFERRED_METHODS = new Set([
	"then", "catch", "finally", "addEventListener", "nextTick",
]);

/** The global c. */
const GLOBAL = { t: "global", kind: "global" };

/** A namespace import of anod: its `c` is the global c. */
const NAMESPACE = { t: "ns" };

/** The run of code outside any run: a module's top level, a listener. */
const IDLE = { t: "idle" };

/** Code after an await: outside the run it was written in. */
const AFTER = { t: "after" };

/** Per file, the analysis every rule shares. */
let CACHE = null;

/**
 * @param {any} context An oxlint rule context.
 * @returns {Analysis}
 */
export function analyze(context) {
	const sc = context.sourceCode;
	const filename = context.filename;
	if (CACHE !== null && CACHE.ast === sc.ast && CACHE.text === sc.text && CACHE.filename === filename) {
		return CACHE.analysis;
	}
	const settings = (context.settings && context.settings.anod) || {};
	const analysis = new Analysis(sc, settings);
	CACHE = { ast: sc.ast, text: sc.text, filename, analysis };
	return analysis;
}

/** Strips what doesn't change a value: parentheses and TS casts. */
function unwrap(node) {
	while (node) {
		switch (node.type) {
			case "TSAsExpression":
			case "TSSatisfiesExpression":
			case "TSNonNullExpression":
			case "TSTypeAssertion":
			case "TSInstantiationExpression":
			case "ParenthesizedExpression":
			case "ChainExpression":
				node = node.expression;
				break;
			default:
				return node;
		}
	}
	return node;
}

function isFunction(node) {
	return node != null && (
		node.type === "ArrowFunctionExpression" ||
		node.type === "FunctionExpression" ||
		node.type === "FunctionDeclaration"
	);
}

/** The name of a member's property, if it is known. */
function propName(member) {
	if (!member.computed) {
		return member.property.type === "Identifier" || member.property.type === "PrivateIdentifier"
			? member.property.name
			: null;
	}
	const p = member.property;
	if (p.type === "Literal" && typeof p.value === "string") return p.value;
	if (p.type === "TemplateLiteral" && p.expressions.length === 0) return p.quasis[0].value.cooked;
	return null;
}

/** Where a node starts and ends: oxlint has start/end, ESLint range. */
function begin(node) {
	return node.range ? node.range[0] : node.start;
}

function finish(node) {
	return node.range ? node.range[1] : node.end;
}

/** Whether a node is the callee of the call that is its parent. */
function isCallee(node) {
	let child = node;
	let parent = node.parent;
	while (parent && (parent.type === "ChainExpression" || parent.type === "ParenthesizedExpression" ||
		parent.type === "TSNonNullExpression")) {
		child = parent;
		parent = parent.parent;
	}
	return parent != null && (parent.type === "CallExpression" || parent.type === "NewExpression") && parent.callee === child;
}

/** Whether the value set holds a context. */
function hasContext(vals) {
	for (const v of vals) if (v.t === "global" || v.t === "ctx") return true;
	return false;
}

function contexts(vals) {
	const out = [];
	for (const v of vals) if (v.t === "global" || v.t === "ctx") out.push(v);
	return out;
}

class FnInfo {
	constructor(node, parent) {
		this.node = node;
		/** The function this one is written in, null at the top level. */
		this.parent = parent;
		/**
		 * run: a run of its own (kind); hook: a cleanup, deferred fn or
		 * recover handler, run as its node; sync: called where it was made; step: a suspend's
		 * continuation, part of the run; idle: called later, outside any
		 * run; plain: called wherever it is called (a helper).
		 * @type {string}
		 */
		this.role = "plain";
		/** For a run, what kind. */
		this.kind = null;
		/** The context values the run or hook was made through. */
		this.receivers = new Set();
		/** For a run, the context its fn is given. */
		this.ctx = null;
		/** For a run, which parameter is its context. */
		this.ctxIndex = -1;
		/** For a helper, what the code calling it must allow (Req). */
		this.reqs = [];
		this.reqKeys = new Set();
		/** For a helper, which of its parameters it calls: { param, deferred }. */
		this.calls = [];
		/** The awaits written in this function, and its loops. */
		this.awaits = [];
		this.loops = [];
		/** Why it is idle: the call that defers it. */
		this.deferred = false;
		this.name = fnName(node);
	}
}

/** A name for a function, for messages. */
function fnName(node) {
	if (node.id && node.id.name) return node.id.name;
	const p = node.parent;
	if (p && p.type === "VariableDeclarator" && p.id.type === "Identifier") return p.id.name;
	if (p && p.type === "AssignmentExpression" && p.left.type === "Identifier") return p.left.name;
	if (p && (p.type === "Property" || p.type === "MethodDefinition" || p.type === "PropertyDefinition") && p.key && p.key.type === "Identifier") return p.key.name;
	return null;
}

export class Analysis {
	constructor(sourceCode, settings) {
		this.sc = sourceCode;
		this.modules = new Set(settings.modules || DEFAULT_MODULES);
		this.deferredFunctions = new Set([...DEFERRED_FUNCTIONS, ...(settings.deferredFunctions || [])]);
		this.deferredMethods = new Set([...DEFERRED_METHODS, ...(settings.deferredMethods || [])]);
		/** Binding identifier -> Variable, and reference identifier -> Variable. */
		this.declVar = new Map();
		this.refVar = new Map();
		/** Variable -> Set of values. */
		this.vals = new Map();
		/** Function node -> FnInfo. */
		this.fns = new Map();
		/** Call node -> handle value. */
		this.handles = new Map();
		/** Every node of interest, with the FnInfo it is written in. */
		this.calls = [];
		this.members = [];
		this.declarators = [];
		this.assignments = [];
		this.returns = [];
		this.diagnostics = [];
		this.reported = new Set();
		this.collect();
		this.flow();
		this.check();
	}

	/* ---------------------------------------------------------------- */
	/* Collect                                                          */
	/* ---------------------------------------------------------------- */

	collect() {
		const sm = this.sc.scopeManager;
		for (const scope of sm.scopes) {
			for (const v of scope.variables) {
				for (const def of v.defs) {
					if (def.name) this.declVar.set(def.name, v);
				}
			}
			for (const ref of scope.references) {
				if (ref.resolved) this.refVar.set(ref.identifier, ref.resolved);
			}
		}
		const keys = this.sc.visitorKeys;
		const walk = (node, fn) => {
			let info = fn;
			switch (node.type) {
				case "FunctionDeclaration":
				case "FunctionExpression":
				case "ArrowFunctionExpression":
					info = new FnInfo(node, fn);
					this.fns.set(node, info);
					break;
				case "CallExpression":
				case "NewExpression":
					this.calls.push({ node, fn });
					break;
				case "MemberExpression":
					this.members.push({ node, fn });
					break;
				case "VariableDeclarator":
					this.declarators.push({ node, fn });
					break;
				case "AssignmentExpression":
					this.assignments.push({ node, fn });
					break;
				case "ReturnStatement":
					this.returns.push({ node, fn });
					break;
				case "ImportDeclaration":
					this.importDecl(node);
					break;
				case "AwaitExpression":
					if (fn) fn.awaits.push(node);
					break;
				case "ForOfStatement":
					if (fn && node.await) fn.awaits.push(node);
					if (fn) fn.loops.push(node);
					break;
				case "ForStatement":
				case "ForInStatement":
				case "WhileStatement":
				case "DoWhileStatement":
					if (fn) fn.loops.push(node);
					break;
			}
			if (info !== fn && node.type === "ArrowFunctionExpression" && node.expression) {
				this.returns.push({ node: { type: "ReturnStatement", argument: node.body }, fn: info });
			}
			const ks = keys[node.type] || [];
			for (const k of ks) {
				const child = node[k];
				if (Array.isArray(child)) {
					for (const c of child) if (c && typeof c.type === "string") walk(c, info);
				} else if (child && typeof child.type === "string") {
					walk(child, info);
				}
			}
		};
		walk(this.sc.ast, null);
	}

	importDecl(node) {
		if (node.importKind === "type") return;
		if (!this.modules.has(node.source.value)) return;
		for (const s of node.specifiers) {
			if (s.importKind === "type") continue;
			const v = this.declVar.get(s.local);
			if (!v) continue;
			if (s.type === "ImportSpecifier") {
				const name = s.imported.type === "Identifier" ? s.imported.name : s.imported.value;
				if (name === "c") this.add(v, [GLOBAL]);
			} else if (s.type === "ImportNamespaceSpecifier") {
				this.add(v, [NAMESPACE]);
			}
		}
	}

	/* ---------------------------------------------------------------- */
	/* Values                                                           */
	/* ---------------------------------------------------------------- */

	add(variable, list) {
		let set = this.vals.get(variable);
		if (!set) {
			set = new Set();
			this.vals.set(variable, set);
		}
		let changed = false;
		for (const v of list) {
			if (!set.has(v)) {
				set.add(v);
				changed = true;
			}
		}
		return changed;
	}

	valsOfVar(variable) {
		return this.vals.get(variable) || new Set();
	}

	/** Every value an expression may have. */
	evaluate(node) {
		node = unwrap(node);
		if (!node) return [];
		switch (node.type) {
			case "Identifier": {
				const v = this.refVar.get(node) || this.declVar.get(node);
				return v ? [...this.valsOfVar(v)] : [];
			}
			case "MemberExpression": {
				const obj = this.evaluate(node.object);
				if (obj.includes(NAMESPACE) && propName(node) === "c") return [GLOBAL];
				return [];
			}
			case "ConditionalExpression":
				return [...this.evaluate(node.consequent), ...this.evaluate(node.alternate)];
			case "LogicalExpression":
				return [...this.evaluate(node.left), ...this.evaluate(node.right)];
			case "SequenceExpression":
				return this.evaluate(node.expressions[node.expressions.length - 1]);
			case "AssignmentExpression":
				return this.evaluate(node.right);
			case "FunctionExpression":
			case "ArrowFunctionExpression": {
				const info = this.fns.get(node);
				return info ? [this.fnValue(info)] : [];
			}
			case "CallExpression": {
				const h = this.handles.get(node);
				return h ? [h] : [];
			}
		}
		return [];
	}

	fnValue(info) {
		if (!info.value) info.value = { t: "fn", fn: info };
		return info.value;
	}

	/** Every context or function an expression holds, looking into literals. */
	contents(node) {
		node = unwrap(node);
		if (!node) return [];
		if (node.type === "ArrayExpression") {
			const out = [];
			for (const e of node.elements) if (e) out.push(...this.contents(e.type === "SpreadElement" ? e.argument : e));
			return out;
		}
		if (node.type === "ObjectExpression") {
			const out = [];
			for (const p of node.properties) {
				if (p.type === "SpreadElement") out.push(...this.contents(p.argument));
				else if (!p.method && p.kind === "init") out.push(...this.contents(p.value));
			}
			return out;
		}
		return this.evaluate(node);
	}

	/** The functions a callee expression may be. */
	calleeFns(node) {
		const out = [];
		for (const v of this.evaluate(node)) if (v.t === "fn") out.push(v.fn);
		const n = unwrap(node);
		if (n && n.type === "Identifier") {
			const variable = this.refVar.get(n);
			if (variable) {
				for (const def of variable.defs) {
					if (def.type === "FunctionName" && def.node && def.node.type === "FunctionDeclaration") {
						const info = this.fns.get(def.node);
						if (info && !out.includes(info)) out.push(info);
					}
				}
			}
		}
		return out;
	}

	/** The variable of a simple parameter. */
	paramVar(param) {
		if (!param) return null;
		if (param.type === "AssignmentPattern") param = param.left;
		if (param.type === "TSParameterProperty") param = param.parameter;
		if (param.type !== "Identifier") return null;
		return this.declVar.get(param) || null;
	}

	/* ---------------------------------------------------------------- */
	/* Flow: roles of functions, values of variables, to a fixed point   */
	/* ---------------------------------------------------------------- */

	flow() {
		for (const { fn: info } of this.fnsList()) {
			const node = info.node;
			const p = node.parent;
			if (p && p.type === "CallExpression" && unwrap(p.callee) === node) info.role = "sync";
		}
		let changed = true;
		let rounds = 0;
		while (changed && rounds++ < 50) {
			changed = false;
			for (const { node } of this.calls) if (this.flowCall(node)) changed = true;
			for (const { node } of this.declarators) {
				if (node.init && node.id.type === "Identifier") {
					const v = this.declVar.get(node.id);
					if (v && this.add(v, this.evaluate(node.init))) changed = true;
				}
			}
			for (const { node } of this.assignments) {
				if (node.left.type === "Identifier" && (node.operator === "=" || node.operator === "||=" || node.operator === "??=" || node.operator === "&&=")) {
					const v = this.refVar.get(node.left);
					if (v && this.add(v, this.evaluate(node.right))) changed = true;
				}
			}
			for (const info of this.fns.values()) {
				for (const param of info.node.params) {
					if (param.type === "AssignmentPattern" && param.left.type === "Identifier") {
						const v = this.declVar.get(param.left);
						if (v && this.add(v, this.evaluate(param.right))) changed = true;
					}
				}
			}
		}
	}

	*fnsList() {
		for (const fn of this.fns.values()) yield { fn };
	}

	/** Gives a role to a fn argument; true if anything changed. */
	setRole(arg, role, kind = null, receivers = [], ctxIndex = -1) {
		const node = unwrap(arg);
		if (!node) return false;
		let infos;
		if (isFunction(node)) {
			infos = [this.fns.get(node)];
		} else if (role === "run" || role === "hook") {
			infos = this.calleeFns(node);
		} else {
			return false;
		}
		let changed = false;
		for (const info of infos) {
			if (!info) continue;
			if (info.role !== role) {
				if (!isFunction(node) && info.role !== "plain") continue;
				info.role = role;
				info.kind = kind;
				info.ctxIndex = ctxIndex;
				changed = true;
			}
			for (const r of receivers) {
				if (!info.receivers.has(r)) {
					info.receivers.add(r);
					changed = true;
				}
			}
			if (role === "run" && ctxIndex >= 0) {
				if (!info.ctx) info.ctx = { t: "ctx", kind, fn: info, bound: ctxIndex > 0 };
				const v = this.paramVar(info.node.params[ctxIndex]);
				if (v && this.add(v, [info.ctx])) changed = true;
			}
			if (role === "batch" && info.node.params.length > 0) {
				const v = this.paramVar(info.node.params[0]);
				if (v && this.add(v, contexts(receivers))) changed = true;
			}
		}
		return changed;
	}

	flowCall(call) {
		let changed = false;
		const callee = unwrap(call.callee);
		const args = call.arguments;
		if (call.type === "NewExpression") {
			if (callee.type === "Identifier" && callee.name === "Promise" && args[0]) changed = this.setRole(args[0], "sync") || changed;
			return changed;
		}
		if (callee.type === "MemberExpression") {
			const method = propName(callee);
			const recv = this.evaluate(callee.object);
			if (hasContext(recv)) {
				return this.flowContextCall(call, method, contexts(recv)) || changed;
			}
			const handles = recv.filter((v) => v.t === "handle");
			if (handles.length > 0 && (method === "cleanup" || method === "recover") && args[0]) {
				return this.setRole(args[0], "hook", null, handles) || changed;
			}
			if (method && this.deferredMethods.has(method)) {
				for (const a of args) changed = this.setDeferred(a) || changed;
				return changed;
			}
			if (method && SYNC_METHODS.has(method)) {
				for (const a of args) changed = this.setRole(a, "sync") || changed;
				return changed;
			}
		} else if (callee.type === "Identifier" && this.deferredFunctions.has(callee.name) && !this.refVar.has(callee)) {
			for (const a of args) changed = this.setDeferred(a) || changed;
			return changed;
		}
		/* A local helper: what it is passed flows into its parameters, and
		 * a fn passed to it runs where the helper calls it. */
		const helpers = this.calleeFns(callee);
		for (const info of helpers) {
			const params = info.node.params;
			for (let i = 0; i < params.length && i < args.length; i++) {
				if (args[i].type === "SpreadElement") break;
				const v = this.paramVar(params[i]);
				if (v && this.add(v, this.evaluate(args[i]))) changed = true;
			}
		}
		if (helpers.length > 0) return changed;
		/* An unknown function: a fn passed to it runs where it is made. */
		for (const a of args) {
			const n = unwrap(a);
			if (isFunction(n)) changed = this.setRole(n, "sync") || changed;
		}
		return changed;
	}

	setDeferred(arg) {
		const node = unwrap(arg);
		if (!isFunction(node)) return false;
		const info = this.fns.get(node);
		if (!info || info.role === "idle") return false;
		info.role = "idle";
		info.deferred = true;
		return true;
	}

	/** recv.method(...args) where recv is a context. */
	flowContextCall(call, method, recv) {
		const args = call.arguments;
		let changed = false;
		const fnLike = (a) => {
			if (!a) return false;
			const n = unwrap(a);
			return isFunction(n) || this.calleeFns(n).length > 0;
		};
		switch (method) {
			case "root":
				changed = this.setRole(args[0], "run", "root", recv, 0);
				if (!this.handles.has(call)) {
					const n = unwrap(args[0]);
					const fn = n ? (isFunction(n) ? this.fns.get(n) : this.calleeFns(n)[0]) : null;
					this.handles.set(call, { t: "handle", kind: "root", fn: fn || null, node: call });
					changed = true;
				}
				return changed;
			case "mount":
				changed = this.setRole(args[1], "run", "root", recv, 0);
				if (!this.handles.has(call)) {
					const n = unwrap(args[1]);
					this.handles.set(call, { t: "handle", kind: "root", fn: n && isFunction(n) ? this.fns.get(n) : null, node: call });
					changed = true;
				}
				return changed;
			case "effect":
			case "compute":
			case "draft":
			case "task":
			case "spawn": {
				const bound = !fnLike(args[0]) && fnLike(args[1]);
				/* A draft's fn runs as a compute's does. */
				const kind = method === "draft" ? "compute" : method;
				changed = this.setRole(bound ? args[1] : args[0], "run", kind, recv, bound ? 1 : 0);
				if ((method === "effect" || method === "spawn") && !this.handles.has(call)) {
					this.handles.set(call, { t: "handle", kind: method, fn: null, node: call });
					changed = true;
				}
				return changed;
			}
			case "post":
				return this.setRole(args[1], "run", "post", recv, 0);
			case "batch":
				return this.setRole(args[0], "batch", null, recv);
			case "touch":
			case "set":
				/* An updater runs when the writes land, outside any run: queued from a run, at once from idle code. */
				return this.setDeferred(args[1]);
			case "cleanup":
			case "defer":
			case "recover":
				return this.setRole(args[0], "hook", null, recv);
			case "revoke":
				/* A revoke hook runs when whatever ends the run does, a re-run another run pulled or a disposal at idle: outside code, as a listener is. */
				return this.setDeferred(args[0]);
			case "subscribe":
				return this.setDeferred(args[1]);
			case "suspend":
				/* A post's request and steps run after its fn, outside any run. */
				if (recv.every((k) => k.t === "ctx" && k.kind === "post")) {
					for (const a of args) changed = this.setDeferred(a) || changed;
					return changed;
				}
				/* A task's or a spawn's setup is called at once, inside the run. */
				changed = this.setRole(args[0], "sync");
				changed = this.setRole(args[1], "step") || changed;
				changed = this.setRole(args[2], "step") || changed;
				return changed;
			case "html":
				changed = this.setRole(args[2], "run", "scope", recv, 0);
				return this.setDep(args[1], recv) || changed;
			case "each":
				changed = this.setRole(args[2], "run", "scope", recv, 0);
				changed = this.setRole(args[3], "sync") || changed;
				return this.setDep(args[1], recv) || changed;
			case "when":
				changed = this.setRole(args[2], "run", "scope", recv, 0);
				changed = this.setRole(args[3], "run", "scope", recv, 0) || changed;
				return this.setDep(args[1], recv) || changed;
			case "match": {
				changed = this.setDep(args[1], recv);
				const branches = unwrap(args[2]);
				if (branches && branches.type === "ArrayExpression") {
					for (const b of branches.elements) {
						const o = unwrap(b);
						if (!o || o.type !== "ObjectExpression") continue;
						for (const p of o.properties) {
							if (p.type !== "Property" || p.computed) continue;
							const key = p.key.type === "Identifier" ? p.key.name : p.key.value;
							if (key === "fn") changed = this.setRole(p.value, "run", "scope", recv, 0) || changed;
							else if (key === "match") changed = this.setRole(p.value, "sync") || changed;
						}
					}
				}
				return changed;
			}
			case "text":
			case "show":
				return this.setDep(args[1], recv);
			case "prop":
			case "attr":
			case "style":
				return this.setDep(args[2], recv);
			case "class":
				return this.setDep(args.length > 2 ? args[2] : args[1], recv);
			case "on":
				return this.setDeferred(args[2]);
			case "submit":
				return this.setDeferred(args[1]);
		}
		/* Any other method: a fn passed runs where it is made. */
		for (const a of args) {
			const n = unwrap(a);
			if (isFunction(n)) changed = this.setRole(n, "sync") || changed;
		}
		return changed;
	}

	/** A binding's dep, when it is a fn: an effect of its own. */
	setDep(arg, recv) {
		const n = unwrap(arg);
		if (!isFunction(n)) return false;
		return this.setRole(n, "run", "effect", recv, 0);
	}

	/* ---------------------------------------------------------------- */
	/* Runs                                                             */
	/* ---------------------------------------------------------------- */

	/**
	 * The run a function's code executes in: IDLE, { t: "runs", fns }
	 * (one of these runs), or { t: "caller", fn } (wherever it is called).
	 */
	runOf(info) {
		if (info === null) return IDLE;
		if (info.run) return info.run;
		let run;
		switch (info.role) {
			case "run":
				run = { t: "runs", fns: [info] };
				break;
			case "hook": {
				const fns = [];
				for (const r of info.receivers) {
					if (r.t === "ctx") fns.push(r.fn);
					else if (r.t === "handle" && r.fn) fns.push(r.fn);
				}
				run = fns.length > 0 ? { t: "runs", fns } : IDLE;
				break;
			}
			case "sync":
			case "batch":
			case "step":
				run = this.runOf(info.parent);
				break;
			case "idle":
				run = IDLE;
				break;
			default:
				run = { t: "caller", fn: info };
		}
		info.run = run;
		return run;
	}

	/**
	 * The runs a run belongs under: those whose node owns it. A root has
	 * the owner it was made through, a root, a scope, an effect or a
	 * spawn: one made on the global c, a compute or a post has none.
	 */
	parentsOf(info) {
		const out = [];
		for (const r of info.receivers) {
			if (r.t === "ctx" && (info.kind !== "root" || OWNER_KINDS.has(r.kind))) out.push(r.fn);
		}
		return out;
	}

	/** Whether `anc` is `run` or one of the runs it belongs under. */
	inTree(anc, run) {
		const seen = new Set();
		const stack = [run];
		while (stack.length > 0) {
			const r = stack.pop();
			if (r === anc) return true;
			if (seen.has(r)) continue;
			seen.add(r);
			stack.push(...this.parentsOf(r));
		}
		return false;
	}

	/** Whether `outer` is written around `node`. */
	encloses(outer, node) {
		return begin(node) >= begin(outer.node) && finish(node) <= finish(outer.node);
	}

	/**
	 * What is wrong with using context `k` in a run of `runs`: null if
	 * nothing is, for any one of them.
	 */
	misuse(k, runs, site) {
		let first = null;
		for (const run of runs) {
			const m = this.misuseOne(k, run, site);
			if (m === null) return null;
			if (first === null) first = m;
		}
		return first;
	}

	misuseOne(k, run, site) {
		if (k.t === "global") return "inside";
		if (k.fn === run) return null;
		if (ROOT_LIKE.has(k.kind)) return this.inTree(k.fn, run) ? null : "outside";
		return this.encloses(k.fn, site) ? "outer" : "elsewhere";
	}

	/* ---------------------------------------------------------------- */
	/* Checks                                                           */
	/* ---------------------------------------------------------------- */

	report(rule, node, messageId, data) {
		if (data && data.what) data.What = data.what[0].toUpperCase() + data.what.slice(1);
		const key = rule + ":" + begin(node) + ":" + finish(node) + ":" + messageId;
		if (this.reported.has(key)) return;
		this.reported.add(key);
		this.diagnostics.push({ rule, node, messageId, data: data || {} });
	}

	line(node) {
		if (node.loc) return node.loc.start.line;
		return this.sc.getLoc ? this.sc.getLoc(node).start.line : 0;
	}

	check() {
		this.checkUses();
		this.checkHelpers();
		this.checkEscapes();
		this.checkMembers();
		this.checkDestructuring();
		this.checkAsync();
	}

	/** Every method call through a context, in the run it executes in. */
	checkUses() {
		for (const { node: call, fn } of this.calls) {
			if (call.type !== "CallExpression") continue;
			const callee = unwrap(call.callee);
			if (callee.type !== "MemberExpression") continue;
			const method = propName(callee);
			const recv = this.evaluate(callee.object);
			const ctxs = contexts(recv);
			if (ctxs.length > 0) {
				this.checkAvailable(callee, method, ctxs);
				if (method === "suspend") this.checkReturned(call, fn, ctxs);
				if (method !== null && TERMINAL[method]) this.checkTerminal(call, method, ctxs);
				if (method !== null && UNCHECKED.has(method)) continue;
				this.use(callee.object, ctxs, method, fn, callee);
				continue;
			}
			const handles = recv.filter((v) => v.t === "handle");
			if (handles.length > 0 && method !== null && method !== "is" && method !== "recover" && method !== "cleanup") {
				const kind = handles[0].kind === "root" ? "c.root()" : `c.${handles[0].kind}()`;
				this.report("no-handle-as-context", callee.property, "handle", { method, what: kind });
			}
		}
	}

	/**
	 * A use of contexts `ctxs` (the value of `expr`) for `method`, in
	 * code written in `fn`.
	 */
	use(expr, ctxs, method, fn, site) {
		const waited = this.afterAwait(fn, site);
		if (waited !== null) {
			this.judgeAfter(ctxs, site, method, null, waited);
			return;
		}
		const run = this.runOf(fn);
		if (run.t === "runs") {
			this.judge(ctxs, run.fns, site, method, null);
			return;
		}
		if (run.t === "caller") {
			const p = this.helperParam(expr, run.fn);
			if (p !== null) this.require(run.fn, { param: p.index, of: p.fn, method, site });
			else this.require(run.fn, { ks: ctxs, method, site });
			return;
		}
		/* Outside any run: a listener or a timer made in a run, that
		 * creates nodes through a context kept past it. */
		this.judgeIdle(ctxs, site, method, null);
	}

	/**
	 * When an expression is a parameter of a helper written around code
	 * in `inner` (or of `inner` itself): which helper, which parameter.
	 * What it holds depends on the call, so it is checked at each.
	 */
	helperParam(expr, inner) {
		const n = unwrap(expr);
		if (!n || n.type !== "Identifier") return null;
		const v = this.refVar.get(n);
		if (!v) return null;
		for (const def of v.defs) {
			if (def.type !== "Parameter") continue;
			const info = this.fns.get(def.node);
			if (!info || info.role !== "plain") continue;
			if (info !== inner && !this.encloses(info, inner.node)) continue;
			const index = this.paramIndex(info, v);
			if (index >= 0) return { fn: info, index };
		}
		return null;
	}

	/** Which parameter of a function a variable is, or -1. */
	paramIndex(info, v) {
		const params = info.node.params;
		for (let i = 0; i < params.length; i++) {
			if (this.paramVar(params[i]) === v) return i;
		}
		return -1;
	}

	require(info, req) {
		const key = reqKey(req) + ":" + req.method;
		if (info.reqKeys.has(key)) return false;
		info.reqKeys.add(key);
		info.reqs.push(req);
		return true;
	}

	/**
	 * Reports a use of a value that is one of contexts `ks`, in one of
	 * `runs`, if it is wrong whichever it is.
	 */
	judge(ks, runs, site, method, via) {
		if (ks.length === 0) return;
		let m = null;
		let k = null;
		for (const each of ks) {
			const found = this.misuse(each, runs, via ? via.node : site);
			if (found === null) return;
			if (m === null) {
				m = found;
				k = each;
			}
		}
		const where = via ? via.node : site;
		const what = KIND_NAMES[k.kind] || "a context";
		const data = { method: method || "", what, line: String(this.line(site)), callee: via ? via.name : "" };
		if (m === "inside") this.report("no-global-context-in-run", where, via ? "viaCall" : "inside", data);
		else if (m === "outside") this.report("no-foreign-root-context", where, via ? "viaCall" : "outside", data);
		else this.report("no-outer-context", where, (via ? "via" : "") + (m === "outer" ? (via ? "Outer" : "outer") : (via ? "Elsewhere" : "elsewhere")), data);
	}

	/**
	 * The async function whose await code at `site`, written in `fn`,
	 * runs after, or null: after one, it is no longer the run it was in.
	 */
	afterAwait(fn, site) {
		let pos = begin(site);
		for (let f = fn; f !== null; f = f.parent) {
			if (f.node.async && f.awaits.length > 0 && this.awaitBefore(f, pos)) return f;
			if (f.role !== "sync" && f.role !== "batch") return null;
			pos = begin(f.node);
		}
		return null;
	}

	/** Whether one of f's awaits comes before `pos`, or repeats around it in a loop. */
	awaitBefore(f, pos) {
		for (const w of f.awaits) {
			if (w.type === "ForOfStatement") {
				if (pos >= begin(w.body) && pos < finish(w.body)) return true;
				if (pos >= finish(w)) return true;
				continue;
			}
			if (finish(w) <= pos) return true;
			for (const loop of f.loops) {
				if (begin(loop) <= begin(w) && finish(w) <= finish(loop) && begin(loop) <= pos && pos < finish(loop)) return true;
			}
		}
		return false;
	}

	/**
	 * A use of one of contexts `ks` after an await of `waited`. It left the
	 * run only if the async function was in it: the run's own fn, or one
	 * written in it. Otherwise the code was outside any run all along.
	 */
	judgeAfter(ks, site, method, via, waited) {
		const k = ks.find((each) => each.t === "ctx" && (each.fn === waited || this.encloses(each.fn, waited.node)));
		if (k === undefined) {
			this.judgeIdle(ks, site, method, via);
			return;
		}
		this.report("no-context-after-await", via ? via.node : site, via ? "viaCall" : "after", {
			method: method || "",
			what: KIND_NAMES[k.kind],
			line: String(this.line(site)),
			callee: via ? via.name : "",
		});
	}

	/** A use of one of contexts `ks` from code outside any run. */
	judgeIdle(ks, site, method, via) {
		if (ks.length === 0 || method === null || !OWNED.has(method)) return;
		/* A task's or a spawn's context lives until its async run ends,
		 * and throws after: a listener in the run may use it. */
		if (ks.some((each) => each.t !== "ctx" || !SYNC_KINDS.has(each.kind))) return;
		const k = ks[0];
		/* Only code written inside the context's run can hold it. */
		const where = via ? via.node : site;
		this.report("no-deferred-creation", where, via ? "viaCall" : "deferred", {
			method,
			what: KIND_NAMES[k.kind],
			line: String(this.line(site)),
			callee: via ? via.name : "",
		});
	}

	/**
	 * A helper's uses are checked where it is called: to a fixed point,
	 * since a helper may call another.
	 */
	checkHelpers() {
		const sites = [];
		const siteKeys = new Set();
		const addSite = (site) => {
			const key = begin(site.call) + ":" + begin(site.info.node) + ":" + site.deferred;
			if (siteKeys.has(key)) return false;
			siteKeys.add(key);
			sites.push(site);
			return true;
		};
		/* A helper's parameter that it calls: which fn that is depends on
		 * the call of the helper. Returns true if it was one. */
		const callsParam = (calleeExpr, fn, deferred) => {
			const run = this.runOf(fn);
			if (run.t !== "caller") return false;
			const p = this.helperParam(calleeExpr, run.fn);
			if (p === null) return false;
			if (!p.fn.calls.some((x) => x.param === p.index && x.deferred === deferred)) p.fn.calls.push({ param: p.index, deferred });
			return true;
		};
		for (const { node: call, fn } of this.calls) {
			if (call.type !== "CallExpression") continue;
			if (!callsParam(call.callee, fn, false)) {
				for (const info of this.calleeFns(call.callee)) {
					if (info.role === "plain") addSite({ call, fn, info, args: call.arguments, deferred: false });
				}
			}
			/* A helper passed by name: called there, or later. */
			const callee = unwrap(call.callee);
			const method = callee.type === "MemberExpression" ? propName(callee) : null;
			const deferred = (callee.type === "Identifier" && this.deferredFunctions.has(callee.name)) ||
				(method !== null && this.deferredMethods.has(method));
			const sync = method !== null && SYNC_METHODS.has(method);
			if (!deferred && !sync) continue;
			for (const a of call.arguments) {
				const n = unwrap(a);
				if (!n || isFunction(n)) continue;
				if (callsParam(n, fn, deferred)) continue;
				for (const info of this.calleeFns(n)) {
					if (info.role === "plain") addSite({ call, fn, info, args: [], deferred });
				}
			}
		}
		let changed = true;
		let rounds = 0;
		const done = new Set();
		while (changed && rounds++ < 50) {
			changed = false;
			for (let si = 0; si < sites.length; si++) {
				const s = sites[si];
				const waited = s.deferred ? null : this.afterAwait(s.fn, s.call);
				const run = s.deferred ? IDLE : waited !== null ? AFTER : this.runOf(s.fn);
				/* The fns this call passes to parameters the helper calls. */
				for (const entry of s.info.calls) {
					const arg = s.args[entry.param];
					if (!arg || arg.type === "SpreadElement") continue;
					const deferred = s.deferred || entry.deferred;
					if (!deferred && run.t === "caller") {
						const p = this.helperParam(arg, run.fn);
						if (p !== null) {
							if (!p.fn.calls.some((x) => x.param === p.index && x.deferred === false)) {
								p.fn.calls.push({ param: p.index, deferred: false });
								changed = true;
							}
							continue;
						}
					}
					for (const info of this.calleeFns(unwrap(arg))) {
						if (info.role === "plain" && addSite({ call: s.call, fn: s.fn, info, args: [], deferred })) changed = true;
					}
				}
				for (const req of s.info.reqs.slice()) {
					const key = begin(s.call) + ":" + begin(s.info.node) + ":" + reqKey(req);
					/* What the requirement is about, at this call. */
					let next;
					if (req.ks) {
						next = { ks: req.ks };
					} else if (req.of === s.info) {
						let arg = s.args[req.param];
						if (!arg) {
							/* Left out: the parameter's default. */
							const param = s.info.node.params[req.param];
							if (param && param.type === "AssignmentPattern") arg = param.right;
						}
						if (!arg || arg.type === "SpreadElement") continue;
						const p = run.t === "caller" ? this.helperParam(arg, run.fn) : null;
						next = p !== null ? { param: p.index, of: p.fn } : { ks: contexts(this.evaluate(arg)) };
					} else {
						/* A parameter of a helper around this one: still open. */
						next = { param: req.param, of: req.of };
					}
					if (run.t === "caller") {
						if (next.ks || run.fn === next.of || this.encloses(next.of, run.fn.node)) {
							if (this.require(run.fn, { ...next, method: req.method, site: req.site })) changed = true;
							continue;
						}
						/* Called from outside the helper whose parameter it is. */
						next = { ks: this.paramValues(next.of, next.param) };
						if (this.require(run.fn, { ...next, method: req.method, site: req.site })) changed = true;
						continue;
					}
					if (done.has(key)) continue;
					done.add(key);
					const ks = next.ks || this.paramValues(next.of, next.param);
					const via = { node: s.call, name: this.callName(s) };
					if (run.t === "runs") this.judge(ks, run.fns, req.site, req.method, via);
					else if (run === AFTER) this.judgeAfter(ks, req.site, req.method, via, waited);
					else this.judgeIdle(ks, req.site, req.method, via);
				}
			}
		}
	}

	/** How a message names the function a call site runs. */
	callName(site) {
		if (site.info.name) return "`" + site.info.name + "()`";
		const callee = unwrap(site.call.callee);
		let name = null;
		if (callee.type === "Identifier") name = callee.name;
		else if (callee.type === "MemberExpression") name = propName(callee);
		return name ? "The fn given to `" + name + "()`" : "A fn given here";
	}

	/** The contexts a helper's parameter is passed, at any call. */
	paramValues(info, index) {
		const v = this.paramVar(info.node.params[index]);
		return v ? contexts([...this.valsOfVar(v)]) : [];
	}

	/** A context of a run, stored where it outlives the run. */
	checkEscapes() {
		const runCtxs = (vals) => vals.filter((v) => v.t === "ctx");
		const outside = (variable, k) => {
			let scope = variable.scope;
			while (scope && scope.type !== "function" && scope.type !== "module" && scope.type !== "global") scope = scope.upper;
			if (!scope || scope.type !== "function") return true;
			const block = scope.block;
			return !(begin(block) >= begin(k.fn.node) && finish(block) <= finish(k.fn.node));
		};
		const rootOf = (node) => {
			node = unwrap(node);
			while (node && node.type === "MemberExpression") node = unwrap(node.object);
			return node;
		};
		const targetOutside = (target, k) => {
			target = unwrap(target);
			if (target.type === "Identifier") {
				const v = this.refVar.get(target);
				return v ? outside(v, k) : true;
			}
			if (target.type === "MemberExpression") {
				const base = rootOf(target);
				if (!base || base.type !== "Identifier") return true;
				const v = this.refVar.get(base);
				return v ? outside(v, k) : true;
			}
			return false;
		};
		for (const { node } of this.assignments) {
			if (node.operator !== "=" && node.operator !== "||=" && node.operator !== "??=") continue;
			for (const k of runCtxs(this.contents(node.right))) {
				if (targetOutside(node.left, k)) {
					this.report("no-context-escape", node, "assign", { what: KIND_NAMES[k.kind] });
				}
			}
		}
		for (const { node, fn } of this.returns) {
			if (!node.argument || !fn) continue;
			for (const k of runCtxs(this.contents(node.argument))) {
				if (k.fn === fn) this.report("no-context-escape", node.argument, "return", { what: KIND_NAMES[k.kind] });
			}
		}
		for (const { node: call } of this.calls) {
			const callee = unwrap(call.callee);
			if (call.type !== "CallExpression" || callee.type !== "MemberExpression") continue;
			const method = propName(callee);
			if (method !== "push" && method !== "unshift" && method !== "set" && method !== "add" && method !== "splice") continue;
			if (hasContext(this.evaluate(callee.object))) continue;
			for (const a of call.arguments) {
				for (const k of runCtxs(this.contents(a.type === "SpreadElement" ? a.argument : a))) {
					if (targetOutside(callee.object, k)) this.report("no-context-escape", a, "store", { what: KIND_NAMES[k.kind] });
				}
			}
		}
		/* Closures: a function that uses a run's context, stored where it
		 * outlives the run. Reported under its own message id. */
		for (const { node } of this.assignments) {
			if (node.operator !== "=") continue;
			for (const v of this.contents(node.right)) {
				if (v.t !== "fn") continue;
				const k = this.capturedContext(v.fn);
				if (k !== null && targetOutside(node.left, k.k)) {
					this.report("no-context-escape", node, "closure", { what: KIND_NAMES[k.k.kind], line: String(this.line(k.site)) });
				}
			}
		}
	}

	/** A run's context a function uses from around it, if any. */
	capturedContext(info) {
		for (const req of info.reqs) {
			if (!req.ks) continue;
			for (const k of req.ks) {
				if (k.t === "ctx" && this.encloses(k.fn, info.node)) return { k, site: req.site };
			}
		}
		return null;
	}

	/** A method of a context that context doesn't have. */
	checkAvailable(callee, method, ctxs) {
		if (method === null) return;
		if (method === "get") {
			const bad = ctxs.every((k) => k.t === "ctx" && (k.kind === "post" || (k.bound && (k.kind === "compute" || k.kind === "task"))));
			if (bad) this.report("no-unavailable-context-method", callee.property, "missing", { method, what: describeAll(ctxs) });
			return;
		}
		const avail = AVAILABLE[method];
		if (!avail) return;
		if (ctxs.every((k) => !avail.has(k.kind))) {
			this.report("no-unavailable-context-method", callee.property, "missing", { method, what: describeAll(ctxs) });
		}
	}

	/**
	 * A task's `c.suspend()` left as a statement in the task's fn or a
	 * step: the run settles with the step, so the types follow only a
	 * step that is returned. A suspend in a helper, or assigned, is left
	 * alone.
	 */
	checkReturned(call, fn, ctxs) {
		if (!fn || !ctxs.every((k) => k.t === "ctx" && k.kind === "task")) return;
		const encl = fn.node;
		const up = encl.parent;
		const callee = up && up.type === "CallExpression" && up.arguments.indexOf(encl) > 0 ? unwrap(up.callee) : null;
		const step = callee !== null && callee.type === "MemberExpression" && propName(callee) === "suspend";
		if (!step && !ctxs.some((k) => k.fn === fn)) return;
		let node = call;
		let p = call.parent;
		while (p) {
			if (WRAPPERS.has(p.type)) { /* (x), x as T, x!, x satisfies T */ }
			else if (p.type === "ConditionalExpression" && p.test !== node) { /* a branch */ }
			else if (p.type === "LogicalExpression" && p.right === node) { /* the value it ends with */ }
			else if (p.type === "SequenceExpression" && p.expressions[p.expressions.length - 1] === node) { /* the last */ }
			else break;
			node = p;
			p = p.parent;
		}
		if (p && p.type === "ExpressionStatement") {
			this.report("return-suspend", call, "statement", { what: step ? "a step" : "a task's fn" });
		}
	}

	/**
	 * A `c.reject()`, `c.pending()` or `c.suspend()` left as a statement
	 * that more code runs after, in the same function: a statement after
	 * it, after the block it ends, or the next turn of a loop. Only a
	 * bare `return;` may follow. Returning the call, `return c.reject(x)`,
	 * is fine as it is.
	 */
	checkTerminal(call, method, ctxs) {
		const kinds = TERMINAL[method];
		if (!ctxs.every((k) => k.t === "ctx" && kinds.has(k.kind))) return;
		let node = call;
		let p = call.parent;
		while (p && WRAPPERS.has(p.type)) {
			node = p;
			p = p.parent;
		}
		if (!p || p.type !== "ExpressionStatement") return;
		let stmt = p;
		for (;;) {
			const up = stmt.parent;
			if (!up || isFunction(up)) return;
			if (up.type === "BlockStatement" || up.type === "SwitchCase" || up.type === "Program" || up.type === "StaticBlock") {
				const list = up.type === "SwitchCase" ? up.consequent : up.body;
				const next = list[list.indexOf(stmt) + 1];
				if (next !== undefined) {
					if (next.type === "ReturnStatement" && next.argument == null) return;
					this.report("no-code-after-terminal", call, "after", { method });
					return;
				}
				if (up.type === "Program") return;
			} else if (LOOPS.has(up.type)) {
				this.report("no-code-after-terminal", call, "after", { method });
				return;
			}
			stmt = up;
		}
	}

	/** A method read off a context without calling it: `this` is lost. */
	checkMembers() {
		for (const { node } of this.members) {
			const method = propName(node);
			if (method === null || !METHODS.has(method)) continue;
			if (isCallee(node)) continue;
			const p = node.parent;
			if (p && p.type === "UnaryExpression" && p.operator === "typeof") continue;
			if (p && p.type === "MemberExpression" && p.object === node) {
				const m = propName(p);
				if (m === "bind" || m === "call" || m === "apply") continue;
			}
			if (p && p.type === "AssignmentExpression" && p.left === node) continue;
			if (!hasContext(this.evaluate(node.object))) continue;
			this.report("no-detached-context-method", node, "detached", { method });
		}
	}

	checkDestructuring() {
		for (const { node } of this.declarators) {
			if (node.id.type === "ObjectPattern" && node.init && hasContext(this.evaluate(node.init))) {
				this.report("no-detached-context-method", node.id, "destructure", {});
			}
		}
		for (const { node } of this.assignments) {
			if (node.left.type === "ObjectPattern" && hasContext(this.evaluate(node.right))) {
				this.report("no-detached-context-method", node.left, "destructure", {});
			}
		}
		for (const info of this.fns.values()) {
			if (info.role === "run" && info.ctxIndex >= 0) {
				let p = info.node.params[info.ctxIndex];
				if (p && p.type === "AssignmentPattern") p = p.left;
				if (p && p.type === "ObjectPattern") this.report("no-detached-context-method", p, "destructure", {});
			}
			if (info.role === "batch" && info.node.params[0] && info.node.params[0].type === "ObjectPattern") {
				this.report("no-detached-context-method", info.node.params[0], "destructure", {});
			}
		}
	}

	/** An async fn or a generator where anod runs a fn to completion. */
	checkAsync() {
		for (const info of this.fns.values()) {
			const node = info.node;
			if (!node.async && !node.generator) continue;
			let what = null;
			if (info.role === "run" && SYNC_KINDS.has(info.kind)) what = `a ${info.kind}'s fn`;
			else if (info.role === "hook") what = "a cleanup, deferred fn or recover handler";
			else if (info.role === "batch") what = "a batch's fn";
			if (what === null) continue;
			this.report("no-async-sync-run", node, "async", { what, how: node.async ? "async" : "a generator" });
		}
	}
}

/** Tells requirements apart: whose context, used where. */
function reqKey(req) {
	const whose = req.ks
		? req.ks.map((k) => (k.t === "global" ? "g" : String(begin(k.fn.node)))).sort().join(",")
		: "p" + req.param + "@" + begin(req.of.node);
	return whose + ":" + begin(req.site);
}

function describeAll(ctxs) {
	const names = [...new Set(ctxs.map((k) => KIND_NAMES[k.kind]))];
	return names.join(" or ");
}

export { KIND_NAMES };
