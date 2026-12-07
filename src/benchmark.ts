/*! jsbt - MIT License (c) 2020 Paul Miller, 2010-2016 Mathias Bynens, John-David Dalton, Robert Kieffer from JSLitmus.js */
/**
 * Benchmark JS projects with nanosecond resolution.
 *
 * - Precise: 1ns resolution using `process.hrtime`
 * - Lightweight: ~200 lines of code, no dependencies - to not interfere with benchmarked code
 * - Readable: utilizes colors and nice units, shows rel. margin of error only if it's high
 *
 * @module
 */
import { pseudoRandomBytes } from './random.ts';
export type BenchStats = {
  stats: {
    rme: number;
    min: bigint;
    max: bigint;
    mean: bigint;
    p50: bigint;
    p95: bigint;
    formatted: string;
  };
  /** Aggregate throughput and time per operation, derived from the mean of every
   * measured call. Percentiles are available separately in stats for latency output. */
  perSecStr: string;
  perSec: bigint;
  perItemStr: string;
  /** All measured callback time and call count, before percentile sample decimation. */
  elapsed: bigint;
  iterations: number;
  /** Sorted sample durations in ns; a view into a shared buffer, valid until the next run. */
  measurements: Float64Array;
};
export type CbFn = (iter?: number) => unknown;
const maxSamples = 2 ** 26;
const _c = String.fromCharCode(27);
/** ANSI escape codes, shared with benchmark-compare. */
export const ansi: {
  red: string;
  green: string;
  blue: string;
  cyan: string;
  gray: string;
  reset: string;
} = {
  red: _c + '[31m',
  green: _c + '[32m',
  blue: _c + '[34m',
  cyan: _c + '[36m',
  gray: _c + '[2;37m',
  reset: _c + '[0m',
};
const { red, green, blue, cyan, reset } = ansi;
export type Env = Record<string, string | undefined>;
export const isCli: boolean =
  // @ts-ignore
  typeof process !== 'undefined';
export function wantColor(env: Env = {}, tty = false): boolean {
  const force = env.FORCE_COLOR;
  const forceOff = force === '0' || force?.toLowerCase() === 'false';
  if (env.CLICOLOR_FORCE && env.CLICOLOR_FORCE !== '0') return true;
  if (force && !forceOff) return true;
  if (env.NO_COLOR) return false;
  if (forceOff) return false;
  if (env.CLICOLOR === '0') return false;
  return tty;
}
export const envFlag = (value: string | undefined): boolean => {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  return !!Number(v);
};
export function colorEnabled(env?: Env): boolean {
  if (!isCli) return false;
  // @ts-ignore
  return wantColor(env ?? process.env, !!process.stderr?.isTTY || !!process.stdout?.isTTY);
}
const colorOn = colorEnabled();
const csvOn =
  // @ts-ignore
  isCli && (envFlag(process.env?.JSBT_CSV) || !colorOn);
const benchFilter =
  // @ts-ignore
  isCli ? process.env?.FILTER || '' : '';
function paint(text: string, code: string): string {
  return colorOn ? `${code}${text}${reset}` : text;
}
export const stripAnsi = (str: string): string => str.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const csvCell = (val: unknown): string => {
  const cell = stripAnsi(String(val ?? ''));
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
};
export const printCsvRow = (values: unknown[]): void => printOutput(values.map(csvCell).join(','));
/** Deterministic benchmark buffer; content depends on size, so `buf(32)` differs from `buf(64)`. */
export function buf(size: number): Uint8Array {
  return pseudoRandomBytes(size, size);
}
const units = [
  { symbol: 'min', val: 60n * 10n ** 9n, threshold: 5n },
  { symbol: 's', val: 10n ** 9n, threshold: 1n },
  { symbol: 'ms', val: 10n ** 6n, threshold: 1n },
  { symbol: 'μs', val: 10n ** 3n, threshold: 10n },
  { symbol: 'ns', val: 1n, threshold: 0n },
];
export const SECOND: bigint = units[1].val;
let printedOutput = false;
function printOutput(...str: any) {
  printedOutput = true;
  // @ts-ignore
  console.log(...str);
}
export function logMem(): void {
  // @ts-ignore
  if (csvOn || typeof process === 'undefined' || typeof process.memoryUsage !== 'function') return;
  const mapping: Record<string, string> = {
    heapTotal: 'heap',
    heapUsed: 'used',
    arrayBuffers: 'arr',
  };
  // @ts-ignore
  const entries: [string, number][] = Object.entries(process.memoryUsage());
  const vals = entries
    .filter(([k, v]) => v > 100000 && k !== 'external')
    .map(([k, v]) => `${mapping[k] || k}=${(v / 1000000).toFixed(1)}mb`);
  printOutput('RAM:', vals.join(' '));
}
export type GcStats = {
  minor: number;
  incremental: number;
  major: number;
  weakcb: number;
  count: number;
  pauseMs: number;
};
let gcObserverCount = 0;
const internalGcWindows: [number, number][] = [];

