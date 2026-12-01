/**
 * src/art.js for TypeScript: the async runtime's hooks, the engine's
 * ART. art.js is a closure compiler @record whose methods have no
 * bodies; a module's .d.ts takes the place of its .js for TypeScript
 * (tsconfig.src.json). Keep the two in step.
 */
import type { Compute, Effect, Signal } from "./_nodes.js";
import type { AsyncReceiver, Context } from "./types.js";

export interface AsyncRuntime {
	_writeTask(node: Compute<any, any>, value: any): void;
	_cutOff(senders: any[], updates: Function[], payloads: any[], count: number, steps: any[], stepCount: number): number;
	_resetFiber(node: AsyncReceiver): void;
	/** The node itself in production. */
	_enterTask(node: Compute<any, any>): Context | Compute<any, any>;
	/** The node itself in production. */
	_enterSpawn(node: Effect<any, any>): Context | Effect<any, any>;
	_runTask(node: Compute<any, any>, value: any, state: number, flag: number, time: number, base: number): any;
	_status(task: Compute<any, any>): Signal<any>;
	_statusChanged(task: Compute<any, any>, time: number): void;
	_runSpawn(node: Effect<any, any>, value: any, flag: number, base: number): boolean;
	_settleNotify(node: Compute<any, any>, quiet: boolean, rerun?: boolean, since?: number): void;
	_dropFiber(node: Compute<any, any>): void;
	_wakeLog(log: any[]): void;
	_dropStep(node: AsyncReceiver): void;
}
export declare var AsyncRuntime: unknown;
