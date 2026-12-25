# Mains PYQ Vault (UPSC & UPPSC, 2018–2026)

Cloud-only single-page Mains PYQ browser & Gemini VA Pill generator (vanilla HTML/CSS/JS, CA Vault Editorial UI) hosted on GitHub Pages at `https://akshitt.github.io/pyq-vault/`, backed by its own dedicated `pyq-vault-proxy` Cloudflare Worker (`worker/`).

## File Map
- `index.html` (~1.32 MB, single-page app): complete UI, CSS tokens, 5-paper → 25-subject → 68-topic `SYLLABUS_GRAPH`, `PYQ_BANK` (1,199 Qs), `VA_BANK` (4,796 pills: 4 per Q), mobile browser detection (`data-device="mobile"`), client-side Info Bank/VA scouring engine, and Gemini VA popup. **Do not `read_file` in full** — inspect targeted sections or patch via Python script.
- `manifest.webmanifest`, `sw.js`, `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png`, `favicon.ico`, `screenshots/{wide,narrow}.png`: installable **online-only** PWA assets (`orientation: "any"`, `id: "/pyq-vault/"`, shortcut `#search`, Chrome Richer Install screenshots). `sw.js` performs zero CacheStorage writes and actively purges legacy `pyq-vault-*` caches on `activate`, while `index.html` exposes Settings → **Install App**, an iOS Add-to-Home-Screen modal, and an **Update ready → Reload** toast.
- `Info_Banks/` (~54 KB, 6 UTF-8 `.md` files): anchored reference compendia fetched live by the Gemini VA popup (`INDEX.md`, `GS1_Info_Bank.md`, `GS2_Info_Bank.md`, `GS3_Info_Bank.md`, `GS4_Info_Bank.md`, `UP_State_Info_Bank.md`).
- `.nojekyll` (empty): prevents Jekyll processing on GitHub Pages.
- `worker/`: dedicated Cloudflare Worker (`pyq-vault-proxy`) deployed at `https://pyq-vault-proxy.cinespace.workers.dev` (`index.js`, `wrangler.toml`, `lib/pyq_va.js`, `lib/pyq_rsi_db.js`, `migrations/0001_pyq_rsi.sql`, `migrations/0002_decisions_and_search_logs.sql`).

## Data & Browser State
- **`PYQ_BANK`:** array of `{ id, ex, yr, pr, p, tid, qn, mk, q }` (UPSC 2018–2026 + UPPSC 2021–2025).
- **`VA_BANK`:** map `qid -> [ [tag, title, source, body], ... ]` where `tag` is `I | S | W` and `[[...]]` renders amber gem pills.
- **`Info_Banks/*.md`:** sectioned with `## [GSx-Sxx] Heading` anchors; fetched live via `./Info_Banks/<file>` and cached in memory per session.
- **`localStorage` keys:**
  - `mains_pyq_vault_v1`: `{ attempted, notes, theme }`
  - `mains_pyq_vault_ai_v1`: array of saved 10-pill Gemini VA sets (max 60; included in Backup/Import JSON).

## Gemini VA API, 3-Layer RSI & Ephemeral Images
- **Full RSI design doc (for LLM coders):** see [RSI_ARCHITECTURE.md](./RSI_ARCHITECTURE.md) and live inspect endpoint `GET https://pyq-vault-proxy.cinespace.workers.dev/api/pyq/rsi/inspect`.
- **Storage:** Cloudflare D1 (`pyq-vault-rsi`, SQLite + FTS5) bound as `PYQ_DB` on `pyq-vault-proxy`; exact repeats return instantaneously with preserved `liked` pills, `vN` version badge, generation/decision model metadata, and Decisions API scores (`rsi_score`, `rsi_taste`, `rsi_hl`, `rsi_anchor`, `rank_source`).
- **Silent Search Telemetry (LLM coder only):** every vault search (`#searchInput`, debounced 1.4s + Enter/blur/pagehide) and AI generation/cache hit is silently logged in D1 `search_logs` with zero UI indicators. Inspect via `GET /api/pyq/search-logs` or `GET /api/pyq/rsi/inspect`.
- **Endpoints:** `POST /api/pyq/va-pills-stream` (NDJSON live streaming, `auto|levelup|fresh`, optional ephemeral `imageBase64`), `POST /api/pyq/va-pills` (batch fallback with Decisions ranking), `POST /api/pyq/feedback`, `POST /api/pyq/session-close`, `POST /api/pyq/search-log`, `GET /api/pyq/search-logs`, `GET /api/pyq/rsi/inspect`, `GET /api/pyq/rsi/export`, `GET /api/pyq/config`.
- **Model:** `gemini-helium` (`Low` default, `Med` toggle inside popup).
- **Feedback & UX:** minimal Like heart icon per card (closing popup marks unliked neutral pills `disliked` after `>=2s` dwell or `>=1` like), circular **Level Up** button locks liked pills and regenerates only unliked slots, and optional screenshot/image attach/paste/drop (compressed client-side, never saved).

## Run, Verify & Deploy
- **Cloud app:** `https://akshitt.github.io/pyq-vault/`
- **JS syntax check (Windows PowerShell 5.1):**
  ```powershell
  @'
  import re, pathlib
  html = pathlib.Path('index.html').read_text(encoding='utf-8')
  pathlib.Path('check.js').write_text('\n'.join(re.findall(r'<script[^>]*>([\s\S]*?)</script>', html)), encoding='utf-8')
  '@ | python -
  node --check check.js; Remove-Item check.js
  ```
- **Deploy frontend:** `git push origin main` (GitHub Pages auto-builds `main` root).
- **Deploy worker:** from `worker/`, run `npx wrangler deploy`. Set the Gemini secret once with `npx wrangler secret put GEMINI_API_KEY --name pyq-vault-proxy`.

## Edit Recipes & Gotchas
- **No shortcut labels in UI:** never display keyboard shortcut keys verbatim in visible text, badges, placeholders, tips, or tooltips.
- **Keep `index.html` single-source:** do not keep duplicate copies of the 1.2 MB HTML file in the repo.
- **Windows shell:** default `python` is 3.9 (`py -3.11` available); use `@' ... '@ | python -` instead of inline quoted `-c`, and `;` instead of `&&` in PS 5.1.