function maybeGc(): void {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (typeof gc !== 'function') return;
  if (gcObserverCount > 0 && typeof performance !== 'undefined') {
    const start = performance.now();
    gc();
    internalGcWindows.push([start, performance.now()]);
  } else {
    gc();
  }
}

/**
 * Observes garbage-collection pauses (node-only). `stats` updates live; `stop()` waits
 * for buffered entries to flush, disconnects, and returns the totals.
 * GC stats are process-global: benchmark one implementation per process.
 */
export async function observeGc(): Promise<{ stats: GcStats; stop: () => Promise<GcStats> }> {
  // @ts-ignore
  const { PerformanceObserver, constants, performance } = await import('node:perf_hooks');
  const kinds: Record<number, 'minor' | 'major' | 'incremental' | 'weakcb'> = {};
  const kindKeys = [
    ['NODE_PERFORMANCE_GC_MINOR', 'minor'],
    ['NODE_PERFORMANCE_GC_MAJOR', 'major'],
    ['NODE_PERFORMANCE_GC_INCREMENTAL', 'incremental'],
    ['NODE_PERFORMANCE_GC_WEAKCB', 'weakcb'],
  ] as const;
  for (const [key, kind] of kindKeys) {
    const code = constants?.[key];
    if (code !== undefined) kinds[code] = kind;
  }
  const forcedFlag: number = constants?.NODE_PERFORMANCE_GC_FLAGS_FORCED ?? 0;
  const stats: GcStats = { minor: 0, incremental: 0, major: 0, weakcb: 0, count: 0, pauseMs: 0 };
  const startedAt: number = performance.now();
  let stoppedAt = Infinity;
  const isInternalGc = (entry: any): boolean => {
    if (forcedFlag && ((entry.detail?.flags ?? 0) & forcedFlag) === 0) return false;
    for (let j = 0; j < internalGcWindows.length; j++) {
      const [a, b] = internalGcWindows[j];
      if (entry.startTime >= a && entry.startTime <= b) return true;
    }
    return false;
  };
  const record = (entries: any[]) => {
    for (const entry of entries) {
      if (entry.startTime < startedAt || entry.startTime > stoppedAt) continue;
      if (isInternalGc(entry)) continue;
      const kindCode = entry.detail?.kind;
      const kind = typeof kindCode === 'number' ? kinds[kindCode] : undefined;
      if (kind) stats[kind]++;
      stats.count++;
      stats.pauseMs += entry.duration;
    }
  };
  gcObserverCount++;
  const observer = new PerformanceObserver((list: any) => record(list.getEntries()));
  observer.observe({ entryTypes: ['gc'] });
  let stopPromise: Promise<GcStats> | undefined;
  const stop = (): Promise<GcStats> => {
    if (stopPromise) return stopPromise;
    stoppedAt = performance.now();
    stopPromise = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 100)); // let buffered entries flush
      if (typeof observer.takeRecords === 'function') record(observer.takeRecords());
      observer.disconnect();
      if (--gcObserverCount === 0) internalGcWindows.length = 0;
      return stats;
    })();
    return stopPromise;
  };
  const handle = { stats, stop };
  const asyncDispose = (Symbol as { asyncDispose?: symbol }).asyncDispose;
  if (asyncDispose) {
    (handle as Record<symbol, () => Promise<void>>)[asyncDispose] = async () => {
      await stop();
    };
  }
  return handle;
}
// T-Distribution two-tailed critical values for 95% confidence.
// http://www.itl.nist.gov/div898/handbook/eda/section3/eda3672.htm
// prettier-ignore
const tTable = {
  '1': 12.706, '2': 4.303, '3': 3.182, '4': 2.776, '5': 2.571, '6': 2.447,
  '7': 2.365, '8': 2.306, '9': 2.262, '10': 2.228, '11': 2.201, '12': 2.179,
  '13': 2.16, '14': 2.145, '15': 2.131, '16': 2.12, '17': 2.11, '18': 2.101,
  '19': 2.093, '20': 2.086, '21': 2.08, '22': 2.074, '23': 2.069, '24': 2.064,
  '25': 2.06, '26': 2.056, '27': 2.052, '28': 2.048, '29': 2.045, '30': 2.042,
  'infinity': 1.96
};
const opsSignificant: (Intl.NumberFormat | undefined)[] = [undefined, undefined];
const opsFraction: (Intl.NumberFormat[] | undefined)[] = [undefined, undefined];
const opsFormat = (opts: Intl.NumberFormatOptions, useGrouping: boolean) =>
  Intl.NumberFormat('en-US', { ...opts, useGrouping });
