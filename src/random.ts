/*! jsbt - MIT License (c) 2019 Paul Miller (paulmillr.com) */
/**
 * Micro property-based testing: seeded generators with edge-case bias,
 * counterexample shrinking and replayable failures.
 *
 * ```js
 * import * as random from '@paulmillr/jsbt/random.js';
 * random.assert(random.property(random.bigint(1n, 65537n), (a) => mod(a * inv(a)) === 1n));
 * ```
 *
 * On failure, throws with a minimal counterexample and `{ seed, path }`;
 * replay with `random.assert(prop, { seed, path })`.
 * @module
 */

// ---------------------------------------------------------------- PRNG

/** Deterministic PRNG (sfc32, 128-bit state, 64-bit seed) plus range helpers. */
export interface Rng {
  /** Uniform 32-bit unsigned integer. */
  u32(): number;
  /** Uniform integer in [min, max], inclusive. Bounds must be safe integers. */
  int(min: number, max: number): number;
  /** Uniform bigint in [0, span). */
  big(span: bigint): bigint;
  /** True with probability p. */
  chance(p: number): boolean;
  /** Uniform element of a non-empty array. */
  pick<T>(items: T[]): T;
}

function assertInt(n: number, min: number, msg: string): void {
  if (!Number.isSafeInteger(n) || n < min) throw new Error(msg);
}

function assertIntRange(min: number, max: number, msg: string): void {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) throw new Error(msg);
}

const INT_RANGE_ERR = 'random.int: expected safe integers with min <= max';
const ARRAY_RANGE_ERR = 'random.array: expected safe integers with 0 <= minLength <= maxLength';
const DEFAULT_BIGINT = 1n << 256n;

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (
    v !== null &&
    (typeof v === 'object' || typeof v === 'function') &&
    typeof (v as { then?: unknown }).then === 'function'
  );
}

const MASK64 = (1n << 64n) - 1n;

// splitmix64: hashes a 64-bit counter into decorrelated 64-bit words.
function splitmix64(state: bigint): () => bigint {
  let s = state & MASK64;
  return () => {
    s = (s + 0x9e3779b97f4a7c15n) & MASK64;
    let z = s;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return z ^ (z >> 31n);
  };
}

function createRng(seed: bigint): Rng {
  const mix = splitmix64(seed);
  const w0 = mix();
  const w1 = mix();
  let a = Number(w0 >> 32n) >>> 0;
  let b = Number(w0 & 0xffffffffn) >>> 0;
  let c = Number(w1 >> 32n) >>> 0;
  let d = Number(w1 & 0xffffffffn) >>> 0;
  const u32 = (): number => {
    const t = (a + b + d) >>> 0;
    d = (d + 1) >>> 0;
    a = (b ^ (b >>> 9)) >>> 0;
    b = (c + (c << 3)) >>> 0;
    c = (((c << 21) | (c >>> 11)) + t) >>> 0;
    return t;
  };
  for (let i = 0; i < 12; i++) u32(); // sfc32 warm-up: escape low-entropy states
  const big = (span: bigint): bigint => {
    if (span <= 0n) throw new Error('random.big: expected positive span');
    const bits = span > 1n ? (span - 1n).toString(2).length : 0;
    const mask = (1n << BigInt(bits)) - 1n;
    for (;;) {
      let v = 0n;
      for (let got = 0; got < bits; got += 32) v = (v << 32n) | BigInt(u32());
      v &= mask;
      if (v < span) return v;
    }
  };
  const int = (min: number, max: number): number => {
    assertIntRange(min, max, INT_RANGE_ERR);
    const span = max - min + 1;
    if (span <= 0x100000000) {
      if (span === 1) return min;
      const limit = 0x100000000 - (0x100000000 % span);
      for (;;) {
        const r = u32();
        if (r < limit) return min + (r % span);
      }
    }
    return Number(BigInt(min) + big(BigInt(max) - BigInt(min) + 1n));
  };
  return {
    u32,
    int,
    big,
    chance: (p) => u32() / 0x100000000 < p,
    pick: (items) => items[int(0, items.length - 1)],
  };
}

// ---------------------------------------------------------- shrink trees

/** A generated value with its lazy tree of simpler candidates, simplest-first. */
export interface Shrinkable<T> {
  value: T;
  shrink(): Shrinkable<T>[];
}

