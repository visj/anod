/**
 * anod/vdom, against happy-dom. Run in a process of its own (bun run
 * test:vdom): importing anod/vdom installs c.render() on every context,
 * and Bun shares modules across test files.
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { describe, describeDev, test, expect } from "#test-runner";
import { c } from "#anod";
import type { EffectReader, ReadonlySignal } from "#anod";
import { html, svg, h, list } from "#anod-vdom";
import type { Child, Html, VNode } from "#anod-vdom";

GlobalRegistrator.register();

function page() {
	document.body.innerHTML = `<div id="app">loading</div>`;
	return document.getElementById("app")!;
}

function one<E extends Element = HTMLElement>(sel: string) {
	return document.querySelector<E>(sel)!;
}

function all(sel: string) {
	return Array.from(document.querySelectorAll(sel));
}

function texts(sel: string) {
	return all(sel).map((el) => el.textContent);
}

/** Counts the elements made while fn runs: a clone makes none. */
function countCreates(fn: () => void) {
	const doc = document as unknown as { createElement: (t: string) => Element };
	const make = doc.createElement;
	let count = 0;
	doc.createElement = function (this: Document, t: string) {
		count++;
		return make.call(this, t);
	};
	try {
		fn();
	} finally {
		doc.createElement = make;
	}
	return count;
}

/** Counts each attribute an element's setAttribute, removeAttribute or className writes. */
function countWrites(els: Element[]) {
	const box = { writes: 0 };
	for (const el of els) {
		const set = el.setAttribute.bind(el);
		const del = el.removeAttribute.bind(el);
		el.setAttribute = (n: string, v: string) => {
			box.writes++;
			set(n, v);
		};
		el.removeAttribute = (n: string) => {
			box.writes++;
			del(n);
		};
		Object.defineProperty(el, "className", {
			set(v) {
				box.writes++;
				set("class", v);
			},
			get() {
				return el.getAttribute("class") ?? "";
			},
		});
	}
	return box;
}

describe("rendering", () => {
	test("a template renders its markup, and render replaces what the element held", () => {
		const app = page();
		const r = c.render(app, html`<div class="a" id="x"><span>hi</span> there</div>`);
		expect(app.innerHTML).toBe(`<div class="a" id="x"><span>hi</span> there</div>`);
		c.dispose(r);
	});

	test("render matches a selector", () => {
		page();
		const r = c.render("#app", html`<p>ready</p>`);
		expect(one("#app").innerHTML).toBe("<p>ready</p>");
		c.dispose(r);
	});

	test("nothing, booleans, numbers and nested arrays", () => {
		const app = page();
		const r = c.render(app, html`<div>${[null, false, true, 1, [2, [3, "4"]], undefined]}</div>`);
		expect(app.textContent).toBe("1234");
		c.dispose(r);
	});

	test("disposing stops the updates and leaves the markup", () => {
		const app = page();
		const s = c.signal("a");
		const r = c.render(app, html`<b>${s}</b>`);
		c.set(s, "b");
		expect(app.textContent).toBe("b");
		c.dispose(r);
		c.set(s, "c");
		expect(app.textContent).toBe("b");
	});

	test("a render made in a mount's scope goes with it", () => {
		const app = page();
		const s = c.signal(1);
		const r = c.root((r) => {
			r.render(app, html`<i>${s}</i>`);
		});
		c.set(s, 2);
		expect(app.textContent).toBe("2");
		c.dispose(r);
		c.set(s, 3);
		expect(app.textContent).toBe("2");
	});

	test("a render made in a run goes when the run does", () => {
		const app = page();
		const on = c.signal(true);
		const s = c.signal("x");
		c.root((r) => {
			r.effect((c) => {
				if (c.get(on)) {
					c.render(app, html`<i>${s}</i>`);
				}
			});
		});
		c.set(on, false);
		c.set(s, "y");
		expect(app.textContent).toBe("x");
	});

	test("one template value renders in many places, and the same value again is skipped", () => {
		document.body.innerHTML = `<p class="t"></p><p class="t"></p>`;
		const s = c.signal(0);
		const shared = html`<em>static</em>`;
		let renders = 0;
		function C(c: EffectReader, _: {}) {
			renders++;
			return html`<b>${c.get(s)}${shared}</b>`;
		}
		const r = c.render(".t", h(C));
		const em = one("em");
		c.set(s, 1);
		expect(renders).toBe(4);
		expect(texts(".t")).toEqual(["1static", "1static"]);
		expect(one("em")).toBe(em);
		c.dispose(r);
	});
});

