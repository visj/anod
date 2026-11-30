import { run, errors } from "./_tester.js";

const hidden = errors("hidden");
const H = `import { h } from "anod/vdom";\n`;

run("no-component-default-params", {
	valid: [
		H + `function Row(props) { return null; } h(Row, {});`,
		H + `function Row(c, props) { return null; } h(Row, {});`,
		/* A default inside a destructured parameter leaves the arity be. */
		H + `function Row({ label = "" }) { return null; } h(Row, {});`,
		H + `const Row = (c, { label = "" }) => null; h(Row, {});`,
		/* Not a component: never passed to h(). */
		H + `function format(x, y = 1) { return x + y; } format(1);`,
		/* h() from elsewhere is not anod's. */
		`import { h } from "preact"; function Row(c, props = {}) { return null; } h(Row, {});`,
	],
	invalid: [
		{ code: H + `function Row(c, props = {}) { return null; } h(Row, {});`, errors: hidden },
		{ code: H + `const Row = (props = {}) => null; h(Row, {});`, errors: hidden },
		{ code: H + `const Row = function (...args) { return null; }; h(Row, {});`, errors: hidden },
		{ code: H + `h((c, props = {}) => null, {});`, errors: hidden },
		{ code: `import { h as make } from "#anod-vdom"; function Row(c: unknown, props: {} = {}) { return null; } make(Row, {});`, errors: hidden },
	],
});
