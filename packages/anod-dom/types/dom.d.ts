/**
 * anod/dom: binds server-rendered markup to signals. Importing it installs
 * its methods on the global `c`, every root and every effect, so its
 * declarations add them to the engine's (internal.d.ts) once a program
 * imports "anod/dom", as the methods exist at run time once it is
 * imported.
 *
 * A spawn's context is not one of them: it is an object of its own, and
 * has none of these methods, though its type, an effect's context, says
 * it has.
 */
import type { EffectReader, ReadonlySignal, Root, RootContext, Signal } from "../../../types/internal.js";

export {};

/**
 * Where a method binds: null or "" for the scope's own element, an
 * element, `document` or `window`, or a CSS selector matched in the
 * scope. A selector skips the rows and branches of structures below it.
 * A target that matches nothing binds nothing.
 */
export type Target = string | Element | Document | Window | null | undefined;

/**
 * What a binding reads: a sender, or a fn of an effect's context, which
 * tracks what it reads.
 */
export type Dep<T> = ReadonlySignal<T> | ((c: EffectReader) => T);
/** A plain value a writer writes once. */
export type Static = string | number | bigint | boolean | null | undefined;
/** What a writer takes: a dep, or a plain value, written once. */
export type Value<T = unknown> = Dep<T> | Static;

/** The fn of a scope: a mount's element, a row's, a branch's or a view's. */
export type ScopeFn = (c: RootContext, el: Element) => void;

/** One branch of c.match(): the first that matches the value is shown. */
export interface Branch<T> {
	/** The value it shows for, or a test of it. Without one, it always matches. */
	match?: T | ((value: T) => unknown);
	/** What it clones: by default the container's template at its position. */
	tpl?: string | Element;
	/** Run in the branch's scope, once per time the branch is shown. */
	fn?: ScopeFn;
}

/** A form control's value as a signal holds it. */
export type ModelValue = string | number | boolean | null | (string | number)[];

declare module "../../../types/internal.js" {
	interface Factory {
		/**
		 * Runs fn(c, el, data) once per element the target matches, each in
		 * a scope of its own whose selectors match in that element. `data`
		 * is the JSON of a `<script type="application/json">` child. A
		 * `data-cloak` attribute is removed once fn has run. Returns one
		 * scope over them all: c.dispose() it to unbind every one. Made in a
		 * run, it goes when the run does.
		 */
		mount<D = unknown>(target: Target, fn: (c: RootContext, el: Element, data: D) => void): Root;
		/** The first element the target matches, or null. */
		el<E extends Element = HTMLElement>(target: Target): E | null;
		/** Sets textContent. */
		text(target: Target, value: Value): void;
		/** Sets innerHTML. */
		html(target: Target, value: Value): void;
		/**
		 * A view: each new markup is bound in a scope of its own, fn(c, el),
		 * and the old markup's bindings go with it.
		 */
		html(target: Target, dep: Dep<unknown>, fn: ScopeFn): void;
		/** Shows the elements while the value is truthy: `hidden` otherwise. */
		show(target: Target, value: Value): void;
		/** Sets a property. */
		prop(target: Target, name: string, value: Value): void;
		/**
		 * Sets an attribute: true writes "", false, null or undefined
		 * removes it, and an `aria-*` boolean writes "true" or "false".
		 */
		attr(target: Target, name: string, value: Value): void;
		/** Sets a style property: false, null or undefined removes it. */
		style(target: Target, name: string, value: Value): void;
		/** Toggles one class while the value is truthy. */
		class(target: Target, name: string, value: Value): void;
		/** Sets the classes of a string, replacing those it set before. */
		class(target: Target, value: Dep<string | null | undefined | false> | string | null | undefined | false): void;
		/**
		 * Calls fn(event, el) on each element the target matches, attached
		 * to each. Its writes land together. Removed when the context's run
		 * ends or the context is disposed.
		 */
		on<K extends keyof HTMLElementEventMap>(
			target: Target,
			type: K,
			fn: (ev: HTMLElementEventMap[K], el: Element) => void,
			opts?: boolean | AddEventListenerOptions
		): void;
		on(target: Target, type: string, fn: (ev: Event, el: Element) => void, opts?: boolean | AddEventListenerOptions): void;
		/**
		 * Calls fn(data, form, event) on submit, which no longer navigates.
		 * The data includes the button that submitted the form.
		 */
		submit(target: Target, fn: (data: FormData, form: HTMLFormElement, ev: SubmitEvent) => void): void;
		/**
		 * Binds form controls and a signal both ways: a checkbox to a
		 * boolean, or as one of a group to an array; a radio group to the
		 * checked one's value; a `<select multiple>` to an array; anything
		 * else to a string, or a number, which stays a number. Controls the
		 * user or the browser changed before this ran keep what they hold,
		 * and the signal takes it.
		 */
		model<T extends ModelValue>(target: Target, sig: Signal<T>): void;
		/**
		 * One row per item: fn(c, el, item) runs once per row, in a scope of
		 * its own, `item` a signal of the row's current item. The rows are
		 * clones of the container's last child `<template>`, or of `tpl`;
		 * the first run adopts the rows the server rendered. Rows are
		 * matched by `key`: a property name, a fn of the item, or the item
		 * itself.
		 */
		each<T>(
			target: Target,
			dep: Dep<readonly T[] | null | undefined>,
			fn: (c: RootContext, el: Element, item: ReadonlySignal<T>) => void,
			key?: (T extends object ? keyof T & string : never) | ((item: T) => unknown) | null,
			tpl?: string | Element
		): void;
		/** Shows the first branch that matches the value, in the container. */
		match<T>(target: Target, dep: Dep<T>, branches: Branch<T>[]): void;
		/**
		 * c.match over the container's two templates: the first while the
		 * value is truthy, the second, if any, while it is not.
		 */
		when(target: Target, cond: Dep<unknown>, fn?: ScopeFn, elseFn?: ScopeFn): void;
	}
}
