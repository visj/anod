import { describe, test, expect } from "#test-runner";
import { signal, root, c } from "#anod";

/**
 * The README's examples, with the network faked: each checks what the
 * README says the example does.
 */

const tick = () => Promise.resolve();
const settle = async (n = 20) => {
	for (let i = 0; i < n; i++) {
		await tick();
	}
};

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("README", () => {
	test("the search: only the last query shows, and the requests before it are aborted", async () => {
		const requests = [];
		const fetchJson = (url, { signal }) => {
			const d = deferred();
			const req = { url, aborted: false, resolve: d.resolve };
			signal.addEventListener("abort", () => (req.aborted = true));
			requests.push(req);
			return d.promise;
		};
		const shown = [];
		const query = signal("");
		const r = root((c) => {
			const results = c.task(query, async (q, c) => {
				return await c.suspend(fetchJson(`/search?q=${q}`, { signal: c.controller().signal }));
			});
			c.effect((c) => {
				shown.push(c.loading(results) ? "Searching..." : c.get(results).join(", "));
			});
		});
		c.set(query, "a");
		c.set(query, "an");
		c.set(query, "ano");
		requests[3].resolve(["anod", "anode"]);
		await settle();
		/** A late answer for an old query never lands. */
		requests[1].resolve(["stale"]);
		await settle();
		expect(requests.map((r) => r.aborted)).toEqual([true, true, true, false]);
		expect(shown).toEqual(["Searching...", "anod, anode"]);
		c.dispose(r);
	});

	test("the like button: two clicks, the second fails, and only its +1 is taken back", async () => {
		const answers = [];
		const api = {
			like: () => {
				const d = deferred();
				answers.push(d);
				return d.promise;
			}
		};
		const shown = [];
		const errors = [];
		let click;
		const r = root((c) => {
			c.recover((err) => errors.push(err.error.message));
			const likes = c.task(0);
			function like(c) {
				c.set(likes, (n) => n + 1);
				c.suspend(() => api.like().then((n) => c.set(likes, n)));
			}
			c.effect((c) => {
				shown.push(c.get(likes) + (c.loading(likes) ? " (saving)" : ""));
			});
			click = () => c.post(like);
		});
		click();
		click();
		await settle();
		answers[0].resolve(1);
		await settle();
		answers[1].reject(new Error("Network error"));
		await settle();
		expect(shown).toEqual(["0", "1 (saving)", "2 (saving)", "1"]);
		expect(errors).toEqual(["Network error"]);
		c.dispose(r);
	});

	test("the save that must finish: the save in flight completes, the list in between is skipped, and unmounting waits", async () => {
		const log = [];
		const saves = [];
		const api = {
			save: (item) => {
				const d = deferred();
				saves.push({ item, resolve: d.resolve });
				return d.promise.then(() => log.push("saved " + item));
			}
		};
		const items = signal(["a", "b"]);
		const app = root((c) => {
			c.cleanup(() => log.push("shutdown complete"));
			c.spawn(items, async (list, c) => {
				c.shield(true);
				for (const item of list) {
					await c.suspend(api.save(item));
				}
			});
		});
		c.set(items, ["c"]);
		c.set(items, ["d"]);
		saves[0].resolve();
		await settle();
		saves[1].resolve();
		await settle();
		expect(saves.map((s) => s.item)).toEqual(["a", "b", "d"]);
		c.dispose(app);
		expect(log).toEqual(["saved a", "saved b"]);
		saves[2].resolve();
		await settle();
		expect(log).toEqual(["saved a", "saved b", "saved d", "shutdown complete"]);
	});

	test("the chat loop: a room change stops the generator at its yield, and its finally runs at once", async () => {
		const log = [];
		const sockets = {};
		const connect = (room) => {
			let pending = null;
			const socket = {
				next: () => {
					pending = deferred();
					return pending.promise;
				},
				push: (msg) => pending.resolve(msg),
				close: () => log.push("close " + room)
			};
			sockets[room] = socket;
			return Promise.resolve(socket);
		};
		const room = signal("general");
		const lastMessage = signal("");
		const r = root((c) => {
			c.spawn(function* (c) {
				const socket = yield connect(c.get(room));
				try {
					while (true) {
						c.set(lastMessage, yield socket.next());
					}
				} finally {
					socket.close();
				}
			});
		});
		await settle();
		sockets.general.push("hi");
		await settle();
		expect(c.peek(lastMessage)).toBe("hi");
		c.set(room, "random");
		/** Closed at once, while its socket.next() is still pending. */
		expect(log).toEqual(["close general"]);
		await settle();
		sockets.random.push("hey");
		await settle();
		expect(c.peek(lastMessage)).toBe("hey");
		c.dispose(r);
		expect(log).toEqual(["close general", "close random"]);
	});

	test("the chat loop as an async fn: its finally does not run on a room change", async () => {
		const log = [];
		const room = signal("general");
		const r = root((c) => {
			c.spawn(async (c) => {
				const name = c.get(room);
				try {
					await c.suspend(new Promise(() => {}));
				} finally {
					log.push("close " + name);
				}
			});
		});
		await settle();
		c.set(room, "random");
		await settle();
		expect(log).toEqual([]);
		c.dispose(r);
	});

	test("the autosave: a guarded write of the server's copy saves once per edit, and a plain one loops", async () => {
		let stamp = 0;
		const api = { save: (doc) => Promise.resolve({ ...doc, updatedAt: ++stamp }) };
		const draft = signal({ text: "hello", updatedAt: 0 });
		let saves = 0;
		const r = root((c) => {
			c.spawn(async (c) => {
				const doc = c.get(draft);
				saves++;
				const saved = await c.suspend(api.save(doc));
				c.guard((c) => c.set(draft, saved));
			});
		});
		await settle();
		expect(saves).toBe(1);
		expect(c.peek(draft)).toEqual({ text: "hello", updatedAt: 1 });
		c.set(draft, { ...c.peek(draft), text: "hello world" });
		await settle();
		expect(saves).toBe(2);
		expect(c.peek(draft)).toEqual({ text: "hello world", updatedAt: 2 });
		c.dispose(r);

		let plain = 0;
		const loop = root((c) => {
			c.spawn(async (c) => {
				const doc = c.get(draft);
				plain++;
				const saved = await c.suspend(api.save(doc));
				c.set(draft, saved);
			});
		});
		await settle(40);
		c.dispose(loop);
		expect(plain).toBeGreaterThan(5);
	});

	test("the autosave: an edit made while a save is in flight is not overwritten by that save", async () => {
		const pending = [];
		const api = {
			save: (doc) => {
				const d = deferred();
				pending.push(() => d.resolve({ ...doc, updatedAt: pending.length }));
				return d.promise;
			}
		};
		const draft = signal({ text: "a", updatedAt: 0 });
		const r = root((c) => {
			c.spawn(async (c) => {
				const doc = c.get(draft);
				const saved = await c.suspend(api.save(doc));
				c.guard((c) => c.set(draft, saved));
			});
		});
		c.set(draft, { text: "ab", updatedAt: 0 });
		pending[0]();
		await settle();
		expect(c.peek(draft).text).toBe("ab");
		pending[1]();
		await settle();
		expect(c.peek(draft)).toEqual({ text: "ab", updatedAt: 2 });
		c.dispose(r);
	});

	test("a read after await is tracked: the view follows the language", async () => {
		const api = {
			doc: () => Promise.resolve({ text: "Hello", translatable: true })
		};
		const translate = (text, lang) => (lang === "en" ? text : `${text} (${lang})`);
		const language = signal("en");
		let view;
		const r = root((c) => {
			view = c.task(async (c) => {
				const doc = await c.suspend(api.doc(1));
				return doc.translatable ? translate(doc.text, c.get(language)) : doc.text;
			});
			c.effect((c) => {
				c.get(view);
			});
		});
		await settle();
		expect(c.peek(view)).toBe("Hello");
		c.set(language, "sv");
		await settle();
		expect(c.peek(view)).toBe("Hello (sv)");
		c.dispose(r);
	});

	test("a soft shield: a token change doesn't abort the request in flight, and loads again once it lands", async () => {
		const requests = [];
		const api = {
			data: (token, signal) => {
				const d = deferred();
				const req = { token, aborted: false, answered: false, resolve: () => ((req.answered = true), d.resolve("data for " + token)) };
				/** Only an abort before the answer cancels anything. */
				signal.addEventListener("abort", () => (req.aborted = !req.answered));
				requests.push(req);
				return d.promise;
			}
		};
		const authToken = signal("t1");
		const shown = [];
		const r = root((c) => {
			const data = c.task(async (c) => {
				const token = c.get(authToken);
				c.shield();
				return await c.suspend(api.data(token, c.controller().signal));
			});
			c.effect((c) => {
				shown.push(c.loading(data) ? "loading" : c.get(data));
			});
		});
		c.set(authToken, "t2");
		requests[0].resolve();
		await settle();
		requests[1].resolve();
		await settle();
		expect(requests.map((r) => r.token + (r.aborted ? " aborted" : ""))).toEqual(["t1", "t2"]);
		expect(shown).toEqual(["loading", "data for t1", "loading", "data for t2"]);
		c.dispose(r);
	});
});
