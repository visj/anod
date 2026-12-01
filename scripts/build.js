import fs from 'fs';
import path from 'path';
import { rolldown } from 'rolldown';
import { minify } from 'terser';

const outputDir = './dist';
/**
 * The development build: the same entries with src/_dev.js as it is, so
 * DEV is true and its checks are in. Exported under the "development"
 * condition, which Vite and webpack set in dev mode on their own.
 */
const devDir = './dist/dev';
/**
 * Terser's name cache, kept in the repo so mangled names stay the same across
 * builds and releases. It is shipped, so libraries that reach into anod's
 * internals can mangle their own builds with the same names. Never delete or
 * regenerate it: each build only adds names, and a name that changed would
 * break every downstream build made against the old one.
 */
const nameCachePath = path.resolve('./mangle.json');
const typeFiles = ['./types/index.d.ts', './types/core.d.ts', './types/async.d.ts', './types/internal.d.ts'];

/**
 * Resolves src/_dev.js to src/_dev.prod.js, where DEV is false: rolldown
 * inlines the constant and terser drops each `if (DEV)` with what only
 * it reaches.
 */
const production = {
    name: 'anod-production',
    resolveId(source, importer) {
        if (source === './_dev.js' && importer !== undefined) {
            return path.resolve(path.dirname(importer), '_dev.prod.js');
        }
        return null;
    }
};

/**
 * Bundles the entries, with DEV true or false.
 * @param {boolean} dev
 */
async function bundle(dev) {
    const bundle = await rolldown({
        plugins: dev ? [] : [production],
        input: {
            index: './src/index.js',
            core: './src/core.js',
            async: './src/async.js',
            /**
             * A facade over the engine's chunk, like core.js: the chunks
             * import each other by minified names, and only the entries
             * export theirs.
             */
            internal: './src/internal.js',
        },
        /**
         * The async chunk imports the engine's flags: inline them, so that
         * a flag test there is a number, not a cross-chunk binding.
         */
        optimization: {
            inlineConst: { mode: 'all', pass: 2 }
        },
        treeshake: {
            moduleSideEffects: (id) => {
                /** Type declarations for the closure compiler only. */
                if (id.endsWith('types.js') || id.endsWith('art.js')) {
                    return false;
                }
                return true;
            }
        }
    });

    const { output } = await bundle.generate({
        dir: dev ? devDir : outputDir,
        format: 'esm',
        sourcemap: true,
        entryFileNames: '[name].js',
        /** The shared chunks: _core.js, the engine, and _async.js, the runtime. */
        chunkFileNames: (chunk) => '_' + chunk.name.replace(/^_/, '') + '.js'
    });
    return output;
}

/**
 * Minifies the chunks into `dir`. Both builds mangle the `_` fields with
 * the same name cache, so a library built against mangle.json works
 * against either. The development build is not compressed, and keeps
 * its top-level names, so its stack traces read: it shares only the
 * fields' names.
 * @param {Array} output
 * @param {string} dir
 * @param {boolean} dev
 * @param {Object} nameCache
 */
async function emit(output, dir, dev, nameCache) {
    const cache = dev ? { props: nameCache.props } : nameCache;
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    for (const chunk of output) {
        if (chunk.type === 'chunk') {
            const minified = await minify(chunk.code, {
                sourceMap: {
                    content: chunk.map,
                    url: `${chunk.fileName}.map`
                },
                /**
                 * The module option mangles the top-level names too. The
                 * development build keeps them: its stack traces read, and
                 * terser's top-level mangler can give a name keep_fnames
                 * kept to another function, as $queueCompute once took is().
                 */
                module: !dev,
                keep_fnames: dev,
                compress: dev ? false : {
                    passes: 2,
                    unsafe: true,
                    dead_code: true,
                    /**
                     * Prevent Terser from inlining single-use functions
                     * as IIFEs. V8 allocates a new JSFunction for each
                     * IIFE call in the interpreter, causing heap churn
                     * and cache misses on hot paths.
                     */
                    reduce_funcs: false,
                },
                mangle: {
                    /** Errors print as Defect { error, type, inner }. */
                    reserved: ["Defect"],
                    properties: {
                        regex: /^_/
                    }
                },
                nameCache: cache
            });
            /** Terser replaces the cache's fields with new objects. */
            nameCache.props = cache.props;
            /**
             * The sources carry JSDoc for the closure compiler, casts
             * included: `/** @type {T} *\/ (x)`. Terser reprints from its
             * syntax tree, which keeps no parentheses, and drops the
             * comments: if either ever reaches dist, fail the build.
             */
            if (/\/\*|@type|@const/.test(minified.code)) {
                throw new Error(`${chunk.fileName}: a comment or JSDoc survived minification`);
            }

            fs.writeFileSync(path.resolve(dir, chunk.fileName), minified.code);
            fs.writeFileSync(path.resolve(dir, `${chunk.fileName}.map`), minified.map);
        }
    }
}

async function build() {
    console.log('1. Bundling with Rolldown, production and development...');
    const prod = await bundle(false);
    const dev = await bundle(true);

    console.log('2. Minifying and mangling properties with Terser...');
    let nameCache = {};
    if (fs.existsSync(nameCachePath)) {
        nameCache = JSON.parse(fs.readFileSync(nameCachePath, 'utf8'));
    }
    await emit(prod, outputDir, false, nameCache);
    await emit(dev, devDir, true, nameCache);

    fs.writeFileSync(nameCachePath, JSON.stringify(nameCache, null, 2) + '\n');
    for (const typeFile of typeFiles) {
        const basename = path.basename(typeFile);
        fs.copyFileSync(typeFile, path.resolve(outputDir, basename));
    }

    console.log('Success! Outputs written to dist/ and dist/dev/, name cache saved to mangle.json.');
}

build().catch((err) => {
    console.error(err);
    process.exit(1);
});
