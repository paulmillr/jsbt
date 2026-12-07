import { deepStrictEqual, rejects, throws } from 'node:assert';
import { should } from '../../src/test.ts';

import * as random from '../../src/random.ts';
type BenchModule = typeof import('../../src/benchmark.ts');

const capture = async (fn: () => Promise<void>) => {
  const prevLog = console.log;
  let stdout = '';
  console.log = (...args) => {
    stdout += `${args.map((arg) => String(arg)).join(' ')}\n`;
  };
  try {
    await fn();
    return stdout;
  } finally {
    console.log = prevLog;
  }
};

let benchImportId = 0;
const withEnv = async <T>(
  env: Record<string, string | undefined>,
  fn: () => Promise<T>
): Promise<T> => {
  const prev = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};
const loadBench = (env: Record<string, string | undefined>): Promise<BenchModule> =>
  withEnv(
    {
      CLICOLOR_FORCE: undefined,
      FORCE_COLOR: undefined,
      JSBT_CSV: undefined,
      FILTER: undefined,
      NO_COLOR: undefined,
      ...env,
    },
    () => import(`../../src/benchmark.ts?color=${benchImportId++}`)
  );
const loadBenchWithDurations = (
  env: Record<string, string | undefined>,
  durations: bigint[]
): Promise<BenchModule> => {
  const real = process.hrtime.bigint;
  let calls = 0;
  let index = 0;
  let now = 0n;
  process.hrtime.bigint = (() => {
    if (calls++ % 2 === 0) return now;
    now += durations[index++ % durations.length];
    return now;
  }) as typeof process.hrtime.bigint;
  return loadBench(env).finally(() => {
    process.hrtime.bigint = real;
  });
};
const loadBenchWithTickingClock = (
  env: Record<string, string | undefined>
): Promise<BenchModule> => {
  const real = process.hrtime.bigint;
  let now = 0n;
  process.hrtime.bigint = (() => now++) as typeof process.hrtime.bigint;
  return loadBench(env).finally(() => {
    process.hrtime.bigint = real;
  });
};

