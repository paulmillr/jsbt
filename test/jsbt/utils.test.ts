import { deepStrictEqual, throws } from 'node:assert';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ts from 'typescript';
import { should } from '../../src/test.ts';
import {
  compact,
  collectIssues,
  defaultWorkers,
  docCommentLines,
  emptyResult,
  execText,
  workerCount,
  fileUrl,
  firstText,
  importTypeText,
  loadModuleApi,
  loadTypeScript,
  loadTypeScriptApi,
  literalText,
  makeIssue,
  makeTypeCheck,
  nodeLine,
  nodeStart,
  nodeText,
  parseWorkers,
  pkgArgs,
  pkgTarget,
  prepareRunDir,
  readJsbtRc,
  readJson,
  readSource,
  readText,
  relFile,
  relName,
  reportIssues,
  resolveLocalImport,
  runImportFile,
  runTempImport,
  runDepNames,
  runWorker,
  runWorkerExec,
  skipRootImportTrap,
  sourceCtx,
  table,
  textLines,
  withOwnRunDir,
  withRunDir,
  jsbtWorkerLimit,
} from '../../src/jsbt/utils.ts';

const capture = (fn: () => void) => {
  const prevLog = console.log;
  const prevErr = console.error;
  const lines: string[] = [];
  try {
    console.log = (...args) => lines.push(args.map((arg) => String(arg)).join(' '));
    console.error = (...args) => lines.push(args.map((arg) => String(arg)).join(' '));
    try {
      fn();
      return { error: '', out: lines.join('\n') };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), out: lines.join('\n') };
    }
  } finally {
    console.log = prevLog;
    console.error = prevErr;
  }
};

should('pkgArgs parses common package command args', () => {
  deepStrictEqual(pkgArgs(['package.json']), { help: false, pkgArg: 'package.json' });
  deepStrictEqual(pkgArgs(['--help']), { help: true, pkgArg: '' });
  deepStrictEqual(pkgArgs(['-h']), { help: true, pkgArg: '' });
  throws(() => pkgArgs([]), /expected <package\.json>/);
  throws(() => pkgArgs(['a', 'b']), /expected <package\.json>/);
});

should('pkgTarget resolves package paths under cwd', () => {
  const cwd = resolve('test/jsbt/vectors/check/pass-root');
  deepStrictEqual(pkgTarget('package.json', cwd), {
    cwd,
    pkgFile: resolve(cwd, 'package.json'),
  });
  throws(() => pkgTarget('../package.json', cwd), /refusing unsafe package path/);
});

should('parseWorkers accepts counts, offsets, ratios, and auto', () => {
  deepStrictEqual(parseWorkers(undefined), Infinity);
  deepStrictEqual(parseWorkers(''), Infinity);
  deepStrictEqual(parseWorkers('auto'), Infinity);
  deepStrictEqual(parseWorkers('1'), 1);
  deepStrictEqual(parseWorkers('3'), 3);
  deepStrictEqual(parseWorkers('-1'), -1);
  deepStrictEqual(parseWorkers('-2'), -2);
  deepStrictEqual(parseWorkers('0.5'), 0.5);
  deepStrictEqual(parseWorkers('0.25'), 0.25);
  deepStrictEqual(parseWorkers('50%'), 0.5);
  deepStrictEqual(parseWorkers('100%'), Infinity);
  for (const bad of ['true', 'half', 'quarter', '0', '1.5', '-0.5', '-257', '300', '0%'])
    throws(() => parseWorkers(bad), /invalid JSBT_WORKERS/, bad);
});