// Halving steps from value toward target, simplest candidates first.
function toward<T extends number | bigint>(value: T, target: T, half: (d: T) => T): Shrinkable<T>[];
function toward(value: any, target: any, half: (d: any) => any): Shrinkable<any>[] {
  const out: Shrinkable<any>[] = [];
  for (let d = value - target; d; d = half(d)) {
    const c = value - d;
    out.push({ value: c, shrink: () => toward(c, target, half) });
  }
  return out;
}
const halfNum = (d: number): number => Math.trunc(d / 2);
const halfBig = (d: bigint): bigint => d / 2n;

function arrayNode<T>(items: Shrinkable<T>[], minLength: number): Shrinkable<T[]> {
  return {
    get value() {
      return items.map((i) => i.value);
    },
    shrink: () => {
      const out: Shrinkable<T[]>[] = [];
      const n = items.length;
      if (n > minLength) {
        out.push(arrayNode(items.slice(0, minLength), minLength)); // minimal prefix
        const half = Math.max(minLength, Math.floor(n / 2));
        if (half < n - 1 && half > minLength) {
          out.push(arrayNode(items.slice(0, half), minLength));
          out.push(arrayNode(items.slice(n - half), minLength));
        }
        const dropLimit = n === minLength + 1 ? n - 1 : n;
        for (let i = 0; i < dropLimit; i++)
          out.push(
            arrayNode(
              items.filter((_, j) => j !== i),
              minLength
            )
          );
      }
      for (let i = 0; i < n; i++) {
        for (const s of items[i].shrink()) {
          const copy = items.slice();
          copy[i] = s;
          out.push(arrayNode(copy, minLength));
        }
      }
      return out;
    },
  };
}

function mapNode<T, U>(node: Shrinkable<T>, fn: (value: T) => U): Shrinkable<U> {
  return {
    get value() {
      return fn(node.value);
    },
    shrink: () => node.shrink().map((c) => mapNode(c, fn)),
  };
}

// ------------------------------------------------------------ arbitraries

/** Composable generator of random values with shrinking support. */
export class Arbitrary<T> {
  /** Generate one value; when biased, edge cases (bounds, zero, …) are favored. */
  sample: (rng: Rng, biased: boolean) => Shrinkable<T>;
  constructor(sample: (rng: Rng, biased: boolean) => Shrinkable<T>) {
    this.sample = sample;
  }
  /** Transform generated values; shrinking happens in the source domain. */
  map<U>(fn: (value: T) => U): Arbitrary<U> {
    return new Arbitrary((rng, biased) => mapNode(this.sample(rng, biased), fn));
  }
  /** Keep only values matching the predicate. Throws if <1% of values match. */
  filter(predicate: (value: T) => boolean): Arbitrary<T> {
    return new Arbitrary((rng, biased) => {
      for (let i = 0; i < 100; i++) {
        const node = this.sample(rng, biased);
        if (predicate(node.value)) return filterNode(node, predicate);
      }
      throw new Error('random: filter predicate rejected 100 samples in a row');
    });
  }
}

function filterNode<T>(node: Shrinkable<T>, predicate: (value: T) => boolean): Shrinkable<T> {
  return {
    get value() {
      return node.value;
    },
    shrink: () =>
      node
        .shrink()
        .filter((c) => predicate(c.value))
        .map((c) => filterNode(c, predicate)),
  };
}

/** Constraints for {@link int}. */
export interface IntOptions {
  min?: number;
  max?: number;
}

// Shared int/bigint shape: 25% edge-case picks when biased, halving shrinks toward target.
function ranged<T extends number | bigint>(
  lo: T,
  hi: T,
  zero: T,
  one: T,
  uniform: (rng: Rng) => T,
  half: (d: T) => T
): Arbitrary<T>;
function ranged(
  lo: any,
  hi: any,
  zero: any,
  one: any,
  uniform: (rng: Rng) => any,
  half: (d: any) => any
): Arbitrary<any> {
  const target = lo > zero ? lo : hi < zero ? hi : zero;
  const edges = [...new Set([target, lo, hi, lo + one, hi - one])].filter(
    (v) => v >= lo && v <= hi
  );
  return new Arbitrary((rng, biased) => {
    const v = biased && rng.chance(0.25) ? rng.pick(edges) : uniform(rng);
    return { value: v, shrink: () => toward(v, target, half) };
  });
}

/** Integer in [min, max]; defaults to signed 32-bit range. Shrinks toward 0. */
export function int(options: IntOptions = {}): Arbitrary<number> {
  const { min = -0x80000000, max = 0x7fffffff } = options;
  assertIntRange(min, max, INT_RANGE_ERR);
  return ranged(min, max, 0, 1, (rng) => rng.int(min, max), halfNum);
}

/** Constraints for {@link bigint}. */
export interface BigintOptions {
  min?: bigint;
  max?: bigint;
}