/** Human-readable throughput with at most four significant digits. */
export function formatOps(value: bigint | number, grouped: boolean = colorOn): string {
  const idx = grouped ? 1 : 0;
  if (value >= 1000) {
    opsSignificant[idx] ??= opsFormat({ maximumSignificantDigits: 4 }, grouped);
    return opsSignificant[idx]!.format(value);
  }
  opsFraction[idx] ??= [0, 1, 2].map((maximumFractionDigits) =>
    opsFormat({ maximumFractionDigits }, grouped)
  );
  return opsFraction[idx]![value < 10 ? 2 : value < 100 ? 1 : 0].format(value);
}
const displayRmeThreshold = 5;
const byteRateUnits = [
  { unit: 'gib', bytes: 1024 ** 3 },
  { unit: 'mib', bytes: 1024 ** 2 },
  { unit: 'kib', bytes: 1024 },
  { unit: 'b', bytes: 1 },
];
// Duration formatter with at most three significant digits. Rounds instead of
// truncating and carries across unit boundaries (999,500 ns is 1 ms, not 1,000 μs).
function durationValue(duration: any, unit: (typeof units)[number]) {
  const whole = duration / unit.val;
  const decimals = whole < 10n ? 2 : whole < 100n ? 1 : 0;
  const scale = 10n ** BigInt(decimals);
  const rounded = (duration * scale + unit.val / 2n) / unit.val;
  const integer = rounded / scale;
  const fraction = (rounded % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
  return { rounded, scale, text: `${integer}${fraction ? `.${fraction}` : ''} ${unit.symbol}` };
}
export function formatDuration(duration: any): string {
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    const { threshold, val } = unit;
    if (duration >= val * threshold) {
      const formatted = durationValue(duration, unit);
      // Rounding can carry into the next unit.
      const prev = units[i - 1];
      if (prev && formatted.rounded * val >= prev.val * prev.threshold * formatted.scale) {
        const promoted = durationValue(duration, prev);
        return promoted.rounded >= prev.threshold * promoted.scale
          ? promoted.text
          : `${prev.threshold} ${prev.symbol}`;
      }
      return formatted.text;
    }
  }
  throw new Error('Invalid duration ' + duration);
}
/** Colors the numeric part of a `formatDuration` string, leaving the unit unpainted. */
export function paintFormattedDuration(
  formatted: string,
  code: string,
  painter: (text: string, code: string) => string = paint
): string {
  const separator = formatted.lastIndexOf(' ');
  return painter(formatted.slice(0, separator), code) + formatted.slice(separator);
}
function paintDuration(duration: bigint, code: string): string {
  return paintFormattedDuration(formatDuration(duration), code);
}
function isPromise(val: unknown): val is Promise<unknown> {
  return typeof val === 'object' && val !== null && val instanceof Promise;
}
function unpaintDurationUnit(formatted: string, code: string): string {
  if (!colorOn) return formatted;
  const separator = formatted.lastIndexOf(' ');
  return formatted.slice(0, separator) + reset + formatted.slice(separator) + code;
}
function criticalValue(df: number): number {
  // @ts-ignore
  return tTable[Math.round(df) || 1] || tTable.infinity;
}
function formatRme(rme: number, min: bigint, max: bigint): string {
  return paint(
    `± ${rme.toFixed(2)}% (${unpaintDurationUnit(
      formatDuration(min),
      red
    )}..${unpaintDurationUnit(formatDuration(max), red)})`,
    red
  );
}
// Stats over ns durations (far below 2^53, so doubles are exact). Mutates list by sorting it.
export function calcStats(list: Float64Array): BenchStats['stats'] {
  list.sort();
  const samples = list.length;
  let sum = 0;
  for (let i = 0; i < samples; i++) sum += list[i];
  const meanNum = sum / samples;
  // nearest-rank percentiles; p50 is the upper-median for even sample counts
  const toNs = (n: number) => BigInt(Math.round(n));
  const pick = (q: number) => toNs(list[Math.min(samples - 1, Math.floor(samples * q))]);
  const p50 = pick(0.5);
  const p95 = pick(0.95);
  const min = toNs(list[0]);
  const max = toNs(list[samples - 1]);
  const mean = toNs(meanNum);
  let varSum = 0;
  for (let i = 0; i < samples; i++) varSum += (list[i] - meanNum) ** 2;
  const deviation = samples < 2 ? 0 : Math.sqrt(varSum / (samples - 1));
  const sem = deviation / Math.sqrt(samples);
  const moe = sem * criticalValue(samples - 1);
  const rme = (moe / meanNum) * 100 || 0;
  const formatted = formatRme(rme, min, max);
  return { rme, min, max, mean, p50, p95, formatted };
}
export const getTime: () => bigint =
  // @ts-ignore
  typeof process !== 'undefined' && typeof process.hrtime?.bigint === 'function'
    ? // @ts-ignore
      process.hrtime.bigint
    : () => BigInt(Math.round(performance.now() * 1e6));
