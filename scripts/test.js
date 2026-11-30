import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

/**
 * The full test suite: Bun and Node, each against the source and against
 * the minified build in dist/, and Bun against the closure compiler's
 * build in dist/closure/ and the development build in dist/dev/. `bun test` alone is the quick run (Bun,
 * source). Tests import "#anod", which resolves to src/ unless the "dist"
 * or "closure" condition is set; tests that read engine fields use
 * describeSrc() from "#test-runner" and are skipped against the builds,
 * where the fields are renamed. The closure build runs under Bun only:
 * what can break there is the compiler's output, not the runtime, and
 * the dist runs cover both runtimes.
 *
 *   bun scripts/test.js             type check, build dist/ and dist/closure/, then run all five
 *   bun scripts/test.js --no-build  test the builds already there
 *   bun scripts/test.js --verbose   print each run's whole output too
 *
 * Results are read from each runner's JUnit report, not from its console
 * output, so a test is known by its file, its describe and its name, the
 * same way in Bun and Node. A test that fails in several runs is listed
 * once.
 */

const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const nameCachePath = path.resolve('./mangle.json');
const nodeFiles = ['test/*.test.ts', 'test/*/*.test.ts'];
const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anod-test-'));

const runs = [
    { name: 'bun src', cmd: 'bun', args: ['test'] },
    { name: 'bun dist', cmd: 'bun', args: ['test', '--conditions=dist'] },
    { name: 'node src', cmd: 'node', args: ['--expose-gc', '--test', ...nodeFiles] },
    { name: 'node dist', cmd: 'node', args: ['--expose-gc', '--conditions=dist', '--test', ...nodeFiles] },
    { name: 'bun closure', cmd: 'bun', args: ['test', '--conditions=closure'] },
    /**
     * The development build, dist/dev/: the production runs skip what
     * needs its checks (describeDev), so this runs them against a build.
     */
    { name: 'bun dev', cmd: 'bun', args: ['test', '--conditions=development'] },
    /**
     * anod/dom runs in a process of its own: Bun shares modules across
     * test files, and importing it installs methods every context has.
     */
    { name: 'bun dom', cmd: 'bun', args: ['test', './test/dom/dom.run.ts'] },
    { name: 'bun dom dist', cmd: 'bun', args: ['test', '--conditions=dist', './test/dom/dom.run.ts'] },
    { name: 'bun dom dev', cmd: 'bun', args: ['test', '--conditions=development', './test/dom/dom.run.ts'] },
    /** anod/array, in a process of its own for the same reason. */
    { name: 'bun array', cmd: 'bun', args: ['test', './test/array/array.run.ts'] },
    { name: 'bun array dist', cmd: 'bun', args: ['test', '--conditions=dist', './test/array/array.run.ts'] },
    { name: 'bun array dev', cmd: 'bun', args: ['test', '--conditions=development', './test/array/array.run.ts'] },
    /** anod/vdom, the same way: it installs c.render() on every context. */
    { name: 'bun vdom', cmd: 'bun', args: ['test', './test/vdom/vdom.run.ts'] },
    { name: 'bun vdom dist', cmd: 'bun', args: ['test', '--conditions=dist', './test/vdom/vdom.run.ts'] },
    { name: 'bun vdom dev', cmd: 'bun', args: ['test', '--conditions=development', './test/vdom/vdom.run.ts'] },
];

/**
 * The type checks: the public declarations against test/types.ts, and the
 * suite against the declarations with the engine's fields added
 * (types/_core.d.ts, types/_async.d.ts). A test that misuses the API on
 * purpose says so with @ts-expect-error.
 */
for (const [label, project] of [['Public types', 'tsconfig.json'], ['Test types', 'test/tsconfig.json'], ['DOM test types', 'test/dom/tsconfig.json'], ['Array test types', 'test/array/tsconfig.json'], ['VDOM test types', 'test/vdom/tsconfig.json']]) {
    const tsc = spawnSync('bun', ['x', 'tsc', '-p', project, '--noEmit'], { encoding: 'utf8' });
    if (tsc.status !== 0) {
        console.error(tsc.stdout + tsc.stderr);
        console.error(`${label} failed to check.`);
        process.exit(1);
    }
    console.log(`${label} checked.`);
}