describe("templates", () => {
	test("a template is parsed once: each mount clones it, and makes no element", () => {
		const app = page();
		function Row(props: { id: number; label: string }) {
			return html`<tr class="row"><td class="id">${props.id}</td><td><a href=${"#" + props.id}>${props.label}</a></td><td>x</td></tr>`;
		}
		let r: unknown;
		/** One <template> each, to parse the table's and the row's markup. */
		const made = countCreates(() => {
			r = c.render(app, html`<table><tbody>${[1, 2, 3].map((id) => h(Row, { id, label: "l" + id }))}</tbody></table>`);
		});
		expect(made).toBe(2);
		expect(texts("tr")).toEqual(["1l1x", "2l2x", "3l3x"]);
		expect(all("a").map((el) => el.getAttribute("href"))).toEqual(["#1", "#2", "#3"]);
		const again = countCreates(() => {
			c.dispose(r as never);
			r = c.render(app, html`<table><tbody>${[4].map((id) => h(Row, { id, label: "l" }))}</tbody></table>`);
		});
		expect(again).toBe(1);
		c.dispose(r as never);
	});

	test("an attribute's value is a hole quoted, unquoted, or in single quotes", () => {
		const app = page();
		const r = c.render(app, html`<p title=${"a"} lang="${"b"}" dir='${"rtl"}' id="static">x</p>`);
		expect(app.innerHTML).toBe(`<p id="static" title="a" lang="b" dir="rtl">x</p>`);
		c.dispose(r);
	});

	test("a child hole between text, beside elements, at the top, and in a table", () => {
		const app = page();
		const r = c.render(app, html`${"<"}a ${1} b<i>${2}</i>${3}<table><tbody>${html`<tr><td>${4}</td></tr>`}</tbody></table>${5}`);
		expect(app.innerHTML).toBe(`&lt;a 1 b<i>2</i>3<table><tbody><tr><td>4</td></tr></tbody></table>5`);
		c.dispose(r);
	});

	test("whitespace between tags with a line break is dropped, but in <pre>; inline spaces stay", () => {
		const app = page();
		const r = c.render(
			app,
			html`
				<div>
					<b>a</b> <i>${"b"}</i>
					<pre><b>a</b>
<b>b</b></pre>
				</div>
			`
		);
		expect(app.innerHTML).toBe(`<div><b>a</b> <i>b</i><pre><b>a</b>\n<b>b</b></pre></div>`);
		c.dispose(r);
	});

	test("a hole inside an attribute's value with other text, or in a comment, is passed over", () => {
		const app = page();
		const r = c.render(app, html`<p class="a ${"b"}"><!-- ${"c"} -->${"d"}</p>`);
		expect(one("p").getAttribute("class")).toBe("a ");
		expect(one("p").textContent).toBe("d");
		c.dispose(r);
	});

	test("a template of many nodes, with holes at the top, moves and goes as one", () => {
		const app = page();
		const items = c.signal([{ id: 1 }, { id: 2 }]);
		const r = c.render(app, html`<div>${list(items, "id", (it) => html`<b>${it.id}</b>${it.id === 2 ? [html`<i>x</i>`, html`<i>y</i>`] : "-"}`)}</div>`);
		expect(one("#app > div").innerHTML).toBe(`<b>1</b>-<b>2</b><i>x</i><i>y</i>`);
		c.set(items, [{ id: 2 }, { id: 3 }, c.peek(items)[0]!]);
		expect(one("#app > div").innerHTML).toBe(`<b>2</b><i>x</i><i>y</i><b>3</b>-<b>1</b>-`);
		c.set(items, [{ id: 3 }]);
		expect(one("#app > div").innerHTML).toBe(`<b>3</b>-`);
		c.dispose(r);
	});

	test("an empty template, and one that is only a hole", () => {
		const app = page();
		const k = c.signal(0);
		function C(c: EffectReader, _: {}) {
			const i = c.get(k);
			return html`<p>${i === 0 ? html`` : html`${i === 1 ? "one" : [html`<b>2</b>`, html`<i>2</i>`]}`}</p>`;
		}
		const r = c.render(app, h(C));
		expect(app.innerHTML).toBe("<p></p>");
		c.set(k, 1);
		expect(app.innerHTML).toBe("<p>one</p>");
		c.set(k, 2);
		expect(app.innerHTML).toBe("<p><b>2</b><i>2</i></p>");
		c.set(k, 1);
		expect(app.innerHTML).toBe("<p>one</p>");
		c.dispose(r);
	});

	/** A foreignObject's children are HTML in a browser; happy-dom's parser makes them SVG. */
	test("SVG: an <svg> in html``, and svg`` fragments", () => {
		const app = page();
		const dot = (r: number) => svg`<circle cx="5" cy="5" r=${r} class="dot" />`;
		const r = c.render(app, html`<svg viewBox="0 0 10 10">${dot(4)}</svg>`);
		const svgNs = "http://www.w3.org/2000/svg";
		expect(one("svg").namespaceURI).toBe(svgNs);
		expect(one("svg").getAttribute("viewBox")).toBe("0 0 10 10");
		expect(one("circle").namespaceURI).toBe(svgNs);
		expect(one("circle").getAttribute("r")).toBe("4");
		expect(one("circle").getAttribute("class")).toBe("dot");
		c.dispose(r);
	});

	test("a template from another call site is mounted anew, even with the same markup", () => {
		const app = page();
		const k = c.signal(0);
		function C(c: EffectReader, _: {}) {
			return c.get(k) === 0 ? html`<p>${"a"}</p>` : html`<p>${"a"}</p>`;
		}
		const r = c.render(app, h(C));
		const p = one("p");
		c.set(k, 1);
		expect(one("p")).not.toBe(p);
		expect(app.innerHTML).toBe("<p>a</p>");
		c.dispose(r);
	});
});

describe("patching a clone", () => {
	test("only the holes whose values changed are written", () => {
		const app = page();
		const sel = c.signal(1);
		const label = c.signal("a");
		const log: string[] = [];
		function Row(props: { id: number; label: string; on: boolean }) {
			return html`<tr class=${props.on ? "danger" : null}><td class="col">${props.id}</td><td><a onclick=${() => log.push(props.label + props.id)}>${props.label}</a></td></tr>`;
		}
		function T(c: EffectReader, _: {}) {
			const s = c.get(sel);
			const l = c.get(label);
			return html`<table><tbody>${[1, 2, 3].map((id) => h(Row, { key: id, id, label: l, on: id === s }))}</tbody></table>`;
		}
		const r = c.render(app, h(T));
		const rows = all("tr");
		const cells = all("td");
		expect(rows.map((el) => el.className)).toEqual(["danger", "", ""]);
		const box = countWrites(all("tr, td, a"));
		c.set(sel, 3);
		expect(all("tr")).toEqual(rows);
		expect(rows.map((el) => el.getAttribute("class"))).toEqual([null, null, "danger"]);
		/** Row 1's class goes, row 3's comes: nothing else is written. */
		expect(box.writes).toBe(2);
		c.set(label, "b");
		expect(all("td")).toEqual(cells);
		expect(texts("tr")).toEqual(["1b", "2b", "3b"]);
		(all("a")[1] as HTMLElement).click();
		expect(log).toEqual(["b2"]);
		c.dispose(r);
	});

	test("a child hole's text node shows text and nothing; anything else mounts in its place, and text again", () => {
		const app = page();
		const k = c.signal(0);
		const views: Child[] = ["a", "b", html`<i>x</i>`, null, 7, "", [html`<b>1</b>`, "2"], "c"];
		function C(c: EffectReader, _: {}) {
			return html`<p>${views[c.get(k)]}</p>`;
		}
		const r = c.render(app, h(C));
		const p = app.firstElementChild!;
		const node = p.firstChild;
		const out: string[] = [];
		for (let i = 0; i < views.length; i++) {
			c.set(k, i);
			out.push(p.innerHTML + "|" + p.childNodes.length);
			if (i === 1) {
				expect(p.firstChild).toBe(node);
			}
		}
		expect(out).toEqual(["a|1", "b|1", "<i>x</i>|1", "|1", "7|1", "|1", "<b>1</b>2|2", "c|1"]);
		c.dispose(r);
	});

	test("nested templates patch in place, and bindings move to a new signal", () => {
		const app = page();
		const a1 = c.signal("a1");
		const a2 = c.signal("a2");
		const which = c.signal(1);
		function Leaf(props: { s: typeof a1 }) {
			return html`<i title=${props.s}>${props.s}</i>`;
		}
		function Mid(props: { s: typeof a1; n: number }) {
			return html`<p>${props.n}${h(Leaf, { s: props.s })}</p>`;
		}
		function T(c: EffectReader, _: {}) {
			const w = c.get(which);
			return html`<div>${h(Mid, { s: w === 1 ? a1 : a2, n: w })}</div>`;
		}
		const r = c.render(app, h(T));
		const i = one("i");
		c.set(which, 2);
		expect(one("i")).toBe(i);
		expect(app.innerHTML).toBe(`<div><p>2<i title="a2">a2</i></p></div>`);
		c.set(a1, "x");
		c.set(a2, "y");
		expect(app.innerHTML).toBe(`<div><p>2<i title="y">y</i></p></div>`);
		c.dispose(r);
	});

	test("an attribute moves between static and bound", () => {
		const app = page();
		const k = c.signal(0);
		const s = c.signal("s");
		function C(c: EffectReader, _: {}) {
			const i = c.get(k);
			return html`<p title=${i === 1 ? s : i === 2 ? null : "static"}></p>`;
		}
		const r = c.render(app, h(C));
		const p = one("p");
		expect(p.getAttribute("title")).toBe("static");
		c.set(k, 1);
		expect(p.getAttribute("title")).toBe("s");
		c.set(s, "t");
		expect(p.getAttribute("title")).toBe("t");
		c.set(k, 2);
		expect(p.hasAttribute("title")).toBe(false);
		c.set(s, "u");
		expect(p.hasAttribute("title")).toBe(false);
		c.set(k, 0);
		expect(p.getAttribute("title")).toBe("static");
		c.dispose(r);
	});
});

