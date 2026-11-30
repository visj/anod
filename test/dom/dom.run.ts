/**
 * anod/dom, against happy-dom. Run in a process of its own (bun run
 * test:dom): importing anod/dom installs its methods on every context,
 * and Bun shares modules across test files.
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { describe, describeDev, test, expect, isFatal, errorsOf } from "#test-runner";
import { c, Status } from "#anod";
import type { ReadonlySignal, Root, RootContext } from "#anod";
import "#anod-dom";

GlobalRegistrator.register();

function page(html: string) {
	document.body.innerHTML = html;
	return document.body;
}

function texts(sel: string) {
	return Array.from(document.querySelectorAll(sel), (el) => el.textContent);
}

function one<E extends Element = HTMLElement>(sel: string) {
	return document.querySelector<E>(sel)!;
}

describe("scopes", () => {
	test("mount runs once per match, scoped to the element", () => {
		page(`<div class="w"><b>1</b></div><div class="w"><b>2</b></div><b>out</b>`);
		const seen: (string | null)[] = [];
		const r = c.mount(".w", (c) => {
			seen.push(c.el("b")!.textContent);
		});
		expect(seen).toEqual(["1", "2"]);
		c.dispose(r);
	});

	test("mount passes the element's JSON and removes data-cloak", () => {
		page(`<div id="a" data-cloak><script type="application/json">{"n":3}</script><span></span></div>`);
		let data: unknown;
		c.mount<{ n: number }>("#a", (c, el, d) => {
			data = d;
		});
		expect(data).toEqual({ n: 3 });
		expect(one("#a").hasAttribute("data-cloak")).toBe(false);
	});

	test("an effect inside a scope resolves in its scope's element", () => {
		page(`<div id="a"><i>x</i></div><i>y</i>`);
		const s = c.signal("z");
		c.mount("#a", (c) => {
			c.effect((c) => {
				c.text("i", s);
			});
		});
		expect(texts("i")).toEqual(["z", "y"]);
	});

	test("selectors skip rows and branches of structures below", () => {
		page(`<div id="a"><p class="t">top</p><ul><li><p class="t">row</p></li><template><li><p class="t"></p></li></template></ul></div>`);
		const s = c.signal("set");
		c.mount("#a", (c) => {
			c.text(".t", s);
		});
		expect(texts(".t")).toEqual(["set", "row"]);
	});

	test("a root made inside a mount is a tree of its own: its selectors match in the document", () => {
		page(`<div id="a"><i>in</i></div><i>out</i>`);
		const s = c.signal("w");
		let r!: Root;
		c.mount("#a", (c) => {
			r = c.root((r) => {
				r.text("i", s);
			});
		});
		expect(texts("i")).toEqual(["w", "w"]);
		c.dispose(r);
	});

	test("a mount made in a run goes when the run does, and its markup stays", () => {
		page(`<p></p>`);
		const route = c.signal(1);
		const label = c.signal("a");
		let mounts = 0;
		const r = c.root((r) => {
			r.effect((e) => {
				e.get(route);
				e.mount("p", (c) => {
					mounts++;
					c.text("", label);
				});
			});
		});
		expect(texts("p")).toEqual(["a"]);
		c.set(route, 2);
		expect(mounts).toBe(2);
		c.dispose(r);
		c.set(label, "b");
		expect(texts("p")).toEqual(["a"]);
	});

	test("a mount's errors go to the recover handlers of the context that made it", () => {
		page(`<p></p>`);
		const bad = c.signal(false);
		const caught: string[] = [];
		const r = c.root((r) => {
			r.recover((err) => {
				caught.push((err.error as Error).message);
			});
			r.mount("p", (c) => {
				c.effect((c) => {
					if (c.get(bad)) {
						throw new Error("in mount");
					}
				});
			});
		});
		c.set(bad, true);
		expect(caught).toEqual(["in mount"]);
		c.dispose(r);
	});
});

describe("writers", () => {
	test("text from a signal and from a fn", () => {
		page(`<p id="a"></p><p id="b"></p>`);
		const first = c.signal("a");
		const last = c.signal("b");
		const r = c.mount("body", (c) => {
			c.text("#a", first);
			c.text("#b", (c) => c.get(first) + " " + c.get(last));
		});
		expect(texts("p")).toEqual(["a", "a b"]);
		c.set(first, "x");
		expect(texts("p")).toEqual(["x", "x b"]);
		c.dispose(r);
		c.set(first, "y");
		expect(texts("p")).toEqual(["x", "x b"]);
	});

	test("a write equal to the server's markup changes nothing", () => {
		page(`<p id="a">same<b>kept</b></p>`);
		const node = one("#a b");
		c.mount("body", (c) => {
			c.html("#a", c.signal("same<b>kept</b>"));
		});
		expect(one("#a b")).toBe(node);
	});

	test("attr handles booleans, aria and removal", () => {
		page(`<button></button>`);
		const on = c.signal(true);
		const label = c.signal<string | null>("go");
		c.mount("body", (c) => {
			c.attr("button", "disabled", on);
			c.attr("button", "aria-pressed", on);
			c.attr("button", "title", label);
		});
		const b = one("button");
		expect(b.getAttribute("disabled")).toBe("");
		expect(b.getAttribute("aria-pressed")).toBe("true");
		c.set(on, false);
		c.set(label, null);
		expect(b.hasAttribute("disabled")).toBe(false);
		expect(b.getAttribute("aria-pressed")).toBe("false");
		expect(b.hasAttribute("title")).toBe(false);
	});

	test("class toggles one, or swaps a string", () => {
		page(`<p class="base"></p>`);
		const on = c.signal(true);
		const theme = c.signal<string | null>("dark big");
		c.mount("body", (c) => {
			c.class("p", "active", on);
			c.class("p", theme);
		});
		const p = one("p");
		expect([...p.classList].sort()).toEqual(["active", "base", "big", "dark"]);
		c.set(on, false);
		c.set(theme, "light big");
		expect([...p.classList].sort()).toEqual(["base", "big", "light"]);
		c.set(theme, null);
		expect([...p.classList]).toEqual(["base"]);
	});

	test("show, style, prop", () => {
		page(`<p></p><input>`);
		const v = c.signal(false);
		c.mount("body", (c) => {
			c.show("p", v);
			c.style("p", "color", (c) => (c.get(v) ? "red" : null));
			c.prop("input", "disabled", v);
		});
		const p = one("p");
		expect(p.hidden).toBe(true);
		expect(p.style.getPropertyValue("color")).toBe("");
		c.set(v, true);
		expect(p.hidden).toBe(false);
		expect(p.style.getPropertyValue("color")).toBe("red");
		expect(one<HTMLInputElement>("input").disabled).toBe(true);
	});

	test("one binding writes every match", () => {
		page(`<i></i><i></i><i></i>`);
		c.mount("body", (c) => c.text("i", c.signal("n")));
		expect(texts("i")).toEqual(["n", "n", "n"]);
	});
});

describe("plain values", () => {
	test("a writer given a plain value writes it once, with no node", () => {
		page(`<p id="t">old</p><p id="a"></p><p id="c" class="x"></p><input id="i">`);
		const r = c.root((c) => {
			c.text("#t", 42);
			c.attr("#a", "data-n", 7);
			c.attr("#a", "aria-busy", true);
			c.class("#c", "on", true);
			c.class("#c", "off", void 0);
			c.class("#a", "y z");
			c.prop("#i", "value", "v");
			c.show("#a", false);
		});
		expect(one("#t").textContent).toBe("42");
		expect(one("#a").getAttribute("data-n")).toBe("7");
		expect(one("#a").getAttribute("aria-busy")).toBe("true");
		expect(one("#a").className).toBe("y z");
		expect(one("#a").hidden).toBe(true);
		expect(one("#c").className).toBe("x on");
		expect(one<HTMLInputElement>("#i").value).toBe("v");
		c.dispose(r);
	});

	test("a plain value in a fresh row is written over its template's text", () => {
		page(`<ul><template><li><span class="n">tpl</span></li></template></ul>`);
		const items = c.signal<Item[]>([{ id: 1, name: "a" }, { id: 2, name: "tpl" }]);
		const r = c.mount("body", (c) => c.each("ul", items, (c, el, item) => {
			c.text(".n", c.peek(item).name);
		}, "id"));
		expect(names()).toEqual(["a", "tpl"]);
		c.dispose(r);
	});
});

describe("events", () => {
	test("on attaches to each match, batches, and detaches on dispose", () => {
		page(`<button>a</button><button>b</button>`);
		const a = c.signal(0);
		const b = c.signal(0);
		let runs = 0;
		const r = c.mount("body", (c) => {
			c.effect((c) => {
				c.get(a);
				c.get(b);
				runs++;
			});
			c.on("button", "click", () => {
				c.set(a, (v) => v + 1);
				c.set(b, (v) => v + 1);
			});
		});
		const [x, y] = document.querySelectorAll("button");
		x.click();
		expect(runs).toBe(2);
		y.click();
		expect(c.peek(a)).toBe(2);
		c.dispose(r);
		x.click();
		expect(c.peek(a)).toBe(2);
	});

	test("submit prevents navigation and passes FormData", () => {
		page(`<form><input name="q" value="hi"><button>go</button></form>`);
		let got: unknown[] = [];
		c.mount("body", (c) => {
			c.submit("form", (data, form, ev) => {
				got = [data.get("q"), ev.defaultPrevented];
			});
		});
		one<HTMLFormElement>("form").requestSubmit();
		expect(got).toEqual(["hi", true]);
	});
});

describe("model", () => {
	test("text input binds both ways and keeps the caret's value", () => {
		page(`<input value="a">`);
		const s = c.signal("a");
		c.mount("body", (c) => c.model("input", s));
		const input = one<HTMLInputElement>("input");
		input.value = "ab";
		input.dispatchEvent(new Event("input"));
		expect(c.peek(s)).toBe("ab");
		c.set(s, "x");
		expect(input.value).toBe("x");
	});

	test("a control the user changed before the script ran wins", () => {
		page(`<input value="server">`);
		const input = one<HTMLInputElement>("input");
		input.value = "typed";
		const s = c.signal("server");
		c.mount("body", (c) => c.model("input", s));
		expect(c.peek(s)).toBe("typed");
		expect(input.value).toBe("typed");
	});

	test("number keeps its type, and mid-typing values stay", () => {
		page(`<input type="number" value="1">`);
		const n = c.signal(1);
		c.mount("body", (c) => c.model("input", n));
		const input = one<HTMLInputElement>("input");
		input.value = "2";
		input.dispatchEvent(new Event("input"));
		expect(c.peek(n)).toBe(2);
		input.value = "2.0";
		c.set(n, 2);
		expect(input.value).toBe("2.0");
	});

	test("checkbox boolean and checkbox group", () => {
		page(`<input type="checkbox" id="one"><input type="checkbox" class="g" value="1"><input type="checkbox" class="g" value="2" checked>`);
		const on = c.signal(false);
		const group = c.signal<number[]>([2]);
		c.mount("body", (c) => {
			c.model("#one", on);
			c.model(".g", group);
		});
		one<HTMLInputElement>("#one").click();
		expect(c.peek(on)).toBe(true);
		const [g1, g2] = document.querySelectorAll<HTMLInputElement>(".g");
		g1.click();
		expect(c.peek(group)).toEqual([1, 2]);
		c.set(group, []);
		expect(g1.checked || g2.checked).toBe(false);
	});

	test("radio group binds the checked value, as a number", () => {
		page(`<input type="radio" name="r" value="1" checked><input type="radio" name="r" value="2">`);
		const r = c.signal(1);
		c.mount("body", (c) => c.model("input", r));
		const [a, b] = document.querySelectorAll("input");
		b.click();
		expect(c.peek(r)).toBe(2);
		c.set(r, 1);
		expect(a.checked).toBe(true);
	});

	test("select multiple binds an array", () => {
		page(`<select multiple><option value="a">a</option><option value="b">b</option></select>`);
		const s = c.signal(["b"]);
		c.mount("body", (c) => c.model("select", s));
		const sel = one<HTMLSelectElement>("select");
		expect(sel.options[1].selected).toBe(true);
		sel.options[0].selected = true;
		sel.dispatchEvent(new Event("change"));
		expect(c.peek(s)).toEqual(["a", "b"]);
	});
});

const LIST = `<ul><template><li><span class="n"></span></li></template></ul>`;

interface Item { id: number; name: string }

function rowFn(log?: number[]) {
	return (c: RootContext, el: Element, item: ReadonlySignal<Item>) => {
		if (log) {
			log.push(c.peek(item).id);
		}
		c.text(".n", (c) => c.get(item).name);
	};
}

function names() {
	return Array.from(document.querySelectorAll("li"), (li) => li.textContent);
}

describe("each", () => {
	test("a fresh row's selectors find their template's elements, in every row and every nested list", () => {
		page(`<ul><template><li><b class="n"></b><i class="m"></i><ol><template><li><span class="k"></span></li></template></ol></li></template></ul>`);
		type Row = { id: number; name: string; kids: Item[] };
		const items = c.signal<Row[]>([
			{ id: 1, name: "a", kids: [{ id: 1, name: "x" }, { id: 2, name: "y" }] },
			{ id: 2, name: "b", kids: [{ id: 3, name: "z" }] },
		]);
		const r = c.mount("body", (c) => c.each("ul", items, (c, el, item) => {
			c.text(".n", (c) => c.get(item).name);
			c.each("ol", (c) => c.get(item).kids, (c, el, kid) => {
				c.text(".k", (c) => c.get(kid).name);
			}, "id");
			c.text(".m", (c) => c.get(item).name + "!");
		}, "id"));
		const text = () => Array.from(document.querySelectorAll("ul > li"), (li) => li.querySelector(".n")!.textContent + li.querySelector(".m")!.textContent + ":" + Array.from(li.querySelectorAll(".k"), (k) => k.textContent).join(""));
		expect(text()).toEqual(["aa!:xy", "bb!:z"]);
		c.set(items, [{ id: 3, name: "c", kids: [] }, ...c.peek(items)]);
		expect(text()).toEqual(["cc!:", "aa!:xy", "bb!:z"]);
		c.dispose(r);
	});

	test("rows after the first find their selectors without querySelectorAll", () => {
		page(`<ul><template><li><b class="n"></b><i class="m"></i></li></template></ul>`);
		const items = c.signal<Item[]>([]);
		const r = c.mount("body", (c) => c.each("ul", items, (c, el, item) => {
			c.text(".n", (c) => c.get(item).name);
			c.text(".m", (c) => c.get(item).id);
		}, "id"));
		const proto = Element.prototype as unknown as { querySelectorAll: (s: string) => NodeList };
		const qsa = proto.querySelectorAll;
		let calls = 0;
		proto.querySelectorAll = function (this: Element, sel: string) {
			calls++;
			return qsa.call(this, sel);
		};
		try {
			c.set(items, [{ id: 1, name: "a" }, { id: 2, name: "b" }, { id: 3, name: "c" }, { id: 4, name: "d" }]);
		} finally {
			proto.querySelectorAll = qsa;
		}
		expect(calls).toBe(2);
		expect(names()).toEqual(["a1", "b2", "c3", "d4"]);
		c.dispose(r);
	});

	test("a fresh row's listeners fire; one it attached outside the row goes when the row does", () => {
		page(`<ul><template><li><button>x</button></li></template></ul>`);
		const items = c.signal<Item[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
		const log: string[] = [];
		const r = c.mount("body", (c) => c.each("ul", items, (c, el, item) => {
			c.on("button", "click", () => log.push("b" + c.peek(item).id));
			c.on("", "click", () => log.push("li" + c.peek(item).id));
			c.on(document, "ping", () => log.push("doc" + c.peek(item).id));
		}, "id"));
		document.querySelectorAll("button")[1].click();
		document.dispatchEvent(new Event("ping"));
		expect(log).toEqual(["b2", "li2", "doc1", "doc2"]);
		c.set(items, [{ id: 2, name: "b" }]);
		log.length = 0;
		document.dispatchEvent(new Event("ping"));
		expect(log).toEqual(["doc2"]);
		c.dispose(r);
	});

	test("a row fn that changes its markup first is matched by querySelectorAll", () => {
		page(`<ul><template><li><b class="n"></b><b class="m"></b><i class="m"></i></li></template></ul>`);
		const items = c.signal<Item[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
		const r = c.mount("body", (c) => c.each("ul", items, (c, el, item) => {
			el.firstElementChild!.remove();
			c.text(".m", (c) => c.get(item).name);
		}, "id"));
		expect(Array.from(document.querySelectorAll("li"), (li) => li.innerHTML)).toEqual([
			`<b class="m">a</b><i class="m">a</i>`,
			`<b class="m">b</b><i class="m">b</i>`,
		]);
		c.dispose(r);
	});

	test("selectors after c.html() in a row match its new markup", () => {
		page(`<ul><template><li><p class="body"><b class="n"></b></p></li></template></ul>`);
		const items = c.signal<Item[]>([{ id: 1, name: "a" }]);
		const r = c.mount("body", (c) => c.each("ul", items, (c, el, item) => {
			c.html(".body", c.signal(`<i>x</i><b class="n"></b>`));
			c.text(".body .n", (c) => c.get(item).name);
		}, "id"));
		expect(one("li").innerHTML).toBe(`<p class="body"><i>x</i><b class="n">a</b></p>`);
		c.dispose(r);
	});

	test("clearing a container that holds only the rows and the template empties it at once, and unbinds them", () => {
		page(`<ul><template><li><span class="n"></span></li></template></ul>`);
		const log: number[] = [];
		const items = c.signal<Item[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
		const r = c.mount("body", (c) => c.each("ul", items, (c, el, item) => {
			c.cleanup(() => log.push(c.peek(item).id));
			c.text(".n", (c) => c.get(item).name);
		}, "id"));
		c.set(items, []);
		expect(names()).toEqual([]);
		expect(one("ul").childNodes.length).toBe(1);
		expect(one("ul").lastElementChild!.localName).toBe("template");
		expect(log).toEqual([1, 2]);
		c.set(items, [{ id: 3, name: "c" }]);
		expect(names()).toEqual(["c"]);
		c.dispose(r);
	});

	test("clearing a container that holds more, as whitespace, removes only the rows", () => {
		page(`<ul> <template><li><span class="n"></span></li></template> </ul>`);
		const items = c.signal<Item[]>([]);
		const r = c.mount("body", (c) => c.each("ul", items, rowFn(), "id"));
		c.set(items, [{ id: 1, name: "a" }, { id: 2, name: "b" }]);
		c.set(items, []);
		expect(names()).toEqual([]);
		expect(one("ul").childNodes.length).toBe(3);
		c.dispose(r);
	});

	test("replacing every row clones the new ones in order, before the template", () => {
		page(`<ul><template><li><span class="n"></span></li></template></ul>`);
		const items = c.signal<Item[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
		const r = c.mount("body", (c) => c.each("ul", items, rowFn(), "id"));
		c.set(items, [{ id: 3, name: "c" }, { id: 4, name: "d" }, { id: 5, name: "e" }]);
		expect(names()).toEqual(["c", "d", "e"]);
		expect(one("ul").lastElementChild!.localName).toBe("template");
		c.set(items, [{ id: 4, name: "D" }, { id: 6, name: "f" }]);
		expect(names()).toEqual(["D", "f"]);
		c.dispose(r);
	});

	test("hydrates the server's rows, trims the extra ones", () => {
		page(`<ul><li><span class="n">a</span></li><li><span class="n">b</span></li><li><span class="n">c</span></li><template><li><span class="n"></span></li></template></ul>`);
		const first = one("li");
		const items = c.signal<Item[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
		c.mount("body", (c) => c.each("ul", items, rowFn(), "id"));
		expect(names()).toEqual(["a", "b"]);
		expect(one("li")).toBe(first);
	});

	test("creates rows past the server's", () => {
		page(LIST);
		const items = c.signal<Item[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
		c.mount("body", (c) => c.each("ul", items, rowFn(), "id"));
		expect(names()).toEqual(["a", "b"]);
		expect(one("ul").lastElementChild!.localName).toBe("template");
	});

	test("a kept key keeps its element and runs its fn once; the item signal updates", () => {
		page(LIST);
		const log: number[] = [];
		const items = c.signal<Item[]>([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
		c.mount("body", (c) => c.each("ul", items, rowFn(log), "id"));
		const li = document.querySelectorAll("li")[1];
		c.set(items, [{ id: 2, name: "B" }, { id: 3, name: "c" }]);
		expect(names()).toEqual(["B", "c"]);
		expect(one("li")).toBe(li);
		expect(log).toEqual([1, 2, 3]);
	});

	test("removed rows are disposed", () => {
		page(LIST);
		const tick = c.signal(0);
		let runs = 0;
		const items = c.signal([1, 2, 3]);
		c.mount("body", (c) =>
			c.each("ul", items, (c) => {
				c.effect((c) => {
					c.get(tick);
					runs++;
				});
			})
		);
		runs = 0;
		c.set(items, [2]);
		c.set(tick, 1);
		expect(runs).toBe(1);
		expect(document.querySelectorAll("li").length).toBe(1);
	});

	test("a row removed in the same batch as a change it reads never runs on it", () => {
		page(LIST);
		const selected = c.signal(1);
		const items = c.signal([1, 2, 3]);
		const seen: [number, number][] = [];
		c.mount("body", (c) =>
			c.each("ul", items, (c, el, item) => {
				c.effect((c) => {
					seen.push([c.peek(item), c.get(selected)]);
					/** Owning a child makes it a scoped effect: only its
					 *  level puts it after the list's driver. */
					c.effect(() => {});
				});
			})
		);
		seen.length = 0;
		c.batch(() => {
			c.set(selected, 2);
			c.set(items, [2, 3]);
		});
		expect(seen.some(([item]) => item === 1)).toBe(false);
	});

	test("a row removed in the same batch never runs on it, even when its effect owns nothing", () => {
		page(LIST);
		const selected = c.signal(1);
		const items = c.signal([1, 2, 3]);
		const seen: [number, number][] = [];
		c.mount("body", (c) =>
			c.each("ul", items, (c, el, item) => {
				c.effect((c) => {
					seen.push([c.peek(item), c.get(selected)]);
				});
			})
		);
		seen.length = 0;
		c.batch(() => {
			c.set(selected, 2);
			c.set(items, [2, 3]);
		});
		expect(seen.some(([item]) => item === 1)).toBe(false);
	});

	test("reorders match the items, keeping every element", () => {
		page(LIST);
		let seed = 7;
		function rand(n: number) {
			seed = (seed * 16807) % 2147483647;
			return seed % n;
		}
		const items = c.signal<Item[]>([]);
		c.mount("body", (c) => c.each("ul", items, rowFn(), "id"));
		const byId = new Map<number, Element>();
		for (let round = 0; round < 300; round++) {
			const pool: Item[] = [];
			const len = rand(12);
			const used = new Set<number>();
			while (pool.length < len) {
				const id = rand(16);
				if (!used.has(id)) {
					used.add(id);
					pool.push({ id, name: "n" + id });
				}
			}
			c.set(items, pool);
			const lis = Array.from(document.querySelectorAll("li"));
			expect(lis.map((li) => li.textContent)).toEqual(pool.map((p) => p.name));
			for (let i = 0; i < pool.length; i++) {
				const prev = byId.get(pool[i].id);
				if (prev !== void 0 && prev.isConnected) {
					expect(lis[i]).toBe(prev);
				}
				byId.set(pool[i].id, lis[i]);
			}
			expect(one("ul").lastElementChild!.localName).toBe("template");
		}
	});

	test("duplicate keys get rows of their own", () => {
		page(LIST);
		const items = c.signal<Item[]>([{ id: 1, name: "a" }]);
		c.mount("body", (c) => c.each("ul", items, rowFn(), "id"));
		c.set(items, [{ id: 1, name: "a" }, { id: 1, name: "b" }, { id: 2, name: "c" }]);
		expect(names().length).toBe(3);
	});

	test("a fn dep and nested lists", () => {
		page(`<ul class="o"><template><li><ol><template><li class="in"></li></template></ol></li></template></ul>`);
		const groups = c.signal([{ id: 1, kids: ["a", "b"] }, { id: 2, kids: ["c"] }]);
		c.mount("body", (c) =>
			c.each(".o", (c) => c.get(groups).slice(), (c, el, g) => {
				c.each("ol", (c) => c.get(g).kids, (c, el, k) => {
					c.text("", k);
				});
			}, "id")
		);
		expect(texts(".in")).toEqual(["a", "b", "c"]);
		c.set(groups, [{ id: 2, kids: ["c", "d"] }]);
		expect(texts(".in")).toEqual(["c", "d"]);
	});

	test("errors in a row's later run reach the scope's recover", () => {
		page(LIST);
		const items = c.signal([{ id: 1, v: 1 }]);
		let caught: string | null = null;
		c.mount("body", (c) => {
			c.recover((err) => {
				caught = (err.error as Error).message;
			});
			c.each("ul", items, (c, el, item) => {
				c.effect((c) => {
					if (c.get(item).v === 2) {
						throw new Error("row");
					}
				});
			}, "id");
		});
		c.set(items, [{ id: 1, v: 2 }]);
		expect(caught).toBe("row");
	});

	test("a c.fatal() in a row ends the whole tree", () => {
		page(LIST);
		const boom = c.signal(false);
		let r!: Root;
		let caught: unknown = null;
		r = c.root((r) => {
			r.mount("body", (c) => {
				c.each("ul", c.signal([1]), (c) => {
					c.effect((c) => {
						if (c.get(boom)) {
							c.fatal("row");
						}
					});
				});
			});
		});
		try {
			c.set(boom, true);
		} catch (err) {
			caught = err;
		}
		expect(isFatal(caught)).toBe(true);
		expect(errorsOf(caught)).toEqual(["row"]);
		expect(r.is(Status.Disposed)).toBe(true);
	});

	test("the rows go when the list's owner runs again; their markup stays for the next list", () => {
		page(LIST);
		const page2 = c.signal(1);
		const tick = c.signal(0);
		const items = c.signal([1, 2]);
		const runs: string[] = [];
		const r = c.root((r) => {
			r.mount("body", (c) => {
				c.effect((e) => {
					const p = e.get(page2);
					e.each("ul", items, (c, el, item) => {
						c.effect((c) => {
							c.get(tick);
							runs.push(p + ":" + c.peek(item));
						});
					});
				});
			});
		});
		const lis = Array.from(document.querySelectorAll("li"));
		c.set(page2, 2);
		/** The new list adopts the rows the old one left. */
		expect(Array.from(document.querySelectorAll("li"))).toEqual(lis);
		runs.length = 0;
		c.set(tick, 1);
		expect(runs).toEqual(["2:1", "2:2"]);
		c.dispose(r);
		runs.length = 0;
		c.set(tick, 2);
		expect(runs).toEqual([]);
		expect(document.querySelectorAll("li").length).toBe(2);
	});
});

