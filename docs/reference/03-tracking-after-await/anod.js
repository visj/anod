import { c, root, signal } from "anod";

export function mount({ api, show }) {
	const language = signal("en");

	const app = root((c) => {
		const view = c.task((c) => {
			c.suspend(api.doc(1), (doc) => {
				/** Read in a step, after the wait, and still tracked. */
				return doc.translatable ? api.translate(doc.text, c.get(language)) : doc.text;
			});
		});

		c.effect(view, (text) => show(text ?? "loading"));
	});

	return {
		setLanguage: (lang) => c.set(language, lang),
		unmount: () => c.dispose(app)
	};
}