describe("template components", () => {
	test("the same props, shallowly, leave it be; new props run it again and patch its clone", () => {
		const app = page();
		const tick = c.signal(0);
		const label = c.signal("a");
		let runs = 0;
		function T(props: { label: string }) {
			runs++;
			return html`<i>${props.label}</i>`;
		}
		function P(c: EffectReader, _: {}) {
			c.get(tick);
			return html`<div>${h(T, { label: c.get(label) })}</div>`;
		}
		const r = c.render(app, h(P));
		const i = one("i");
		c.set(tick, 1);
		expect(runs).toBe(1);
		c.set(label, "b");
		expect(runs).toBe(2);
		expect(one("i")).toBe(i);
		expect(app.textContent).toBe("b");
		c.dispose(r);
	});

	test("its signals and listeners are bound in each clone", () => {
		const app = page();
		const n = c.signal(0);
		const log: number[] = [];
		const shared = html`<b>${n}</b>`;
		function Item(props: { id: number }) {
			return html`<li title=${n} onclick=${() => log.push(props.id)}>${shared}${(c: EffectReader) => c.get(n) * props.id}</li>`;
		}
		const r = c.render(app, html`<ul>${[1, 2].map((id) => h(Item, { id }))}</ul>`);
		c.set(n, 3);
		expect(texts("li")).toEqual(["33", "36"]);
		expect(all("li").map((el) => el.getAttribute("title"))).toEqual(["3", "3"]);
		(all("li")[1] as HTMLElement).click();
		expect(log).toEqual([2]);
		c.dispose(r);
	});

	test("one that returns another template is mounted anew", () => {
		const app = page();
		const on = c.signal(true);
		function Cell(props: { on: boolean }) {
			return props.on ? html`<p class="on"><b>on</b></p>` : html`<p><i>off</i></p>`;
		}
		function T(c: EffectReader, _: {}) {
			return html`<div>${h(Cell, { on: c.get(on) })}</div>`;
		}
		const r = c.render(app, h(T));
		c.set(on, false);
		expect(app.innerHTML).toBe(`<div><p><i>off</i></p></div>`);
		c.set(on, true);
		expect(app.innerHTML).toBe(`<div><p class="on"><b>on</b></p></div>`);
		c.dispose(r);
	});

	test("refs are called for each clone, once, in the page", () => {
		const app = page();
		const k = c.signal(0);
		const seen: string[] = [];
		function T(props: { id: string; k: number }) {
			return html`<i id=${props.id} ref=${(el: Element) => seen.push(el.id + ":" + el.isConnected)}>${props.k}</i>`;
		}
		function P(c: EffectReader, _: {}) {
			const i = c.get(k);
			return html`<div>${h(T, { id: "a", k: i })}${h(T, { id: "b", k: i })}</div>`;
		}
		const r = c.render(app, h(P));
		c.set(k, 1);
		expect(seen).toEqual(["a:true", "b:true"]);
		c.dispose(r);
	});
});

