/**
 * anod/vdom: reactive islands, written as tagged templates. Importing it
 * installs c.render() on the global `c`, every root and every effect,
 * so its declarations add the method to the engine's (internal.d.ts).
 *
 * A template's holes take any value, and are not checked against the
 * element: an attribute's value, an `on…` handler, a `ref`, or a child.
 * A component's props are checked where h() is called.
 */
import type { EffectReader, ReadonlySignal, Root } from "../../../types/internal.js";

export {};

declare const HTML: unique symbol;
declare const VNODE: unique symbol;

/** What html`` and svg`` return: inert, and reusable. */
export interface Html {
	readonly [HTML]: true;
}

/** What h() and list() return: inert, and reusable. */
export interface VNode {
	readonly [VNODE]: true;
}

/**
 * A child: a template; a component or a list; text; nothing (null,
 * undefined or a boolean); a signal, whose value is written to a text
 * node; a region, a fn of its own effect's context, which renders again
 * alone; or an array of them.
 */
export type Child =
	| Html
	| VNode
	| string
	| number
	| bigint
	| boolean
	| null
	| undefined
	| ReadonlySignal<string | number | bigint | null | undefined>
	| ((c: EffectReader) => Child)
	| readonly Child[];

/**
 * html`…`: a template of HTML. Its markup is parsed once, for its call
 * site; each mount clones it, and each render writes only the holes
 * whose values changed. A hole is an attribute's whole value, written
 * as it is or bound to a signal or a fn of an effect's context; an
 * `on…` handler, fn(event, element); a `ref`, fn(element), called once
 * the element is in the page; or a child. Whitespace between tags that
 * holds a line break is dropped, but in <pre> and <textarea>.
 */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Html;

/** svg`…`: a template of SVG elements, to render in an <svg>. */
export function svg(strings: TemplateStringsArray, ...values: unknown[]): Html;

/** A stateful component's render, which its setup returned. */
export type Render = (c: EffectReader) => Child;

/**
 * A template component: fn(props), one parameter or none. It reads no
 * signal; it runs again when its props change, shallowly. Give it no
 * default parameter: its arity is what tells it apart.
 */
export type Template<P = any> = (props: P) => Child;

/**
 * A stateful component: fn(c, props), run in an effect of its own.
 * Returning a child, it is its own render, run again when a signal it
 * read changes or its props do. Returning a function, it was a setup:
 * the function renders from then on, and new props run the setup anew.
 */
export type Stateful<P = any> = (c: EffectReader, props: P) => Child | Render;

/** A component: a template component or a stateful one, by arity. */
export type Component<P = any> = Template<P> | Stateful<P>;

/** The props a component takes: its only parameter, or its second. */
export type PropsOf<C> = C extends (...args: infer A) => any
	? A["length"] extends 0
		? {}
		: A["length"] extends 1
			? A[0]
			: A[1]
	: never;

/**
 * h(Component, props, children): a component. Its children, if any, are
 * its `children` prop; its key, if any, `props.key`: an array of keyed
 * components keeps each one's state across a reorder.
 */
export function h<C extends Component>(type: C, props: PropsOf<C> & { key?: unknown }, children?: Child): VNode;
export function h(type: Template<{}> | Stateful<{}> | (() => Child)): VNode;

/**
 * list(items, key, fn): keyed rows. A row is fn(item, index), made once
 * for each key; an item that is not the same object runs fn again, and
 * patches the row. Items are an array, or a signal or a fn of the
 * context that gives one, which the list follows on its own. The key is
 * an item's property, or fn(item, index).
 */
export function list<T>(
	items: readonly T[] | ReadonlySignal<readonly T[]> | ((c: EffectReader) => readonly T[]),
	key: keyof T | ((item: T, index: number) => unknown),
	fn: (item: T, index: number) => Child
): VNode;

/**
 * Where c.render() renders: an element, or a CSS selector matched in
 * the context's scope.
 */
export type Target = string | Element | null | undefined;

declare module "../../../types/internal.js" {
	interface Factory {
		/**
		 * Renders a child into each element the target matches, replacing
		 * what the element held. Returns one scope over them all:
		 * c.dispose() it to stop them, which leaves what they show in the
		 * page. Made in a run, it goes when the run does.
		 */
		render(target: Target, child: Child): Root;
	}
}
