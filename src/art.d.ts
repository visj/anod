/**
 * src/art.js for TypeScript: the async runtime's hooks, the engine's
 * ART. art.js is a closure compiler @record whose methods have no
 * bodies; a module's .d.ts takes the place of its .js for TypeScript
 * (tsconfig.src.json). Keep the two in step.
 */
import type { Signal } from "./_nodes.js";
import type { AsyncReceiver, Context, ICompute, IEffect } from "./types.js";

export interface AsyncRuntime {
	_writeTask(node: ICompute, value: any): void;
	_cutOff(senders: any[], updates: Function[], payloads: any[], count: number, steps: any[], stepCount: number): number;
	_resetFiber(node: AsyncReceiver): void;
	/** The node itself in production. */
	_enterTask(node: ICompute): Context | ICompute;
	/** The node itself in production. */
	_enterSpawn(node: IEffect): Context | IEffect;
	_runTask(node: ICompute, value: any, state: number, flag: number, time: number, base: number): any;
	_status(task: ICompute): Signal<any>;
	_statusChanged(task: ICompute, time: number): void;
	_runSpawn(node: IEffect, value: any, flag: number, base: number): boolean;
	_settleNotify(node: ICompute, quiet: boolean, rerun?: boolean, since?: number): void;
	_dropFiber(node: ICompute): void;
	_wakeLog(log: any[]): void;
	_dropStep(node: AsyncReceiver): void;
}
export declare var AsyncRuntime: unknown;