const DEFAULT_MAX_RUN_TIME = (4n * SECOND) / 10n;
let defaultMaxRunTime = DEFAULT_MAX_RUN_TIME;
// Samples live in one module-global Float64Array, grown lazily up to SAMPLES_MAX (512 KiB)
// and reused across runs: fits in L2 cache, sorts in ~2 ms, and avoids V8 external-memory
// pressure. Once full, O(1) Algorithm R reservoir sampling maintains a uniform subsample
// without mid-run compaction stalls or power-of-2 aliasing, while exact min/max are tracked
// across every measured sample.
const SAMPLES_INIT = 1024;
const SAMPLES_MAX = 2 ** 16;
const BATCH_TARGET_NS = 5_000;
const BATCH_MAX = 4096;
const WARMUP_BATCH_TARGET_NS = 50_000n;
const INV_U32 = 1 / 0x100000000;
let sampleBuf = new Float64Array(0);
let benchmarkActive = false;
let runActive = false;

export type BenchmarkRawOpts = {
  /** Batch fast sync calls per timer read to cut hrtime/BigInt/GC overhead. */
  batch?: boolean;
};

function ensureSampleBuf(minLen: number): Float64Array {
  if (sampleBuf.length < minLen) {
    const next = new Float64Array(minLen);
    if (sampleBuf.length > 0) next.set(sampleBuf);
    sampleBuf = next;
  }
  return sampleBuf;
}

type MeasureState = {
  samples: Float64Array;
  count: number;
  samplesSeen: number;
  iterations: number;
  totalNs: number;
  minNs: number;
  maxNs: number;
  rng: number;
  pendingPromise?: Promise<unknown>;
  pendingStart?: bigint;
};

function createMeasureState(samples: Float64Array): MeasureState {
  return {
    samples,
    count: 0,
    samplesSeen: 0,
    iterations: 0,
    totalNs: 0,
    minNs: Infinity,
    maxNs: -1,
    rng: 0x9e3779b9,
  };
}

function resetSamples(s: MeasureState): void {
  s.count = 0;
  s.samplesSeen = 0;
  s.iterations = 0;
  s.totalNs = 0;
  s.minNs = Infinity;
  s.maxNs = -1;
}

function recordSample(s: MeasureState, diff: number, batch: number): void {
  s.totalNs += diff;
  s.iterations += batch;
  s.samplesSeen++;
  const perOp = batch === 1 ? diff : diff / batch;
  if (perOp < s.minNs) s.minNs = perOp;
  if (perOp > s.maxNs) s.maxNs = perOp;
  if (s.count < SAMPLES_MAX) {
    if (s.count === s.samples.length) {
      s.samples = ensureSampleBuf(
        Math.min(SAMPLES_MAX, Math.max(SAMPLES_INIT, s.samples.length * 2))
      );
    }
    s.samples[s.count++] = perOp;
  } else {
    let rng = s.rng;
    rng ^= rng << 13;
    rng ^= rng >>> 17;
    rng ^= rng << 5;
    s.rng = rng;
    const slot = Math.floor((rng >>> 0) * INV_U32 * s.samplesSeen);
    if (slot < SAMPLES_MAX) s.samples[slot] = perOp;
  }
}