should('bench uses text output when colors are enabled', async () => {
  const forced = await loadBench({
    FORCE_COLOR: '1',
  });
  const forcedOutput = await capture(() => forced.default('noop', () => {}, { mode: 'runOnce' }));
  deepStrictEqual(/\x1b\[34m/.test(forcedOutput), true, forcedOutput);
  deepStrictEqual(/\x1b\[31m/.test(forced.calcStats(Float64Array.of(1, 2)).formatted), true);
  forced.setMaxRunTime(0.1);
  const forcedRate = await capture(() => forced.default('noop', () => {}));
  deepStrictEqual(/x \x1b\[32m[\d,]*,[\d,]*\x1b\[0m ops\/sec/.test(forcedRate), true, forcedRate);
});

should('bench accepts positional mode: bench(title, mode, fn)', async () => {
  const bench = await loadBenchWithDurations({ FORCE_COLOR: '1' }, [10_000_000n]);
  const once = await capture(() => bench.default('single', 'once', () => {}));
  deepStrictEqual(bench.stripAnsi(once), 'single 10 ms\n');
  deepStrictEqual(once, 'single \x1b[34m10\x1b[0m ms\n');
  const timed = await capture(() => bench.default('timed', 'time', () => {}));
  deepStrictEqual(bench.stripAnsi(timed), 'timed 10 ms\n');
  // 'once' also works through opts; 'runOnce' stays as a compat alias elsewhere
  const viaOpts = await capture(() => bench.default('legacy', () => {}, { mode: 'once' }));
  deepStrictEqual(bench.stripAnsi(viaOpts), 'legacy 10 ms\n');
  await rejects(
    () => bench.default('bad', 'fast' as any, () => {}),
    /benchmark mode must be one of/
  );
});

should('bench formats durations consistently with three significant digits', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  const durations = [
    153n,
    9_870n,
    10_400n,
    103_000n,
    1_350_000n,
    15_200_000n,
    152_000_000n,
    1_520_000_000n,
    15_200_000_000n,
  ];
  deepStrictEqual(durations.map(bench.formatDuration), [
    '153 ns',
    '9870 ns',
    '10.4 μs',
    '103 μs',
    '1.35 ms',
    '15.2 ms',
    '152 ms',
    '1.52 s',
    '15.2 s',
  ]);
  deepStrictEqual(bench.formatDuration(6_912n), '6912 ns');
  deepStrictEqual(bench.formatDuration(9_999n), '9999 ns');
  deepStrictEqual(bench.formatDuration(10_000n), '10 μs');
  deepStrictEqual(bench.formatDuration(999_500n), '1 ms');
  deepStrictEqual(bench.formatDuration(999_500_000n), '1 s');
});

should('bench rounds displayed throughput to four significant digits', async () => {
  const bench = await loadBenchWithDurations({ FORCE_COLOR: '1' }, [4_932n]);
  const result = await bench.benchmarkRaw(() => {}, 4_932n);
  deepStrictEqual(result.perSec, 202_757n, 'underlying throughput remains exact');
  deepStrictEqual(result.perSecStr, '202,800');
});

should('bench section prints text heading and can be disabled', async () => {
  const bench = await loadBenchWithDurations({ FORCE_COLOR: '1' }, [10_000_000n]);
  deepStrictEqual('section' in bench.default, false);
  const output = await capture(async () => {
    bench.section('math');
    await bench.default('sqrt', () => {}, { mode: 'runOnce' });
    bench.section();
    await bench.default('plain', () => {}, { mode: 'runOnce' });
  });
  const plain = bench.stripAnsi(output);
  deepStrictEqual(/^# math\nsqrt /.test(plain), true, plain);
  deepStrictEqual(/math; sqrt/.test(plain), false, plain);
  deepStrictEqual(/\nplain /.test(plain), true, plain);
});

should('bench section owns spacing and heading levels in text mode', async () => {
  const bench = await loadBenchWithDurations({ FORCE_COLOR: '1' }, [10_000_000n]);
  const output = await capture(async () => {
    bench.section('alpha');
    await bench.default('one', () => {}, { mode: 'runOnce' });
    bench.subsection('beta');
    await bench.default('two', () => {}, { mode: 'runOnce' });
    bench.section('gamma');
    await bench.default('three', () => {}, { mode: 'runOnce' });
  });
  // first section: no leading blank; new section: blank line; subsection: tight
  deepStrictEqual(
    bench.stripAnsi(output),
    '# alpha\none 10 ms\n## beta\ntwo 10 ms\n\n# gamma\nthree 10 ms\n'
  );
});

should('bench section opts become bench defaults and csv labels stack', async () => {
  const bench = await loadBenchWithDurations({ NO_COLOR: '1' }, [10_000_000n]);
  const output = await capture(async () => {
    bench.section('sized', { bytes: 1024 * 1024 });
    await bench.default('hash', () => {}, { maxRunTimeSec: 0.1 });
    // per-bench throughput replaces the section's bytes instead of erroring
    await bench.default('blocks', () => {}, {
      throughput: { amount: 10, unit: 'blocks' },
      maxRunTimeSec: 0.1,
    });
    bench.subsection('inner');
    await bench.default('deep', () => {}, { maxRunTimeSec: 0.1 });
    bench.section('next');
    await bench.default('top', () => {}, { maxRunTimeSec: 0.1 });
  });
  deepStrictEqual(
    output,
    [
      'name,mib/sec,rme',
      'sized; hash,100,0.00',
      'name,blocks/sec,rme',
      'sized; blocks,1000,0.00',
      'name,mib/sec,rme',
      'sized; inner; deep,100,0.00',
      'name,nanoseconds,rme',
      'next; top,10000000,0.00',
      '',
    ].join('\n')
  );
});

should('bench defaults to CSV output when color is disabled', async () => {
  const noColor = await loadBenchWithDurations(
    {
      NO_COLOR: '1',
    },
    [10_000_000n]
  );
  const noColorOutput = await capture(() =>
    noColor.default('a,b', () => {}, { maxRunTimeSec: 0.1 })
  );
  deepStrictEqual(noColorOutput, 'name,nanoseconds,rme\n"a,b",10000000,0.00\n');
  deepStrictEqual(/\x1b\[/.test(noColorOutput), false, noColorOutput);
  deepStrictEqual(/\x1b\[/.test(noColor.calcStats(Float64Array.of(1, 2)).formatted), false);

  const runOnce = await loadBenchWithDurations(
    {
      FORCE_COLOR: undefined,
      NO_COLOR: '1',
    },
    [1234n]
  );
  const runOnceOutput = await capture(() => runOnce.default('once', () => {}, { mode: 'runOnce' }));
  deepStrictEqual(runOnceOutput, 'name,nanoseconds,rme\nonce,1234,0.00\n');
});

should('bench defaults max runtime to 0.4 seconds', async () => {
  const bench = await loadBenchWithDurations({ NO_COLOR: '1' }, [100_000_000n]);
  let calls = 0;
  const output = await capture(() =>
    bench.default('default runtime', () => {
      calls++;
    })
  );
  deepStrictEqual(calls, 4);
  deepStrictEqual(output, 'name,nanoseconds,rme\ndefault runtime,100000000,0.00\n');
});

should('bench warms for one quarter of measurement time', async () => {
  const bench = await loadBenchWithTickingClock({ NO_COLOR: '1' });
  let calls = 0;
  const result = await bench.benchmarkRun(() => {
    calls++;
  }, 8n);
  deepStrictEqual(result.iterations, 8);
  deepStrictEqual(result.elapsed, 8n);
  deepStrictEqual(calls, 9, 'one warmup call plus eight measured calls');
});

should('bench section prefixes CSV name cells and can be disabled', async () => {
  const bench = await loadBenchWithDurations({ NO_COLOR: '1' }, [10_000_000n]);
  const output = await capture(async () => {
    bench.section('math');
    await bench.default('sqrt', () => {}, { maxRunTimeSec: 0.1 });
    await bench.default('hash', () => {}, { bytes: 1024 * 1024, maxRunTimeSec: 0.1 });
    bench.section('');
    await bench.default('plain', () => {}, { maxRunTimeSec: 0.1 });
  });
  deepStrictEqual(
    output,
    [
      'name,nanoseconds,rme',
      'math; sqrt,10000000,0.00',
      'name,mib/sec,rme',
      'math; hash,100,0.00',
      'name,nanoseconds,rme',
      'plain,10000000,0.00',
      '',
    ].join('\n')
  );
});

should('bench uses CSV when JSBT_CSV is set', async () => {
  const csv = await loadBenchWithDurations(
    {
      FORCE_COLOR: '1',
      JSBT_CSV: '1',
    },
    [10_000_000n]
  );
  const output = await capture(() => csv.default('quote "x"', () => {}, { maxRunTimeSec: 0.1 }));
  deepStrictEqual(output, 'name,nanoseconds,rme\n"quote ""x""",10000000,0.00\n');
  deepStrictEqual(/\x1b\[/.test(output), false, output);
});

should('bench respects NO_COLOR in stats helpers', async () => {
  const noColor = await loadBench({
    NO_COLOR: '1',
  });
  deepStrictEqual(/\x1b\[/.test(noColor.calcStats(Float64Array.of(1, 2)).formatted), false);
});

should('bench only displays variability at 5 percent or higher', async () => {
  const env = {
    FORCE_COLOR: '1',
  };
  const low = await loadBenchWithDurations(env, [9_500_000n, 10_500_000n]);
  const lowOutput = await capture(() => low.default('low', () => {}, { maxRunTimeSec: 0.1 }));
  deepStrictEqual(/±/.test(lowOutput), false, lowOutput);

  const high = await loadBenchWithDurations(env, [8_500_000n, 11_500_000n]);
  const highOutput = await capture(() => high.default('high', () => {}, { maxRunTimeSec: 0.1 }));
  deepStrictEqual(/±/.test(highOutput), true, highOutput);
});

should('bench formats byte throughput and custom throughput rates', async () => {
  const env = {
    NO_COLOR: '1',
  };
  const bytes = await loadBenchWithDurations(env, [10_000_000n]);
  const bytesOutput = await capture(() =>
    bytes.default('hash', () => {}, { bytes: 1024 * 1024, maxRunTimeSec: 0.1 })
  );
  deepStrictEqual(bytesOutput, 'name,mib/sec,rme\nhash,100,0.00\n');

  const custom = await loadBenchWithDurations(env, [10_000_000n]);
  const customOutput = await capture(() =>
    custom.default('cipher', () => {}, {
      throughput: { amount: 10, unit: 'blocks' },
      maxRunTimeSec: 0.1,
    })
  );
  deepStrictEqual(customOutput, 'name,blocks/sec,rme\ncipher,1000,0.00\n');

  await rejects(
    () => custom.default('legacy', () => {}, { unit: 'mb', multiplier: 1 } as any),
    /unit\/multiplier options were removed/
  );
});

should('bench pseudoRandomBytes and buf are deterministic', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  const differs = (x: Uint8Array, y: Uint8Array) =>
    x.length !== y.length || x.some((value, i) => value !== y[i]);
  const a = random.pseudoRandomBytes(64, 1);
  deepStrictEqual(a, random.pseudoRandomBytes(64, 1));
  deepStrictEqual(a.length, 64);
  deepStrictEqual(differs(a, random.pseudoRandomBytes(64, 2)), true);
  deepStrictEqual(new Set(a).size > 16, true, 'content should not be constant');
  deepStrictEqual(random.pseudoRandomBytes(0).length, 0);
  // seed 0 is a valid seed, not a degenerate all-zero stream
  deepStrictEqual(new Set(random.pseudoRandomBytes(64, 0)).size > 16, true);
  throws(() => random.pseudoRandomBytes(-1), /non-negative safe integer/);
  throws(() => random.pseudoRandomBytes(1.5), /non-negative safe integer/);
  throws(() => random.pseudoRandomBytes(1, 0.5), /seed must be a safe integer/);

  deepStrictEqual(bench.buf(32), random.pseudoRandomBytes(32, 32));
  deepStrictEqual(differs(bench.buf(32), bench.buf(33).subarray(0, 32)), true);
});

should('bench calcStats computes nearest-rank p95', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  const list = Float64Array.from({ length: 20 }, (_, i) => 20 - i); // unsorted 20..1
  const stats = bench.calcStats(list);
  deepStrictEqual(stats.min, 1n);
  deepStrictEqual(stats.max, 20n);
  deepStrictEqual(stats.p50, 11n);
  deepStrictEqual(stats.p95, 20n);
  deepStrictEqual(bench.calcStats(Float64Array.of(3, 1)).p95, 3n);
  deepStrictEqual(bench.calcStats(Float64Array.of(7)).p95, 7n);
});

should('bench observeGc counts gc events under allocation churn', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  const gc = await bench.observeGc();
  let sink = 0;
  for (let i = 0; i < 100_000; i++) {
    const arr = new Array(256).fill(i);
    sink += arr[0];
  }
  const stats = await gc.stop();
  deepStrictEqual(sink > 0, true, 'keep the allocation loop observable');
  deepStrictEqual(stats === gc.stats, true, 'stop returns the live stats object');
  deepStrictEqual(stats.count > 0, true, 'expected at least one gc event');
  deepStrictEqual(stats.pauseMs >= 0, true);
  deepStrictEqual(
    stats.minor + stats.major + stats.incremental + stats.weakcb <= stats.count,
    true
  );
});

should('bench makeRng and shuffled are deterministic and seed-flexible', async () => {
  const seq = (seed: number | string, n = 8) => {
    const rng = random.makeRng(seed);
    return Array.from({ length: n }, () => rng());
  };
  deepStrictEqual(seq(1), seq(1));
  deepStrictEqual(seq(0).length, 8);
  deepStrictEqual(
    seq(0).join() === seq(1).join(),
    false,
    'nearby seeds should produce different streams'
  );
  deepStrictEqual(seq('glare'), seq('glare'));
  deepStrictEqual(seq('glare').join() === seq('blur').join(), false);
  deepStrictEqual(
    seq(42, 1000).every((value) => value >= 0 && value < 1),
    true
  );
  throws(() => random.makeRng(1.5), /seed must be a safe integer or string/);

  const items = Array.from({ length: 16 }, (_, i) => i);
  const a = random.shuffled(items, 1);
  deepStrictEqual(a, random.shuffled(items, 1));
  deepStrictEqual(
    [...a].sort((x, y) => x - y),
    items,
    'must be a permutation'
  );
  deepStrictEqual(
    items,
    Array.from({ length: 16 }, (_, i) => i),
    'must not mutate input'
  );
  deepStrictEqual(a.join() === random.shuffled(items, 2).join(), false);
  deepStrictEqual(random.shuffled(items, 'seed'), random.shuffled(items, 'seed'));

  // pseudoRandomBytes shares the same core: string seeds work there too
  deepStrictEqual(random.pseudoRandomBytes(16, 'seed'), random.pseudoRandomBytes(16, 'seed'));
});

should('bench warmup runs sync and async callbacks until its deadline', async () => {
  const bench = await loadBenchWithDurations({ NO_COLOR: '1' }, [10_000_000n]);
  let calls = 0;
  await bench.warmup(() => {
    calls++;
  }, 0.1);
  deepStrictEqual(calls > 0, true);
  let asyncCalls = 0;
  await bench.warmup(async () => {
    asyncCalls++;
  }, 0.1);
  deepStrictEqual(asyncCalls > 0, true);
  await rejects(() => bench.warmup(() => {}, 0.01), /between 0.1 and 60/);
  await rejects(() => bench.warmup(undefined as any), /callback must be a function/);
});

should('bench accepts Uint8Array for bytes', async () => {
  const bench = await loadBenchWithDurations({ NO_COLOR: '1' }, [10_000_000n]);
  const output = await capture(() =>
    bench.default('hash', () => {}, { bytes: new Uint8Array(1024 * 1024), maxRunTimeSec: 0.1 })
  );
  deepStrictEqual(output, 'name,mib/sec,rme\nhash,100,0.00\n');
});

should('bench mode time prints formatted mean duration per op', async () => {
  const bench = await loadBenchWithDurations({ FORCE_COLOR: '1' }, [10_000_000n]);
  const output = await capture(() =>
    bench.default('sha512', () => {}, { mode: 'time', maxRunTimeSec: 0.1 })
  );
  deepStrictEqual(bench.stripAnsi(output), 'sha512 10 ms\n');
  // CSV ignores the display mode and keeps the uniform nanoseconds schema
  const csv = await loadBenchWithDurations({ NO_COLOR: '1' }, [10_000_000n]);
  const csvOutput = await capture(() =>
    csv.default('sha512', () => {}, { mode: 'time', bytes: 32, maxRunTimeSec: 0.1 })
  );
  deepStrictEqual(csvOutput, 'name,nanoseconds,rme\nsha512,10000000,0.00\n');
});

should('bench uses aggregate mean for time and throughput', async () => {
  const raw = await loadBenchWithDurations({ NO_COLOR: '1' }, [1_000_000n, 3_000_000n]);
  const result = await raw.benchmarkRaw(() => {}, 100_000_000n);
  deepStrictEqual(result.stats.mean, 2_000_000n);
  deepStrictEqual(result.stats.p50, 3_000_000n, 'prove aggregate mean differs from median');
  deepStrictEqual(result.perSec, 500n);
  deepStrictEqual(result.perItemStr, '2 ms');

  const fractional = await loadBenchWithDurations({ NO_COLOR: '1' }, [1n, 2n]);
  const exactRate = await fractional.benchmarkRaw(() => {}, 3n);
  deepStrictEqual(exactRate.stats.mean, 2n, 'displayed integer mean rounds 1.5ns');
  deepStrictEqual(exactRate.perSec, 666_666_666n, 'throughput uses exact 2 calls / 3ns');

  const bytes = await loadBenchWithDurations({ NO_COLOR: '1' }, [1_000_000n, 3_000_000n]);
  const bytesOutput = await capture(() =>
    bytes.default('hash', () => {}, { bytes: 1024 * 1024, maxRunTimeSec: 0.1 })
  );
  deepStrictEqual(bytesOutput, 'name,mib/sec,rme\nhash,500,14.00\n');

  const custom = await loadBenchWithDurations({ NO_COLOR: '1' }, [1_000_000n, 3_000_000n]);
  const customOutput = await capture(() =>
    custom.default('blocks', () => {}, {
      throughput: { amount: 10, unit: 'blocks' },
      maxRunTimeSec: 0.1,
    })
  );
  deepStrictEqual(customOutput, 'name,blocks/sec,rme\nblocks,5000,14.00\n');
});

should('bench mode latency prints p50, p95, and p100', async () => {
  const durations = Array.from({ length: 20 }, (_, i) => BigInt((i + 1) * 100_000));
  const bench = await loadBenchWithDurations({ FORCE_COLOR: '1' }, durations);
  const output = await capture(() =>
    bench.default('decode', 'latency', () => {}, { maxRunTimeSec: 0.1 })
  );
  deepStrictEqual(bench.stripAnsi(output), 'decode p50 1.1 ms · p95 2 ms · p100 2 ms\n');
});

should('bench filters labels with FILTER', async () => {
  const bench = await loadBench({
    FILTER: 'hash',
    NO_COLOR: '1',
  });
  let calls = 0;
  bench.setMaxRunTime(0.1);
  try {
    const skipped = await capture(() =>
      bench.default('cipher', () => {
        calls++;
      })
    );
    deepStrictEqual(skipped, '');
    deepStrictEqual(calls, 0);

    const matched = await capture(() =>
      bench.default('hash', () => {
        calls++;
      })
    );
    deepStrictEqual(/^name,nanoseconds,rme\nhash,\d+,[\d.]+\n$/.test(matched), true, matched);
    deepStrictEqual(calls > 0, true);
  } finally {
    bench.setMaxRunTime(1);
  }
});

should(
  'bench reservoir sampling caps samples at 64k without aliasing or losing extremes',
  async () => {
    const real = process.hrtime.bigint;
    let calls = 0;
    let iter = 0;
    let now = 0n;
    process.hrtime.bigint = (() => {
      if (calls++ % 2 === 0) return now;
      const idx = iter++;
      // Spike on an odd index plus alternating even/odd durations to expose stride-2 aliasing
      now += idx === 1 ? 50_000n : idx % 2 === 0 ? 1n : 100n;
      return now;
    }) as typeof process.hrtime.bigint;
    const bench = await loadBench({ NO_COLOR: '1' }).finally(() => {
      process.hrtime.bigint = real;
    });
    // 70_000 iterations: 35_000 * 1n + 34_999 * 100n + 50_000n = 3_584_900n
    const result = await bench.benchmarkRaw(() => {}, 3_584_900n);
    deepStrictEqual(result.iterations, 70_000);
    deepStrictEqual(result.measurements.length, 2 ** 16);
    deepStrictEqual(result.stats.min, 1n);
    deepStrictEqual(result.stats.max, 50_000n);
    deepStrictEqual(result.stats.p95, 100n, 'odd-index durations must not be aliased away');
    deepStrictEqual(
      result.stats.min <= result.stats.mean && result.stats.mean <= result.stats.max,
      true
    );
  }
);

should('bench splits sync and async measurement and handles mixed callbacks', async () => {
  const bench = await loadBenchWithDurations({ NO_COLOR: '1' }, [10_000_000n]);
  const asyncOnce = await bench.benchmarkRaw(async () => 1, 0n);
  deepStrictEqual(asyncOnce.iterations, 1);
  deepStrictEqual(asyncOnce.elapsed, 10_000_000n);

  const mixed = await bench.benchmarkRaw((i) => (i === 0 ? 1 : Promise.resolve(2)), 30_000_000n);
  deepStrictEqual(mixed.iterations, 3);
  deepStrictEqual(mixed.elapsed, 30_000_000n);
});

should('bench adaptive batching cuts timer calls on fast sync ops', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  let prev = -1;
  let monotonic = true;
  const result = await bench.benchmarkRaw(
    (i = 0) => {
      if (i !== prev + 1) monotonic = false;
      prev = i;
      return i;
    },
    20_000_000n,
    { batch: true }
  );
  deepStrictEqual(monotonic, true, 'iter index remains sequential across batches');
  deepStrictEqual(
    result.iterations > result.measurements.length,
    true,
    `expected batching: iterations=${result.iterations}, samples=${result.measurements.length}`
  );
});

should('bench warmup batches clock checks for fast sync callbacks', async () => {
  const real = process.hrtime.bigint;
  let clockCalls = 0;
  let now = 0n;
  process.hrtime.bigint = (() => {
    clockCalls++;
    now += 1_000n; // 1 μs per check (< 50 μs threshold)
    return now;
  }) as typeof process.hrtime.bigint;
  const bench = await loadBench({ NO_COLOR: '1' }).finally(() => {
    process.hrtime.bigint = real;
  });
  let fnCalls = 0;
  await bench.warmup(() => {
    fnCalls++;
  }, 0.1);
  deepStrictEqual(fnCalls > clockCalls * 10, true, `fnCalls=${fnCalls}, clockCalls=${clockCalls}`);
});

should('bench benchmarkRun validates callback before warmup', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  await rejects(() => bench.benchmarkRun(null as any), /callback must be a function/);
});

should('bench observeGc ignores post-stop churn and is idempotent', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  const gc = await bench.observeGc();
  const stopPromise = gc.stop();
  // Trigger heavy allocation AFTER stop() was called (during its 100ms flush delay)
  let sink = 0;
  for (let i = 0; i < 100_000; i++) {
    const arr = new Array(256).fill(i);
    sink += arr[0];
  }
  const stats = await stopPromise;
  const again = await gc.stop();
  deepStrictEqual(sink > 0, true);
  deepStrictEqual(stats, again, 'repeated stop() returns the same stats');
  deepStrictEqual(stats.count, 0, 'post-stop allocations must not be counted');
  const asyncDispose = (Symbol as { asyncDispose?: symbol }).asyncDispose;
  if (asyncDispose) {
    const gc2 = await bench.observeGc();
    await (gc2 as Record<symbol, () => Promise<void>>)[asyncDispose]();
  }
});

should('bench returns BenchStats when run and undefined when filtered', async () => {
  const text = await loadBenchWithDurations({ FORCE_COLOR: '1', FILTER: 'hit' }, [10_000_000n]);
  let textResult: Awaited<ReturnType<typeof text.default>>;
  let skippedResult: Awaited<ReturnType<typeof text.default>>;
  await capture(async () => {
    skippedResult = await text.default('miss', () => {}, { mode: 'once' });
    textResult = await text.default('hit', () => {}, { mode: 'once' });
  });
  deepStrictEqual(skippedResult, undefined);
  deepStrictEqual(textResult?.iterations, 1);
  deepStrictEqual(textResult?.stats.mean, 10_000_000n);

  const csv = await loadBenchWithDurations({ NO_COLOR: '1' }, [10_000_000n]);
  let csvResult: Awaited<ReturnType<typeof csv.default>>;
  await capture(async () => {
    csvResult = await csv.default('hit', () => {}, { mode: 'once' });
  });
  deepStrictEqual(csvResult?.iterations, 1);
  deepStrictEqual(csvResult?.elapsed, 10_000_000n);
});

should('bench rejects concurrent benchmarkRun calls during warmup', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  let sawWarmup = false;
  let sawMeasure = false;
  const p1 = bench.benchmarkRun(async () => {
    if (bench.isBenchmarkMeasuring()) sawMeasure = true;
    else sawWarmup = true;
    await new Promise((r) => setTimeout(r, 5));
  }, 40_000_000n);
  await rejects(() => bench.benchmarkRun(() => {}, 10_000_000n), /not reentrant/);
  await rejects(() => bench.benchmarkRaw(() => {}, 10_000_000n), /not reentrant/);
  await p1;
  deepStrictEqual(sawWarmup, true);
  deepStrictEqual(sawMeasure, true);
});

should('bench getTime falls back to performance.now when process.hrtime is missing', async () => {
  const prevHrtime = process.hrtime;
  (process as { hrtime?: typeof process.hrtime }).hrtime = undefined;
  const bench = await loadBench({ NO_COLOR: '1' }).finally(() => {
    process.hrtime = prevHrtime;
  });
  const t0 = bench.getTime();
  const t1 = bench.getTime();
  deepStrictEqual(typeof t0, 'bigint');
  deepStrictEqual(t1 >= t0, true);
});

should('bench preserves fractional rates for slow operations', async () => {
  const slow = await loadBenchWithDurations({ FORCE_COLOR: '1' }, [1_500_000_000n]);
  const res = await slow.benchmarkRaw(() => {}, 1_500_000_000n);
  deepStrictEqual(res.perSec, 0n);
  deepStrictEqual(res.perSecStr, '0.67');

  const slowRate = await loadBenchWithDurations({ NO_COLOR: '1' }, [1_500_000_000n]);
  const unitCsv = await capture(() =>
    slowRate.default('kdf', () => {}, {
      throughput: { amount: 1, unit: 'keys' },
      maxRunTimeSec: 0.1,
    })
  );
  deepStrictEqual(unitCsv, 'name,keys/sec,rme\nkdf,0.67,0.00\n');

  const bytesCsv = await capture(() =>
    slowRate.default('slow-bytes', () => {}, { bytes: 1, maxRunTimeSec: 0.1 })
  );
  deepStrictEqual(bytesCsv, 'name,b/sec,rme\nslow-bytes,0.67,0.00\n');
});

should('bench FILTER matches section/subsection names and omits empty headings', async () => {
  const bench = await loadBenchWithDurations({ FORCE_COLOR: '1', FILTER: 'sha256' }, [10_000_000n]);
  const output = await capture(async () => {
    bench.section('aes');
    bench.subsection('gcm');
    await bench.default('1KB', () => {}, { mode: 'once' });
    bench.section('sha256');
    bench.subsection('small');
    await bench.default('32B', () => {}, { mode: 'once' });
    bench.subsection('other');
    await bench.default('64B', () => {}, { mode: 'once' });
  });
  deepStrictEqual(bench.stripAnsi(output), '# sha256\n## small\n32B 10 ms\n## other\n64B 10 ms\n');
});

should('bench env/formatting/section edge cases', async () => {
  const bench = await loadBench({ NO_COLOR: '1' });
  deepStrictEqual(bench.formatOps(12_345, true), '12,350');
  deepStrictEqual(bench.formatOps(12_345, false), '12350');

  deepStrictEqual(bench.wantColor({ FORCE_COLOR: 'false' }, true), false);
  deepStrictEqual(bench.wantColor({ FORCE_COLOR: 'FALSE' }, true), false);
  deepStrictEqual(bench.wantColor({ FORCE_COLOR: '1' }, false), true);
  deepStrictEqual(bench.envFlag('true'), true);
  deepStrictEqual(bench.envFlag('TRUE'), true);
  deepStrictEqual(bench.envFlag('false'), false);
  deepStrictEqual(bench.envFlag('1'), true);
  deepStrictEqual(bench.envFlag('0'), false);
  deepStrictEqual(bench.stripAnsi('\x1b[1A\x1b[0J\x1b[31mhi\x1b[m'), 'hi');

  deepStrictEqual(bench.formatDuration(299_400_000_000n), '299 s');
  deepStrictEqual(bench.formatDuration(299_500_000_000n), '5 min');
  deepStrictEqual(bench.formatDuration(300_000_000_000n), '5 min');

  const csvMem = await capture(async () => bench.logMem());
  deepStrictEqual(csvMem, '');
  const textBench = await loadBench({ FORCE_COLOR: '1' });
  const textMem = await capture(async () => textBench.logMem());
  deepStrictEqual(/^RAM: /.test(textMem), true, textMem);

  // section() validates eagerly and clones opts
  throws(() => bench.section('bad', { bytes: -1 }), /positive safe integer/);
  throws(() => bench.section('bad', { mode: 'bogus' as any }), /benchmark mode must be one of/);
  const opts = { throughput: { amount: 10, unit: 'blocks' } };
  const cloned = await loadBenchWithDurations({ NO_COLOR: '1' }, [10_000_000n]);
  cloned.section('cloned', opts);
  opts.throughput.amount = 999;
  const out = await capture(() => cloned.default('run', () => {}, { maxRunTimeSec: 0.1 }));
  deepStrictEqual(out, 'name,blocks/sec,rme\ncloned; run,1000,0.00\n');
});

should.runWhen(import.meta.url);
