import { describe, it } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "../index.js";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({
	languageOptions: { sourceType: "module", parserOptions: { lang: "ts" } },
});

/** The import every case starts with. */
export const IMPORT = `import { c } from "anod";\n`;

/**
 * Runs a rule's cases. A case is code, or { code, errors, ... }; each
 * gets the import of the global c unless it has `raw: true`.
 * @param {string} name
 * @param {{ valid: any[], invalid: any[] }} cases
 */
export function run(name, cases) {
	const prep = (t) => {
		if (typeof t === "string") return { name: t, code: IMPORT + t };
		const { raw, ...rest } = t;
		return raw ? { name: t.code, ...rest } : { name: t.code, ...rest, code: IMPORT + t.code };
	};
	tester.run(name, plugin.rules[name], {
		valid: cases.valid.map(prep),
		invalid: cases.invalid.map(prep),
	});
}

/** The same error, `count` times. */
export function errors(messageId, count = 1) {
	return Array.from({ length: count }, () => ({ messageId }));
}