describe("match and when", () => {
	test("when switches templates and disposes the old branch", () => {
		page(`<div class="box"><template><p class="yes"></p></template><template><p class="no"></p></template></div>`);
		const open = c.signal(true);
		const label = c.signal("hi");
		let runs = 0;
		c.mount("body", (c) =>
			c.when(".box", open, (c) => {
				c.effect((c) => {
					c.get(label);
					runs++;
				});
			})
		);
		expect(document.querySelector(".yes")).not.toBe(null);
		c.set(open, false);
		expect(document.querySelector(".yes")).toBe(null);
		expect(document.querySelector(".no")).not.toBe(null);
		runs = 0;
		c.set(label, "x");
		expect(runs).toBe(0);
	});

	test("hydrates the server's branch when it is the one picked", () => {
		page(`<div class="box"><p class="yes server">s</p><template><p class="yes"></p></template><template><p class="no"></p></template></div>`);
		const server = one(".server");
		c.mount("body", (c) => c.when(".box", c.signal(true)));
		expect(one(".yes")).toBe(server);
	});

	test("replaces the server's branch when another is picked, leaves strangers", () => {
		page(`<div class="box"><p class="yes">s</p><template><p class="yes"></p></template><template><p class="no"></p></template></div><div class="b2"><span>mine</span><template><p class="yes"></p></template></div>`);
		c.mount("body", (c) => {
			c.when(".box", c.signal(false));
			c.when(".b2", c.signal(true));
		});
		expect(document.querySelectorAll(".box p").length).toBe(1);
		expect(one(".box p").className).toBe("no");
		expect(document.querySelector(".b2 span")).not.toBe(null);
	});

	test("match picks by value, fn and default; same branch is a no-op", () => {
		page(`<div class="s"><template><b>ok</b></template><template><i>err</i></template><template><u>other</u></template></div>`);
		const state = c.signal("ok");
		c.mount("body", (c) =>
			c.match(".s", state, [{ match: "ok" }, { match: (v) => v.startsWith("e") }, {}])
		);
		const b = one(".s b");
		expect(b).not.toBe(null);
		c.set(state, "ok");
		expect(one(".s b")).toBe(b);
		c.set(state, "error");
		expect(document.querySelector(".s i")).not.toBe(null);
		c.set(state, "zzz");
		expect(document.querySelector(".s u")).not.toBe(null);
		expect(document.querySelectorAll(".s > :not(template)").length).toBe(1);
	});

	test("the branch goes when the mount is disposed; its element stays", () => {
		page(`<div class="box"><template><p class="yes"></p></template></div>`);
		const label = c.signal("a");
		const r = c.mount("body", (c) =>
			c.when(".box", c.signal(true), (c) => {
				c.text("", label);
			})
		);
		expect(texts(".yes")).toEqual(["a"]);
		c.dispose(r);
		c.set(label, "b");
		expect(texts(".yes")).toEqual(["a"]);
	});
});

