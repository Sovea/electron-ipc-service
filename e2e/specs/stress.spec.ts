import type { E2EDriver } from '../app/src/schema';
import { expect, test } from '../fixtures/electron';

test('@stress handles seeded high concurrency', async ({
  electronHarness,
}, testInfo) => {
  const baseSeed = Number(process.env.E2E_STRESS_SEED ?? 0x5eed) >>> 0;
  const effectiveSeed = (baseSeed + testInfo.repeatEachIndex) >>> 0;
  await testInfo.attach('stress-seed', {
    body: JSON.stringify(
      {
        baseSeed,
        effectiveSeed,
        repeatEachIndex: testInfo.repeatEachIndex,
      },
      null,
      2,
    ),
    contentType: 'application/json',
  });

  let seed = effectiveSeed;
  const delays = Array.from({ length: 300 }, () => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed % 31;
  });
  const { results, latencies } = await electronHarness.page('main').evaluate(
    async ({ delays, workspaceId }) => {
      const driver = (window as typeof window & { e2e: E2EDriver }).e2e;
      const latencies: number[] = [];
      const results = await Promise.all(
        delays.map(async (delay, index) => {
          const started = performance.now();
          const result = await driver.invokeTo('outOfOrder', {
            data: [index, delay],
            target: { key: workspaceId, role: 'sub' },
            timeout: 5_000,
          });
          latencies.push(performance.now() - started);
          return result;
        }),
      );
      return { results, latencies };
    },
    { delays, workspaceId: electronHarness.workspaceId },
  );

  latencies.sort((a, b) => a - b);
  const percentile = (p: number) =>
    latencies[Math.ceil(p * latencies.length) - 1];
  await testInfo.attach('routed-latency-ms', {
    body: JSON.stringify({
      samples: latencies.length,
      p50: percentile(0.5),
      p95: percentile(0.95),
      p99: percentile(0.99),
    }),
    contentType: 'application/json',
  });
  expect(results).toEqual(
    Array.from({ length: delays.length }, (_, index) => ({ index })),
  );
});