should('jsbtWorkerLimit resolves JSBT_WORKERS specs from max cores', () => {
  const prev = process.env.JSBT_WORKERS;
  const expectedRatio = (ratio: number) =>
    Math.max(1, Math.min(Math.floor(availableParallelism() * ratio), 10));
  try {
    deepStrictEqual(defaultWorkers({}), Infinity);
    deepStrictEqual(defaultWorkers({ JSBT_WORKERS: '' }), Infinity);
    deepStrictEqual(defaultWorkers({ JSBT_WORKERS: '1' }), 1);
    deepStrictEqual(workerCount(Infinity, 12), 10); // relative specs cap at 10
    deepStrictEqual(workerCount(Infinity, 8), 8);
    deepStrictEqual(workerCount(1, 12), 1);
    deepStrictEqual(workerCount(3, 12), 3);
    deepStrictEqual(workerCount(16, 24), 16); // explicit counts are honored
    deepStrictEqual(workerCount(-1, 12), 10);
    deepStrictEqual(workerCount(-4, 12), 8);
    deepStrictEqual(workerCount(0.5, 12), 6);
    delete process.env.JSBT_WORKERS;
    deepStrictEqual(jsbtWorkerLimit(2), Math.max(1, Math.min(availableParallelism(), 10)));
    process.env.JSBT_WORKERS = '1';
    deepStrictEqual(jsbtWorkerLimit(2), 1);
    process.env.JSBT_WORKERS = '-1';
    deepStrictEqual(jsbtWorkerLimit(2), Math.max(1, Math.min(availableParallelism() - 1, 10)));
    process.env.JSBT_WORKERS = '-2';
    deepStrictEqual(jsbtWorkerLimit(2), Math.max(1, Math.min(availableParallelism() - 2, 10)));
    process.env.JSBT_WORKERS = '0.5';
    deepStrictEqual(jsbtWorkerLimit(2), expectedRatio(0.5));
    process.env.JSBT_WORKERS = '25%';
    deepStrictEqual(jsbtWorkerLimit(2), expectedRatio(0.25));
  } finally {
    if (prev === undefined) delete process.env.JSBT_WORKERS;
    else process.env.JSBT_WORKERS = prev;
  }
});

should('readJsbtRc reads and validates .jsbtrc.json', () => {
  deepStrictEqual(readJsbtRc(resolve('test/jsbt/vectors/check/pass-root')), {});
  deepStrictEqual(readJsbtRc(resolve('test/jsbt/vectors/check/pass-readme-deps')), {
    exampleDependencies: { '@jsbt-test/dep': '1.2.3' },
  });
});

should('runDepNames trusts exampleDependencies and runtime dependencies', () => {
  deepStrictEqual(
    runDepNames(resolve('test/jsbt/vectors/check/pass-root'), '@jsbt-test/check-root'),
    []
  );
  deepStrictEqual(
    runDepNames(
      resolve('test/jsbt/vectors/check/pass-readme-deps'),
      '@jsbt-test/check-readme-deps'
    ),
    ['@jsbt-test/dep', '@jsbt-test/rt']
  );
});