/**
 * Bigint in [min, max]; accepts `bigint(min, max)` or `bigint({ min, max })`.
 * Defaults to ±2^256. Shrinks toward 0.
 */
export function bigint(min?: bigint | BigintOptions, max?: bigint): Arbitrary<bigint> {
  const opts = typeof min === 'object' && min !== null ? min : { min, max };
  const lo = opts.min ?? -DEFAULT_BIGINT;
  const hi = opts.max ?? DEFAULT_BIGINT;
  if (lo > hi) throw new Error('random.bigint: expected min <= max');
  return ranged(lo, hi, 0n, 1n, (rng) => lo + rng.big(hi - lo + 1n), halfBig);
}

/** Constraints for length-bounded arbitraries. */
export interface LengthOptions {
  minLength?: number;
  maxLength?: number;
}

/** Array of values from `item`; length in [minLength, maxLength], default [0, 10]. */
export function array<T>(item: Arbitrary<T>, options: LengthOptions = {}): Arbitrary<T[]> {
  const { minLength = 0, maxLength = 10 } = options;
  assertInt(minLength, 0, ARRAY_RANGE_ERR);
  assertIntRange(minLength, maxLength, ARRAY_RANGE_ERR);
  return new Arbitrary((rng, biased) => {
    const n =
      biased && rng.chance(0.25) ? rng.pick([minLength, maxLength]) : rng.int(minLength, maxLength);
    // constant fill: surfaces all-zero / all-max inputs that uniform sampling never hits
    const one = biased && rng.chance(0.2) ? item.sample(rng, true) : undefined;
    const items = Array.from({ length: n }, () => one ?? item.sample(rng, biased));
    return arrayNode(items, minLength);
  });
}

/** Uint8Array with length in [minLength, maxLength], default [0, 64]. */
export function bytes(options: LengthOptions = {}): Arbitrary<Uint8Array> {
  const { minLength, maxLength = 64 } = options;
  return array(int({ min: 0, max: 0xff }), { minLength, maxLength }).map((a) => Uint8Array.from(a));
}

/** Constraints for {@link string}. */
export interface StringOptions extends LengthOptions {
  /** Arbitrary producing one unit (character / substring); default printable ASCII char. */
  unit?: Arbitrary<string>;
}

const asciiChar: Arbitrary<string> = int({ min: 0x20, max: 0x7e }).map((c) =>
  String.fromCharCode(c)
);

/** String of `unit`s; length in [minLength, maxLength] units, default [0, 10]. */
export function string(options: StringOptions = {}): Arbitrary<string> {
  const { unit = asciiChar, minLength, maxLength } = options;
  return array(unit, { minLength, maxLength }).map((units) => units.join(''));
}

/** One of the given constant values, uniformly; shrinks toward earlier values. */
export function constantFrom<T>(...values: T[]): Arbitrary<T> {
  if (values.length === 0) throw new Error('random.constantFrom: expected at least one value');
  return int({ min: 0, max: values.length - 1 }).map((i) => values[i]);
}

/** Draws from one of the given arbitraries, chosen uniformly per sample. */
export function oneof<T>(...arbitraries: Arbitrary<T>[]): Arbitrary<T> {
  if (arbitraries.length === 0) throw new Error('random.oneof: expected at least one arbitrary');
  return new Arbitrary((rng, biased) => rng.pick(arbitraries).sample(rng, biased));
}

/** Maps a value tuple to the matching tuple of arbitraries. */
export type ArbitraryTuple<T extends unknown[]> = { [K in keyof T]: Arbitrary<T[K]> };

/** Fixed-length tuple drawing each position from its own arbitrary. */
export function tuple<T extends unknown[]>(...items: ArbitraryTuple<T>): Arbitrary<T> {
  return new Arbitrary((rng, biased) => sampleRun(items, rng, biased) as Shrinkable<T>);
}

// ---------------------------------------------------------------- runner

/** Synchronous property: arbitraries plus a predicate over their values. */
export interface Property<T extends unknown[]> {
  arbitraries: Arbitrary<unknown>[];
  predicate: (...values: T) => boolean | void;
  isAsync: false;
}

/** Asynchronous property; run with `await assert(...)`. */
export interface AsyncProperty<T extends unknown[]> {
  arbitraries: Arbitrary<unknown>[];
  predicate: (...values: T) => Promise<boolean | void>;
  isAsync: true;
}

/**
 * Declare "for all values from these arbitraries, the predicate holds".
 * Predicate fails by returning `false` or throwing.
 */
