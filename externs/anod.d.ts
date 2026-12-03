/**
 * The `anod` namespace of externs/anod.js and externs/anod-async.js, for
 * TypeScript: the closure compiler's names for anod's public API, which
 * the classes in src/ implement. Each is the public declaration of the
 * same name (types/internal.d.ts, types/async.d.ts), so the API is
 * declared once. Nothing here exists at run time, and only the source's
 * checkJs (tsconfig.src.json) reads it.
 */
import type * as core from "../types/internal.js";
import type * as async from "../types/async.js";

declare global {
	namespace anod {
		/* Nodes. */
		type ReadonlySignal<T = any> = core.ReadonlySignal<T>;
		type Signal<T = any> = core.Signal<T>;
		type Compute<T = any> = core.Compute<T>;
		type Root = core.Root;
		type Effect = core.Effect;
		type Subscribe = core.Subscribe;
		type Defect = core.Defect;

		/* Contexts. */
		type Writer = core.Writer;
		type Reader = core.Reader;
		type Creator = core.Creator;
		type Context = core.Context;
		type DerivedContext = core.DerivedContext;
		type ComputeContext = core.ComputeContext;
		type ComputeReader = core.ComputeReader;
		type Factory = core.Factory;
		type RootContext = core.RootContext;
		type EffectContext = core.EffectContext;
		type EffectReader = core.EffectReader;

		/* The async runtime: anod-async.js. */
		type Poster = async.Poster;
		type Suspender = async.Suspender;
		type Post = async.Post;
		type TaskContext = async.TaskContext;
		type TaskReader = async.TaskReader;
		type SpawnContext = async.SpawnContext;
		type SpawnReader = async.SpawnReader;
	}
}

export {};