should('runDepNames validates exampleDependencies pins', () => {
  const seed = (rc: object) => {
    const dir = resolve('test/jsbt/build/jsbtrc-validate');
    rmSync(dir, { force: true, recursive: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{ "name": "@jsbt-test/rc" }\n');
    writeFileSync(join(dir, '.jsbtrc.json'), `${JSON.stringify(rc)}\n`);
    return dir;
  };
  const cleanup = () =>
    rmSync(resolve('test/jsbt/build/jsbtrc-validate'), { force: true, recursive: true });
  try {
    throws(() => readJsbtRc(seed({ treeshakeLimits: {} })), {
      message: /unknown \.jsbtrc\.json key/,
    });
    // sizeLimits is a known key: `jsbt-check size` reads its gzip budgets from it.
    deepStrictEqual(readJsbtRc(seed({ sizeLimits: {} })), { sizeLimits: {} });
    throws(
      () => runDepNames(seed({ exampleDependencies: { esbuild: '1.0.0' } }), '@jsbt-test/rc'),
      {
        message: /provided automatically/,
      }
    );
    throws(() => runDepNames(seed({ exampleDependencies: { left: '^1.0.0' } }), '@jsbt-test/rc'), {
      message: /pin an exact version/,
    });
    throws(() => runDepNames(seed({ exampleDependencies: { left: '1.0.0' } }), '@jsbt-test/rc'), {
      message: /is not installed/,
    });
  } finally {
    cleanup();
  }
});

should('withRunDir prepares a symlinked temp run dir', async () => {
  const cwd = resolve('test/jsbt/vectors/check/pass-root');
  await withOwnRunDir(undefined, async (runDir) => {
    deepStrictEqual(withRunDir({ cwd, pkg: { name: '@jsbt-test/check-root' } }, runDir), {
      cwd,
      pkg: { name: '@jsbt-test/check-root' },
      runDir,
    });
    const manifest = readJson<{ dependencies: Record<string, string> }>(
      resolve(runDir, 'package.json')
    );
    deepStrictEqual(manifest.dependencies, { '@jsbt-test/check-root': `file:${cwd}` });
    deepStrictEqual(
      readJson<{ name: string }>(resolve(runDir, 'node_modules/@jsbt-test/check-root/package.json'))
        .name,
      '@jsbt-test/check-root'
    );
  });
  throws(() => prepareRunDir(cwd, '@jsbt-test/check-root', resolve(cwd, 'test/build')), {
    message: /expected jsbt temp path/,
  });
});

should('sourceCtx resolves package and source files', () => {
  const cwd = resolve('test/jsbt/vectors/check/pass-root');
  deepStrictEqual(sourceCtx('package.json', cwd), {
    cwd,
    files: [resolve(cwd, 'index.ts')],
    pkgFile: resolve(cwd, 'package.json'),
  });
});

should('readText and readJson read typed text files', () => {
  const pkgFile = resolve('test/jsbt/vectors/check/pass-root/package.json');
  const srcFile = resolve('test/jsbt/vectors/check/pass-root/index.ts');
  deepStrictEqual(
    readText(pkgFile),
    `{
  "name": "@jsbt-test/check-root",
  "private": true,
  "version": "1.0.0",
  "type": "module",
  "main": "index.js",
  "module": "index.js",
  "types": "index.d.mts",
  "sideEffects": false
}
`
  );
  deepStrictEqual(readJson<{ name: string }>(pkgFile).name, '@jsbt-test/check-root');
  const src = readSource(ts, srcFile);
  deepStrictEqual(src.text, readText(srcFile));
  deepStrictEqual(src.source.fileName, srcFile);
});

should('literalText and importTypeText read TypeScript string-like specifiers', () => {
  const source = ts.createSourceFile(
    'fixture.ts',
    `import { a } from 'pkg';
type T = import("./types").Thing;
const dyn = import(\`./dyn\`);
`,
    ts.ScriptTarget.ESNext,
    true
  );
  const out: string[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) out.push(literalText(ts, node.moduleSpecifier));
    else if (ts.isImportTypeNode(node)) out.push(importTypeText(ts, node));
    else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length
    )
      out.push(literalText(ts, node.arguments[0]));
    ts.forEachChild(node, walk);
  };
  walk(source);
  deepStrictEqual(out, ['pkg', './types', './dyn']);
  deepStrictEqual(literalText(ts, undefined), '');
});

should('loadTypeScript loads jsbt’s own TypeScript, not the checked project’s', () => {
  const loaded = loadTypeScript<typeof ts>(
    'TypeScript compiler API',
    (mod) => typeof mod.createProgram === 'function'
  );
  deepStrictEqual(typeof loaded.createProgram, 'function');
  const api = loadTypeScriptApi<typeof ts>('TypeScript compiler API', ['createProgram']);
  deepStrictEqual(typeof api.createProgram, 'function');
  // Resolution is anchored to jsbt, so a project with no node_modules of its own still works
  // and a project on a compiler without the JS API (the v7 native port) can never be picked up.
  const bare = resolve('test/jsbt/vectors/check/pass-root/package.json');
  deepStrictEqual(existsSync(join(dirname(bare), 'node_modules')), false);
  deepStrictEqual(api, loadTypeScriptApi<typeof ts>('TypeScript parser API', ['createSourceFile']));
  const module = loadModuleApi<typeof ts>(bare, 'typescript', 'TypeScript scanner API', [
    'createScanner',
  ]);
  deepStrictEqual(typeof module.createScanner, 'function');
  throws(
    () => loadTypeScriptApi<typeof ts>('TypeScript nope API', ['definitelyMissing']),
    /expected TypeScript nope API/
  );
});

