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
	DEFER,
	STABLE,
	TRACKING,
	EAGER,
	DISPOSED,
	LOADING,
	ERROR,
	c,
	signal,
	optimistic,
	root,
	batch,
	flush
} from "./index.js";

window["anod"] = {
	"REFUSE": REFUSE,
	"PANIC": PANIC,
	"FATAL": FATAL,
	"DEFER": DEFER,
	"STABLE": STABLE,
	"TRACKING": TRACKING,
	"EAGER": EAGER,
	"DISPOSED": DISPOSED,
	"LOADING": LOADING,
	"ERROR": ERROR,
	"c": c,
	"signal": signal,
	"optimistic": optimistic,
	"root": root,
	"batch": batch,
	"flush": flush
};