describe("list()", () => {
	type Item = { id: number; label: string };
	const Row = (item: Item) => html`<li>${item.label}</li>`;

	test("follows a signal on its own: what renders it doesn't run again", () => {
		const app = page();
		const items = c.signal<Item[]>([{ id: 1, label: "a" }, { id: 2, label: "b" }]);
		let renders = 0;
		function L(c: EffectReader, _: {}) {
			renders++;
			return html`<ul>${list(items, "id", Row)}</ul>`;
		}
		const r = c.render(app, h(L));
		expect(texts("li")).toEqual(["a", "b"]);
		const b = all("li")[1];
		c.set(items, [c.peek(items)[1]!, { id: 3, label: "c" }, c.peek(items)[0]!]);
		expect(texts("li")).toEqual(["b", "c", "a"]);
		expect(all("li")[0]).toBe(b);
		expect(renders).toBe(1);
		c.dispose(r);
	});

	test("a row is made once per key; an item that is not the same object runs fn again, and patches it", () => {
		const app = page();
		const first: Item = { id: 1, label: "a" };
		const items = c.signal<Item[]>([first, { id: 2, label: "b" }]);
		let made = 0;
		const r = c.render(app, html`<ul>${list(items, (item) => item.id, (item) => (made++, Row(item)))}</ul>`);
		const before = all("li");
		c.set(items, [first, { id: 2, label: "B" }]);
		expect(texts("li")).toEqual(["a", "B"]);
		expect(all("li")).toEqual(before);
		expect(made).toBe(3);
		c.set(items, [{ id: 2, label: "B!" }, first]);
		expect(texts("li")).toEqual(["B!", "a"]);
		expect(all("li")).toEqual([before[1], before[0]]);
		c.dispose(r);
	});

	test("an array, a fn, an empty list, and clearing", () => {
		const app = page();
		const n = c.signal(2);
		const r = c.render(
			app,
			html`<div>
				<ul class="a">${list([{ id: 1, label: "x" }], "id", Row)}</ul>
				<ul class="f">${list((c) => Array.from({ length: c.get(n) }, (_, i) => ({ id: i, label: "r" + i })), "id", Row)}</ul>
			</div>`
		);
		expect(texts(".a li")).toEqual(["x"]);
		expect(texts(".f li")).toEqual(["r0", "r1"]);
		c.set(n, 0);
		expect(one(".f").childNodes.length).toBe(1);
		c.set(n, 3);
		expect(texts(".f li")).toEqual(["r0", "r1", "r2"]);
		c.dispose(r);
	});

	test("a bound attribute writes only what changed, and nothing over nothing", () => {
		const app = page();
		const sel = c.signal(0);
		const items = [{ id: 1, label: "a" }, { id: 2, label: "b" }];
		const r = c.render(app, html`<ul>${list(items, "id", (item) => html`<li class=${(c: EffectReader) => (c.get(sel) === item.id ? "on" : null)}>${item.label}</li>`)}</ul>`);
		const lis = all("li");
		const box = countWrites(lis);
		c.set(sel, 1);
		expect(box.writes).toBe(1);
		c.set(sel, 2);
		expect(box.writes).toBe(3);
		expect(lis.map((el) => el.getAttribute("class"))).toEqual([null, "on"]);
		c.dispose(r);
	});

	test("rows that are all their parent holds are emptied at once", () => {
		const app = page();
		const items = c.signal<Item[]>([{ id: 1, label: "1" }, { id: 2, label: "2" }]);
		const r = c.render(app, html`<ul>${list(items, "id", Row)}</ul>`);
		const ul0 = one("ul");
		let removes = 0;
		let empties = 0;
		let inside = false;
		const rm = ul0.removeChild.bind(ul0);
		ul0.removeChild = <T extends Node>(n: T) => {
			if (!inside) removes++;
			return rm(n);
		};
		let proto = Object.getPrototypeOf(ul0);
		while (!Object.getOwnPropertyDescriptor(proto, "textContent")) {
			proto = Object.getPrototypeOf(proto);
		}
		const text = Object.getOwnPropertyDescriptor(proto, "textContent")!;
		Object.defineProperty(ul0, "textContent", {
			get() {
				return text.get!.call(ul0);
			},
			set(v) {
				empties++;
				inside = true;
				text.set!.call(ul0, v);
				inside = false;
			},
		});
		c.set(items, []);
		expect(ul0.childNodes.length).toBe(1);
		expect(removes).toBe(0);
		expect(empties).toBe(1);
		c.set(items, [{ id: 4, label: "4" }]);
		expect(texts("li")).toEqual(["4"]);
		c.dispose(r);
	});

	test("a removed row's bindings run no more", () => {
		const app = page();
		const tick = c.signal(0);
		const items = c.signal<Item[]>([{ id: 1, label: "a" }, { id: 2, label: "b" }]);
		const log: number[] = [];
		const title = (item: Item) => (c: EffectReader) => {
			log.push(item.id);
			return "" + c.get(tick);
		};
		const r = c.render(app, html`<ul>${list(items, "id", (item) => html`<li title=${title(item)}>${item.label}</li>`)}</ul>`);
		c.set(items, [c.peek(items)[1]!]);
		log.length = 0;
		c.set(tick, 1);
		expect(log).toEqual([2]);
		c.dispose(r);
		log.length = 0;
		c.set(tick, 2);
		expect(log).toEqual([]);
	});

	test("rows of template components", () => {
		const app = page();
		const items = c.signal<Item[]>([{ id: 1, label: "a" }]);
		function R(props: { item: Item }) {
			return html`<li>${props.item.label}</li>`;
		}
		const r = c.render(app, html`<ul>${list(items, "id", (item) => h(R, { item }))}</ul>`);
		c.set(items, [{ id: 2, label: "b" }, c.peek(items)[0]!]);
		expect(texts("li")).toEqual(["b", "a"]);
		c.dispose(r);
	});
});

describe("arrays changed in place (c.touch)", () => {
	type Item = { id: number; label: string };
	const Row = (item: Item) => html`<li>${item.label}</li>`;
	const items3 = () => [{ id: 1, label: "a" }, { id: 2, label: "b" }, { id: 3, label: "c" }];

	test("a list follows a signal changed in place: swaps, removes, adds, and clearing", () => {
		const app = page();
		const items = c.signal<Item[]>(items3());
		const r = c.render(app, html`<ul>${list(items, "id", Row)}</ul>`);
		const before = all("li");
		c.touch(items, (rows) => {
			const first = rows[0]!;
			rows[0] = rows[2]!;
			rows[2] = first;
		});
		expect(texts("li")).toEqual(["c", "b", "a"]);
		expect(all("li")).toEqual([before[2], before[1], before[0]]);
		c.touch(items, (rows) => { rows[1] = { id: 2, label: "B" }; });
		expect(texts("li")).toEqual(["c", "B", "a"]);
		expect(all("li")[1]).toBe(before[1]);
		c.touch(items, (rows) => { rows.splice(0, 1); });
		expect(texts("li")).toEqual(["B", "a"]);
		c.touch(items, (rows) => { rows.push({ id: 4, label: "d" }, { id: 5, label: "e" }); });
		expect(texts("li")).toEqual(["B", "a", "d", "e"]);
		c.touch(items, (rows) => { rows.length = 0; });
		expect(all("li").length).toBe(0);
		c.touch(items, (rows) => { rows.push({ id: 6, label: "f" }); });
		expect(texts("li")).toEqual(["f"]);
		c.dispose(r);
	});

	test("keyed components mapped from a signal changed in place", () => {
		const app = page();
		const items = c.signal<Item[]>(items3());
		let runs = 0;
		function R(props: { item: Item }) {
			runs++;
			return html`<li>${props.item.label}</li>`;
		}
		function L(c: EffectReader, _: {}) {
			return html`<ul>${c.get(items).map((item) => h(R, { key: item.id, item }))}</ul>`;
		}
		const r = c.render(app, h(L));
		const before = all("li");
		c.touch(items, (rows) => { rows[1] = { id: 2, label: "B" }; });
		expect(texts("li")).toEqual(["a", "B", "c"]);
		expect(all("li")).toEqual(before);
		expect(runs).toBe(4);
		c.touch(items, (rows) => { rows.reverse(); });
		expect(texts("li")).toEqual(["c", "B", "a"]);
		expect(runs).toBe(4);
		c.dispose(r);
	});

	test("the same array, changed in place, as a child, a template component's prop, and a list's items", () => {
		const app = page();
		const items = c.signal(["a", "b"]);
		function Count(props: { items: string[] }) {
			return html`<b>${props.items.length}</b>`;
		}
		function C(c: EffectReader, _: {}) {
			const arr = c.get(items);
			return html`<p>${arr}</p>${h(Count, { items: arr })}<ul>${list(arr, (s) => s, (s) => html`<li>${s}</li>`)}</ul>`;
		}
		const r = c.render(app, h(C));
		c.touch(items, (arr) => { arr.push("c"); });
		expect(one("p").textContent).toBe("abc");
		expect(one("b").textContent).toBe("3");
		expect(texts("li")).toEqual(["a", "b", "c"]);
		c.touch(items, (arr) => { arr.sort((x, y) => (x < y ? 1 : -1)); });
		expect(one("p").textContent).toBe("cba");
		expect(texts("li")).toEqual(["c", "b", "a"]);
		c.dispose(r);
	});
});