should('collectIssues counts empty scans as passed and maps issue refs', () => {
  const empty = emptyResult();
  empty.passed++;
  deepStrictEqual(emptyResult(), { failures: 0, passed: 0, skipped: 0, warnings: 0 });
  deepStrictEqual(empty, { failures: 0, passed: 1, skipped: 0, warnings: 0 });
  const res = collectIssues(
    ['ok', 'bad'],
    (item) => (item === 'ok' ? [] : [{ file: `${item}.ts`, line: 3 }]),
    (item) => ({
      level: 'ERROR',
      ref: { file: item.file, issue: 'found issue', sym: `${item.line}/scan` },
    })
  );
  deepStrictEqual(res, {
    issues: [{ level: 'ERROR', ref: { file: 'bad.ts', issue: 'found issue', sym: '3/scan' } }],
    result: { failures: 1, passed: 1, skipped: 0, warnings: 0 },
  });
});

should('firstText and compact normalize diagnostic snippets', () => {
  deepStrictEqual(textLines('\n  first \n second\n'), ['first', 'second']);
  deepStrictEqual(textLines(' keep  \n\n next  ', true), [' keep', ' next']);
  deepStrictEqual(docCommentLines('/**\n * first \n *\n * second\n */'), [
    '',
    'first',
    '',
    'second',
    '',
  ]);
  deepStrictEqual(docCommentLines('/**\n * first \n */', false), ['', 'first', '']);
  deepStrictEqual(firstText('\n  first \n second\n'), 'first');
  deepStrictEqual(firstText(''), '');
  deepStrictEqual(execText({ ok: false, status: 1, stderr: '\n err\n', stdout: '' }), 'err');
  deepStrictEqual(compact([' a ', '', 'b']), 'a; b');
  deepStrictEqual(compact(['a', 'b', 'c', 'd']), 'a; b; c; +1 more');
  const cwd = resolve('test/jsbt/vectors/check/pass-root');
  const outside = resolve(cwd, '../outside.ts');
  deepStrictEqual(fileUrl(resolve(cwd, 'index.js')), pathToFileURL(resolve(cwd, 'index.js')).href);
  deepStrictEqual(relFile(cwd, resolve(cwd, 'src/index.ts')), 'src/index.ts');
  deepStrictEqual(relFile(cwd, cwd), cwd);
  deepStrictEqual(relFile(cwd, outside), '../outside.ts');
  deepStrictEqual(relFile(cwd, outside, true), outside);
  deepStrictEqual(relName(cwd, resolve(cwd, 'src/index.ts')), 'src/index.ts');
  deepStrictEqual(relName(cwd, cwd), 'pass-root');
  deepStrictEqual(nodeText({ text: 'name' }), 'name');
  deepStrictEqual(nodeText({}), '');
  const source = {
    getLineAndCharacterOfPosition: (pos: number) => ({
      character: pos % 10,
      line: Math.floor(pos / 10),
    }),
  };
  deepStrictEqual(nodeStart(source, { getStart: () => 23, pos: 7 }), 23);
  deepStrictEqual(nodeStart(source, { pos: 17 }), 17);
  deepStrictEqual(nodeLine(source, { pos: 17 }), 2);
});