function measureSync(callback: CbFn, maxNs: number, allowBatch: boolean, s: MeasureState): void {
  let batchSize = 1;
  let i = 0;
  while (i < maxSamples) {
    let diff: number;
    let b = 1;
    if (batchSize === 1) {
      const start = getTime();
      const val = callback(i);
      if (isPromise(val)) {
        s.pendingPromise = val;
        s.pendingStart = start;
        return;
      }
      diff = Number(getTime() - start);
    } else {
      b = Math.min(batchSize, maxSamples - i);
      const start = getTime();
      for (let k = 0; k < b; k++) callback(i + k);
      diff = Number(getTime() - start);
    }
    i += b;
    recordSample(s, diff, b);
    if (s.totalNs >= maxNs) break;
    if (
      allowBatch &&
      s.samplesSeen === 1 &&
      diff < BATCH_TARGET_NS &&
      batchSize < BATCH_MAX &&
      s.totalNs + diff * 2 < maxNs
    ) {
      // Discard ramp-up sample so steady-state batches share one distribution.
      batchSize <<= 1;
      resetSamples(s);
    }
  }
}

async function measureAsync(callback: CbFn, maxNs: number, s: MeasureState): Promise<void> {
  let i = s.iterations;
  if (s.pendingPromise !== undefined) {
    await s.pendingPromise;
    recordSample(s, Number(getTime() - s.pendingStart!), 1);
    i++;
  }
  while (i < maxSamples && s.totalNs < maxNs) {
    const start = getTime();
    const val = callback(i++);
    if (isPromise(val)) await val;
    recordSample(s, Number(getTime() - start), 1);
  }
}

/**
 * True while `benchmarkRaw` measures the callback; untimed warmup calls observe `false`.
 * Lets a benched function distinguish measured calls from warmup deterministically.
 */
export function isBenchmarkMeasuring(): boolean {
  return benchmarkActive;
}
async function runMeasured(
  callback: CbFn,
  maxRunTime: bigint,
  opts?: BenchmarkRawOpts
): Promise<BenchStats> {
  benchmarkActive = true;
  try {
    const initialLen = maxRunTime <= 0n ? 1 : SAMPLES_INIT;
    const state = createMeasureState(ensureSampleBuf(initialLen));
    const maxNs = Number(maxRunTime);
    const allowBatch = Boolean(opts?.batch) && maxRunTime >= 1_000_000n;
    measureSync(callback, maxNs, allowBatch, state);
    if (state.pendingPromise !== undefined) {
      await measureAsync(callback, maxNs, state);
    }
    const total = BigInt(Math.round(state.totalNs));
    const measurements = state.samples.subarray(0, state.count);
    const stats = calcStats(measurements);
    if (state.samplesSeen > SAMPLES_MAX) {
      const exactMin = BigInt(Math.round(state.minNs));
      const exactMax = BigInt(Math.round(state.maxNs));
      if (exactMin < stats.min || exactMax > stats.max) {
        if (exactMin < stats.min) stats.min = exactMin;
        if (exactMax > stats.max) stats.max = exactMax;
        stats.formatted = formatRme(stats.rme, stats.min, stats.max);
      }
    }
    // Unlike retained percentile samples, aggregate mean includes every call even
    // after bounded sample retention starts reservoir sampling.
    const sampleCount = BigInt(state.iterations);
    const mean = (total + sampleCount / 2n) / sampleCount;
    stats.mean = mean;
    const perSec = total === 0n ? 0n : (SECOND * sampleCount) / total;
    const perSecStr = formatOps(perSecond({ elapsed: total, iterations: state.iterations }, 1));
    const perItemStr = formatDuration(mean);
    return {
      stats,
      perSecStr,
      perSec,
      perItemStr,
      elapsed: total,
      iterations: state.iterations,
      measurements,
    };
  } finally {
    benchmarkActive = false;
  }
}

function assertCanRun(callback: CbFn): void {
  if (typeof callback !== 'function') throw new Error('callback must be a function');
  // the shared sample buffer makes concurrent runs corrupt, not just meaningless
  if (benchmarkActive || runActive)
    throw new Error('benchmarkRaw is not reentrant: await the previous run');
}