describe("text and attributes", () => {
	test("a signal child writes its text node, without a render", () => {
		const app = page();
		const s = c.signal(1);
		let renders = 0;
		function C() {
			renders++;
			return html`<p>n = ${s}</p>`;
		}
		const r = c.render(app, h(C));
		const node = app.querySelector("p")!.lastChild;
		c.set(s, 2);
		expect(app.textContent).toBe("n = 2");
		expect(app.querySelector("p")!.lastChild).toBe(node);
		expect(renders).toBe(1);
		c.dispose(r);
	});

	test("another signal in its place binds a new text node, and the old one writes nothing", () => {
		const app = page();
		const a = c.signal("a");
		const b = c.signal("b");
		const which = c.signal(true);
		const r = c.render(app, html`<p>${(c: EffectReader) => (c.get(which) ? a : b)}</p>`);
		expect(app.textContent).toBe("a");
		c.set(which, false);
		expect(app.textContent).toBe("b");
		c.set(a, "A");
		expect(app.textContent).toBe("b");
		c.set(b, "B");
		expect(app.textContent).toBe("B");
		c.dispose(r);
	});

	test("attributes as anod/dom writes them: booleans, aria, removal", () => {
		const app = page();
		const on = c.signal(true);
		function C(c: EffectReader, _: {}) {
			const o = c.get(on);
			return html`<div hidden=${o} aria-expanded=${!o} title=${o ? "t" : undefined}></div>`;
		}
		const r = c.render(app, h(C));
		const el = app.firstElementChild!;
		expect(el.getAttribute("hidden")).toBe("");
		expect(el.getAttribute("aria-expanded")).toBe("false");
		expect(el.getAttribute("title")).toBe("t");
		c.set(on, false);
		expect(el.hasAttribute("hidden")).toBe(false);
		expect(el.getAttribute("aria-expanded")).toBe("true");
		expect(el.hasAttribute("title")).toBe(false);
		c.dispose(r);
	});

	test("a class, and a style as a string or an object", () => {
		const app = page();
		const k = c.signal(0);
		function C(c: EffectReader, _: {}) {
			const n = c.get(k);
			return html`<div class=${n === 0 ? "a b" : "c"} style=${n === 0 ? { color: "red", "margin-top": "1px" } : n === 1 ? { color: "blue" } : "width: 2px"}></div>`;
		}
		const r = c.render(app, h(C));
		const el = app.firstElementChild as HTMLElement;
		expect(el.className).toBe("a b");
		expect(el.style.getPropertyValue("color")).toBe("red");
		expect(el.style.getPropertyValue("margin-top")).toBe("1px");
		c.set(k, 1);
		expect(el.className).toBe("c");
		expect(el.style.getPropertyValue("color")).toBe("blue");
		expect(el.style.getPropertyValue("margin-top")).toBe("");
		c.set(k, 2);
		expect(el.style.getPropertyValue("color")).toBe("");
		expect(el.style.getPropertyValue("width")).toBe("2px");
		c.dispose(r);
	});

	test("a signal attribute binds it, without a render", () => {
		const app = page();
		const cls = c.signal("on");
		let renders = 0;
		function C() {
			renders++;
			return html`<p class=${cls}></p>`;
		}
		const r = c.render(app, h(C));
		c.set(cls, "off");
		expect(app.firstElementChild!.className).toBe("off");
		expect(renders).toBe(1);
		c.dispose(r);
	});

	test("a fn attribute is an effect, and a new fn in its place runs again in it", () => {
		const app = page();
		const n = c.signal(1);
		const k = c.signal("x");
		let renders = 0;
		let effects = 0;
		function C(c: EffectReader, _: {}) {
			renders++;
			const suffix = c.get(k);
			return html`<p title=${(c: EffectReader) => (effects++, c.get(n) + suffix)}></p>`;
		}
		const r = c.render(app, h(C));
		const el = app.firstElementChild!;
		expect(el.getAttribute("title")).toBe("1x");
		c.set(n, 2);
		expect(el.getAttribute("title")).toBe("2x");
		expect(renders).toBe(1);
		c.set(k, "y");
		expect(el.getAttribute("title")).toBe("2y");
		c.set(n, 3);
		expect(el.getAttribute("title")).toBe("3y");
		expect(effects).toBe(4);
		c.dispose(r);
	});

	test("value and checked are compared with what the control holds", () => {
		const app = page();
		const v = c.signal("a");
		function C(c: EffectReader, _: {}) {
			return html`<input value=${c.get(v)} checked=${true} />`;
		}
		const r = c.render(app, h(C));
		const el = app.firstElementChild as HTMLInputElement;
		expect(el.value).toBe("a");
		expect(el.checked).toBe(true);
		el.value = "typed";
		c.set(v, "b");
		expect(el.value).toBe("b");
		c.dispose(r);
	});

	test("a select's value is set once its options are there", () => {
		const app = page();
		const r = c.render(app, html`<select value=${"b"}><option value="a">A</option><option value="b">B</option></select>`);
		expect((app.firstElementChild as HTMLSelectElement).value).toBe("b");
		c.dispose(r);
	});
});

describe("with anod/dom's scopes", () => {
	test("a render inside a component matches its selector in the document: its scopes hold no element", () => {
		document.body.innerHTML = `<div id="app"></div><div id="side"></div>`;
		function C(c: EffectReader, _: {}) {
			c.render("#side", html`<b>side</b>`);
			return html`<i></i>`;
		}
		const r = c.render("#app", h(C));
		expect(one("#side").textContent).toBe("side");
		expect(one("#app").innerHTML).toBe("<i></i>");
		c.dispose(r);
	});
});