should('skipRootImportTrap converts intentional root import errors into skipped rows', () => {
  const trapped = { error: 'Root module cannot be imported: import submodules instead.' };
  deepStrictEqual(skipRootImportTrap(trapped), true);
  deepStrictEqual(trapped, { error: undefined, skip: true });
  const failed = { error: 'Cannot find module ./missing.js' };
  deepStrictEqual(skipRootImportTrap(failed), false);
  deepStrictEqual(failed, { error: 'Cannot find module ./missing.js' });
  deepStrictEqual(skipRootImportTrap({}), false);
});

should('resolveLocalImport builds local import candidates while caller owns acceptance', () => {
  const src = resolve('test/jsbt/vectors/jsr/pass-src/src/index.ts');
  const util = resolve('test/jsbt/vectors/jsr/pass-src/src/util.ts');
  deepStrictEqual(resolveLocalImport(src, './util.js', { accept: (file) => file === util }), util);
  deepStrictEqual(
    resolveLocalImport(src, './util.js', { accept: (file) => file === util, jsToTs: false }),
    undefined
  );
  const index = resolve('test/jsbt/vectors/jsr/pass-src/src/nested/index.js');
  deepStrictEqual(
    resolveLocalImport(src, './nested', { accept: (file) => file === index, exts: ['.js'] }),
    index
  );
  deepStrictEqual(
    resolveLocalImport(src, './nested', {
      accept: (file) => file === index,
      exts: ['.js'],
      indexExts: [],
    }),
    undefined
  );
  const query = resolve('test/jsbt/vectors/resolve-import/import-query.ts');
  const files = new Set([resolve('test/jsbt/vectors/resolve-import/utils.ts')]);
  deepStrictEqual(
    resolveLocalImport(query, './utils.ts', { accept: (file) => files.has(file) }),
    resolve('test/jsbt/vectors/resolve-import/utils.ts')
  );
  deepStrictEqual(resolveLocalImport(src, 'micro-packed', { accept: () => true }), undefined);
});

should('makeIssue normalizes levels and optional issue kinds', () => {
  deepStrictEqual(makeIssue('warn', 'file.ts', '7/name', 'fix this', 'kind'), {
    level: 'WARN',
    ref: { file: 'file.ts', issue: 'fix this (kind)', sym: '7/name' },
  });
  deepStrictEqual(makeIssue('INFO', 'package.json', 'check', 'all clear'), {
    level: 'INFO',
    ref: { file: 'package.json', issue: 'all clear', sym: 'check' },
  });
});

should('table renders grouped rows with ansi-aware widths', () => {
  const lines: string[] = [];
  const print = table((line) => lines.push(line));
  const sizes = [6, 6, 6];
  const bar = '\u2500'.repeat(7);
  const sep = `${bar}\u253c${bar}\u253c${bar}`;
  print.drawHeader(sizes, ['module', 'export', 'result']);
  let prev: string[] | undefined;
  prev = print.printRow(['core', 'all', '\x1b[32mok\x1b[0m'], prev, sizes, ['module', 'export']);
  prev = print.printRow(['core', 'hash', '\x1b[33mslow\x1b[0m'], prev, sizes, ['module', 'export']);
  prev = print.printRow(['extra', 'all', '\x1b[31merror\x1b[0m'], prev, sizes, [
    'module',
    'export',
  ]);
  print.drawSeparator(
    sizes,
    sizes.map(() => true)
  );
  deepStrictEqual(lines, [
    'module \u2502export \u2502result ',
    sep,
    'core   \u2502all    \u2502     \x1b[32mok\x1b[0m',
    '       \u2502hash   \u2502   \x1b[33mslow\x1b[0m',
    sep,
    'extra  \u2502all    \u2502  \x1b[31merror\x1b[0m',
    sep,
  ]);
});

