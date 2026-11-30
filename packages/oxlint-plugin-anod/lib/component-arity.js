/**
 * no-component-default-params: anod/vdom tells a component's kind by its
 * arity. fn(props), one parameter or none, is a template; fn(c, props)
 * is stateful. fn.length stops counting at the first default or rest
 * parameter, so `(c, props = {})` has a length of 1, and runs as a
 * template, given its props as `c`. A default inside a destructured
 * parameter, `({ label = "" })`, doesn't count, and is fine.
 *
 * A component is a function passed to h() first, from anod/vdom. One
 * defined inline is checked there; one named is checked where it is
 * declared in the file, as a function declaration or a variable that
 * holds a function.
 */

/** Where h() comes from, unless settings.anod.vdomModules says. */
const DEFAULT_VDOM = ["anod/vdom", "#anod-vdom"];

/**
 * @param {any} fn
 * @returns {boolean}
 */
function isFunction(fn) {
	return fn !== null && fn !== undefined && (fn.type === "FunctionExpression" || fn.type === "ArrowFunctionExpression" || fn.type === "FunctionDeclaration");
}

/**
 * The first parameter fn.length doesn't count: a default or a rest.
 * @param {any} fn
 * @returns {any}
 */
function hidden(fn) {
	for (const param of fn.params) {
		let p = param.type === "TSParameterProperty" ? param.parameter : param;
		if (p.type === "AssignmentPattern" || p.type === "RestElement") {
			return p;
		}
	}
	return null;
}

export const componentArity = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow a default or rest parameter on an anod/vdom component: its arity tells a template fn(props) from a stateful fn(c, props).",
			recommended: true,
			url: "https://github.com/visj/anod/blob/master/packages/oxlint-plugin-anod/README.md#no-component-default-params",
		},
		messages: {
			hidden: "{{name}} is a component, and a {{what}} parameter hides it from fn.length, which tells a template fn(props) from a stateful fn(c, props). Give the default in the body, or in a destructured parameter.",
		},
		schema: [],
	},
	create(context) {
		const settings = (context.settings && context.settings.anod) || {};
		const vdom = new Set(settings.vdomModules || DEFAULT_VDOM);
		/** The local names h() is imported as. */
		const hs = new Set();
		/** Each function declared by a name. @type {Map<string, any[]>} */
		const decls = new Map();
		/** Each name used as a component. @type {Set<string>} */
		const used = new Set();
		/** Each function used as a component inline. @type {any[]} */
		const inline = [];

		const declare = (name, fn) => {
			let list = decls.get(name);
			if (list === undefined) decls.set(name, (list = []));
			list.push(fn);
		};
		const use = (arg) => {
			if (arg === undefined || arg === null) return;
			if (arg.type === "Identifier") used.add(arg.name);
			else if (isFunction(arg)) inline.push(arg);
		};
		const report = (fn, name) => {
			const p = hidden(fn);
			if (p !== null) {
				context.report({ node: p, messageId: "hidden", data: { name, what: p.type === "RestElement" ? "rest" : "default" } });
			}
		};

		return {
			ImportDeclaration(node) {
				if (!vdom.has(node.source.value)) return;
				for (const s of node.specifiers) {
					if (s.type === "ImportSpecifier" && (s.imported.name || s.imported.value) === "h") hs.add(s.local.name);
				}
			},
			FunctionDeclaration(node) {
				if (node.id) declare(node.id.name, node);
			},
			VariableDeclarator(node) {
				if (node.id.type === "Identifier" && isFunction(node.init)) declare(node.id.name, node.init);
			},
			CallExpression(node) {
				if (node.callee.type === "Identifier" && hs.has(node.callee.name)) use(node.arguments[0]);
			},
			"Program:exit"() {
				for (const fn of inline) report(fn, "This function");
				for (const name of used) {
					const list = decls.get(name);
					if (list !== undefined) for (const fn of list) report(fn, name);
				}
			},
		};
	},
};
