import { describe, test, expect, deferred } from "#test-runner";
import { c, Status } from "#anod";
import type { Post, Task } from "#anod";
import type { Deferred } from "#test-runner";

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



/** The autosave examples' document. */
interface Doc { text: string; updatedAt: number }

describe("README", () => {
	test("the search: only the last query shows, and the requests before it are aborted", async () => {
		const requests: { url: string; aborted: boolean; resolve: (value: string[]) => void }[] = [];
		const fetchJson = (url: string, { signal }: { signal: AbortSignal }) => {
			const d = deferred<string[]>();
			const req = { url, aborted: false, resolve: d.resolve };
			signal.addEventListener("abort", () => (req.aborted = true));
			requests.push(req);
			return d.promise;
		};
		const shown: string[] = [];
		const query = c.signal("");
		const r = c.root((c) => {
			const results = c.task(query, (q, c) => fetchJson(`/search?q=${q}`, { signal: c.controller().signal }));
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

	test("the like button: two clicks, the second fails, only its +1 is taken back, the error shows beside the count, and the next click clears it", async () => {
		const answers: Deferred<number>[] = [];
		const api = {
			like: () => {
				const d = deferred<number>();
				answers.push(d);
				return d.promise;
			}
		};
		const button = { textContent: "", onclick: null as (() => void) | null };
		const likes = c.channel(0);
		function like(c: Post) {
			c.set(likes, (n) => n + 1);
			c.suspend(() => api.like(), (n) => c.set(likes, n));
		}
		const shown: string[] = [];
		const r = c.root((c) => {
			c.effect((c) => {
				const n = c.get(likes);
				button.textContent = c.loading(likes) ? `${n} (saving)` : c.error(likes) ? `${n} (couldn't save)` : String(n);
				shown.push(button.textContent);
			});
		});
		button.onclick = () => c.post(likes, like);
		button.onclick!();
		button.onclick!();
		await settle();
		answers[0].resolve(1);
		await settle();
		answers[1].reject(new Error("Network error"));
		await settle();
		expect((c.error(likes)!.error as Error).message).toBe("Network error");
		button.onclick!();
		await settle();
		expect(shown).toEqual(["0", "1 (saving)", "2 (saving)", "1 (couldn't save)", "2 (saving)"]);
		expect(answers.length).toBe(3);
		c.dispose(r);
	});

	test("the save that must finish: the save in flight completes, the list in between is skipped, and unmounting waits", async () => {
		const log: string[] = [];
		const saves: { item: string; resolve(value: void): void }[] = [];
		const api = {
			save: (item: string) => {
				const d = deferred<void>();
				saves.push({ item, resolve: d.resolve });
				return d.promise.then(() => log.push("saved " + item));
			}
		};
		const items = c.signal(["a", "b"]);
		const app = c.root((c) => {
			c.cleanup(() => log.push("shutdown complete"));
			c.spawn(items, (list, c) => {
				c.shield(true);
				function save(i: number): void {
					if (i < list.length) {
						c.suspend(api.save(list[i]), () => save(i + 1));
					}
				}
				save(0);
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

	test("the chat loop: a room change drops the step waiting on the socket, and its cleanup closes it at once", async () => {
		const log: string[] = [];
		type Socket = { next(): Promise<string>; push(msg: string): void; close(): void };
		const sockets: Record<string, Socket> = {};
		const connect = (room: string) => {
			let pending: Deferred<string> | null = null;
			const socket = {
				next: () => {
					pending = deferred();
					return pending.promise;
				},
				push: (msg: string) => pending!.resolve(msg),
				close: () => log.push("close " + room)
			};
			sockets[room] = socket;
			return Promise.resolve(socket);
		};
		const room = c.signal("general");
		const lastMessage = c.signal("");
		const r = c.root((c) => {
			c.spawn((c) => {
				c.suspend(connect(c.get(room)), (socket) => {
					c.cleanup(() => socket.close());
					function listen() {
						c.suspend(socket.next(), (msg) => {
							c.set(lastMessage, msg);
							listen();
						});
					}
					listen();
				});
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

	test("the autosave: a guarded write of the server's copy saves once per edit, and a plain one loops", async () => {
		let stamp = 0;
		const api = { save: (doc: Doc) => Promise.resolve({ ...doc, updatedAt: ++stamp }) };
		const draft = c.signal({ text: "hello", updatedAt: 0 });
		let saves = 0;
		const r = c.root((c) => {
			c.spawn((c) => {
				const doc = c.get(draft);
				saves++;
				c.suspend(api.save(doc), (saved) => {
					c.guard((c) => c.set(draft, saved));
				});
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
		const loop = c.root((c) => {
			c.spawn((c) => {
				const doc = c.get(draft);
				plain++;
				c.suspend(api.save(doc), (saved) => {
					c.set(draft, saved);
				});
			});
		});
		await settle(40);
		c.dispose(loop);
		expect(plain).toBeGreaterThan(5);
	});

	test("the autosave: an edit made while a save is in flight is not overwritten by that save", async () => {
		const pending: (() => void)[] = [];
		const api = {
			save: (doc: Doc) => {
				const d = deferred<Doc>();
				pending.push(() => d.resolve({ ...doc, updatedAt: pending.length }));
				return d.promise;
			}
		};
		const draft = c.signal({ text: "a", updatedAt: 0 });
		const r = c.root((c) => {
			c.spawn((c) => {
				const doc = c.get(draft);
				c.suspend(api.save(doc), (saved) => {
					c.guard((c) => c.set(draft, saved));
				});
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

	test("a read in a step is tracked: the view follows the language", async () => {
		const api = {
			doc: (_id: number) => Promise.resolve({ text: "Hello", translatable: true })
		};
		const translate = (text: string, lang: string) => (lang === "en" ? text : `${text} (${lang})`);
		const language = c.signal("en");
		let view!: Task<string>;
		const r = c.root((c) => {
			view = c.task((c) => c.suspend(api.doc(1), (doc) => (doc.translatable ? translate(doc.text, c.get(language)) : doc.text)));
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
		const requests: ({ token: unknown; aborted: boolean; answered: boolean; resolve: () => void; })[] = [];
		const api = {
			data: (token: unknown, signal: AbortSignal) => {
				const d = deferred();
				const req = { token, aborted: false, answered: false, resolve: () => ((req.answered = true), d.resolve("data for " + token)) };
				/** Only an abort before the answer cancels anything. */
				signal.addEventListener("abort", () => (req.aborted = !req.answered));
				requests.push(req);
				return d.promise;
			}
		};
		const authToken = c.signal("t1");
		const shown: unknown[] = [];
		const r = c.root((c) => {
			const data = c.task((c) => {
				const token = c.get(authToken);
				c.shield();
				return api.data(token, c.controller().signal);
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
