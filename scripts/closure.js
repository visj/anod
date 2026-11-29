import { rmSync, mkdirSync } from "node:fs";

const tempDir = './temp';

// Ensure temp directory is fresh
rmSync(tempDir, { recursive: true, force: true });
mkdirSync(tempDir, { recursive: true });

const args = [
  'google-closure-compiler', // In Bun, we can call the binary directly if it's in node_modules
  '--warning_level', 'VERBOSE',
  '--compilation_level', 'ADVANCED',
  '--assume_function_wrapper', 'true',
  '--language_in', 'ECMASCRIPT_NEXT',
  '--language_out', 'ECMASCRIPT_2015',
  '--checks_only',
  '--rewrite_polyfills', 'false',
  '--js_output_file', 'dist/closure.js',
  '--externs' ,'externs/externs.js',
  '--js', 'src/types.js',
  '--js', 'src/_flags.js',
  '--js', 'src/_nodes.js',
  '--js', 'src/art.js',
  '--js', 'src/_core.js',
  '--js', 'src/_async.js',
  '--js', 'src/core.js',
  '--js', 'src/async.js',
  '--js', 'src/internal.js',
  '--js', 'src/index.js'
];

console.log(`Compiling the sources with Advanced Optimizations...`);

// Bun.spawn handles the stdio inheritance and process management much more cleanly
const proc = Bun.spawn(["npx", ...args], {
  stdout: "inherit",
  stderr: "inherit",
});

const exitCode = await proc.exited;

if (exitCode !== 0) {
  console.error(`\nCompiler exited with code ${exitCode}`);
  process.exit(exitCode);
}

console.log('\nCompiler done.');

// Wipe the temp directory
rmSync(tempDir, { recursive: true, force: true });