describe("events", () => {
	test("a handler gets the event and the element; its writes land together, one render for two", () => {
		const app = page();
		const a = c.signal(0);
		const b = c.signal(0);
		let renders = 0;
		let target: Element | null = null;
		function C(c: EffectReader, _: {}) {
			renders++;
			return html`<button onClick=${(_ev: Event, el: Element) => {
				target = el;
				c.set(a, 1);
				c.set(b, 1);
			}}>${c.get(a) + c.get(b)}</button>`;
		}
		const r = c.render(app, h(C));
		one("button").click();
		expect(renders).toBe(2);
		expect(app.textContent).toBe("2");
		expect(target).toBe(one("button"));
		c.dispose(r);
	});

	test("a new handler is swapped in, and removed when it goes", () => {
		const app = page();
		const mode = c.signal<"a" | "b" | "none">("a");
		const seen: string[] = [];
		function C(c: EffectReader, _: {}) {
			const m = c.get(mode);
			return html`<button onclick=${m === "none" ? null : () => seen.push(m)}>x</button>`;
		}
		const r = c.render(app, h(C));
		one("button").click();
		c.set(mode, "b");
		one("button").click();
		c.set(mode, "none");
		one("button").click();
		c.set(mode, "a");
		one("button").click();
		expect(seen).toEqual(["a", "b", "a"]);
		c.dispose(r);
	});
});

describe("components", () => {
	test("a render runs again when a signal it read changes", () => {
		const app = page();
		const items = c.signal(["a"]);
		function L(c: EffectReader, _: {}) {
			return html`<ul>${c.get(items).map((t) => html`<li>${t}</li>`)}</ul>`;
		}
		const r = c.render(app, h(L));
		c.set(items, ["a", "b"]);
		expect(texts("li")).toEqual(["a", "b"]);
		c.dispose(r);
	});

	test("new props run a child again, the same props don't", () => {
		const app = page();
		const n = c.signal(0);
		const other = c.signal(0);
		let renders = 0;
		function Kid(c: EffectReader, props: { n: number }) {
			renders++;
			return html`<i>${props.n}</i>`;
		}
		function Parent(c: EffectReader, _: {}) {
			c.get(other);
			return html`<b>${h(Kid, { n: c.get(n) })}</b>`;
		}
		const r = c.render(app, h(Parent));
		c.set(other, 1);
		expect(renders).toBe(1);
		c.set(n, 1);
		expect(renders).toBe(2);
		expect(app.textContent).toBe("1");
		c.dispose(r);
	});

	test("a child that reads what its parent passes it renders once, with the new props", () => {
		const app = page();
		const n = c.signal(0);
		const seen: [number, number][] = [];
		function Kid(c: EffectReader, props: { n: number }) {
			seen.push([c.get(n), props.n]);
			return html`<i></i>`;
		}
		function Parent(c: EffectReader, _: {}) {
			return html`<b>${h(Kid, { n: c.get(n) })}</b>`;
		}
		const r = c.render(app, h(Parent));
		c.set(n, 1);
		expect(seen).toEqual([[0, 0], [1, 1]]);
		c.dispose(r);
	});

	test("a child its parent removes never runs again", () => {
		const app = page();
		const user = c.signal<{ name: string } | null>({ name: "a" });
		function Name(c: EffectReader, _: {}) {
			return html`<span>${c.get(user)!.name}</span>`;
		}
		function Parent(c: EffectReader, _: {}) {
			return html`<p>${c.get(user) !== null ? h(Name) : "none"}</p>`;
		}
		const r = c.render(app, h(Parent));
		c.set(user, null);
		expect(app.textContent).toBe("none");
		c.dispose(r);
	});

	test("children are the children prop", () => {
		const app = page();
		function Box(c: EffectReader, props: { children?: Child }) {
			return html`<section>${props.children}</section>`;
		}
		const r = c.render(app, [h(Box, {}, html`<b>1</b>`), h(Box, { children: "2" })]);
		expect(app.innerHTML).toBe("<section><b>1</b></section><section>2</section>");
		c.dispose(r);
	});
});

describe("what a component's scope holds", () => {
	test("a removed row's bindings and nested components run no more", () => {
		const app = page();
		const items = c.signal([1, 2]);
		const tick = c.signal(0);
		const log: string[] = [];
		function Inner(c: EffectReader, props: { n: number }) {
			return html`<b title=${(c: EffectReader) => {
				log.push("inner" + props.n);
				return "" + c.get(tick);
			}}>${props.n}</b>`;
		}
		function Row(c: EffectReader, props: { n: number }) {
			return html`<li data-t=${(c: EffectReader) => {
				log.push("row" + props.n);
				return c.get(tick);
			}}>${h(Inner, { n: props.n })}${tick}</li>`;
		}
		function L(c: EffectReader, _: {}) {
			return html`<ul>${c.get(items).map((n) => h(Row, { key: n, n }))}</ul>`;
		}
		const r = c.render(app, h(L));
		expect(texts("li")).toEqual(["10", "20"]);
		c.set(items, [2]);
		log.length = 0;
		c.set(tick, 1);
		expect(log.sort()).toEqual(["inner2", "row2"]);
		expect(texts("li")).toEqual(["21"]);
		expect(one("b").title).toBe("1");
		c.dispose(r);
		log.length = 0;
		c.set(tick, 2);
		expect(log).toEqual([]);
	});

	test("a setup that runs again binds anew, and its old bindings run no more", () => {
		const app = page();
		const mode = c.signal(0);
		const tick = c.signal(0);
		const log: string[] = [];
		function C(c: EffectReader, _: {}) {
			const m = c.get(mode);
			return () => html`<p title=${(c: EffectReader) => {
				log.push("m" + m);
				return "" + c.get(tick);
			}}>${tick}</p>`;
		}
		const r = c.render(app, h(C));
		c.set(mode, 1);
		log.length = 0;
		c.set(tick, 1);
		expect(log).toEqual(["m1"]);
		expect(one("p").title).toBe("1");
		expect(one("p").textContent).toBe("1");
		c.dispose(r);
	});
});