describe("html views", () => {
	test("rebinds new markup and drops the old bindings", () => {
		page(`<div id="v"></div>`);
		const markup = c.signal(`<button>a</button>`);
		let clicks = 0;
		c.mount("body", (c) =>
			c.html("#v", markup, (c) => {
				c.on("button", "click", () => clicks++);
			})
		);
		const old = one("#v button");
		old.click();
		c.set(markup, `<button>b</button>`);
		old.click();
		one("#v button").click();
		expect(clicks).toBe(2);
	});

	test("the view's bindings go when the mount is disposed", () => {
		page(`<div id="v"></div>`);
		let clicks = 0;
		const r = c.mount("body", (c) =>
			c.html("#v", c.signal(`<button>a</button>`), (c) => {
				c.on("button", "click", () => clicks++);
			})
		);
		one("#v button").click();
		c.dispose(r);
		one("#v button").click();
		expect(clicks).toBe(1);
	});
});

describe("a scope's fn is a run", () => {
	test("a child made in a mount's fn that ends the tree stops the fn", () => {
		page(`<div id="a"></div>`);
		let after = false;
		let caught: unknown = null;
		try {
			c.mount("#a", (c) => {
				c.effect((cx) => cx.fatal("tree ends"));
				after = true;
			});
		} catch (err) {
			caught = err;
		}
		expect(after).toBe(false);
		expect(isFatal(caught)).toBe(true);
	});
});

