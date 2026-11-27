import { c, root, signal } from "anod";

export function mount({ api, show }) {
	const language = signal("en");

	const app = root((c) => {
		const view = c.task(async (c) => {
			const doc = await c.suspend(api.doc(1));
			/** Read after the await, and still tracked. */
			return doc.translatable ? api.translate(doc.text, c.get(language)) : doc.text;
		});

		c.effect(view, (text) => show(text ?? "loading"));
	});

	return {
		setLanguage: (lang) => c.set(language, lang),
		unmount: () => c.dispose(app)
	};
}