/**
 * The lint: oxlint with anod's own plugin (packages/oxlint-plugin-anod),
 * which checks each context is used where it belongs. A test that misuses
 * a context on purpose says so with an oxlint-disable comment; one that
 * no longer needs it fails the lint. The plugin's own tests run first.
 */
for (const [label, cmd, cmdArgs] of [
    ['Lint plugin tests', 'node', ['--test', 'packages/oxlint-plugin-anod/test/']],
    ['Lint', 'node_modules/.bin/oxlint', ['--report-unused-disable-directives-severity=error', 'test']],
]) {
    const lint = spawnSync(cmd, cmdArgs, { encoding: 'utf8' });
    if (lint.status !== 0) {
        console.error(lint.stdout + lint.stderr);
        console.error(`${label} failed.`);
        process.exit(1);
    }
    console.log(`${label} passed.`);
}

if (!args.includes('--no-build')) {
    /**
     * The build adds new names to mangle.json. A test run is not a release,
     * so the name cache is put back as it was.
     */
    const nameCache = fs.readFileSync(nameCachePath);
    const build = spawnSync('bun', ['scripts/build.js'], { encoding: 'utf8' });
    fs.writeFileSync(nameCachePath, nameCache);
    if (build.status !== 0) {
        console.error(build.stdout + build.stderr);
        console.error('Build failed.');
        process.exit(1);
    }
    console.log('Built dist/.');
    /** The closure compiler's type check, of the whole program: any warning fails it. */
    const check = spawnSync('bun', ['scripts/closure.js', '--check'], { encoding: 'utf8' });
    if (check.status !== 0) {
        console.error(check.stdout + check.stderr);
        console.error('Closure type check failed.');
        process.exit(1);
    }
    console.log('Closure type check passed.');
    const closure = spawnSync('bun', ['scripts/closure.js'], { encoding: 'utf8' });
    if (closure.status !== 0) {
        console.error(closure.stdout + closure.stderr);
        console.error('Closure build failed.');
        process.exit(1);
    }
    console.log('Built dist/closure/.');
}

