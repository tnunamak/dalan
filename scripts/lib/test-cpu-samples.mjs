// Measure synchronous work, not time spent waiting for a loaded CI runner.
// Warm every case, then alternate sample order to reduce warmup/cache bias.
export function cpuSamples(cases, rounds = 3) {
  for (const run of cases) run();
  const samples = cases.map(() => []);
  for (let round = 0; round < rounds; round++) {
    for (let offset = 0; offset < cases.length; offset++) {
      const i = round % 2 ? cases.length - offset - 1 : offset;
      const start = process.cpuUsage();
      cases[i]();
      const { user, system } = process.cpuUsage(start);
      samples[i].push((user + system) / 1000);
    }
  }
  return samples.map(times => Math.min(...times));
}
