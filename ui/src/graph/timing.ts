// Timing for the performance test (e2e/performance.spec.ts): a named span on the browser's performance timeline, so
// the test can hold the main thread's share of a step to a budget apart from how long the GPU takes to draw.
// It only records: what it times returns as it would untimed.

export function timed<T>(name: string, run: () => T): T {
  const start = performance.now();
  const value = run();
  performance.measure(name, { start, end: performance.now() });
  return value;
}