describe("stateful components", () => {
	test("the setup runs once; its render runs again", () => {
		const app = page();
		let setups = 0;
		let renders = 0;
		function Counter(c: EffectReader, props: { label: string }) {
			setups++;
			const n = c.signal(0);
			return (c: EffectReader) => {
				renders++;
				return html`<button onclick=${() => c.set(n, c.peek(n) + 1)}>${props.label}: ${c.get(n)}</button>`;
			};
		}
		const r = c.render(app, h(Counter, { label: "n" }));
		one("button").click();
		one("button").click();
		expect(app.textContent).toBe("n: 2");
		expect(setups).toBe(1);
		expect(renders).toBe(3);
		c.dispose(r);
	});

	test("new props run the setup anew, with fresh state; the same props leave it be", () => {
		const app = page();
		const label = c.signal("a");
		const other = c.signal(0);
		let setups = 0;
		function Counter(c: EffectReader, props: { label: string }) {
			setups++;
			const n = c.signal(0);
			return (c: EffectReader) => html`<i onclick=${() => c.set(n, c.peek(n) + 1)}>${props.label}${n}</i>`;
		}
		function Parent(c: EffectReader, _: {}) {
			c.get(other);
			return h(Counter, { label: c.get(label) });
		}
		const r = c.render(app, h(Parent));
		one("i").click();
		expect(app.textContent).toBe("a1");
		c.set(other, 1);
		expect(setups).toBe(1);
		expect(app.textContent).toBe("a1");
		c.set(label, "b");
		expect(app.textContent).toBe("b0");
		expect(setups).toBe(2);
		c.dispose(r);
	});

	test("a setup's cleanup runs when the component goes, not when it renders", () => {
		const app = page();
		const show = c.signal(true);
		const n = c.signal(0);
		const log: string[] = [];
		function Timer(c: EffectReader, _: {}) {
			c.cleanup(() => log.push("setup cleanup"));
			return (c: EffectReader) => {
				c.cleanup(() => log.push("render cleanup"));
				return html`<i>${c.get(n)}</i>`;
			};
		}
		function Parent(c: EffectReader, _: {}) {
			return html`<p>${c.get(show) ? h(Timer) : null}</p>`;
		}
		const r = c.render(app, h(Parent));
		c.set(n, 1);
		expect(log).toEqual(["render cleanup"]);
		c.set(show, false);
		expect(log).toEqual(["render cleanup", "render cleanup", "setup cleanup"]);
		expect(app.innerHTML).toBe("<p></p>");
		c.dispose(r);
	});

	test("a setup that read a signal with c.get() sets the component up anew when it changes", () => {
		const app = page();
		const seed = c.signal(1);
		let setups = 0;
		function Counter(c: EffectReader, _: {}) {
			setups++;
			const n = c.signal(c.get(seed));
			return (c: EffectReader) => html`<button onclick=${() => c.set(n, c.peek(n) + 1)}>${n}</button>`;
		}
		const r = c.render(app, html`<div>${h(Counter)}</div>`);
		one("button").click();
		expect(app.textContent).toBe("2");
		c.set(seed, 10);
		expect(setups).toBe(2);
		expect(app.textContent).toBe("10");
		one("button").click();
		expect(app.textContent).toBe("11");
		expect(all("button").length).toBe(1);
		c.dispose(r);
	});

	test("branches built once in the setup are swapped, not patched, and bind again", () => {
		const app = page();
		const open = c.signal(true);
		const n = c.signal(1);
		let setups = 0;
		function T(c: EffectReader, _: {}) {
			setups++;
			const on = html`<b>${n}</b>`;
			const off = html`<i>off</i>`;
			return (c: EffectReader) => (c.get(open) ? on : off);
		}
		const r = c.render(app, h(T));
		c.set(open, false);
		expect(app.innerHTML).toBe("<i>off</i>");
		c.set(n, 2);
		c.set(open, true);
		expect(app.innerHTML).toBe("<b>2</b>");
		c.set(n, 3);
		expect(app.innerHTML).toBe("<b>3</b>");
		expect(setups).toBe(1);
		c.dispose(r);
	});

	test("disposing the render disposes every component in it", () => {
		const app = page();
		const log: string[] = [];
		function A(c: EffectReader, _: {}) {
			c.cleanup(() => log.push("a"));
			return (_c: EffectReader) => h(B);
		}
		function B(c: EffectReader, _: {}) {
			c.cleanup(() => log.push("b"));
			return html`<i></i>`;
		}
		const r = c.render(app, h(A));
		c.dispose(r);
		expect(log.sort()).toEqual(["a", "b"]);
	});
});

describe("regions", () => {
	test("a region renders again alone", () => {
		const app = page();
		const open = c.signal(false);
		let renders = 0;
		function C() {
			renders++;
			return html`<div>${(c: EffectReader) => (c.get(open) ? html`<b>open</b>` : html`<i>closed</i>`)}</div>`;
		}
		const r = c.render(app, h(C));
		expect(app.textContent).toBe("closed");
		c.set(open, true);
		expect(app.innerHTML).toBe("<div><b>open</b></div>");
		expect(renders).toBe(1);
		c.dispose(r);
	});

	test("its parent's render runs the new closure in the same region", () => {
		const app = page();
		const n = c.signal(1);
		const k = c.signal("a");
		let regions = 0;
		function C(c: EffectReader, _: {}) {
			const tag = c.get(k);
			return html`<div>${(c: EffectReader) => {
				regions++;
				return tag + c.get(n);
			}}</div>`;
		}
		const r = c.render(app, h(C));
		c.set(k, "b");
		expect(app.textContent).toBe("b1");
		c.set(n, 2);
		expect(app.textContent).toBe("b2");
		expect(regions).toBe(3);
		c.dispose(r);
	});

	test("a region its parent removes is disposed", () => {
		const app = page();
		const show = c.signal(true);
		const n = c.signal(0);
		let runs = 0;
		function C(c: EffectReader, _: {}) {
			const region = (c: EffectReader) => {
				runs++;
				return c.get(n);
			};
			return html`<div>${c.get(show) ? region : null}</div>`;
		}
		const r = c.render(app, h(C));
		c.set(show, false);
		c.set(n, 1);
		expect(runs).toBe(1);
		c.dispose(r);
	});
});

