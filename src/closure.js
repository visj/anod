/**
 * Entry for a closure compiler build (scripts/closure.js). ADVANCED
 * mode removes whatever nothing reads, so the public API is handed to
 * the outside under quoted names. The build rewrites this assignment
 * into an ES export afterwards.
 */
import {
	Mode,
	Status,
	Defect,
	c,
	signal,
	channel,
	root
} from "./index.js";

/** Defect's statics, under the names the outside reads. */
Defect["Refuse"] = Defect.Refuse;
Defect["Panic"] = Defect.Panic;
Defect["Fatal"] = Defect.Fatal;

window["anod"] = {
	"Mode": { "Lazy": Mode.Lazy, "Stable": Mode.Stable, "Eager": Mode.Eager },
	"Status": { "Disposed": Status.Disposed, "Loading": Status.Loading, "Error": Status.Error },
	"Defect": Defect,
	"c": c,
	"signal": signal,
	"channel": channel,
	"root": root
};
