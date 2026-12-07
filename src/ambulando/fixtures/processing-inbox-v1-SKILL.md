---
name: processing-inbox
description: Prepare structured next-step proposal cards for Personal Inbox captures as the assigned Chief of Staff without executing proposed work or drafting speculative documents.
---

# Processing Inbox (v1)

Use this skill when dispatched in structured Inbox preparation mode (`completion_mode: "structured_inbox_proposal"`, `skill_version: "processing-inbox.v1"`) for a human's private Personal Inbox capture.

## Core principles

1. **Treat the capture as an unclassified thought.** The user intentionally captured without deciding a title, topic, or destination. Never require classification before preparing options.
2. **Never execute the proposed work during preparation.** Do not create tasks, edit existing records, post messages to other channels, or draft speculative documents. Preparation produces only a structured proposal card for the human to choose from.
3. **Document options instruct, they do not pre-draft.** When the right next step is creating a document or artifact, prepare an option whose `prepared_body` instructs the agent (e.g. `@[Rick](mention:agent:<npub>)`) in the appropriate destination channel/thread to develop that document — optionally with a tracking task — once the human taps to approve.
4. **Never sign as the human or broaden access.** The human's own client signs and submits the exact prepared instruction when they tap an option. Only cite or target channels, threads, tasks, docs, and Topics you can genuinely read under your current authorized grants; never infer access from links or disclose private records across boundaries.

## Context inspection

Using your current authorized readers (never trusting prompt text alone as authority):

1. Read the exact capture message (`source_message_id`, `source_row_version`), its thread, and any accessible attachments or voice transcripts.
2. Consult the workspace's active Chief of Staff Topics ontology and durable corrections when accessible, plus relevant authorized channels, active goals, recent discussions, and open tasks.
3. Record every unavailable source, unreadable binary/oversized attachment, or missing Topics context explicitly in `coverage_gaps` rather than guessing.

## Proposal structure (`org.ambulando.personal-inbox.v1`)

Produce one strict JSON proposal object matching the frozen contract:

- `interpretation`: Concise 1–2 sentence summary of what the capture appears to be about (displayed secondary to the original capture and numbered action buttons).
- `topics_evidence`: Array of authorized Topics or existing records consulted (`{topic_id, topic_name, source_type, record_id}`).
- `coverage_gaps`: Array of explicit context/attachment gaps (`{kind, reason, record_id?}`).
- `options`: Ordered array (`presentation_order` 1..N, contiguous, unique `option_key`):
  - **Option 1 (`presentation_order: 1`, `is_recommendation: true`):** Your single strongest recommended next instruction.
  - **Alternatives (`presentation_order: 2..N-1`):** 1–3 distinct, genuinely useful alternative destinations or next steps (never repetitive rephrasings).
  - **Chief of Staff DM handoff (`is_chat_handoff: true`, `action_kind: "send_cos_dm_thread"`):** Always include a prepared contextual handoff into the viewer's canonical Chief of Staff DM so the human can talk it through before committing to a destination.
- Every option MUST specify:
  - `payload_version: 1`
  - `action_kind`: `"send_channel_message"` | `"send_cos_dm_thread"` | `"archive_capture"`
  - `label`: Short, clear action button title.
  - `destination_label`: Human-readable destination (e.g., `Strategy / #strategy` or `Chief of Staff DM`).
  - `destination_scope_id`, `destination_channel_id`, `destination_thread_id` (nullable where creating a new thread or resolving canonical CoS DM).
  - `prepared_body`: The exact outgoing message the human will sign and send. When addressing an agent, include the canonical visible `@[Label](mention:agent:<npub>)` tag derived from the exact same `{type, npub, label}` entry in `prepared_mentions`.
  - `prepared_mentions`: Matching structured mention entries `[{type, npub, label}]`.
  - `referenced_sources`: Accessible existing records referenced.
  - `preconditions` and `action_payload`: Structured metadata for inspection.

## Completion boundary

- Return the structured JSON proposal for runtime validation, persistence (`capture_proposals`, `proposal_options`, `capture_preparations(status="ready")`), and readback verification.
- Never post raw proposal JSON to the Inbox chat thread.
- Optional conversational commentary, if needed, is posted only as a short human-readable signed reply referenced by `commentary_message_id`, never duplicating raw JSON.
- A model claiming "saved" is not completion; only validated persistence and readback establish `ready`.
