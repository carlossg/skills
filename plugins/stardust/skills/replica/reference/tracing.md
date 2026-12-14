# Replica run tracing

Tracing is opt-in. If `STARDUST_REPLICA_TRACE_FILE` is unset, `run-bg.mjs`
does not write trace data and its normal behavior is unchanged. For a traced
run, write only under `stardust/.work/replica/runs/<run-id>/`; `.work/` is
ignored by default. Never place a trace in the skill source or archive checkout.

## Run setup

Create a run manifest beside the trace with the source and skill revisions,
runtime/browser and dependency versions, the explicit URL roster and source
hashes, capture-run identity, configuration, target branch/namespace if
approved, and cold/warm state. Do not copy model prompts, secrets, cookies,
headers, or source HTML into it. Record the resolved model identifier and safe
settings from runtime metadata; if the host does not expose them, record
`unknown`, not an alias inferred from Auto mode. A cost or token value that
cannot be observed is unknown, not zero.

Set these variables in the isolated migration project:

```sh
export STARDUST_REPLICA_TRACE_FILE="stardust/.work/replica/runs/<run-id>/trace.jsonl"
export STARDUST_REPLICA_TRACE_RUN_ID="<run-id>"
export STARDUST_REPLICA_TRACE_PAGE="<page-slug>"
export STARDUST_REPLICA_TRACE_TEMPLATE="<family-or-unknown>"
export STARDUST_REPLICA_TRACE_STAGE="<stage>"
export STARDUST_REPLICA_TRACE_CATEGORY="<agent|browser|cpu|network_wait|human_wait|tool>"
export STARDUST_REPLICA_TRACE_ATTEMPT="1"
```

`run-bg.mjs` records queue and instrument spans with wall-clock and monotonic
timestamps, outcome, exit code, gate retry lines, and the
script basename. It does not record command arguments. Set `STARDUST_REPLICA_TRACE_BLOCK`,
`STARDUST_REPLICA_TRACE_VIEWPORT`, `STARDUST_REPLICA_TRACE_TOOL`, and
`STARDUST_REPLICA_TRACE_MODEL` when known. A caller may set
`STARDUST_REPLICA_TRACE_PARENT_ID` to correlate a background job with its
agent span.

For model, agent, and human-wait work, explicitly bracket the step:

```sh
SPAN=$(node stardust/scripts/replica/trace.mjs begin \
  --file "$STARDUST_REPLICA_TRACE_FILE" --run-id "$STARDUST_REPLICA_TRACE_RUN_ID" \
  --stage prototype_authoring --category agent --page home --template landing \
  --tool agent --model-id "<resolved-id-or-unknown>" --depends-on "<prior-span-id>")
node stardust/scripts/replica/trace.mjs end \
  --file "$STARDUST_REPLICA_TRACE_FILE" --run-id "$STARDUST_REPLICA_TRACE_RUN_ID" \
  --span-id "$SPAN" --outcome completed --evidence stardust/prototypes/home-proposed.html
```

Pass only safe generation settings (`temperature`, `top_p`, `top_k`,
`max_tokens`, `max_output_tokens`, `reasoning_effort`, `seed`, `context_window`,
`provider`). Usage and cost flags are optional. `trace.mjs` rejects other
setting keys and never accepts prompt text.

## Stage and finding coverage

Use the following stage names where applicable; keep live extraction and
archive replay separate, and never attribute archived capture time to live
extraction:

| Work | Stage examples | Category |
|---|---|---|
| Roster discovery, extraction, typing, archetype selection, sibling probes | `discovery`, `live_extraction`, `archive_replay`, `typing`, `archetype_selection`, `sibling_variance` | agent, browser, or cpu |
| Foundation, prototype authoring, fresh reference capture, compare and correction | `foundation`, `prototype_authoring`, `reference_capture`, `prototype_compare`, `diagnosis`, `correction` | agent, browser, or cpu |
| Schema, encoder/importer, block JS/CSS, round-trip and editability | `schema`, `content_encoder`, `importer`, `block_js`, `block_css`, `roundtrip`, `editability` | agent, browser, or cpu |
| First archetype delivery and gate | `archetype_deploy`, `archetype_preview`, `archetype_published_gate` | agent, network_wait, browser, or cpu |
| Sibling generation and delivery | `sibling_generation`, `sibling_validation`, `upload`, `preview`, `publish`, `propagation_wait`, `deployed_compare` | agent, network_wait, browser, or cpu |
| Shared fix and acceptance | `shared_block_fix`, `regate`, `human_wait` | agent, browser, cpu, or human_wait |

Each event carries run/span/parent IDs, page, family, block, viewport, stage,
attempt, tool/model identity when observable, outcome and artifact references.
Use explicit `--depends-on` edges for sequential work; use the same parent and
no dependency edge for concurrent work. The report computes wall time from the
overall monotonic interval, unions overlapping intervals by stage/category,
and does not present summed worker time as wall time. It reports a critical
path only from recorded dependency edges; if dependencies are missing, treat
the reported longest chain as incomplete and do not claim a critical path.

Record a `finding` and its evidence reference before a fix; link the `fix`
event to the triggering span with `--trigger-span-id`; record the follow-up
gate result. Record `retry`, `noop`, `regression`, capture failures, and
accepted residuals explicitly. A no-op is still an edit attempt. Preserve the
existing gate thresholds, stage-specific criteria, iteration caps, and
background concurrency. The local EDS harness is not a deployed verdict.

For each article candidate, record variance evidence before confirming a
family or reusing its encoder. Record the first deployed archetype result
before sibling generation. After a shared-block fix, list and re-gate every
affected page. Include source hashes and generated/deployed revisions in
provenance; link screenshots, diffs, gate summaries and content artifacts by
local paths, not by embedding their contents.

The final report uses:

```sh
node stardust/scripts/replica/trace.mjs report --file "$STARDUST_REPLICA_TRACE_FILE"
```

It reports wall and critical-path duration, overlapping stage/category time,
outcomes, event counts, and only observable token/cache/cost totals. Compare
one-time foundation/archetype work with sibling marginal work. A single run is
an initial baseline, not a statistically reliable speedup result. Estimate
automation savings from measured bottlenecks and define a controlled repeat
comparison before claiming improvement.