export async function benchmarkRaw(
  callback: CbFn,
  maxRunTime: bigint = defaultMaxRunTime,
  opts?: BenchmarkRawOpts
): Promise<BenchStats> {
  assertCanRun(callback);
  return runMeasured(callback, maxRunTime, opts);
}

/** Runs the standard untimed warmup, then measures. Warmup is one quarter of measurement time. */
export async function benchmarkRun(
  callback: CbFn,
  maxRunTime: bigint = defaultMaxRunTime,
  opts?: BenchmarkRawOpts
): Promise<BenchStats> {
  assertCanRun(callback);
  runActive = true;
  try {
    if (maxRunTime > 0n) {
      await warmupRaw(callback, maxRunTime / 4n);
      maybeGc();
    }
    return await runMeasured(callback, maxRunTime, opts);
  } finally {
    runActive = false;
  }
}

export type BenchOpts = {
  /**
   * Bytes processed by one benchmark iteration; printed as kib/mib/gib per second.
   * A Uint8Array (usually the benchmarked input itself) stands for its byteLength.
   */
  bytes?: number | Uint8Array;
  /** Custom units processed by one benchmark iteration. */
  throughput?: BenchThroughput;
  /** Per-benchmark runtime in seconds. Defaults to 0.4. */
  maxRunTimeSec?: number;
  /** 'once' times one call; 'time' prints aggregate mean duration; 'latency' prints p50/p95/p100. */
  mode?: BenchMode;
};
const BENCH_MODES = ['normal', 'once', 'time', 'latency', 'runOnce'] as const;
/** 'runOnce' is a deprecated alias of 'once'. */
export type BenchMode = (typeof BENCH_MODES)[number];
export type BenchThroughput = {
  amount: number;
  unit: string;
};
type BenchRate = { type: 'bytes'; bytes: number } | { type: 'unit'; amount: number; unit: string };

function parseMaxRunTime(val: number | undefined) {
  if (val === undefined) return;
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0.1 || val > 60)
    throw new Error('must be between 0.1 and 60 sec');
  return (BigInt(Math.round(val * 1000)) * SECOND) / 1000n;
}

/**
 * Runs fn repeatedly for the given wall-clock time, untimed. Call once before benchmarks
 * with a representative hot path, so the JIT compiles it before the first measurement:
 * `await warmup(() => sha256(data))`. Warm several entities with several calls.
 */
export async function warmup(fn: CbFn, maxRunTimeSec: number = 2): Promise<void> {
  if (typeof fn !== 'function') throw new Error('callback must be a function');
  await warmupRaw(fn, parseMaxRunTime(maxRunTimeSec)!);
}

function warmupSync(
  fn: CbFn,
  maxRunTime: bigint
): { promise: Promise<unknown>; deadline: bigint; i: number } | undefined {
  const start = getTime();
  const deadline = start + maxRunTime;
  let now = getTime();
  let batch = 1;
  let i = 0;
  while (now < deadline) {
    for (let b = 0; b < batch; b++) {
      const val = fn(i++);
      if (isPromise(val)) return { promise: val, deadline, i };
    }
    const prev = now;
    now = getTime();
    const step = now - prev;
    if (step < WARMUP_BATCH_TARGET_NS && batch < BATCH_MAX && now + step * 2n < deadline) {
      batch <<= 1;
    }
  }
  return undefined;
}

async function warmupRaw(fn: CbFn, maxRunTime: bigint): Promise<void> {
  const pending = warmupSync(fn, maxRunTime);
  if (pending === undefined) return;
  await pending.promise;
  let { i } = pending;
  const { deadline } = pending;
  while (getTime() < deadline) {
    const val = fn(i++);
    if (isPromise(val)) await val;
  }
}

function parsePositiveNumber(name: string, val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0)
    throw new Error(`bench ${name} must be a positive finite number`);
  return val;
}

function parseBenchRate(opts: BenchOpts): BenchRate | undefined {
  const legacy = opts as BenchOpts & { unit?: unknown; multiplier?: unknown };
  if (legacy.unit !== undefined || legacy.multiplier !== undefined)
    throw new Error('bench unit/multiplier options were removed; use bytes or throughput');
  const { throughput } = opts;
  const bytes = opts.bytes instanceof Uint8Array ? opts.bytes.byteLength : opts.bytes;
  if (bytes !== undefined) {
    if (throughput !== undefined) throw new Error('bench bytes cannot be used with throughput');
    if (!Number.isSafeInteger(bytes) || bytes <= 0)
      throw new Error('bench bytes must be a positive safe integer');
    return { type: 'bytes', bytes };
  }
  if (throughput !== undefined) {
    if (!throughput || typeof throughput !== 'object')
      throw new Error('bench throughput must be an object');
    const amount = parsePositiveNumber('throughput amount', throughput.amount);
    if (typeof throughput.unit !== 'string' || !throughput.unit)
      throw new Error('bench throughput unit must be a non-empty string');
    return { type: 'unit', amount, unit: throughput.unit };
  }
  return undefined;
}

