/**
 * oxlint-plugin-anod: checks that each anod context is used where it
 * belongs. The rules share one analysis of the file (lib/analyze.js);
 * each reports its own part of what it found.
 *
 * Works as an oxlint JS plugin, and as an ESLint plugin: it uses only
 * the API the two share.
 */
import { analyze } from "./lib/analyze.js";
import { componentArity } from "./lib/component-arity.js";

/**
 * @param {string} name
 * @param {string} description
 * @param {Record<string, string>} messages
 * @param {{ schema?: any[], filter?: (d: any, options: any) => boolean }} [extra]
 */
function rule(name, description, messages, extra = {}) {
	return {
		meta: {
			type: "problem",
			docs: { description, recommended: true, url: `https://github.com/visj/anod/blob/master/packages/oxlint-plugin-anod/README.md#${name}` },
			messages,
			schema: extra.schema || [],
		},
		create(context) {
			const options = context.options[0] || {};
			return {
				"Program:exit"() {
					for (const d of analyze(context).diagnostics) {
						if (d.rule !== name) continue;
						if (extra.filter && !extra.filter(d, options)) continue;
						context.report({ node: d.node, messageId: d.messageId, data: d.data });
					}
				},
			};
		},
	};
}

const rules = {
	"no-global-context-in-run": rule(
		"no-global-context-in-run",
		"Disallow the global c inside code anod runs: a run's fn, a cleanup, a post.",
		{
			inside: "`c.{{method}}()` uses the global c inside code anod runs. Use the context its fn is given.",
			viaCall: "{{callee}} uses the global c (line {{line}}), and is called here inside code anod runs. Pass it the run's context.",
		},
	),
	"no-outer-context": rule(
		"no-outer-context",
		"Disallow an effect's, a compute's, a task's, a spawn's or a post's context outside its own run.",
		{
			outer: "`{{method}}()` goes through {{what}} of an outer run, inside an inner run. Use the inner fn's own context.",
			elsewhere: "`{{method}}()` goes through {{what}} outside its run.",
			viaOuter: "{{callee}} uses {{what}} of an outer run (line {{line}}), and is called here inside an inner run. Pass it the inner run's context.",
			viaElsewhere: "{{callee}} uses {{what}} (line {{line}}), and is called here in a run that context doesn't belong to.",
		},
	),
	"no-foreign-root-context": rule(
		"no-foreign-root-context",
		"Disallow a root's or a scope's context in a run outside its tree.",
		{
			outside: "`{{method}}()` goes through {{what}} from a run outside its tree.",
			viaCall: "{{callee}} uses {{what}} (line {{line}}), and is called here from a run outside that context's tree.",
		},
	),
	"no-context-escape": rule(
		"no-context-escape",
		"Disallow storing a run's context where it outlives the run.",
		{
			assign: "{{What}} is stored outside its fn, where it outlives its run. Use it only inside the fn it is given to.",
			store: "{{What}} is stored in a collection outside its fn, where it outlives its run.",
			return: "{{What}} is returned from the fn it is given to, and outlives its run.",
			closure: "A function that uses {{what}} (line {{line}}) is stored outside the context's fn, where it can run after the run.",
		},
		{
			schema: [
				{
					type: "object",
					properties: { closures: { type: "boolean" } },
					additionalProperties: false,
				},
			],
			filter: (d, options) => d.messageId !== "closure" || options.closures === true,
		},
	),
	"no-context-after-await": rule(
		"no-context-after-await",
		"Disallow a run's context after an await: the code there is no longer the run.",
		{
			after: "`{{method}}()` goes through {{what}} after an await, where the code is no longer its run: a read throws, and a write is a write from outside. Wait with c.suspend() and use the context in its step, or pass the async function what it needs.",
			viaCall: "{{callee}} uses {{what}} (line {{line}}), and is called here after an await, where the code is no longer its run.",
		},
	),
	"no-deferred-creation": rule(
		"no-deferred-creation",
		"Disallow creating owned nodes through a context from code that runs after its run, such as a listener or a timer.",
		{
			deferred: "`{{method}}()` goes through {{what}} from code that runs after its run. Each node it makes stays with the owner until the owner runs again or is disposed. Make them in a run, or on the global c.",
			viaCall: "{{callee}} makes nodes through {{what}} (line {{line}}), and is called here after that context's run.",
		},
	),
	"no-handle-as-context": rule(
		"no-handle-as-context",
		"Disallow using what c.root(), c.effect() or c.spawn() returns as a context.",
		{
			handle: "{{what}} returns a handle, not a context: it has is(), recover() and cleanup(). Call `{{method}}()` on the context its fn is given.",
		},
	),
	"no-detached-context-method": rule(
		"no-detached-context-method",
		"Disallow reading a context's method off it without calling it.",
		{
			detached: "`{{method}}` is read off a context without being called. Called later, it has lost its context: call it as a method.",
			destructure: "Destructuring a context detaches its methods: call them as methods of the context.",
		},
	),
	"no-async-sync-run": rule(
		"no-async-sync-run",
		"Disallow an async fn or a generator where anod runs the fn to completion.",
		{
			async: "{{what}} is {{how}}. anod runs it to completion, so the code after an await or a yield runs outside it. Use a task or a spawn for async work.",
		},
	),
	"no-unavailable-context-method": rule(
		"no-unavailable-context-method",
		"Disallow calling a method that kind of context doesn't have.",
		{
			missing: "{{What}} has no `{{method}}()`.",
		},
	),
	"return-suspend": rule(
		"return-suspend",
		"Require a task's fn and steps to return the step of their c.suspend().",
		{
			statement: "`c.suspend()` in {{what}} isn't returned. The run settles with what its step gives, and the task's type follows only a returned step: write `return c.suspend(...)`.",
		},
	),
	"no-code-after-terminal": rule(
		"no-code-after-terminal",
		"Disallow code after c.reject(), c.pending() or c.suspend() in the same function.",
		{
			after: "Code runs after `c.{{method}}()`. The call decides how the run goes on, and what follows can't change it: a value returned after it is dropped. End the run there: `return c.{{method}}(...)`, or a bare `return;` after it.",
		},
	),
	"no-component-default-params": componentArity,
};

const plugin = {
	meta: { name: "anod" },
	rules,
};

/** Every rule as an error; closures in no-context-escape stay allowed. */
export const recommended = Object.fromEntries(Object.keys(rules).map((name) => ["anod/" + name, "error"]));

export default plugin;