export function property<T extends unknown[]>(
  ...args: [...arbitraries: ArbitraryTuple<T>, predicate: (...values: T) => boolean | void]
): Property<T> {
  return makeProperty(args, false);
}

/** Like {@link property}, for async predicates. */
export function asyncProperty<T extends unknown[]>(
  ...args: [...arbitraries: ArbitraryTuple<T>, predicate: (...values: T) => Promise<boolean | void>]
): AsyncProperty<T> {
  return makeProperty(args, true);
}

function makeProperty(args: unknown[], isAsync: boolean): any {
  return { arbitraries: args.slice(0, -1), predicate: args[args.length - 1], isAsync };
}

/** Global and per-assert run configuration. */
export interface Config {
  /** Runs per assert; default 100. */
  numRuns: number;
  /**
   * Fixed 64-bit seed (number, or hex/decimal string) for deterministic runs;
   * default: fresh CSPRNG seed per assert.
   */
  seed?: number | string;
}

const GLOBAL: Config = { numRuns: 100 };

/** Merge options into the global config; returns a snapshot of the result. */
export function config(options: Partial<Config> = {}): Config {
  if (options.numRuns !== undefined) {
    assertInt(options.numRuns, 1, 'random.config: numRuns must be a positive safe integer');
    GLOBAL.numRuns = options.numRuns;
  }
  if ('seed' in options) {
    if (options.seed !== undefined) normalizeSeed(options.seed);
    GLOBAL.seed = options.seed;
  }
  return { ...GLOBAL };
}

/** Options for a single {@link assert} call. */
export interface AssertOptions extends Partial<Config> {
  /** Run index from a failure report; replays only that run. */
  path?: number;
}

// ------------------------------------------------- deterministic helpers

/**
 * Deterministic PRNG: returns floats in [0, 1).
 * Seed with a number or a string (labels are hashed internally): `makeRng('glare')`.
 * Use separate rngs with separate seeds for independent purposes.
 */
export function makeRng(seed: number | string = 0): () => number {
  const rng = createRng(normalizeSeed(seed));
  return () => rng.u32() / 0x100000000;
}

