#!/usr/bin/env node
// skills/replica/scripts/test/trace.test.mjs — opt-in trace schema, failure behavior and run-bg integration.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize } from '../trace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TRACE = join(HERE, '..', 'trace.mjs');
const RUN_BG = join(HERE, '..', 'run-bg.mjs');
const root = mkdtempSync(join(tmpdir(), 'replica-trace-test-'));
const file = join(root, 'stardust', '.work', 'replica', 'trace.jsonl');
const runId = 'trace-test-run';
const run = (script, args, env = process.env) => spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', env });
const cli = (...args) => run(TRACE, args);
const events = () => readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

try {
  const help = run(TRACE, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  assert.deepEqual(readdirSync(root), [], '--help must not write into the cwd');

  const started = cli('begin', '--file', file, '--run-id', runId, '--stage', 'prototype', '--category', 'agent', '--page', 'home', '--template', 'landing', '--viewport', '1440', '--tool', 'agent', '--model-id', 'unknown', '--setting', 'reasoning_effort=medium');
  assert.equal(started.status, 0, started.stderr);
  const spanId = started.stdout.trim();
  const ended = cli('end', '--file', file, '--run-id', runId, '--span-id', spanId, '--outcome', 'completed', '--input-tokens', '12', '--output-tokens', '7', '--cache-read-tokens', '3', '--source-sha256', 'a'.repeat(64), '--skill-revision', 'abc123');
  assert.equal(ended.status, 0, ended.stderr);
  const fix = cli('event', '--file', file, '--run-id', runId, '--type', 'fix', '--stage', 'prototype', '--page', 'home', '--trigger-span-id', spanId, '--reason-code', 'gate-finding', '--evidence', 'stardust/replica/gates/home-1440/verdict-iter1.json');
  assert.equal(fix.status, 0, fix.stderr);
  assert.equal(cli('end', '--file', file, '--run-id', runId, '--span-id', spanId, '--outcome', 'completed').status, 125, 'duplicate end must fail');
  assert.equal(cli('begin', '--file', file, '--run-id', runId, '--stage', 'prototype', '--category', 'agent', '--setting', 'authorization=secret').status, 125, 'unsafe settings must fail');
  assert.equal(cli('begin', '--file', file, '--run-id', runId, '--stage', 'prototype', '--category', 'agent', '--viewport', '0').status, 125, 'invalid viewport must fail');
  assert.equal(cli('event', '--file', file, '--run-id', runId, '--type', 'finding', '--stage', 'prototype', '--category', 'unknown').status, 125, 'invalid event category must fail');

  const rows = events();
  assert.equal(rows[0].event, 'span_started');
  assert.equal(rows[0].span_id, spanId);
  assert.equal(rows[0].model_settings.reasoning_effort, 'medium');
  assert.equal(rows[1].event, 'span_ended');
  assert.ok(rows[1].duration_ms >= 0);
  assert.equal(rows[1].input_tokens, 12);
  assert.equal(rows[1].output_tokens, 7);
  assert.equal(rows[1].source_sha256, 'a'.repeat(64));
  assert.equal(rows[2].event, 'fix');
  assert.equal(rows[2].trigger_span_id, spanId);
  assert.equal(rows[2].evidence_refs[0], 'stardust/replica/gates/home-1440/verdict-iter1.json');

  const summary = summarize(rows);
  assert.equal(summary.runId, runId);
  assert.equal(summary.completedSpans, 1);
  assert.equal(summary.incompleteSpans, 0);
  assert.equal(summary.usage.input_tokens, 12);
  assert.equal(summary.usage.output_tokens, 7);
  assert.equal(summary.usage.cost, null);
  const failedStart = cli('begin', '--file', file, '--run-id', runId, '--stage', 'comparison', '--category', 'cpu');
  assert.equal(failedStart.status, 0, failedStart.stderr);
  const failedEnd = cli('end', '--file', file, '--run-id', runId, '--span-id', failedStart.stdout.trim(), '--outcome', 'error', '--exit-code', '1');
  assert.equal(failedEnd.status, 0, failedEnd.stderr);
  assert.equal(summarize(events()).outcomes.error, 1);
  const synthetic = [
    { event: 'span_started', span_id: 'a', run_id: 'overlap', monotonic_ns: '0', stage: 'prototype', category: 'agent', depends_on_span_ids: [] },
    { event: 'span_ended', span_id: 'a', run_id: 'overlap', monotonic_ns: '100000000', duration_ms: 100, outcome: 'completed', stage: 'prototype', category: 'agent' },
    { event: 'span_started', span_id: 'b', run_id: 'overlap', monotonic_ns: '50000000', stage: 'capture', category: 'browser', depends_on_span_ids: [] },
    { event: 'span_ended', span_id: 'b', run_id: 'overlap', monotonic_ns: '150000000', duration_ms: 100, outcome: 'completed', stage: 'capture', category: 'browser' },
    { event: 'span_started', span_id: 'c', run_id: 'overlap', monotonic_ns: '150000000', stage: 'compare', category: 'cpu', depends_on_span_ids: ['b'] },
    { event: 'span_ended', span_id: 'c', run_id: 'overlap', monotonic_ns: '170000000', duration_ms: 20, outcome: 'completed', stage: 'compare', category: 'cpu' },
  ];
  const overlapping = summarize(synthetic);
  assert.equal(overlapping.wallMs, 170);
  assert.equal(overlapping.spanWorkMs, 220, 'overlapping work remains separate from wall time');
  assert.equal(overlapping.criticalPathMs, 120);
  assert.equal(overlapping.criticalPathComplete, true);
  assert.deepEqual(overlapping.criticalPathSpanIds, ['b', 'c']);
  const unlinked = summarize([
    { event: 'span_started', span_id: 'first', run_id: 'unlinked', monotonic_ns: '0', stage: 'first', category: 'agent', depends_on_span_ids: [] },
    { event: 'span_ended', span_id: 'first', run_id: 'unlinked', monotonic_ns: '10000000', duration_ms: 10, outcome: 'completed', stage: 'first', category: 'agent' },
    { event: 'span_started', span_id: 'second', run_id: 'unlinked', monotonic_ns: '20000000', stage: 'second', category: 'agent', depends_on_span_ids: [] },
    { event: 'span_ended', span_id: 'second', run_id: 'unlinked', monotonic_ns: '30000000', duration_ms: 10, outcome: 'completed', stage: 'second', category: 'agent' },
  ]);
  assert.equal(unlinked.criticalPathMs, null, 'non-overlapping unlinked spans must not be presented as a complete critical path');
  assert.equal(unlinked.criticalPathComplete, false);
  const nested = summarize([
    { event: 'span_started', span_id: 'queue', run_id: 'nested', monotonic_ns: '0', stage: 'queue', category: 'tool', depends_on_span_ids: [] },
    { event: 'span_ended', span_id: 'queue', run_id: 'nested', monotonic_ns: '50000000', duration_ms: 50, outcome: 'completed', stage: 'queue', category: 'tool' },
    { event: 'span_started', span_id: 'job', run_id: 'nested', monotonic_ns: '50000000', stage: 'job', category: 'tool', depends_on_span_ids: ['queue'] },
    { event: 'span_ended', span_id: 'job', run_id: 'nested', monotonic_ns: '170000000', duration_ms: 120, outcome: 'completed', stage: 'job', category: 'tool' },
    { event: 'span_started', span_id: 'page', run_id: 'nested', monotonic_ns: '70000000', parent_span_id: 'job', stage: 'page', category: 'browser', depends_on_span_ids: [] },
    { event: 'span_ended', span_id: 'page', run_id: 'nested', monotonic_ns: '100000000', parent_span_id: 'job', duration_ms: 30, outcome: 'completed', stage: 'page', category: 'browser' },
  ]);
  assert.equal(nested.criticalPathComplete, true, 'contained concurrent work is not treated as an unlinked sequential root');
  assert.equal(nested.criticalPathMs, 170);
  assert.deepEqual(nested.criticalPathSpanIds, ['queue', 'job']);
  const incompleteWall = summarize([
    { event: 'span_started', span_id: 'unfinished', run_id: 'incomplete', monotonic_ns: '10000000', stage: 'capture', category: 'browser', depends_on_span_ids: [] },
    { event: 'finding', run_id: 'incomplete', monotonic_ns: '60000000', stage: 'capture', category: 'browser' },
  ]);
  assert.equal(incompleteWall.wallMs, 50, 'wall time includes incomplete spans and events');
  assert.equal(incompleteWall.incompleteSpans, 1);

  const badRoot = join(root, 'not-a-directory');
  writeFileSync(badRoot, 'x');
  const failedTrace = cli('begin', '--file', join(badRoot, 'trace.jsonl'), '--run-id', runId, '--stage', 'prototype', '--category', 'agent');
  assert.equal(failedTrace.status, 1);
  assert.match(failedTrace.stderr, /EEXIST/);

  const bgDir = join(root, 'bg');
  const tracedEnv = {
    ...process.env,
    STARDUST_REPLICA_TRACE_FILE: file,
    STARDUST_REPLICA_TRACE_RUN_ID: runId,
    STARDUST_REPLICA_TRACE_STAGE: 'capture',
    STARDUST_REPLICA_TRACE_CATEGORY: 'browser',
    STARDUST_REPLICA_TRACE_PAGE: 'home',
    STARDUST_REPLICA_TRACE_VIEWPORT: '1440',
  };
  const parentFile = join(bgDir, 'parent-span.txt');
  const childScript = `require('node:fs').writeFileSync(${JSON.stringify(parentFile)}, process.env.STARDUST_REPLICA_TRACE_PARENT_ID || '')`;
  const start = run(RUN_BG, ['start', '--dir', bgDir, '--name', 'traced', '--slots', '1', '--', process.execPath, '-e', childScript], tracedEnv);
  assert.equal(start.status, 0, start.stderr);
  const wait = run(RUN_BG, ['wait', '--dir', bgDir, '--max', '10', 'traced'], tracedEnv);
  assert.equal(wait.status, 0, wait.stdout);
  const state = JSON.parse(readFileSync(join(bgDir, 'traced.json'), 'utf8'));
  assert.equal(state.exit, 0);
  assert.equal(state.traceError, undefined);
  const jobSpans = events().filter((event) => ['span_started', 'span_ended'].includes(event.event) && (event.tool === 'run-bg.queue' || event.stage === 'capture')).slice(-4);
  assert.deepEqual(jobSpans.map((event) => event.event), ['span_started', 'span_ended', 'span_started', 'span_ended']);
  assert.equal(jobSpans[0].stage, 'instrument-queue');
  assert.equal(jobSpans[2].stage, 'capture');
  assert.equal(jobSpans[2].category, 'browser');
  assert.equal(jobSpans[2].tool, 'node -e');
  assert.equal(jobSpans[3].outcome, 'completed');
  assert.equal(jobSpans[3].exit_code, 0);
  assert.equal(jobSpans[3].retries, 0);
  assert.equal(readFileSync(parentFile, 'utf8'), jobSpans[2].span_id, 'the child inherits the execution span as its parent');

  const retryStart = run(RUN_BG, ['start', '--dir', bgDir, '--name', 'retrying', '--slots', '1', '--', process.execPath, '-e', "console.log('gate.sh: build capture exited 1 — retrying once (test)')"], tracedEnv);
  assert.equal(retryStart.status, 0, retryStart.stderr);
  assert.equal(run(RUN_BG, ['wait', '--dir', bgDir, '--max', '10', 'retrying'], tracedEnv).status, 0);
  const retrySpan = events().filter((event) => event.event === 'span_ended' && event.tool === 'node -e').at(-1);
  assert.equal(retrySpan.retries, 1);

  const untracedEnv = { ...process.env };
  delete untracedEnv.STARDUST_REPLICA_TRACE_FILE;
  delete untracedEnv.STARDUST_REPLICA_TRACE_RUN_ID;
  const traceSize = readFileSync(file, 'utf8').length;
  const untracedStart = run(RUN_BG, ['start', '--dir', bgDir, '--name', 'untraced', '--slots', '1', '--', process.execPath, '-e', "console.log('untraced')"], untracedEnv);
  assert.equal(untracedStart.status, 0, untracedStart.stderr);
  assert.equal(run(RUN_BG, ['wait', '--dir', bgDir, '--max', '10', 'untraced'], untracedEnv).status, 0);
  const untracedState = JSON.parse(readFileSync(join(bgDir, 'untraced.json'), 'utf8'));
  assert.equal(untracedState.trace, undefined);
  assert.equal(readFileSync(file, 'utf8').length, traceSize, 'disabled tracing must not append records');

  const untracedFailure = run(RUN_BG, ['start', '--dir', bgDir, '--name', 'untraced-failure', '--slots', '1', '--', process.execPath, '-e', 'process.exit(9)'], untracedEnv);
  assert.equal(untracedFailure.status, 0, untracedFailure.stderr);
  assert.equal(run(RUN_BG, ['wait', '--dir', bgDir, '--max', '10', 'untraced-failure'], untracedEnv).status, 0);
  assert.equal(JSON.parse(readFileSync(join(bgDir, 'untraced-failure.json'), 'utf8')).exit, 9, 'disabled tracing must preserve child exit codes');

  console.log('replica trace tests: enabled spans/events, disabled behavior, failures, usage and run-bg integration pass');
} finally {
  rmSync(root, { recursive: true, force: true });
}
