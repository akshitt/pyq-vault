# RSI Architecture — Mains PYQ Vault (Cloudflare D1 + FTS5 + Gemini Helium)

Invisible, compounding **3-layer Recursive Self-Improvement (RSI)** engine for UPSC/UPPSC Mains Value-Addition pills (`2 Intro · 2 Stat · 2 WF`), plus ephemeral screenshot/image input. Designed so any LLM coder can audit, debug, or evolve the loop straight from GitHub.

## Live Audit & Storage
- **Worker repo:** `akshitt/pyq-vault` (`worker/index.js`, `worker/wrangler.toml`, `worker/lib/pyq_va.js`, `worker/lib/pyq_rsi_db.js`, `worker/migrations/0001_pyq_rsi.sql`)
- **Frontend repo:** `akshitt/pyq-vault` (`index.html`)
- **Cloudflare D1 DB:** `pyq-vault-rsi` (binding `PYQ_DB`)
- **Live Inspect Endpoint:** `GET https://pyq-vault-proxy.cinespace.workers.dev/api/pyq/rsi/inspect`
- **Full Dataset Export:** `GET https://pyq-vault-proxy.cinespace.workers.dev/api/pyq/rsi/export`

## Dataflow
```mermaid
flowchart LR
    U[Topic / Ephemeral Image] --> Q{Exact text match in D1?}
    Q -- Yes & mode=auto --> HIT["Instant D1 hit (<100ms)<br/>Liked pills preserved + vN badge"]
    Q -- No / mode=levelup --> FTS["D1 FTS5 (<5ms)<br/>• Cross-topic Memory (<=4)<br/>• Liked Few-Shots (1 I / 1 S / 1 W)<br/>• Disliked Anti-patterns (<=2)<br/>• Active Taste Playbook"]
    FTS --> GEM["Gemini Helium Low (default)<br/>NDJSON stream (~2–3.8s)"]
    GEM --> UI["Popup Grid (Like heart icon only)"]
    GEM -. "ctx.waitUntil (0ms)" .-> SAVE[(D1 pyq_topics + pyq_pills + FTS5)]
    UI -- "Tap Like" --> FB["POST /api/pyq/feedback<br/>status = 'liked'"]
    UI -- "Close popup / new query" --> CL["POST /api/pyq/session-close<br/>(keepalive) neutral -> 'disliked'"]
    FB -. "Every 5 new likes (bg)" .-> DIST["distillTastePlaybook()<br/>Helium Med -> rsi_profile"]
    DIST --> PLAY[(rsi_profile + rsi_distill_log)]
```

## Database Schema (`worker/migrations/0001_pyq_rsi.sql` + `0002_decisions_and_search_logs.sql`)
1. `pyq_topics`: canonical `norm_query` (UNIQUE), `display_query`, `scope`, `version` (`v1 -> v2 -> ...`), `hit_count`, `last_model`, `last_thinking_level`, `last_decision_model`, `avg_rsi_score`, timestamps.
2. `pyq_pills`: individual pills (`id`, `topic_id`, `version`, `slot_idx 0..5`, `tag`, `role`, `title`, `source`, `confidence`, `body`, `model`, `thinking_level`, `rsi_score`, `decision_model`, `rsi_taste`, `rsi_hl`, `rsi_anchor`, `rank_source: 'user'|'decisions'|'model'`, `status: 'neutral'|'liked'|'disliked'`, `is_active`, `created_at`, `feedback_at`). Indexed on `(is_active, status, rsi_score DESC)` so top user-liked and Decisions-ranked entries are prioritized for FTS5 reuse.
3. `pyq_pills_fts`: SQLite **FTS5** virtual table (`tokenize = 'porter unicode61'`) over `(pill_id, query_text, title, source, body)`.
4. `rsi_profile`: singleton (`id = 1`) holding `playbook_version`, `playbook_text`, `likes_at_last_distill`, `total_likes`, `total_dislikes`, `total_runs`.
5. `rsi_distill_log`: append-only audit log of every distilled Taste Playbook revision, including `model` and `thinking_level`.
6. `search_logs`: silent background telemetry table logging every vault search (`vault_search`) and AI generation/cache hit (`ai_popup`, `ai_levelup`, `ai_image`, `ai_batch`) with `query`, `norm_query`, `scope`, `result_count`, `cache_hit`, `model`, `thinking_level`, `decision_model`, `has_image`, `created_at`. Never displayed in the UI; read via `GET /api/pyq/search-logs` or `GET /api/pyq/rsi/export`.

