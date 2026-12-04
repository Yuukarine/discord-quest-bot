#!/usr/bin/env node
/** Offline Node/V8 smoke profile of the built Worker, NOT production Workers profiling. */
import { Session } from 'node:inspector';
import { createHash, createHmac, webcrypto } from 'node:crypto';
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const root = await realpath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const args = process.argv.slice(2);
const opts = new Map();
for (let i = 0; i < args.length; i += 2) {
  if (!['--outdir', '--iterations'].includes(args[i]) || !args[i + 1] || opts.has(args[i])) {
    throw new Error('Usage: node scripts/profile-worker.mjs --outdir /absolute/external/directory [--iterations 1000]');
  }
  opts.set(args[i], args[i + 1]);
}
const requested = opts.get('--outdir');
const iterations = Number(opts.get('--iterations') ?? 1000);
if (!requested || !path.isAbsolute(requested)) throw new Error('--outdir must be an absolute directory outside this project');
if (!Number.isSafeInteger(iterations) || iterations < 100 || iterations > 10_000) throw new Error('--iterations must be an integer from 100 through 10000');
const lexicalOutdir = path.resolve(requested);
if (lexicalOutdir === root || lexicalOutdir.startsWith(root + path.sep)) throw new Error('Refusing profile output inside the source tree');
// Resolve the nearest existing parent before creating directories, including symlinked parents.
let existingParent = lexicalOutdir;
for (;;) {
  try {
    const physicalParent = await realpath(existingParent);
    if (physicalParent === root || physicalParent.startsWith(root + path.sep)) throw new Error('Refusing symlinked output inside the source tree');
    break;
  } catch (error) { if (error.code !== 'ENOENT') throw error; existingParent = path.dirname(existingParent); }
}
await mkdir(requested, { recursive: true, mode: 0o700 });
const outdir = await realpath(requested);
if (outdir === root || outdir.startsWith(root + path.sep)) throw new Error('Refusing profile output inside the source tree');
const profilePath = path.join(outdir, 'worker-local.cpuprofile');
const metricsPath = path.join(outdir, 'metrics.json');
for (const file of [profilePath, metricsPath]) {
  try { await access(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
  throw new Error('Output already exists; select a fresh external output directory');
}
const entry = path.join(root, 'dist/index.js');
const bundle = await readFile(entry);
// Do not load .dev.vars, process.env credentials, D1, Queue, Discord or provider APIs.
if (!globalThis.crypto) globalThis.crypto = webcrypto;
let networkAttempts = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network prohibited in local profiling fixtures'); };
const session = new Session();
const post = (method, parameters = {}) => new Promise((resolve, reject) => session.post(method, parameters, (error, result) => error ? reject(error) : resolve(result)));
let started = false;
try {
  const worker = (await import(pathToFileURL(entry).href)).default;
  if (typeof worker?.fetch !== 'function') throw new Error('Built Worker has no default fetch handler; run npm run build');
  const fixtureSecret = 'offline-profiling-fixture-not-a-deployment-secret';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = '{'; // Authenticated then rejected before role lookup or any service binding.
  const sign = (time) => `v1=${createHmac('sha256', fixtureSecret).update(`${time}.${body}`).digest('hex')}`;
  const stale = String(Number(timestamp) - 3600);
  const signedRequest = (time, signature) => new Request('https://fixture.invalid/gateway/messages', {
    method: 'POST', body, headers: { 'x-gateway-timestamp': time, 'x-gateway-signature': signature },
  });
  const cases = [
    { name: 'health', status: 200, request: () => new Request('https://fixture.invalid/health') },
    { name: 'gateway_missing_signature', status: 401, request: () => signedRequest(timestamp, '') },
    { name: 'gateway_stale_signature', status: 401, request: () => signedRequest(stale, sign(stale)) },
    { name: 'gateway_verified_invalid_json', status: 400, request: () => signedRequest(timestamp, sign(timestamp)) },
  ];
  // Signatures are fixture-only; remove signing work from the measured HMAC verification case.
  for (const test of cases.slice(2)) {
    const time = test.name === 'gateway_stale_signature' ? stale : timestamp;
    const signature = sign(time);
    test.request = () => signedRequest(time, signature);
  }
  const env = Object.freeze({ GATEWAY_SHARED_SECRET: fixtureSecret });
  const ctx = { waitUntil() { throw new Error('Unexpected background task'); }, passThroughOnException() {} };
  async function invoke(test) {
    const response = await worker.fetch(test.request(), env, ctx);
    if (response.status !== test.status) throw new Error(`Unexpected status in ${test.name}: ${response.status}`);
    await response.arrayBuffer(); // Include complete response consumption.
  }
  for (const test of cases) for (let i = 0; i < 20; i++) await invoke(test);
  const memoryBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  const start = performance.now();
  session.connect();
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: 1000 });
  await post('Profiler.start');
  started = true;
  const measurements = [];
  for (const test of cases) {
    const latencies = [];
    const caseCpu = process.cpuUsage();
    const caseStart = performance.now();
    for (let i = 0; i < iterations; i++) {
      const before = performance.now();
      await invoke(test);
      latencies.push(performance.now() - before);
    }
    const wallMs = performance.now() - caseStart;
    const cpu = process.cpuUsage(caseCpu);
    latencies.sort((a, b) => a - b);
    measurements.push({ fixture: test.name, expected_status: test.status, observed_count: iterations,
      wall_ms: wallMs, throughput_per_second: iterations * 1000 / wallMs,
      latency_ms: { p50: latencies[Math.ceil(iterations * .50) - 1], p95: latencies[Math.ceil(iterations * .95) - 1], max: latencies.at(-1) },
      process_cpu_ms: { user: cpu.user / 1000, system: cpu.system / 1000 } });
  }
  const { profile } = await post('Profiler.stop');
  started = false;
  const cpu = process.cpuUsage(cpuBefore);
  const memoryAfter = process.memoryUsage();
  if (networkAttempts !== 0) throw new Error('A fixture attempted network access; profile rejected');
  const samplesByNode = new Map();
  const deltas = profile.timeDeltas ?? [];
  for (let i = 0; i < (profile.samples ?? []).length; i++) {
    const id = profile.samples[i];
    samplesByNode.set(id, (samplesByNode.get(id) ?? 0) + (deltas[i] ?? 0));
  }
  const topFrames = profile.nodes.map(node => ({ function: node.callFrame.functionName || '(anonymous)', url: node.callFrame.url,
    line: node.callFrame.lineNumber + 1, sampled_self_ms: (samplesByNode.get(node.id) ?? 0) / 1000 }))
    .filter(frame => frame.sampled_self_ms > 0).sort((a, b) => b.sampled_self_ms - a.sampled_self_ms).slice(0, 15);
  const metrics = { scope: 'offline Node/V8 fixture smoke profile; NOT Cloudflare workerd or production',
    captured_at: new Date().toISOString(), node_version: process.version, platform: process.platform, architecture: process.arch,
    entry, bundle_sha256: createHash('sha256').update(bundle).digest('hex'), iterations_per_fixture: iterations,
    warmup_iterations_per_fixture: 20, wall_ms: performance.now() - start,
    process_cpu_ms: { user: cpu.user / 1000, system: cpu.system / 1000 },
    process_memory_bytes: { before: memoryBefore, after: memoryAfter, delta: Object.fromEntries(Object.keys(memoryAfter).map(key => [key, memoryAfter[key] - memoryBefore[key]])) },
    network_attempts: networkAttempts, measurements, sampled_top_frames: topFrames,
    limitations: ['No provider, Discord, D1, Queue or end-to-end throughput measurement', 'Process memory deltas are GC-sensitive, not allocation profiles or leak evidence', 'Combined samples include fixture/profiler/Node overhead and WebCrypto waiting', 'CPU frame URLs reference generated bundle; no automatic source-map symbolication'] };
  await writeFile(profilePath, JSON.stringify(profile), { flag: 'wx', mode: 0o600 });
  await writeFile(metricsPath, JSON.stringify(metrics, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ scope: metrics.scope, profile: profilePath, metrics: metricsPath, network_attempts: networkAttempts, measurements }, null, 2));
} finally {
  if (started) await post('Profiler.stop').catch(() => undefined);
  session.disconnect();
  globalThis.fetch = originalFetch;
}
