#!/usr/bin/env -S node
/**
Destructive ops SHOULD use only `fs-modify.ts`;
do not call `rmSync`, `rmdirSync`, `unlinkSync`, or `writeFileSync` directly here.

Canonical shared copy: keep this file in `@paulmillr/jsbt/src/jsbt`, then run it after a fresh build.
File writes/deletes log through `fs-modify.ts` outside the OS temp directory.

All writes and any other modifications from this script MUST stay under the selected run/build directory.
This checker takes only a package.json path and runs examples in a generated jsbt temp run
directory (or a dispatcher-provided one) installing the checked package as a `file:` dependency,
plus the deps allowed by package.json `dependencies` and `.jsbtrc.json` `exampleDependencies`.
 */
import { basename, resolve } from 'node:path';
import {
  compact,
  createLimit,
  emptyResult,
  err,
  execText,
  firstText,
  guardChild,
  jsbtWorkerLimit,
  loadTypeScriptApi,
  makeTypeCheck,
  pkgArgs,
  readJson,
  readText,
  recordIssue,
  reportIssues,
  runSelf,
  runImportFile,
  usageText,
  wantColor,
  withCwd,
  withOwnRunDir,
  withRunDir,
  withTempFile,
  type ExecRes,
  type Issue as LogIssue,
  type PkgArgs,
  type Result,
  type TsCheck,
  type TypeCheck,
} from './utils.ts';

type RawPkg = { exports?: unknown; name?: unknown };
type Pkg = { name: string };
type Ctx = { cwd: string; pkg: Pkg; pkgFile: string; readmeFile: string; runDir: string };
type Kind = 'js' | 'ts';
type Mode = 'cjs' | 'js' | 'mjs' | 'ts';
export type Block = {
  code: string;
  endLine: number;
  head: string;
  headRaw: string;
  info: string;
  issue: string;
  kind: Kind | '';
  label: string;
  line: number;
  runnable: boolean;
};
type TestApi = {
  compact: typeof compact;
  decide: typeof decide;
  explicitKind: typeof explicitKind;
  firstText: typeof firstText;
  blockMode: typeof blockMode;
  parseArgs: typeof pkgArgs;
  parseReadme: typeof parseReadme;
  readPkg: typeof readPkg;
  resolveCtx: typeof resolveCtx;
  shortHead: typeof shortHead;
  wantColor: typeof wantColor;
};

const usage = usageText('readme', 'check-readme.ts');

const EXAMPLE_WORKERS = 8;
const JS = new Set(['cjs', 'javascript', 'js', 'mjs', 'node']);
const SKIP = new Set(['kotlin', 'md', 'markdown', 'plaintext', 'text', 'txt']);
const TS = new Set(['cts', 'mts', 'ts', 'tsx', 'typescript']);

const readPkg = (pkgFile: string): Pkg => {
  const raw = readJson<RawPkg>(pkgFile);
  const name = typeof raw.name === 'string' ? raw.name : '';
  return { name };
};
const resolveCtx = (args: PkgArgs, cwd: string = process.cwd(), runDir = ''): Ctx => {
  const base = resolve(cwd);
  const pkgFile = resolve(base, args.pkgArg);
  const readmeFile = resolve(base, 'README.md');
  guardChild(base, pkgFile, 'package');
  guardChild(base, readmeFile, 'readme');
  const pkg = readPkg(pkgFile);
  if (!pkg.name) err(`expected package name in ${pkgFile}`);
  return withRunDir({ cwd: base, pkg, pkgFile, readmeFile }, runDir);
};
const blockLabel = (info: string) => (info.trim().split(/\s+/, 1)[0] || '').toLowerCase();
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[:].*$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
const shortHead = (raw: string): string => slug(raw) || 'top';
const explicitKind = (label: string): Kind | '' =>
  JS.has(label) ? 'js' : TS.has(label) ? 'ts' : '';