let failed = false;
const rows = [];
for (const run of runs) {
    const report = path.join(reportDir, `${run.name.replace(' ', '-')}.xml`);
    const reporter = run.cmd === 'bun'
        ? ['--reporter=junit', `--reporter-outfile=${report}`]
        : ['--test-reporter=spec', '--test-reporter-destination=stdout',
            '--test-reporter=junit', `--test-reporter-destination=${report}`];
    const at = run.args.indexOf(run.cmd === 'bun' ? 'test' : '--test') + 1;
    const result = spawnSync(run.cmd, [...run.args.slice(0, at), ...reporter, ...run.args.slice(at)], {
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    const output = result.stdout + result.stderr;
    if (verbose) {
        console.log(output);
    }
    const tests = fs.existsSync(report) ? readReport(fs.readFileSync(report, 'utf8')) : [];
    const summary = {
        pass: tests.filter((t) => t.status === 'pass').length,
        skip: tests.filter((t) => t.status === 'skip').length,
        fail: tests.filter((t) => t.status === 'fail').length,
    };
    if (result.status !== 0 || summary.fail > 0) {
        failed = true;
    }
    rows.push({ run, tests, summary, status: result.status, output });
}
fs.rmSync(reportDir, { recursive: true, force: true });

console.log();
for (const { run, summary, status } of rows) {
    const counts = `${pad(summary.pass)} pass  ${pad(summary.skip)} skip  ${pad(summary.fail)} fail`;
    const note = summary.fail === 0 && status !== 0 ? `  (exit ${status})` : '';
    console.log(`${run.name.padEnd(12)}  ${counts}${note}    ${run.cmd} ${run.args.join(' ')}`);
}
console.log('(Node counts a skipped describe as one test, not the tests inside it.)');

/** A run that failed without a failing test, such as a file that cannot load: show why. */
for (const { run, summary, status, output } of rows) {
    if (summary.fail === 0 && status !== 0 && !verbose) {
        console.log(`\n${run.name} exited with ${status}, last lines of its output:`);
        console.log(output.trimEnd().split('\n').slice(-20).join('\n'));
    }
}

const failures = new Map();
for (const { run, tests } of rows) {
    for (const test of tests) {
        if (test.status === 'fail') {
            const key = `${test.file}\n${test.suite}\n${test.name}`;
            let entry = failures.get(key);
            if (entry === void 0) {
                entry = { ...test, runs: [] };
                failures.set(key, entry);
            }
            entry.runs.push(run.name);
        }
    }
}
const everywhere = [...failures.values()].filter((f) => f.runs.length === runs.length);
const somewhere = [...failures.values()].filter((f) => f.runs.length !== runs.length);
if (everywhere.length > 0) {
    console.log(`\nFailing in every run (${everywhere.length}):`);
    printFailures(everywhere, false);
}
if (somewhere.length > 0) {
    console.log(`\nFailing in some runs only (${somewhere.length}):`);
    printFailures(somewhere, true);
}
process.exit(failed ? 1 : 0);

/** @param {number} n */
function pad(n) {
    return String(n).padStart(5);
}

/**
 * @param {{ file: string, suite: string, name: string, runs: string[] }[]} list
 * @param {boolean} withRuns
 */
function printFailures(list, withRuns) {
    list.sort((a, b) => a.file.localeCompare(b.file));
    let file = '';
    for (const failure of list) {
        if (failure.file !== file) {
            file = failure.file;
            console.log(`  ${file}`);
        }
        const name = failure.suite !== '' ? `${failure.suite} > ${failure.name}` : failure.name;
        console.log(`    ${name}${withRuns ? `    [${failure.runs.join(', ')}]` : ''}`);
    }
}

/**
 * Reads a JUnit report. A test's describe path is taken from the
 * <testsuite> elements around its <testcase>, since Bun and Node write
 * its classname differently. Bun wraps each file in a <testsuite> named
 * after the file, which is not a describe. Node writes the file as an
 * absolute path. A failed test holds a <failure> or <error>, a skipped
 * one a <skipped>.
 * @param {string} xml
 * @returns {{ file: string, suite: string, name: string, status: string }[]}
 */
function readReport(xml) {
    const tests = [];
    const suites = [];
    const tags = /<testsuite\b((?:[^>"]|"[^"]*")*?)(\/?)>|<\/testsuite>|<testcase\b((?:[^>"]|"[^"]*")*?)(\/?)>/g;
    let match;
    while ((match = tags.exec(xml)) !== null) {
        if (match[0] === '</testsuite>') {
            suites.pop();
        } else if (match[3] === void 0) {
            if (match[2] !== '/') {
                const name = attribute(match[1], 'name');
                suites.push(name === attribute(match[1], 'file') ? null : name);
            }
        } else {
            let status = 'pass';
            if (match[4] !== '/') {
                const body = xml.slice(tags.lastIndex, xml.indexOf('</testcase>', tags.lastIndex));
                if (body.includes('<failure') || body.includes('<error')) {
                    status = 'fail';
                } else if (body.includes('<skipped')) {
                    status = 'skip';
                }
            }
            const file = attribute(match[3], 'file');
            tests.push({
                file: path.isAbsolute(file) ? path.relative(process.cwd(), file) : file,
                suite: suites.filter((name) => name !== null).join(' > '),
                name: attribute(match[3], 'name'),
                status,
            });
        }
    }
    return tests;
}

/**
 * @param {string} tag
 * @param {string} name
 */
function attribute(tag, name) {
    const match = new RegExp(`\\s${name}="([^"]*)"`).exec(' ' + tag);
    if (match === null) {
        return '';
    }
    return match[1]
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}
