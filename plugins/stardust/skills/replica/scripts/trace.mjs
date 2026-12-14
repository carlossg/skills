#!/usr/bin/env node
/**
 * skills/replica/scripts/trace.mjs
 *
 * Opt-in local JSONL spans for replica runs. Events contain metadata and artifact
 * references only; source HTML, prompts, credentials, cookies and headers do not
 * belong in a trace.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ENV = {
  file: 'STARDUST_REPLICA_TRACE_FILE',
  runId: 'STARDUST_REPLICA_TRACE_RUN_ID',
  parent: 'STARDUST_REPLICA_TRACE_PARENT_ID',
  page: 'STARDUST_REPLICA_TRACE_PAGE',
  template: 'STARDUST_REPLICA_TRACE_TEMPLATE',
  block: 'STARDUST_REPLICA_TRACE_BLOCK',
  viewport: 'STARDUST_REPLICA_TRACE_VIEWPORT',
  stage: 'STARDUST_REPLICA_TRACE_STAGE',
  attempt: 'STARDUST_REPLICA_TRACE_ATTEMPT',
  category: 'STARDUST_REPLICA_TRACE_CATEGORY',
  tool: 'STARDUST_REPLICA_TRACE_TOOL',
  model: 'STARDUST_REPLICA_TRACE_MODEL',
};
const CATEGORIES = new Set(['agent', 'browser', 'cpu', 'network_wait', 'human_wait', 'tool']);
const OUTCOMES = new Set(['completed', 'error', 'timeout', 'blocked', 'cancelled', 'noop', 'regression']);
const EVENT_TYPES = new Set(['finding', 'fix', 'retry', 'noop', 'regression', 'wait', 'decision', 'artifact', 'residual', 'gate']);
const SAFE_SETTINGS = new Set(['temperature', 'top_p', 'top_k', 'max_tokens', 'max_output_tokens', 'reasoning_effort', 'seed', 'context_window', 'provider']);

export const HELP = `trace — opt-in, local JSONL spans and events

Usage:
  node trace.mjs begin --file <trace.jsonl> --run-id <id> --stage <stage> --category <kind> [context]
  node trace.mjs end --file <trace.jsonl> --run-id <id> --span-id <id> --outcome <kind> [evidence]
  node trace.mjs event --file <trace.jsonl> --run-id <id> --type <kind> --stage <stage> [context]
  node trace.mjs report --file <trace.jsonl>

Context: [--parent <span-id>] [--depends-on <span-id>]… [--page <slug>]
         [--template <family>] [--block <name>] [--viewport <width>] [--attempt <n>]
         [--tool <name>] [--model-id <id>] [--setting name=value]…
End/evidence: [--exit-code <n>] [--retries <n>] [--evidence <artifact-ref>]…
              [--input-tokens <n>] [--output-tokens <n>] [--cache-read-tokens <n>]
              [--cache-write-tokens <n>] [--cost <number>] [--source-sha256 <hex>]
              [--source-revision <rev>] [--skill-revision <rev>]
              [--deployed-revision <rev>] [--gate-result <result>]

Categories: ${[...CATEGORIES].join(', ')}
Outcomes: ${[...OUTCOMES].join(', ')}
Events: ${[...EVENT_TYPES].join(', ')}
Model settings are limited to: ${[...SAFE_SETTINGS].join(', ')}.
Unset usage/cost fields remain unknown. No prompt, HTML, secret, credential, header or cookie fields are accepted.
Unset trace environment or omitted --file disables integration in normal replica runs.`;

const usage = (message) => new Error(`${message}\n${HELP}`);
const now = () => ({ at: new Date().toISOString(), monotonicNs: process.hrtime.bigint().toString() });
const id = () => randomUUID();

export function configFromEnv(env = process.env) {
  if (!env[ENV.file]) return null;
  if (!env[ENV.runId]) throw usage(`${ENV.runId} is required when tracing is enabled`);
  const config = {
    file: resolve(env[ENV.file]),
    runId: env[ENV.runId],
    parentSpanId: env[ENV.parent] || null,
    page: env[ENV.page] || null,
    templateFamily: env[ENV.template] || null,
    block: env[ENV.block] || null,
    viewport: env[ENV.viewport] ? Number(env[ENV.viewport]) : null,
    stage: env[ENV.stage] || null,
    attempt: env[ENV.attempt] ? Number(env[ENV.attempt]) : null,
    category: env[ENV.category] || null,
    tool: env[ENV.tool] || null,
    modelId: env[ENV.model] || null,
  };
  if (config.category && !CATEGORIES.has(config.category)) throw usage(`${ENV.category} must be one of ${[...CATEGORIES].join(', ')}`);
  if (config.viewport != null && (!Number.isInteger(config.viewport) || config.viewport < 1)) throw usage(`${ENV.viewport} must be a positive integer`);
  if (config.attempt != null && (!Number.isInteger(config.attempt) || config.attempt < 1)) throw usage(`${ENV.attempt} must be a positive integer`);
  return config;
}

export function toolIdentity(command, args = []) {
  const commandName = basename(command || 'tool');
  if (commandName === 'node' || commandName === 'node.exe') {
    if (args[0] === '-e' || args[0] === '-p') return `node ${args[0]}`;
    return basename(args[0] || 'node');
  }
  return commandName;
}

export function serializeSpan(span) {
  if (!span) return null;
  return {
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    dependsOnSpanIds: span.dependsOnSpanIds,
    startedAt: span.startedAt,
    startedMonotonicNs: span.startedMonotonicNs,
    context: span.context,
  };
}

export function restoreSpan(config, saved) {
  if (!config || !saved) return null;
  return {
    config,
    spanId: saved.spanId,
    parentSpanId: saved.parentSpanId,
    dependsOnSpanIds: saved.dependsOnSpanIds || [],
    startedAt: saved.startedAt,
    startedMonotonicNs: saved.startedMonotonicNs,
    context: saved.context || {},
  };
}

function assertSafeSetting(key, value) {
  if (!SAFE_SETTINGS.has(key) || /token|secret|auth|cookie|header|prompt|body|key/i.test(key)) {
    throw usage(`unsafe or unsupported model setting "${key}"`);
  }
  if (!/^[\w.-]{1,80}$/.test(String(value))) throw usage(`setting "${key}" must be a short scalar`);
}

function append(file, record) {
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, 'a', 0o600);
  try {
    const line = Buffer.from(`${JSON.stringify(record)}\n`);
    let offset = 0;
    while (offset < line.length) {
      offset += writeSync(fd, line, offset, line.length - offset, null);
    }
  } finally {
    closeSync(fd);
  }
}

function commonRecord(config, event, fields = {}) {
  const clock = now();
  return {
    schema_version: 1,
    event_id: id(),
    event,
    run_id: config.runId,
    at: clock.at,
    monotonic_ns: clock.monotonicNs,
    span_id: fields.spanId || null,
    parent_span_id: fields.parentSpanId ?? config.parentSpanId,
    depends_on_span_ids: fields.dependsOnSpanIds || [],
    page: fields.page ?? config.page,
    template_family: fields.templateFamily ?? config.templateFamily,
    block: fields.block ?? config.block,
    viewport: fields.viewport ?? config.viewport,
    stage: fields.stage ?? config.stage,
    attempt: fields.attempt ?? config.attempt,
    category: fields.category ?? config.category,
    tool: fields.tool ?? config.tool,
    model_id: fields.modelId ?? config.modelId,
    ...fields.extra,
  };
}

export function beginSpan(config, fields = {}) {
  if (!config) return null;
  const spanId = fields.spanId || id();
  const start = now();
  const settings = fields.modelSettings || {};
  for (const [key, value] of Object.entries(settings)) assertSafeSetting(key, value);
  append(config.file, {
    ...commonRecord(config, 'span_started', {
      ...fields,
      spanId,
      extra: {
        started_at: start.at,
        started_monotonic_ns: start.monotonicNs,
        model_settings: Object.keys(settings).length ? settings : null,
      },
    }),
  });
  return {
    config,
    spanId,
    parentSpanId: fields.parentSpanId ?? config.parentSpanId,
    dependsOnSpanIds: fields.dependsOnSpanIds || [],
    startedAt: start.at,
    startedMonotonicNs: start.monotonicNs,
    context: fields,
  };
}

export function endSpan(span, result = {}) {
  if (!span) return null;
  if (!OUTCOMES.has(result.outcome)) throw usage(`invalid span outcome "${result.outcome}"`);
  const end = now();
  const durationMs = Number((BigInt(end.monotonicNs) - BigInt(span.startedMonotonicNs)) / 1_000_000n);
  append(span.config.file, commonRecord(span.config, 'span_ended', {
    ...span.context,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    dependsOnSpanIds: span.dependsOnSpanIds,
    extra: {
      started_at: span.startedAt,
      ended_at: end.at,
      started_monotonic_ns: span.startedMonotonicNs,
      ended_monotonic_ns: end.monotonicNs,
      duration_ms: durationMs,
      outcome: result.outcome,
      ...(result.exitCode == null ? {} : { exit_code: result.exitCode }),
      ...(result.retries == null ? {} : { retries: result.retries }),
      ...(result.evidenceRefs?.length ? { evidence_refs: result.evidenceRefs } : {}),
      ...(result.usage || {}),
      ...(result.provenance || {}),
    },
  }));
  return durationMs;
}

export function recordEvent(config, type, fields = {}) {
  if (!config) return null;
  if (!EVENT_TYPES.has(type)) throw usage(`invalid event type "${type}"`);
  const extra = {
    ...(fields.reasonCode ? { reason_code: fields.reasonCode } : {}),
    ...(fields.triggerSpanId ? { trigger_span_id: fields.triggerSpanId } : {}),
    ...(fields.evidenceRefs?.length ? { evidence_refs: fields.evidenceRefs } : {}),
    ...(fields.provenance || {}),
    ...(fields.usage || {}),
  };
  append(config.file, commonRecord(config, type, {
    ...fields,
    extra,
  }));
  return true;
}

function readEvents(file) {
  const text = readFileSync(file, 'utf8');
  return text.split('\n').filter(Boolean).map((line, i) => {
    try { return JSON.parse(line); } catch (e) { throw new Error(`${file}:${i + 1}: invalid JSONL: ${e.message}`); }
  });
}

export function summarize(events) {
  const spans = new Map();
  for (const event of events) {
    if (!event.span_id) continue;
    const span = spans.get(event.span_id) || { spanId: event.span_id, dependsOn: [], start: null, end: null, stage: event.stage || 'unknown', category: event.category || 'unknown', tool: event.tool || null };
    if (event.event === 'span_started') {
      span.start = event;
      span.dependsOn = event.depends_on_span_ids || [];
    } else if (event.event === 'span_ended') span.end = event;
    spans.set(event.span_id, span);
  }
  const complete = [...spans.values()].filter((span) => span.start && span.end);
  const incomplete = [...spans.values()].filter((span) => !span.start || !span.end);
  const timedEvents = events.filter((event) => event.monotonic_ns != null);
  const startNs = timedEvents.length ? timedEvents.reduce((min, event) => BigInt(event.monotonic_ns) < min ? BigInt(event.monotonic_ns) : min, BigInt(timedEvents[0].monotonic_ns)) : null;
  const endNs = timedEvents.length ? timedEvents.reduce((max, event) => BigInt(event.monotonic_ns) > max ? BigInt(event.monotonic_ns) : max, BigInt(timedEvents[0].monotonic_ns)) : null;
  const wallMs = startNs == null ? null : Number((endNs - startNs) / 1_000_000n);
  const byStage = {};
  const byCategory = {};
  for (const span of complete) {
    const duration = Number(span.end.duration_ms);
    (byStage[span.stage] ||= []).push({ start: BigInt(span.start.monotonic_ns), end: BigInt(span.end.monotonic_ns) });
    (byCategory[span.category] ||= []).push({ start: BigInt(span.start.monotonic_ns), end: BigInt(span.end.monotonic_ns) });
    span.durationMs = duration;
    span.outcome = span.end.outcome;
  }
  const unionMs = (intervals) => {
    const sorted = intervals.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
    if (!sorted.length) return 0;
    let total = 0;
    let left = sorted[0].start;
    let right = sorted[0].end;
    for (const interval of sorted.slice(1)) {
      if (interval.start <= right) right = interval.end > right ? interval.end : right;
      else { total += Number((right - left) / 1_000_000n); left = interval.start; right = interval.end; }
    }
    return total + Number((right - left) / 1_000_000n);
  };
  const merged = (groups) => Object.fromEntries(Object.entries(groups).map(([key, intervals]) => [key, unionMs(intervals)]));
  const completeById = new Map(complete.map((span) => [span.spanId, span]));
  const memo = new Map();
  const visiting = new Set();
  function longest(span) {
    if (memo.has(span.spanId)) return memo.get(span.spanId);
    if (visiting.has(span.spanId)) throw new Error(`dependency cycle at span ${span.spanId}`);
    visiting.add(span.spanId);
    let previous = { startNs: BigInt(span.start.monotonic_ns), spanIds: [] };
    for (const dependencyId of span.dependsOn) {
      const dependency = completeById.get(dependencyId);
      if (!dependency) continue;
      const candidate = longest(dependency);
      if (candidate.startNs < previous.startNs) previous = candidate;
    }
    const path = { startNs: previous.startNs, endNs: BigInt(span.end.monotonic_ns), spanIds: [...previous.spanIds, span.spanId] };
    visiting.delete(span.spanId);
    memo.set(span.spanId, path);
    return path;
  }
  let criticalPath = { startNs: null, endNs: null, spanIds: [] };
  for (const span of complete) {
    const candidate = longest(span);
    if (criticalPath.endNs == null || candidate.endNs - candidate.startNs > criticalPath.endNs - criticalPath.startNs) criticalPath = candidate;
  }
  const roots = complete.filter((span) => {
    if (span.dependsOn.some((dependencyId) => completeById.has(dependencyId))) return false;
    return !complete.some((parent) => parent.spanId !== span.spanId
      && (span.start.parent_span_id === parent.spanId || span.end.parent_span_id === parent.spanId)
      && BigInt(parent.start.monotonic_ns) <= BigInt(span.start.monotonic_ns)
      && BigInt(parent.end.monotonic_ns) >= BigInt(span.end.monotonic_ns));
  });
  const missingDependencies = complete.some((span) => span.dependsOn.some((dependencyId) => !completeById.has(dependencyId)));
  const unlinkedRootsOverlap = roots.every((root, index) => roots.slice(index + 1).every((other) => {
    const rootStart = BigInt(root.start.monotonic_ns);
    const rootEnd = BigInt(root.end.monotonic_ns);
    const otherStart = BigInt(other.start.monotonic_ns);
    const otherEnd = BigInt(other.end.monotonic_ns);
    return rootStart <= otherEnd && otherStart <= rootEnd;
  }));
  const criticalPathComplete = complete.length > 0 && !missingDependencies && unlinkedRootsOverlap;
  const usageFields = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost'];
  const usage = Object.fromEntries(usageFields.map((key) => {
    const values = events.map((event) => event[key]).filter((value) => Number.isFinite(value));
    return [key, values.length ? values.reduce((sum, value) => sum + value, 0) : null];
  }));
  const outcomes = {};
  for (const span of complete) outcomes[span.outcome] = (outcomes[span.outcome] || 0) + 1;
  return {
    runId: events[0]?.run_id || null,
    wallMs,
    criticalPathMs: criticalPathComplete ? Number((criticalPath.endNs - criticalPath.startNs) / 1_000_000n) : null,
    criticalPathComplete,
    criticalPathSpanIds: criticalPathComplete ? criticalPath.spanIds : [],
    completedSpans: complete.length,
    incompleteSpans: incomplete.length,
    outcomes,
    stageWallMs: merged(byStage),
    categoryWallMs: merged(byCategory),
    spanWorkMs: complete.reduce((sum, span) => sum + span.durationMs, 0),
    usage,
    eventCounts: events.reduce((counts, event) => {
      counts[event.event] = (counts[event.event] || 0) + 1;
      return counts;
    }, {}),
  };
}

function parse(argv) {
  const [command, ...args] = argv;
  const options = { positionals: [], dependsOn: [], evidenceRefs: [], settings: {} };
  const values = new Map([
    ['--file', 'file'], ['--run-id', 'runId'], ['--parent', 'parentSpanId'], ['--span-id', 'spanId'],
    ['--page', 'page'], ['--template', 'templateFamily'], ['--block', 'block'], ['--viewport', 'viewport'],
    ['--stage', 'stage'], ['--attempt', 'attempt'], ['--category', 'category'], ['--tool', 'tool'],
    ['--model-id', 'modelId'], ['--outcome', 'outcome'], ['--exit-code', 'exitCode'], ['--retries', 'retries'],
    ['--input-tokens', 'inputTokens'], ['--output-tokens', 'outputTokens'], ['--cache-read-tokens', 'cacheReadTokens'],
    ['--cache-write-tokens', 'cacheWriteTokens'], ['--cost', 'cost'], ['--source-sha256', 'sourceSha256'],
    ['--source-revision', 'sourceRevision'], ['--skill-revision', 'skillRevision'],
    ['--deployed-revision', 'deployedRevision'], ['--gate-result', 'gateResult'],
    ['--type', 'type'], ['--reason-code', 'reasonCode'], ['--trigger-span-id', 'triggerSpanId'],
  ]);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--depends-on') {
    const value = args[++i];
    if (!value || value.startsWith('--')) throw usage('--depends-on needs a span id');
    options.dependsOn.push(value);
    } else if (arg === '--evidence') {
    const value = args[++i];
    if (!value || value.startsWith('--') || /[\u0000-\u001f]|(?:token|secret|password|authorization)=/i.test(value)) throw usage('--evidence needs a safe local artifact reference');
    options.evidenceRefs.push(value);
    }
    else if (arg === '--setting') {
      const setting = args[++i] || '';
      const index = setting.indexOf('=');
      if (index < 1) throw usage('--setting needs name=value');
      const key = setting.slice(0, index);
      const value = setting.slice(index + 1);
      assertSafeSetting(key, value);
      options.settings[key] = value;
    } else if (values.has(arg)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw usage(`${arg} needs a value`);
      const key = values.get(arg);
      options[key] = value;
    } else if (arg.startsWith('--')) throw usage(`unknown argument ${arg}`);
    else options.positionals.push(arg);
  }
  if (!['begin', 'end', 'event', 'report'].includes(command)) throw usage(`unknown command "${command || ''}"`);
  if (command === 'report') {
    if (options.positionals.length !== 0 || !options.file) throw usage('report needs --file <trace.jsonl>');
  } else {
    if (!options.file || !options.runId) throw usage(`${command} needs --file and --run-id`);
    if (options.positionals.length) throw usage(`${command} takes no positional arguments`);
  }
  if (command === 'begin' && (!options.stage || !CATEGORIES.has(options.category))) throw usage('begin needs --stage and a valid --category');
  if (command === 'end' && (!options.spanId || !OUTCOMES.has(options.outcome))) throw usage('end needs --span-id and a valid --outcome');
  if (command === 'event' && (!options.type || !EVENT_TYPES.has(options.type) || !options.stage)) throw usage('event needs --type, --stage');
  if (options.category != null && !CATEGORIES.has(options.category)) throw usage(`--category must be one of ${[...CATEGORIES].join(', ')}`);
  if (options.viewport != null && (!/^\d+$/.test(options.viewport) || Number(options.viewport) < 1)) throw usage('--viewport must be a positive integer');
  if (options.attempt != null && (!/^\d+$/.test(options.attempt) || Number(options.attempt) < 1)) throw usage('--attempt must be a positive integer');
  for (const key of ['exitCode', 'retries', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    if (options[key] != null && !/^\d+$/.test(options[key])) throw usage(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} must be a non-negative integer`);
  }
  if (options.cost != null && !/^\d+(?:\.\d+)?$/.test(options.cost)) throw usage('--cost must be a non-negative number');
  if (options.sourceSha256 != null && !/^[a-f0-9]{64}$/i.test(options.sourceSha256)) throw usage('--source-sha256 must be a SHA-256 hex digest');
  return { command, options };
}

function configFor(options) {
  const file = resolve(options.file);
  if (options.command !== 'begin' && !existsSync(file)) throw usage(`trace file does not exist: ${file}`);
  return {
    file,
    runId: options.runId,
    parentSpanId: options.parentSpanId || null,
    page: options.page || null,
    templateFamily: options.templateFamily || null,
    block: options.block || null,
    viewport: options.viewport == null ? null : Number(options.viewport),
    stage: options.stage || null,
    attempt: options.attempt ? Number(options.attempt) : null,
    category: options.category || null,
    tool: options.tool || null,
    modelId: options.modelId || null,
  };
}

function usageFields(options) {
  return {
    ...(options.inputTokens == null ? {} : { input_tokens: Number(options.inputTokens) }),
    ...(options.outputTokens == null ? {} : { output_tokens: Number(options.outputTokens) }),
    ...(options.cacheReadTokens == null ? {} : { cache_read_tokens: Number(options.cacheReadTokens) }),
    ...(options.cacheWriteTokens == null ? {} : { cache_write_tokens: Number(options.cacheWriteTokens) }),
    ...(options.cost == null ? {} : { cost: Number(options.cost) }),
  };
}

function provenanceFields(options) {
  return {
    ...(options.sourceSha256 ? { source_sha256: options.sourceSha256 } : {}),
    ...(options.sourceRevision ? { source_revision: options.sourceRevision } : {}),
    ...(options.skillRevision ? { skill_revision: options.skillRevision } : {}),
    ...(options.deployedRevision ? { deployed_revision: options.deployedRevision } : {}),
    ...(options.gateResult ? { gate_result: options.gateResult } : {}),
  };
}

function printReport(file) {
  const summary = summarize(readEvents(file));
  console.log([
    `trace report: run ${summary.runId || 'unknown'}`,
    `wall ${summary.wallMs == null ? 'unknown' : `${summary.wallMs}ms`}; critical path ${summary.criticalPathMs == null ? 'unknown (missing dependency edges)' : `${summary.criticalPathMs}ms`}`,
    `spans ${summary.completedSpans} complete, ${summary.incompleteSpans} incomplete; span work ${summary.spanWorkMs}ms (may overlap wall time)`,
    `stages ${JSON.stringify(summary.stageWallMs)}`,
    `categories ${JSON.stringify(summary.categoryWallMs)}`,
    `usage ${JSON.stringify(summary.usage)} (null means unavailable)`,
    `outcomes ${JSON.stringify(summary.outcomes)}; events ${JSON.stringify(summary.eventCounts)}`,
  ].join('\n'));
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    return 0;
  }
  try {
    const { command, options } = parse(argv);
    if (command === 'report') {
      printReport(resolve(options.file));
      return 0;
    }
    const config = configFor({ ...options, command });
    if (command === 'begin') {
      const span = beginSpan(config, {
        parentSpanId: options.parentSpanId,
        dependsOnSpanIds: options.dependsOn,
        page: options.page,
        templateFamily: options.templateFamily,
        block: options.block,
        viewport: options.viewport == null ? null : Number(options.viewport),
        stage: options.stage,
        attempt: options.attempt ? Number(options.attempt) : null,
        category: options.category,
        tool: options.tool,
        modelId: options.modelId,
        modelSettings: options.settings,
      });
      console.log(span.spanId);
      return 0;
    }
    if (command === 'end') {
      const events = readEvents(config.file);
      const start = events.find((event) => event.event === 'span_started' && event.span_id === options.spanId);
      if (!start) throw usage(`no start event for span ${options.spanId}`);
      if (events.some((event) => event.event === 'span_ended' && event.span_id === options.spanId)) throw usage(`span ${options.spanId} already ended`);
      const span = {
        config: { ...config, parentSpanId: start.parent_span_id },
        spanId: options.spanId,
        parentSpanId: start.parent_span_id,
        dependsOnSpanIds: start.depends_on_span_ids || [],
        startedAt: start.started_at,
        startedMonotonicNs: start.started_monotonic_ns,
        context: {
          page: start.page,
          templateFamily: start.template_family,
          block: start.block,
          viewport: start.viewport,
          stage: start.stage,
          attempt: start.attempt,
          category: start.category,
          tool: start.tool,
          modelId: start.model_id,
        },
      };
      endSpan(span, {
        outcome: options.outcome,
        exitCode: options.exitCode == null ? null : Number(options.exitCode),
        retries: options.retries == null ? null : Number(options.retries),
        evidenceRefs: options.evidenceRefs,
        usage: usageFields(options),
        provenance: provenanceFields(options),
      });
      return 0;
    }
    recordEvent(config, options.type, {
      parentSpanId: options.parentSpanId,
      dependsOnSpanIds: options.dependsOn,
      page: options.page,
      templateFamily: options.templateFamily,
      block: options.block,
      viewport: options.viewport == null ? null : Number(options.viewport),
      stage: options.stage,
      attempt: options.attempt ? Number(options.attempt) : null,
      category: options.category,
      tool: options.tool,
      modelId: options.modelId,
      reasonCode: options.reasonCode,
      triggerSpanId: options.triggerSpanId,
      evidenceRefs: options.evidenceRefs,
      provenance: provenanceFields(options),
      usage: usageFields(options),
    });
    return 0;
  } catch (error) {
    console.error(error.message || String(error));
    return error.message?.includes('Usage:') ? 125 : 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) process.exitCode = main();