/** Deterministic Fisher–Yates shuffle; returns a new array. */
export function shuffled<T>(items: readonly T[], seed: number | string): T[] {
  const rng = createRng(normalizeSeed(seed));
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Deterministic pseudo-random bytes over the same PRNG as makeRng.
 * Constant or sequential data can bias benchmarks: AES table & cache access patterns,
 * branch prediction, memcmp fast paths. Same seed always produces the same bytes,
 * keeping runs comparable across libraries and versions.
 */
export function pseudoRandomBytes(length: number, seed: number | string = 0x9e3779b9): Uint8Array {
  assertInt(length, 0, 'pseudoRandomBytes length must be a non-negative safe integer');
  const rng = createRng(normalizeSeed(seed));
  const out = new Uint8Array(length);
  let x = 0;
  for (let i = 0; i < length; i++) {
    if ((i & 3) === 0) x = rng.u32();
    out[i] = x & 0xff;
    x >>>= 8;
  }
  return out;
}

const SHRINK_EVALS_MAX = 1000;

interface Outcome {
  ok: boolean;
  error?: unknown;
}

function show(value: unknown): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (value instanceof Uint8Array)
    return `bytes(${value.length}) 0x${Array.from(value, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  if (Array.isArray(value)) return `[${value.map(show).join(', ')}]`;
  if (typeof value === 'string') return JSON.stringify(value);
  return String(value);
}

function failure(
  values: unknown[],
  seed: bigint,
  path: number,
  runs: number,
  shrinks: number,
  error: unknown
): Error {
  const cause = error instanceof Error ? error.message : String(error);
  const err = new Error(
    `Property failed after ${runs} runs and ${shrinks} shrinks ` +
      `{ seed: "0x${seed.toString(16)}", path: ${path} }\n` +
      `Counterexample: [${values.map(show).join(', ')}]\n` +
      (error === undefined ? 'Predicate returned false' : cause)
  );
  if (error !== undefined) err.cause = error;
  return err;
}

// FNV-1a, for deriving numeric seeds from label strings.
function hashString(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// Numbers must be safe integers; strings parse as hex/decimal ("0x1f", "123"),
// anything else is treated as a label and hashed.
function normalizeSeed(seed: number | string): bigint {
  if (typeof seed === 'number') {
    if (!Number.isSafeInteger(seed)) throw new Error('seed must be a safe integer or string');
    return BigInt.asUintN(64, BigInt(seed));
  }
  if (typeof seed !== 'string') throw new Error('seed must be a safe integer or string');
  if (seed !== '' && seed.trim() === seed) {
    try {
      return BigInt.asUintN(64, BigInt(seed));
    } catch {}
  }
  return BigInt(hashString(seed));
}

function randomSeed(): bigint {
  const c = (globalThis as { crypto?: { getRandomValues(a: Uint32Array): Uint32Array } }).crypto;
  if (c !== undefined) {
    const w = c.getRandomValues(new Uint32Array(2));
    return (BigInt(w[0]) << 32n) | BigInt(w[1]);
  }
  return normalizeSeed(Date.now() ^ ((Math.random() * 0x100000000) | 0));
}

function runSeed(seed: bigint, runIndex: number): Rng {
  return createRng(seed ^ ((BigInt(runIndex + 1) * 0xd1342543de82ef95n) & MASK64));
}

// A tuple is a fixed-length array whose positions shrink independently.
function sampleRun(arbitraries: Arbitrary<unknown>[], rng: Rng, biased: boolean) {
  return arrayNode(
    arbitraries.map((a) => a.sample(rng, biased)),
    arbitraries.length
  );
}

// Sample/shrink engine shared by the sync and async assert paths: yields value
// tuples to evaluate and receives each Outcome back through next().
function* runner(
  prop: Property<unknown[]> | AsyncProperty<unknown[]>,
  seed: bigint,
  first: number,
  last: number
): Generator<unknown[], void, Outcome> {
  for (let run = first; run <= last; run++) {
    const node = sampleRun(prop.arbitraries, runSeed(seed, run), run % 4 === 0);
    const out = yield node.value;
    if (out.ok) continue;
    let cur = node;
    let lastError = out.error;
    let shrinks = 0;
    let evals = 0;
    shrinking: while (evals < SHRINK_EVALS_MAX) {
      for (const cand of cur.shrink()) {
        if (++evals > SHRINK_EVALS_MAX) break shrinking;
        const res = yield cand.value;
        if (!res.ok) {
          cur = cand;
          lastError = res.error;
          shrinks++;
          continue shrinking;
        }
      }
      break;
    }
    throw failure(cur.value, seed, run, run - first + 1, shrinks, lastError);
  }
}

/**
 * Run a property `numRuns` times with fresh random inputs; on failure, shrink
 * to a minimal counterexample and throw with a replayable `{ seed, path }`.
 * Returns a promise for async properties.
 */
export function assert<T extends unknown[]>(
  prop: AsyncProperty<T>,
  options?: AssertOptions
): Promise<void>;
export function assert<T extends unknown[]>(prop: Property<T>, options?: AssertOptions): void;
export function assert(
  prop: Property<unknown[]> | AsyncProperty<unknown[]>,
  options: AssertOptions = {}
): void | Promise<void> {
  const numRuns = options.numRuns ?? GLOBAL.numRuns;
  assertInt(numRuns, 1, 'random.assert: numRuns must be a positive safe integer');
  if (options.path !== undefined)
    assertInt(options.path, 0, 'random.assert: path must be a non-negative safe integer');
  const seedInput = options.seed ?? GLOBAL.seed;
  const seed = seedInput === undefined ? randomSeed() : normalizeSeed(seedInput);
  const first = options.path ?? 0;
  const last = options.path ?? numRuns - 1;
  const gen = runner(prop, seed, first, last);

  if (prop.isAsync) {
    const check = async (values: unknown[]): Promise<Outcome> => {
      try {
        return { ok: (await prop.predicate(...values)) !== false };
      } catch (error) {
        return { ok: false, error };
      }
    };
    return (async () => {
      let step = gen.next();
      while (!step.done) step = gen.next(await check(step.value));
    })();
  }

  const check = (values: unknown[]): Outcome => {
    let res: unknown;
    try {
      res = prop.predicate(...values);
    } catch (error) {
      return { ok: false, error };
    }
    if (isThenable(res)) {
      res.then(undefined, () => {});
      throw new Error('random.assert: predicate returned a promise; use asyncProperty');
    }
    return { ok: res !== false };
  };
  let step = gen.next();
  while (!step.done) step = gen.next(check(step.value));
}

// ----------------------------------------------------- fast-check compat
// Aliases easing migration of `import * as fc` call sites; safe to drop once
// no consumer spells the fast-check names.

/** Alias of {@link int} (fast-check name). */
export const integer: typeof int = int;
/** Alias of {@link bigint} (fast-check name). */
export const bigInt: typeof bigint = bigint;
/** Alias of {@link bytes} (fast-check name). */
export const uint8Array: typeof bytes = bytes;
/** Alias of {@link config} (fast-check name). */
export const configureGlobal: typeof config = config;