should('reportIssues can make warning-only results fatal with checker-specific tags', () => {
  const issues = [makeIssue('warn', 'README.md', '1/usage', 'js->ts', 'fence-mismatch')];
  const res = { failures: 0, passed: 0, skipped: 0, warnings: 1 };
  deepStrictEqual(
    capture(() => reportIssues('readme', issues, res, false, 'README check found issues', 'error')),
    {
      error: 'README check found issues',
      out: [
        '[WARN] readme: README.md:1/usage js->ts (fence-mismatch)',
        '[error] summary: 0 passed, 1 warning, 0 failures, 0 skipped',
      ].join('\n'),
    }
  );
  deepStrictEqual(
    capture(() => reportIssues('tsdoc', issues, res, false, 'JSDoc check found issues', 'fail')),
    {
      error: 'JSDoc check found issues',
      out: [
        '[WARN] tsdoc: README.md:1/usage js->ts (fence-mismatch)',
        '[warn] summary: 0 passed, 1 warning, 0 failures, 0 skipped',
      ].join('\n'),
    }
  );
});

should('makeTypeCheck checks generated snippets', () => {
  const cwd = resolve('test/jsbt/vectors/check/pass-root');
  const check = makeTypeCheck(ts, cwd, '.__utils-check.ts');
  deepStrictEqual(check('const value: number = 1;\n'), []);
  deepStrictEqual(check("const value: number = 'x';\n"), [
    "Type 'string' is not assignable to type 'number'.",
  ]);
});

should('runWorker returns messages and mapped worker failures', async () => {
  const ok = await runWorker<{ ok?: boolean; error?: string }>(
    `import { parentPort, workerData } from 'node:worker_threads';
parentPort.postMessage({ ok: workerData.ok });`,
    { data: { ok: true }, error: (error) => ({ error }) }
  );
  deepStrictEqual(ok, { ok: true });
  const error = await runWorker<{ error: string }>(`throw new Error('boom');`, {
    data: {},
    error: (message) => ({ error: message }),
  });
  deepStrictEqual(error, { error: 'boom' });
});

should('runWorker terminates timed out workers', async () => {
  const res = await runWorker<{ timeout: boolean }>(`setInterval(() => {}, 1000);`, {
    data: {},
    error: (error) => {
      throw new Error(error);
    },
    timeout: { ms: 10, result: () => ({ timeout: true }) },
  });
  deepStrictEqual(res, { timeout: true });
});

should('runImportFile imports a fixture file in a worker', async () => {
  const cwd = resolve('test/jsbt/vectors/check/pass-root');
  const res = await runImportFile(resolve(cwd, 'index.js'), { cwd });
  deepStrictEqual(res, { ok: true, status: 0, stderr: '', stdout: '' });
});

should('runTempImport writes, imports, and removes generated files', async () => {
  const prev = process.env.JSBT_LOG_LEVEL;
  process.env.JSBT_LOG_LEVEL = '0';
  const res = await withOwnRunDir(undefined, (runDir) =>
    runTempImport(runDir, {
      code: "console.log('temp-ok');",
      ext: 'js',
      prefix: '.__readme-check-',
    })
  ).finally(() => {
    if (prev === undefined) delete process.env.JSBT_LOG_LEVEL;
    else process.env.JSBT_LOG_LEVEL = prev;
  });
  deepStrictEqual(res, { ok: true, status: 0, stderr: '', stdout: 'temp-ok\n' });
});

should('runWorkerExec captures output and restores cwd', async () => {
  const prev = process.cwd();
  const cwd = resolve('test/jsbt/vectors/check/pass-root');
  const res = await runWorkerExec(
    `import { parentPort, workerData } from 'node:worker_threads';
console.log(process.cwd() === workerData.cwd ? 'cwd-ok' : process.cwd());
console.error('stderr-ok');
parentPort.postMessage({ ok: true });`,
    { cwd, data: { cwd } }
  );
  deepStrictEqual(res, {
    ok: true,
    status: 0,
    stderr: 'stderr-ok\n',
    stdout: 'cwd-ok\n',
  });
  deepStrictEqual(process.cwd(), prev);
});

should.runWhen(import.meta.url);
