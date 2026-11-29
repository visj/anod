/**
 * anod/async: the async runtime. Loading it installs tasks, spawns,
 * channels, suspend, posts and shields into the engine of anod/core:
 * c.task(), c.spawn(), c.channel() and the rest are methods of the
 * contexts, so it exports nothing.
 */
import "./_async.js";
