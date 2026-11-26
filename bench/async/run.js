/**
 * Compare libraries on the async suite, one fresh process per benchmark
 * and library. Same options as bench/reactivity/run.js, which does the
 * work:
 *
 *   node bench/async/run.js [--rounds 3] [--filter regex] [lib ...]
 *
 * The default libs are anod-ref (promises), anod (callbacks), anod-sync
 * (c.loading() and plain promises), solid and reflex. To compare two anod builds, point a label at another dist:
 *
 *   node bench/async/run.js anod anod-new=anod.js?ANOD_DIST=/path/to/dist/index.js
 */
import { dirname } from 'path';
import { fileURLToPath } from 'url';

process.env.BENCH_SUITE_DIR ||= dirname(fileURLToPath(import.meta.url));
process.env.BENCH_DEFAULT_LIBS ||= 'anod-ref,anod,anod-sync,solid,reflex';
await import('../reactivity/run.js');
