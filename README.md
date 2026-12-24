# Mains PYQ Vault (UPSC & UPPSC, 2018–2026)

Cloud-only single-page Mains PYQ browser & Gemini VA Pill generator (vanilla HTML/CSS/JS, CA Vault Editorial UI) hosted on GitHub Pages at `https://akshitt.github.io/pyq-vault/`, reusing the `cinespace-proxy` Cloudflare Worker (`GEMINI_API_KEY` secret) for Gemini Helium (Medium) calls.

## File Map
- `index.html` (~1.26 MB, single-page app): complete UI, CSS tokens, 5-paper → 25-subject → 68-topic `SYLLABUS_GRAPH`, `PYQ_BANK` (1,199 Qs), `VA_BANK` (4,796 pills: 4 per Q), client-side Info Bank/VA scouring engine, and Gemini VA popup. **Do not `read_file` in full** — inspect targeted sections or patch via Python script.
- `Info_Banks/` (~54 KB, 6 UTF-8 `.md` files): anchored reference compendia fetched live by the Gemini VA popup (`INDEX.md`, `GS1_Info_Bank.md`, `GS2_Info_Bank.md`, `GS3_Info_Bank.md`, `GS4_Info_Bank.md`, `UP_State_Info_Bank.md`).
- `.nojekyll` (empty): prevents Jekyll processing on GitHub Pages.
- Backend proxy (in `akshitt/CineSpace`): `worker/index.js` + `worker/lib/pyq_va.js` deployed at `https://cinespace-proxy.cinespace.workers.dev`.

## Data & Browser State
- **`PYQ_BANK`:** array of `{ id, ex, yr, pr, p, tid, qn, mk, q }` (UPSC 2018–2026 + UPPSC 2021–2025).
- **`VA_BANK`:** map `qid -> [ [tag, title, source, body], ... ]` where `tag` is `I | S | W` and `[[...]]` renders amber gem pills.
- **`Info_Banks/*.md`:** sectioned with `## [GSx-Sxx] Heading` anchors; fetched live via `./Info_Banks/<file>` and cached in memory per session.
- **`localStorage` keys:**
  - `mains_pyq_vault_v1`: `{ attempted, notes, theme }`
  - `mains_pyq_vault_ai_v1`: array of saved 10-pill Gemini VA sets (max 60; included in Backup/Import JSON).

## Gemini VA API Integration
- **Endpoints:** `POST /api/pyq/va-pills-stream` (NDJSON live streaming), `POST /api/pyq/va-pills` (batch fallback), and `GET /api/pyq/config` on `https://cinespace-proxy.cinespace.workers.dev` (same Worker secret `GEMINI_API_KEY` as CineSpace).
- **Model:** `gemini-helium` with `thinkingLevel: "low"` (`Helium · Low`).
- **Output:** **6 distinct VA pills** streamed one-by-one (`2×I` Intro, `2×S` Stat, `2×W` Way Forward) with a single clean yellow source pill (e.g., `16th FC`, no bracketed `[GS2-S05]` anchors or clutter).
- **Caching:** preloads `Info_Banks/*.md` on popup open; caches repeat queries in `mains_pyq_vault_ai_cache_v1` (Regenerate bypasses cache).
- **Permanent Instructions:** enforced server-side in `akshitt/CineSpace/worker/lib/pyq_va.js` (`PYQ_VA_SYSTEM_INSTRUCTION`).
- **Web Verify toggle:** off by default; when enabled, sends `useWebSearch: true` to attach Google Search grounding.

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
- **Deploy worker (only if changing prompt/route):** clone `akshitt/CineSpace`, edit `worker/lib/pyq_va.js` or `worker/index.js`, run `npx wrangler deploy` inside `worker/`.

## Edit Recipes & Gotchas
- **No shortcut labels in UI:** never display keyboard shortcut keys verbatim in visible text, badges, placeholders, tips, or tooltips.
- **Keep `index.html` single-source:** do not keep duplicate copies of the 1.2 MB HTML file in the repo.
- **Windows shell:** default `python` is 3.9 (`py -3.11` available); use `@' ... '@ | python -` instead of inline quoted `-c`, and `;` instead of `&&` in PS 5.1.