describe("arrays", () => {
	test("keyed components keep their elements and state across a reorder", () => {
		const app = page();
		const ids = c.signal(["a", "b", "c", "d", "e"]);
		function Row(c: EffectReader, props: { id: string }) {
			const n = c.signal(0);
			return (c: EffectReader) => html`<li onclick=${() => c.set(n, c.peek(n) + 1)}>${props.id}${n}</li>`;
		}
		function L(c: EffectReader, _: {}) {
			return html`<ul>${c.get(ids).map((id) => h(Row, { key: id, id }))}</ul>`;
		}
		const r = c.render(app, h(L));
		(all("li")[0] as HTMLElement).click();
		const before = new Map(all("li").map((el) => [el.textContent!.charAt(0), el]));
		c.set(ids, ["e", "c", "a", "f", "b"]);
		expect(texts("li")).toEqual(["e0", "c0", "a1", "f0", "b0"]);
		for (const el of all("li")) {
			const id = el.textContent!.charAt(0);
			if (id !== "f") {
				expect(el).toBe(before.get(id)!);
			}
		}
		c.set(ids, []);
		expect(all("li").length).toBe(0);
		c.set(ids, ["g", "h"]);
		expect(texts("li")).toEqual(["g0", "h0"]);
		c.dispose(r);
	});

	test("a duplicate key is mounted anew", () => {
		const app = page();
		const items = c.signal(["x"]);
		function Item(props: { k: string }) {
			return html`<li>${props.k}</li>`;
		}
		function L(c: EffectReader, _: {}) {
			return html`<ul>${c.get(items).map((k) => h(Item, { key: k, k }))}</ul>`;
		}
		const r = c.render(app, h(L));
		c.set(items, ["x", "x", "y"]);
		expect(texts("li")).toEqual(["x", "x", "y"]);
		c.set(items, ["y"]);
		expect(texts("li")).toEqual(["y"]);
		c.dispose(r);
	});

	test("keyed components that are all their parent holds are cleared at once, and disposed", () => {
		const app = page();
		const items = c.signal([1, 2, 3]);
		const log: number[] = [];
		function Row(c: EffectReader, props: { n: number }) {
			c.cleanup(() => log.push(props.n));
			return (_c: EffectReader) => html`<li>${props.n}</li>`;
		}
		function L(c: EffectReader, _: {}) {
			return html`<ul>${c.get(items).map((n) => h(Row, { key: n, n }))}</ul>`;
		}
		const r = c.render(app, h(L));
		c.set(items, []);
		expect(one("ul").childNodes.length).toBe(1);
		expect(log.sort()).toEqual([1, 2, 3]);
		c.set(items, [4]);
		expect(texts("li")).toEqual(["4"]);
		c.dispose(r);
	});

	test("replacing every keyed item, beside siblings, keeps them", () => {
		const app = page();
		const items = c.signal([1, 2]);
		function I(props: { n: number }) {
			return html`<i>${props.n}</i>`;
		}
		function L(c: EffectReader, _: {}) {
			return html`<p><b>[</b>${c.get(items).map((n) => h(I, { key: n, n }))}<b>]</b></p>`;
		}
		const r = c.render(app, h(L));
		c.set(items, [3, 4, 5]);
		expect(app.textContent).toBe("[345]");
		c.set(items, [6]);
		expect(app.textContent).toBe("[6]");
		c.set(items, []);
		expect(app.textContent).toBe("[]");
		c.dispose(r);
	});

	test("unkeyed items are patched by position", () => {
		const app = page();
		const items = c.signal(["a", "b", "c"]);
		function L(c: EffectReader, _: {}) {
			return html`<ul>${c.get(items).map((t) => html`<li>${t}</li>`)}</ul>`;
		}
		const r = c.render(app, h(L));
		const first = one("li");
		c.set(items, ["z", "b"]);
		expect(texts("li")).toEqual(["z", "b"]);
		expect(one("li")).toBe(first);
		c.set(items, ["z", "b", "c", "d"]);
		expect(texts("li")).toEqual(["z", "b", "c", "d"]);
		c.dispose(r);
	});

	test("an array in the middle of siblings keeps its place", () => {
		const app = page();
		const items = c.signal<string[]>([]);
		function I(props: { t: string }) {
			return html`<i>${props.t}</i>`;
		}
		function L(c: EffectReader, _: {}) {
			return html`<p><b>start</b>${c.get(items).map((t) => h(I, { key: t, t }))}<b>end</b></p>`;
		}
		const r = c.render(app, h(L));
		c.set(items, ["1", "2"]);
		expect(app.textContent).toBe("start12end");
		c.set(items, ["2", "3", "1"]);
		expect(app.textContent).toBe("start231end");
		c.set(items, []);
		expect(app.textContent).toBe("startend");
		c.dispose(r);
	});
});

describe("replacing", () => {
	test("another template, kind or key is mounted in the same place", () => {
		const app = page();
		const k = c.signal(0);
		function S(props: { t: string }) {
			return html`<span>${props.t}</span>`;
		}
		const views: Child[] = [html`<div>a</div>`, html`<span>b</span>`, "text", null, [html`<i>1</i>`, html`<i>2</i>`], h(S, { key: "x", t: "c" }), h(S, { key: "y", t: "d" })];
		function C(c: EffectReader, _: {}) {
			return html`<p><b>[</b>${views[c.get(k)]}<b>]</b></p>`;
		}
		const r = c.render(app, h(C));
		const out: string[] = [];
		for (let i = 0; i < views.length; i++) {
			c.set(k, i);
			out.push(app.querySelector("p")!.innerHTML);
		}
		expect(out).toEqual([
			"<b>[</b><div>a</div><b>]</b>",
			"<b>[</b><span>b</span><b>]</b>",
			"<b>[</b>text<b>]</b>",
			"<b>[</b><b>]</b>",
			"<b>[</b><i>1</i><i>2</i><b>]</b>",
			"<b>[</b><span>c</span><b>]</b>",
			"<b>[</b><span>d</span><b>]</b>",
		]);
		c.dispose(r);
	});

	test("a component that renders nothing keeps its place", () => {
		const app = page();
		const show = c.signal(false);
		function Maybe(c: EffectReader, _: {}) {
			return c.get(show) ? html`<b>here</b>` : null;
		}
		const r = c.render(app, html`<p><i>a</i>${h(Maybe)}<i>z</i></p>`);
		c.set(show, true);
		expect(app.textContent).toBe("ahere" + "z");
		expect(app.querySelector("p")!.children[1]!.textContent).toBe("here");
		c.dispose(r);
	});
});

describeDev("the development build", () => {
	test("c.render through an outer run's context throws", () => {
		const app = page();
		let thrown = false;
		const r = c.root((r) => {
			r.effect((outer) => {
				outer.effect(() => {
					try {
						// oxlint-disable-next-line anod/no-outer-context -- the development build must throw here
						outer.render(app, html`<i></i>`);
					} catch {
						thrown = true;
					}
				});
			});
		});
		expect(thrown).toBe(true);
		c.dispose(r);
	});
});

/** The types: misuse that must not check. */
function types(sig: ReadonlySignal<{ a: number }>, n: ReadonlySignal<number>) {
	function Comp(c: EffectReader, props: { label: string }) {
		return html`<i>${props.label}</i>`;
	}
	function Tpl(props: { id: number }) {
		return html`<b>${props.id}</b>`;
	}
	// @ts-expect-error a missing prop
	const w = h(Comp, {});
	// @ts-expect-error a prop of the wrong type
	const v = h(Tpl, { id: "1" });
	// @ts-expect-error a signal of an object is not a child
	const y: Child = sig;
	// @ts-expect-error a key that is not the item's
	const x = list([{ id: 1 }], "nope", () => null);
	const ok: (Html | VNode)[] = [html`<p class=${n}>${n}</p>`, h(Comp, { label: "x", key: 1 }), h(Tpl, { id: 1 }), list(n as never as ReadonlySignal<{ id: number }[]>, "id", (it) => h(Tpl, it))];
	c.render("#app", ok);
	return [w, v, x, y];
}
void types;