## Core Algorithms
1. **FTS5 Sanitization & Memory Weighting (`retrieveRsiContext`):**
   - Query tokens are lowercased, stopword-filtered, double-quoted, and joined with `OR` (max 8 terms) to prevent FTS5 syntax errors.
   - Cross-topic memory selects up to **4 active non-disliked pills** from *other* topics, ordering `status = 'liked'` ahead of `neutral` then `bm25()`.
2. **Tag-Balanced Dynamic Few-Shots:**
   - Selects up to **3 `liked` pills** (1 `I`, 1 `S`, 1 `W`), preferring FTS5 relevance to the current topic and falling back to most recent `liked` per tag.
   - Also injects up to **2 most recent `disliked` pills** as negative anti-patterns.
3. **Selective Level-Up (`mode: 'levelup'`):**
   - Locks all `liked` pills in their exact `slot_idx` positions (`0..5`).
   - Sends only the remaining `K = 6 - lockedCount` unliked slot specs to Gemini Helium, marks old unliked pills `is_active = 0` (implicit `disliked` if still `neutral`), inserts replacement pills at `version = prev + 1`, and renders a subtle `vN` badge in the header when `version > 1`.
4. **Implicit Close-to-Dislike Guardrail:**
   - On popup close, `pagehide`, or switching to a new query, `flushImplicitDislikes()` fires `POST /api/pyq/session-close` with `keepalive: true` **only if** the user liked ≥1 pill in that run **or** viewed the completed pills for `>= 2000ms`.
   - Server SQL updates `WHERE id IN (...) AND status = 'neutral'` so a liked pill is never overwritten.
5. **Background Taste Playbook Distillation (`distillTastePlaybook`):**
   - Triggered inside `ctx.waitUntil()` whenever `total_likes >= 5` and `(total_likes - likes_at_last_distill) >= 5`.
   - Compares up to 18 recent `liked` vs 18 recent `disliked` pills on `gemini-helium` (`thinkingLevel: "medium"`) and outputs **6–8 imperative bullet rules** (≤150 words) appended dynamically via `buildSystemInstruction(playbookText)`.
6. **Dataset-Weighted Decisions API Ranking (`gemini-decision-2`):**
   - Overfetches `needed + 4` candidates (capped at 12) during `/api/pyq/va-pills-stream` and scores each pill as its NDJSON line finishes; pills scoring `>= 3.8/5` stream immediately while lower candidates wait in a slot-balanced reserve pool.
   - When dataset refs exist (`Info_Banks` excerpts, D1 `memoryPills`, or `existingPills` curated sources), **50%** of the score weights dataset membership & fidelity (`dataset_fit` score `0.35` + `dataset_match` noul `0.15`), followed by `taste` (`0.25`), `hl` (`0.15`), and `anchor` (`0.10`). Without dataset refs, it falls back to `taste` (`0.50`) + `hl` (`0.25`) + `anchor` (`0.25`).
7. **Ephemeral Multimodal Image Flow:**
   - Client compresses attached/pasted/dropped images via `<canvas>` (max `1400px`, JPEG `0.82`) strictly in JS memory (never written to `localStorage`).
   - Worker forwards `inline_data` directly to Gemini (`streamGenerateContent?alt=sse`) and **never stores image bytes or URLs** in D1, logs, or GitHub.
   - Generated text pills are persisted under the user's text query (or `Image: <pill 1 title>` if text was blank).

## API Contract Summary
| Method & Path | Purpose |
| :--- | :--- |
| `POST /api/pyq/va-pills-stream` | NDJSON live stream (`auto` instant D1 hit with stored models/scores, `levelup` selective slots, `fresh`, optional `imageBase64`, Decisions scoring) |
| `POST /api/pyq/va-pills` | Non-streaming JSON fallback with identical RSI & Decisions ranking logic |
| `POST /api/pyq/feedback` | Toggle pill `liked` / `neutral` / `disliked` (updates `rank_source`); triggers background distillation every 5 likes |
| `POST /api/pyq/session-close` | Batch implicit-dislike for unliked `neutral` pills |
| `POST /api/pyq/search-log` | Silent background logger for vault searches (returns 202, zero UI surface) |
| `GET /api/pyq/search-logs` | Read-only recent + top aggregated search entries (`?limit=&source=`) for LLM coders |
| `GET /api/pyq/rsi/inspect` | Read-only profile, counts, top ranked pills, recent/top searches, recent topics & playbook distill log |
| `GET /api/pyq/rsi/export` | Full JSON backup download (`pyq_vault_rsi_dataset.json`, including `searchLogs`) |