/** Float units-per-second over the full run; shared with benchmark-compare. */
export function perSecondNumber(
  result: Pick<BenchStats, 'elapsed' | 'iterations'>,
  amount: number
): number {
  if (result.elapsed === 0n) return 0;
  return (Number(SECOND) * result.iterations * amount) / Number(result.elapsed);
}

function perSecond(
  result: Pick<BenchStats, 'elapsed' | 'iterations'>,
  amount: number
): bigint | number {
  if (!Number.isSafeInteger(amount)) return perSecondNumber(result, amount);
  if (result.elapsed === 0n) return 0n;
  const exact = (SECOND * BigInt(result.iterations) * BigInt(amount)) / result.elapsed;
  return exact < 100n ? perSecondNumber(result, amount) : exact;
}

export function roundRate(value: number): number {
  return value >= 100 ? Math.round(value) : value >= 10 ? +value.toFixed(1) : +value.toFixed(2);
}

function formatCsvNumber(value: bigint | number): string {
  return typeof value === 'bigint' ? value.toString() : String(roundRate(value));
}

function benchRateValue(
  result: BenchStats,
  rate: BenchRate
): { value: bigint | number; unit: string } {
  if (rate.type === 'unit') return { value: perSecond(result, rate.amount), unit: rate.unit };
  const bytesPerSec = perSecondNumber(result, rate.bytes);
  const { bytes, unit } =
    byteRateUnits.find((item) => bytesPerSec >= item.bytes) ?? byteRateUnits.at(-1)!;
  return { value: bytesPerSec / bytes, unit };
}

let lastCsvHeader = '';
let benchSection = '';
let benchSubsection = '';
let pendingSection = '';
let pendingSubsection = '';
let sectionOpts: BenchOpts = {};
let subsectionOpts: BenchOpts = {};

function sectionLabel(label: string): string {
  return [benchSection, benchSubsection, label].filter(Boolean).join('; ');
}

function flushHeadings(): void {
  if (csvOn) {
    pendingSection = '';
    pendingSubsection = '';
    return;
  }
  if (pendingSection) {
    if (printedOutput) printOutput('');
    printOutput(paint(`# ${pendingSection}`, cyan));
    pendingSection = '';
  }
  if (pendingSubsection) {
    printOutput(paint(`## ${pendingSubsection}`, cyan));
    pendingSubsection = '';
  }
}

// bytes and throughput are alternatives: an override choosing one replaces the
// other inherited from the base, instead of erroring on the combination.
function mergeOpts(base: BenchOpts, override: BenchOpts): BenchOpts {
  const merged: BenchOpts = { ...base, ...override };
  if (override.bytes !== undefined && override.throughput === undefined) delete merged.throughput;
  if (override.throughput !== undefined && override.bytes === undefined) delete merged.bytes;
  return merged;
}

function validateMode(mode: BenchMode | undefined): void {
  if (mode !== undefined && !BENCH_MODES.includes(mode))
    throw new Error(`benchmark mode must be one of: ${BENCH_MODES.join(', ')}`);
}

function parseSectionArgs(title: string, opts: BenchOpts): BenchOpts {
  if (typeof title !== 'string') throw new Error('section title must be a string');
  if (!opts || typeof opts !== 'object') throw new Error('section opts must be an object');
  const copy: BenchOpts = { ...opts };
  if (copy.throughput && typeof copy.throughput === 'object')
    copy.throughput = { ...copy.throughput };
  validateMode(copy.mode);
  parseMaxRunTime(copy.maxRunTimeSec);
  parseBenchRate(copy);
  return copy;
}

