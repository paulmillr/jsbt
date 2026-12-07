import { deepStrictEqual, ok, throws } from 'node:assert';
import * as random from '../src/random.ts';
import { describe, it, should } from '../src/test.ts';

const SEED = 12345;

describe('random', () => {
  describe('generators', () => {
    it('int stays in bounds and is deterministic per seed', () => {
      const values: number[] = [];
      random.assert(
        random.property(random.int({ min: -5, max: 17 }), (n) => {
          values.push(n);
          return Number.isSafeInteger(n) && n >= -5 && n <= 17;
        }),
        { seed: SEED }
      );
      const replay: number[] = [];
      random.assert(
        random.property(random.int({ min: -5, max: 17 }), (n) => {
          replay.push(n);
          return true;
        }),
        { seed: SEED }
      );
      deepStrictEqual(values, replay);
    });

    it('int hits range boundaries via edge bias', () => {
      const seen = new Set<number>();
      random.assert(
        random.property(random.int({ min: 0, max: 1_000_000 }), (n) => {
          seen.add(n);
          return true;
        }),
        { seed: SEED, numRuns: 200 }
      );
      ok(seen.has(0), 'min boundary generated');
      ok(seen.has(1_000_000), 'max boundary generated');
    });

    it('bigint supports positional and options signatures', () => {
      for (const arb of [random.bigint(1n, 1n << 64n), random.bigint({ min: 1n, max: 1n << 64n })]) {
        random.assert(
          random.property(arb, (n) => typeof n === 'bigint' && n >= 1n && n <= 1n << 64n),
          { seed: SEED }
        );
      }
    });

    it('bigint hits boundaries via edge bias', () => {
      const seen = new Set<bigint>();
      random.assert(
        random.property(random.bigint(1n, 1n << 128n), (n) => {
          seen.add(n);
          return true;
        }),
        { seed: SEED, numRuns: 200 }
      );
      ok(seen.has(1n), 'min boundary generated');
      ok(seen.has(1n << 128n), 'max boundary generated');
    });

    it('bytes produces Uint8Array within length bounds', () => {
      random.assert(
        random.property(random.bytes({ minLength: 3, maxLength: 32 }), (b) => {
          return b instanceof Uint8Array && b.length >= 3 && b.length <= 32;
        }),
        { seed: SEED }
      );
    });

    it('string respects length and custom unit', () => {
      const hexa = random.int({ min: 0, max: 15 }).map((n) => '0123456789abcdef'[n]);
      random.assert(
        random.property(random.string({ unit: hexa, minLength: 1, maxLength: 8 }), (s) => {
          return /^[0-9a-f]{1,8}$/.test(s);
        }),
        { seed: SEED }
      );
    });

    it('array and tuple compose', () => {
      random.assert(
        random.property(
          random.array(random.tuple(random.int({ min: 0, max: 9 }), random.bigint(0n, 9n)), {
            minLength: 2,
            maxLength: 2,
          }),
          (pairs) => {
            return (
              pairs.length === 2 &&
              pairs.every(([a, b]) => typeof a === 'number' && typeof b === 'bigint')
            );
          }
        ),
        { seed: SEED }
      );
    });

    it('exposes fast-check-compatible aliases', () => {
      deepStrictEqual(random.integer, random.int);
      deepStrictEqual(random.bigInt, random.bigint);
      deepStrictEqual(random.uint8Array, random.bytes);
      deepStrictEqual(random.configureGlobal, random.config);
      random.assert(
        random.property(
          random.uint8Array(),
          random.bigInt(1n, 100n),
          random.integer({ min: 0, max: 9 }),
          (b, n, i) => b instanceof Uint8Array && typeof n === 'bigint' && typeof i === 'number'
        ),
        { seed: SEED }
      );
    });

    it('map and filter transform generated values', () => {
      const evens = random.int({ min: 0, max: 1000 }).filter((n) => n % 2 === 0);
      const doubled = random.int({ min: 0, max: 1000 }).map((n) => n * 2);
      random.assert(random.property(evens, (n) => n % 2 === 0), { seed: SEED });
      random.assert(random.property(doubled, (n) => n % 2 === 0 && n <= 2000), { seed: SEED });
    });
  });

  describe('runner', () => {
    it('shrinks a failing int to the minimal counterexample', () => {
      let message = '';
      try {
        random.assert(
          random.property(random.int({ min: 0, max: 100000 }), (n) => n < 42),
          { seed: SEED }
        );
      } catch (e) {
        message = (e as Error).message;
      }
      ok(message.includes('Counterexample: [42]'), `shrunk to 42: ${message}`);
      ok(message.includes('seed: "0x3039"'), `reports seed as hex: ${message}`);
    });

    it('shrinks arrays toward minimal length', () => {
      let message = '';
      try {
        random.assert(
          random.property(random.array(random.int({ min: 0, max: 9 })), (a) => a.length < 3),
          { seed: SEED }
        );
      } catch (e) {
        message = (e as Error).message;
      }
      ok(message.includes('Counterexample: [[0, 0, 0]]'), `minimal 3-element array: ${message}`);
    });

    it('replays a failure from seed and path', () => {
      let seed = '';
      let path = 0;
      try {
        random.assert(random.property(random.bigint(0n, 1n << 64n), (n) => n < 1000n), {
          seed: SEED,
        });
        throw new Error('unreachable');
      } catch (e) {
        const m = (e as Error).message.match(/seed: "(0x[0-9a-f]+)", path: (\d+)/)!;
        seed = m[1];
        path = Number(m[2]);
      }
      throws(
        () =>
          random.assert(random.property(random.bigint(0n, 1n << 64n), (n) => n < 1000n), {
            seed,
            path,
          }),
        /Property failed after 1 runs/
      );
    });

    it('reports thrown errors as the failure cause', () => {
      throws(
        () =>
          random.assert(
            random.property(random.int(), () => {
              throw new Error('boom-inside');
            }),
            { seed: SEED }
          ),
        /boom-inside/
      );
    });

    it('rejects promise-returning predicates in sync properties', () => {
      throws(
        () =>
          random.assert(
            random.property(random.int(), (async () => true) as unknown as () => boolean),
            { seed: SEED }
          ),
        /use asyncProperty/
      );
    });

    it('supports asyncProperty', async () => {
      let runs = 0;
      await random.assert(
        random.asyncProperty(random.bytes({ maxLength: 8 }), async (b) => {
          runs++;
          return b.length <= 8;
        }),
        { seed: SEED, numRuns: 25 }
      );
      deepStrictEqual(runs, 25);
    });

    it('async failures shrink and report like sync ones', async () => {
      let message = '';
      try {
        await random.assert(
          random.asyncProperty(random.int({ min: 0, max: 100000 }), async (n) => n < 42),
          { seed: SEED }
        );
      } catch (e) {
        message = (e as Error).message;
      }
      ok(message.includes('Counterexample: [42]'), `shrunk to 42: ${message}`);
    });

    it('config sets global numRuns', () => {
      const prev = random.config();
      let runs = 0;
      random.config({ numRuns: 7 });
      try {
        random.assert(
          random.property(random.int(), () => {
            runs++;
            return true;
          }),
          { seed: SEED }
        );
      } finally {
        random.config({ numRuns: prev.numRuns, seed: prev.seed });
      }
      deepStrictEqual(runs, 7);
    });

    it('filter throws when predicate is too strict', () => {
      throws(
        () =>
          random.assert(random.property(random.int().filter(() => false), () => true), {
            seed: SEED,
          }),
        /filter predicate rejected/
      );
    });

    it('wide safe integer int() samples both negative and positive values uniformly', () => {
      let pos = 0;
      let neg = 0;
      random.assert(
        random.property(
          random.int({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }),
          (n) => {
            if (!Number.isSafeInteger(n)) return false;
            if (n > 1000) pos++;
            if (n < -1000) neg++;
            return true;
          }
        ),
        { seed: SEED, numRuns: 200 }
      );
      ok(pos > 50, `expected positive samples across full safe range, got ${pos}`);
      ok(neg > 50, `expected negative samples across full safe range, got ${neg}`);
    });

    it('shrinks array and bytes elements past 3 halving steps', () => {
      let bytesMsg = '';
      try {
        random.assert(
          random.property(random.bytes({ minLength: 1, maxLength: 4 }), (b) => b[0] < 200),
          { seed: SEED }
        );
      } catch (e) {
        bytesMsg = (e as Error).message;
      }
      ok(bytesMsg.includes('Counterexample: [bytes(1) 0xc8]'), `shrunk byte to 0xc8: ${bytesMsg}`);

      let arrMsg = '';
      try {
        random.assert(
          random.property(
            random.array(random.int({ min: 0, max: 1000 }), { minLength: 1, maxLength: 5 }),
            (a) => a[0] < 800
          ),
          { seed: SEED }
        );
      } catch (e) {
        arrMsg = (e as Error).message;
      }
      ok(arrMsg.includes('Counterexample: [[800]]'), `shrunk array item to 800: ${arrMsg}`);
    });

    it('shrinks trailing array elements beyond index 15 and constant-fill elements', () => {
      let prefix: number[] | undefined;
      let longMsg = '';
      try {
        random.assert(
          random.property(
            random.array(random.int({ min: 0, max: 9 }), { minLength: 0, maxLength: 20 }),
            (a) => {
              if (!prefix && a.length >= 18 && a[14] !== a[15]) prefix = a.slice(0, 15);
              if (!prefix) return true;
              return !(a.length >= 15 && prefix.every((v, i) => a[i] === v));
            }
          ),
          { seed: SEED, numRuns: 200 }
        );
      } catch (e) {
        longMsg = (e as Error).message;
      }
      ok(prefix !== undefined, 'found long sample with distinct boundary elements');
      ok(
        longMsg.includes(`Counterexample: [[${prefix!.join(', ')}]]`),
        `shrunk trailing elements past index 14: ${longMsg}`
      );

      // Force a failing constant-fill case: every run has high values unless elements shrink.
      for (let seed = 1; seed <= 20; seed++) {
        let msg = '';
        try {
          random.assert(
            random.property(
              random.array(random.int({ min: 0, max: 255 }), { minLength: 2, maxLength: 4 }),
              (a) => a.every((x) => x < 10)
            ),
            { seed, path: 0 }
          );
        } catch (e) {
          msg = (e as Error).message;
        }
        if (msg) {
          ok(
            msg.includes('Counterexample: [[10, 0]]') || msg.includes('Counterexample: [[0, 10]]'),
            `shrunk biased/constant-fill array to minimal: ${msg}`
          );
        }
      }
    });

    it('in-place predicate mutation does not corrupt reported counterexample', () => {
      let msg = '';
      try {
        random.assert(
          random.property(random.bytes({ minLength: 1, maxLength: 4 }), (b) => {
            const fail = b[0] >= 200;
            b.fill(0);
            return !fail;
          }),
          { seed: SEED }
        );
      } catch (e) {
        msg = (e as Error).message;
      }
      ok(msg.includes('Counterexample: [bytes(1) 0xc8]'), `unmutated counterexample: ${msg}`);
    });

    it('validates array lengths, config/assert options, and distinct empty string seeds', () => {
      throws(() => random.array(random.int(), { minLength: Number.NaN }), /safe integers/);
      throws(() => random.array(random.int(), { maxLength: Infinity }), /safe integers/);
      throws(() => random.array(random.int(), { minLength: 1.5, maxLength: 3 }), /safe integers/);

      const prev = random.config();
      try {
        random.config({ numRuns: undefined });
        deepStrictEqual(random.config().numRuns, prev.numRuns);
        throws(() => random.config({ numRuns: 0 }), /positive safe integer/);
        throws(() => random.config({ numRuns: -1 }), /positive safe integer/);
        throws(() => random.config({ numRuns: Number.NaN }), /positive safe integer/);
      } finally {
        random.config({ numRuns: prev.numRuns, seed: prev.seed });
      }

      const okProp = random.property(random.int(), () => true);
      throws(() => random.assert(okProp, { numRuns: 0 }), /positive safe integer/);
      throws(() => random.assert(okProp, { numRuns: Number.NaN }), /positive safe integer/);
      throws(() => random.assert(okProp, { path: -1 }), /non-negative safe integer/);
      throws(() => random.assert(okProp, { path: 1.5 }), /non-negative safe integer/);
      throws(() => random.assert(okProp, { path: Number.NaN }), /non-negative safe integer/);

      // Empty and whitespace strings hash as labels instead of collapsing to numeric 0.
      const zeroSeq = Array.from({ length: 4 }, random.makeRng(0));
      const emptySeq = Array.from({ length: 4 }, random.makeRng(''));
      const spaceSeq = Array.from({ length: 4 }, random.makeRng('   '));
      ok(zeroSeq.some((v, i) => v !== emptySeq[i]), 'empty string seed differs from 0');
      ok(emptySeq.some((v, i) => v !== spaceSeq[i]), 'whitespace seed differs from empty string');
    });

    it('handles non-promise then property and rejecting async predicate in sync property', () => {
      // Plain object with non-function `then` should not be misclassified as a Promise.
      random.assert(
        random.property(random.int(), (() => ({ then: 123 })) as unknown as () => boolean),
        { seed: SEED, numRuns: 5 }
      );
      // Rejecting async predicate must throw use asyncProperty without unhandled rejection.
      throws(
        () =>
          random.assert(
            random.property(
              random.int(),
              (async () => {
                throw new Error('async-boom');
              }) as unknown as () => boolean
            ),
            { seed: SEED }
          ),
        /use asyncProperty/
      );
    });
  });
});

should.runWhen(import.meta.url);