describeDev("the global c inside a scope", () => {
	test("every anod/dom method throws at once through the global c in a run", () => {
		page(`<div id="a"><b></b><input><form></form></div>`);
		const s = c.signal("x");
		const flag = c.signal(true);
		const list = c.signal([] as string[]);
		const calls: [string, () => unknown][] = [
			["mount", () => c.mount("#a", () => {})],
			["el", () => c.el("b")],
			["text", () => c.text("b", s)],
			["html", () => c.html("b", s)],
			["show", () => c.show("b", flag)],
			["prop", () => c.prop("b", "title", s)],
			["attr", () => c.attr("b", "title", s)],
			["style", () => c.style("b", "color", s)],
			["on", () => c.on("b", "click", () => {})],
			["submit", () => c.submit("form", () => {})],
			["model", () => c.model("input", s)],
			["each", () => c.each("b", list, () => {})],
			["match", () => c.match("b", s, [])],
			["when", () => c.when("b", flag, () => {})],
		];
		const thrown: string[] = [];
		const e = c.effect(() => {
			for (const [name, call] of calls) {
				try {
					call();
				} catch (err) {
					if (/global c inside a callback anod runs/.test(String((err as Error).message))) {
						thrown.push(name);
					}
				}
			}
		});
		expect(thrown).toEqual(calls.map(([name]) => name));
		c.dispose(e);
	});

	test("an anod/dom method whose selector matches nothing still throws through the global c in a run", () => {
		page(`<div id="a"></div>`);
		const s = c.signal("x");
		const flag = c.signal(true);
		const list = c.signal([] as string[]);
		const calls: [string, () => unknown][] = [
			["text", () => c.text("#none", s)],
			["html", () => c.html("#none", s)],
			["show", () => c.show("#none", flag)],
			["prop", () => c.prop("#none", "title", s)],
			["attr", () => c.attr("#none", "title", s)],
			["style", () => c.style("#none", "color", s)],
			["model", () => c.model("#none", s)],
			["match", () => c.match("#none", s, [])],
			["when", () => c.when("#none", flag, () => {})],
		];
		const thrown: string[] = [];
		const e = c.effect(() => {
			for (const [name, call] of calls) {
				try {
					call();
				} catch (err) {
					if (/global c inside a callback anod runs/.test(String((err as Error).message))) {
						thrown.push(name);
					}
				}
			}
		});
		expect(thrown).toEqual(calls.map(([name]) => name));
		c.dispose(e);
	});

	test("c.model() through the global c in a run throws before it writes what a user typed", () => {
		page(`<input id="m" value="server">`);
		one<HTMLInputElement>("#m").value = "typed";
		const s = c.signal("server");
		let error: unknown = null;
		const e = c.effect(() => {
			try {
				// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
				c.model("#m", s);
			} catch (err) {
				error = err;
			}
		});
		expect(String((error as Error).message)).toMatch(/global c inside a callback anod runs/);
		expect(c.peek(s)).toBe("server");
		c.dispose(e);
	});

	test("a mount's fn that uses the global c throws, and the global c works again after", () => {
		page(`<div id="a"></div>`);
		let error: unknown = null;
		const r = c.mount("#a", () => {
			try {
				// oxlint-disable-next-line anod/no-global-context-in-run -- pins that the dev build throws
				c.signal(1);
			} catch (err) {
				error = err;
			}
		});
		expect(String((error as Error).message)).toMatch(/global c inside a callback anod runs/);
		expect(c.peek(c.signal(2))).toBe(2);
		c.dispose(r);
	});
});
