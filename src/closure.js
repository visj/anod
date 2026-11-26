/**
 * Entry for a closure compiler build (scripts/closure.js). ADVANCED
 * mode removes whatever nothing reads, so the public API is handed to
 * the outside under quoted names. The build rewrites this assignment
 * into an ES export afterwards.
 */
import {
	REFUSE,
	PANIC,
	FATAL,
	LAZY,
	STABLE,
	EAGER,
	DISPOSED,
	LOADING,
	ERROR,
	c,
	signal,
	root,
	batch
} from "./index.js";

window["anod"] = {
	"REFUSE": REFUSE,
	"PANIC": PANIC,
	"FATAL": FATAL,
	"LAZY": LAZY,
	"STABLE": STABLE,
	"EAGER": EAGER,
	"DISPOSED": DISPOSED,
	"LOADING": LOADING,
	"ERROR": ERROR,
	"c": c,
	"signal": signal,
	"root": root,
	"batch": batch
};