// Fence metadata is the contract; don't guess runnable language from snippet text.
const decide = (label: string): Pick<Block, 'issue' | 'kind' | 'runnable'> => {
  const explicit = explicitKind(label);
  if (explicit) return { issue: '', kind: explicit, runnable: true };
  if (SKIP.has(label)) return { issue: '', kind: '', runnable: false };
  return { issue: '', kind: '', runnable: false };
};
export const parseReadme = (text: string): Block[] => {
  const lines = text.split(/\r?\n/);
  const out: Block[] = [];
  let headRaw = '';
  let buf: string[] = [];
  let fence = '';
  let info = '';
  let line = 0;
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i];
    if (!fence) {
      const head = cur.match(/^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/);
      if (head) {
        headRaw = head[1].trim();
        continue;
      }
      const open = cur.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (!open) continue;
      fence = open[1];
      info = open[2].trim();
      buf = [];
      line = i + 2;
      continue;
    }
    const close = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`);
    if (!close.test(cur)) {
      buf.push(cur);
      continue;
    }
    const code = buf.join('\n');
    const label = blockLabel(info);
    const res = decide(label);
    out.push({
      code,
      endLine: i,
      head: shortHead(headRaw),
      headRaw,
      info,
      issue: res.issue,
      kind: res.kind,
      label,
      line,
      runnable: res.runnable,
    });
    fence = '';
    info = '';
    buf = [];
  }
  return out;
};
const loadTs = (): TsCheck => {
  return loadTypeScriptApi<TsCheck>('TypeScript compiler API', ['createProgram']);
};
const blockMode = (label: string, kind: Kind): Mode => {
  if (kind === 'ts') return 'ts';
  if (label === 'cjs') return 'cjs';
  if (label === 'mjs') return 'mjs';
  return 'js';
};
// No per-run cwd: blocks run concurrently under one outer withCwd (see utils.withCwd).
const runCode = async (code: string, cwd: string, mode: Mode): Promise<ExecRes> =>
  withTempFile(cwd, { code, ext: mode, prefix: '.__readme-check-' }, (file) =>
    runImportFile(file, { execArgv: [] })
  );
const recordBlockIssue = (
  out: Result,
  issues: LogIssue[],
  level: 'error' | 'warn',
  file: string,
  block: Block,
  text: string,
  kind: string
): void =>
  recordIssue(
    out,
    issues,
    level,
    basename(file),
    block.head ? `${block.line}/${block.head}` : String(block.line),
    text,
    kind
  );
export const runCli = async (
  argv: string[],
  opts: {
    checkTypes?: (code: string, cwd: string, pkgFile: string) => string[];
    color?: boolean;
    cwd?: string;
    loadTs?: (pkgFile: string) => TsCheck;
    runCode?: (code: string, cwd: string, mode: Mode) => ExecRes | Promise<ExecRes>;
    runDir?: string;
  } = {}
): Promise<void> => {
  const args = pkgArgs(argv);
  if (args.help) {
    console.log(usage);
    return;
  }
  return withOwnRunDir(opts.runDir, async (runDir: string) => {
    const colorOn = opts.color ?? wantColor();
    const ctx = resolveCtx(args, opts.cwd, runDir);
    const text = readText(ctx.readmeFile);
    const blocks = parseReadme(text);
    const out = emptyResult();
    const issues: LogIssue[] = [];
    let ts: TsCheck | undefined;
    let typeCheck: TypeCheck | undefined;
    const checkBlockTypes =
      opts.checkTypes ||
      ((code: string, cwd: string, pkgFile: string): string[] => {
        ts ||= (opts.loadTs || loadTs)(pkgFile);
        typeCheck ||= makeTypeCheck(ts, cwd, '.__readme-check.ts');
        return typeCheck(code);
      });
    type BlockIssue = { kind: string; level: 'error' | 'warn'; text: string };
    const exec = opts.runCode || runCode;
    // Examples are independent programs, so they run concurrently (slow KDF examples otherwise
    // serialize the whole check); issues are recorded afterwards in README order.
    const limit = createLimit(opts.runCode ? 1 : jsbtWorkerLimit(EXAMPLE_WORKERS));
    const checkBlock = async (block: Block): Promise<BlockIssue[]> => {
      if (block.kind === 'ts') {
        const found: BlockIssue[] = [];
        const errs = checkBlockTypes(block.code, ctx.runDir, ctx.pkgFile);
        if (errs.length) found.push({ kind: 'type', level: 'error', text: compact(errs) });
        const res = await Promise.resolve(exec(block.code, ctx.runDir, 'ts'));
        if (!res.ok) found.push({ kind: 'exec', level: 'error', text: execText(res) });
        return found;
      }
      const js = await Promise.resolve(
        exec(block.code, ctx.runDir, blockMode(block.label, block.kind as Kind))
      );
      if (js.ok) return [];
      // A js fence is only "actually ts" when plain JS fails, but the same snippet both
      // typechecks and runs under strip-types. Otherwise keep the original JS exec failure.
      const errs = checkBlockTypes(block.code, ctx.runDir, ctx.pkgFile);
      const tsExec = !errs.length
        ? await Promise.resolve(exec(block.code, ctx.runDir, 'ts'))
        : undefined;
      if (!errs.length && tsExec?.ok)
        return [{ kind: 'fence-mismatch', level: 'warn', text: `${block.label || 'js'}->ts` }];
      return [{ kind: 'exec', level: 'error', text: execText(js) }];
    };
    const runnable = blocks.filter((block) => block.runnable && block.kind);
    out.skipped += blocks.length - runnable.length;
    const results = await withCwd(ctx.runDir, () =>
      Promise.all(runnable.map((block) => limit(() => checkBlock(block))))
    );
    runnable.forEach((block, i) => {
      for (const item of results[i])
        recordBlockIssue(out, issues, item.level, ctx.readmeFile, block, item.text, item.kind);
      if (!results[i].some((item) => item.level === 'error')) out.passed += 1;
    });
    reportIssues('readme', issues, out, colorOn, 'README check found issues', 'error');
  });
};

export const __TEST: TestApi = {
  compact: compact,
  decide: decide,
  explicitKind: explicitKind,
  firstText: firstText,
  blockMode: blockMode,
  parseArgs: pkgArgs,
  parseReadme: parseReadme,
  readPkg: readPkg,
  resolveCtx: resolveCtx,
  shortHead: shortHead,
  wantColor: wantColor,
};

runSelf(import.meta.url, runCli);