function printBenchCsv(label: string, result: BenchStats, rate?: BenchRate) {
  const { stats } = result;
  const metric = rate ? benchRateValue(result, rate) : undefined;
  const header = ['name', metric ? `${metric.unit}/sec` : 'nanoseconds', 'rme'];
  const headerKey = header.join('\0');
  if (headerKey !== lastCsvHeader) {
    printCsvRow(header);
    lastCsvHeader = headerKey;
  }
  printCsvRow([
    sectionLabel(label),
    metric ? formatCsvNumber(metric.value) : stats.mean.toString(),
    stats.rme.toFixed(2),
  ]);
}

/**
 * Groups subsequent bench() calls: prints `# title` (after a blank line, unless it
 * is the first output), prefixes CSV name cells, and applies opts as defaults for
 * every bench() until the next section. `section()` clears the group.
 */
export function section(title: string = '', opts: BenchOpts = {}): void {
  sectionOpts = parseSectionArgs(title, opts);
  subsectionOpts = {};
  benchSection = title;
  benchSubsection = '';
  pendingSection = title;
  pendingSubsection = '';
  if (!benchFilter) flushHeadings();
}

/** Nested group inside the current section: prints `## title`, stacks CSV prefixes and opts. */
export function subsection(title: string = '', opts: BenchOpts = {}): void {
  subsectionOpts = parseSectionArgs(title, opts);
  benchSubsection = title;
  pendingSubsection = title;
  if (!benchFilter) flushHeadings();
}

export function setMaxRunTime(val: number): void {
  defaultMaxRunTime = parseMaxRunTime(val) ?? DEFAULT_MAX_RUN_TIME;
}

export async function bench(
  label: string,
  fn: CbFn,
  opts?: BenchOpts
): Promise<BenchStats | undefined>;
export async function bench(
  label: string,
  mode: BenchMode,
  fn: CbFn,
  opts?: BenchOpts
): Promise<BenchStats | undefined>;
export async function bench(
  label: string,
  fnOrMode: CbFn | BenchMode,
  fnOrOpts?: CbFn | BenchOpts,
  modeOpts?: BenchOpts
): Promise<BenchStats | undefined> {
  let fn: CbFn;
  let opts: BenchOpts;
  if (typeof fnOrMode === 'string') {
    fn = fnOrOpts as CbFn;
    opts = { ...modeOpts, mode: fnOrMode };
  } else {
    fn = fnOrMode;
    opts = (fnOrOpts as BenchOpts) ?? {};
  }
  if (typeof label !== 'string') throw new Error('benchmark label must be a string');
  if (benchFilter && !sectionLabel(label).includes(benchFilter)) return;
  if (!opts || typeof opts !== 'object')
    throw new Error('benchmark opts must be an object, got: ' + typeof opts);
  const merged = mergeOpts(mergeOpts(sectionOpts, subsectionOpts), opts);
  const { maxRunTimeSec } = merged;
  validateMode(merged.mode);
  const mode = merged.mode === 'runOnce' ? 'once' : merged.mode;
  const rate = parseBenchRate(merged);
  flushHeadings();
  const result = await benchmarkRun(fn, mode === 'once' ? 0n : parseMaxRunTime(maxRunTimeSec), {
    batch: mode !== 'latency' && mode !== 'once',
  });
  const { stats, perSecStr, perItemStr } = result;
  if (csvOn) {
    printBenchCsv(label, result, mode === 'once' || mode === 'time' ? undefined : rate);
    return result;
  }
  let OUTPUT = `${label} `;
  if (mode === 'once') {
    OUTPUT += paintFormattedDuration(perItemStr, blue);
  } else if (mode === 'time') {
    OUTPUT += paintDuration(stats.mean, green);
    if (stats.rme >= displayRmeThreshold) OUTPUT += ` ${stats.formatted}`;
  } else if (mode === 'latency') {
    OUTPUT += [
      `p50 ${paintDuration(stats.p50, blue)}`,
      `p95 ${paintDuration(stats.p95, blue)}`,
      `p100 ${paintDuration(stats.max, blue)}`,
    ].join(' · ');
  } else if (rate) {
    const { value, unit } = benchRateValue(result, rate);
    OUTPUT += `x ${paint(formatOps(value), green)} ${unit}/sec`;
  } else {
    OUTPUT += `x ${paint(perSecStr, green)} ops/sec`;
    OUTPUT += ` @ ${paintFormattedDuration(perItemStr, blue)}/op`;
    if (stats.rme >= displayRmeThreshold) OUTPUT += ` ${stats.formatted}`;
  }
  printOutput(OUTPUT);
  return result;
}

export default bench;
