// Mains PYQ Vault Cloudflare Worker Proxy
// Holds GEMINI_API_KEY strictly as a Worker secret (`wrangler secret put GEMINI_API_KEY`).
// Never commit real secrets to git or wrangler.toml, and never leak them in logs/responses.

import {
  PYQ_PROMPT_VERSION,
  SLOT_SPEC,
  buildSystemInstruction,
  buildPyqVaPrompt,
  normalizeSinglePill,
  parseNdjsonPills,
  normalizePyqVaResult
} from './lib/pyq_va.js';
import {
  normalizeQuery,
  makePillId,
  getExactTopicSet,
  retrieveRsiContext,
  persistGeneratedRun,
  recordPillFeedback,
  recordSessionCloseDislikes,
  distillTastePlaybook,
  logSearchEntry,
  getSearchLogs,
  inspectRsiState,
  exportRsiDataset
} from './lib/pyq_rsi_db.js';

const AVAILABLE_MODELS = [
  { id: 'gemini-helium', label: 'Gemini Helium (Fast, default)' },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Frontier balanced)' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Deepest reasoning)' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (Workhorse)' }
];

const DEFAULT_MODEL = 'gemini-helium';
const DEFAULT_DECISION_MODEL = 'gemini-decision-2';
const RSI_CANDIDATE_OVERFETCH = 4; // e.g., 6 needed -> generate 10 candidates
const RSI_FAST_THRESHOLD = 3.8; // pills scoring >= 3.8 (out of 5) stream immediately!
const RSI_DECISION_WEIGHTS_DATASET = {
  datasetFit: 0.35,   // 1-5 rubric: fidelity to Info Bank excerpts / Memory Bank / dataset committees & quotes
  datasetMatch: 0.15, // noul (0-1 -> 0-5): explicit source/anchor belongs to our dataset
  taste: 0.25,        // 1-5 rubric: liked exemplars & RSI Taste Playbook
  hl: 0.15,           // 1-5 rubric: [[highlight]] phrase sharpness
  anchor: 0.10        // noul (0-1 -> 0-5): concrete verifiable anchor
}; // Total weight on dataset membership & fidelity = 0.50 (50%)
const RSI_DECISION_WEIGHTS_FALLBACK = {
  taste: 0.50,
  hl: 0.25,
  anchor: 0.25
};

const RATE_LIMITS = {
  gemini: { windowMs: 10 * 60 * 1000, max: 20 },
  write: { windowMs: 10 * 60 * 1000, max: 60 },
  searchLog: { windowMs: 10 * 60 * 1000, max: 300 },
  read: { windowMs: 10 * 60 * 1000, max: 180 }
};
const rateBuckets = new Map();

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const configured = String(env?.ALLOWED_ORIGIN || 'https://akshitt.github.io').trim();
  const allowed =
    !origin ||
    origin === configured ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

  return {
    'Access-Control-Allow-Origin': allowed ? (origin || configured) : configured,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'Content-Disposition',
    Vary: 'Origin'
  };
}

function redactSecrets(message, env) {
  let out = String(message || 'Internal error');
  const secret = String(env?.GEMINI_API_KEY || '').trim();
  if (secret) out = out.split(secret).join('[redacted]');
  return out;
}

function jsonResponse(payload, status, corsHeaders) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders
    }
  });
}

async function readJsonBody(request) {
  const text = await request.text();
  if (!text || !text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON request body.');
    err.statusCode = 400;
    throw err;
  }
}

function checkRateLimit(request, bucketName) {
  const cfg = RATE_LIMITS[bucketName] || RATE_LIMITS.read;
  const ip = request.headers.get('CF-Connecting-IP') || 'anon';
  const key = `${bucketName}:${ip}`;
  const now = Date.now();

  if (rateBuckets.size > 1000) {
    for (const [k, v] of rateBuckets) {
      if (now > v.resetAt) rateBuckets.delete(k);
    }
  }

  const entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + cfg.windowMs });
    return true;
  }
  if (entry.count >= cfg.max) return false;
  entry.count += 1;
  return true;
}

function resolveThinkingLevel(value, fallback = 'low') {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'high' || v === 'medium' || v === 'low' || v === 'minimal') return v;
  return fallback;
}

function extractText(candidate) {
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => typeof p?.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('\n')
    .trim();
}

function extractCitations(candidate) {
  const chunks = candidate?.groundingMetadata?.groundingChunks;
  if (!Array.isArray(chunks)) return [];
  const seen = new Set();
  const out = [];
  for (const chunk of chunks) {
    const web = chunk?.web;
    if (!web?.uri || !/^https?:\/\//i.test(web.uri)) continue;
    const key = web.uri.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let source = '';
    try { source = new URL(web.uri).hostname.replace(/^www\./, ''); } catch { source = ''; }
    out.push({ title: String(web.title || source || 'Source').trim(), url: web.uri, source });
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeImage(imageBase64, mimeType) {
  let raw = String(imageBase64 || '').trim();
  let mime = typeof mimeType === 'string' && mimeType.startsWith('image/') ? mimeType : 'image/jpeg';
  const match = raw.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (match) {
    mime = match[1];
    raw = match[2];
  }
  raw = raw.replace(/\s+/g, '');
  if (raw.length < 64) {
    const err = new Error('Screenshot image data is required.');
    err.statusCode = 400;
    throw err;
  }
  return { data: raw, mimeType: mime };
}

async function callGemini(env, model, body, thinkingLevel = null) {
  const apiKey = String(env?.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('GEMINI_API_KEY secret is not configured on the pyq-vault-proxy Worker.');
    err.statusCode = 500;
    throw err;
  }
  const safeModel = AVAILABLE_MODELS.some((m) => m.id === model)
    ? model
    : (env?.DEFAULT_MODEL || DEFAULT_MODEL);

  const buildPayload = (withThinking) => {
    if (!withThinking || !thinkingLevel) return body;
    return {
      ...body,
      generationConfig: {
        ...(body.generationConfig || {}),
        thinkingConfig: { thinkingLevel }
      }
    };
  };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(Boolean(thinkingLevel))),
      signal: AbortSignal.timeout(55000)
    });
  } catch (err) {
    const outErr = new Error(
      err?.name === 'TimeoutError'
        ? 'Gemini request timed out. Try again or switch to Gemini Helium.'
        : `Network error calling Gemini API: ${redactSecrets(err?.message, env)}`
    );
    outErr.statusCode = 504;
    throw outErr;
  }
  let data = await res.json().catch(() => null);

  // Gracefully retry once without thinkingConfig if a model variant rejects it
  if (!res.ok && thinkingLevel && res.status === 400 && /thinking/i.test(data?.error?.message || '')) {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(false)),
      signal: AbortSignal.timeout(55000)
    });
    data = await res.json().catch(() => null);
  }

  if (!res.ok) {
    const rawMsg = data?.error?.message || `Gemini API returned ${res.status}`;
    const err = new Error(redactSecrets(rawMsg, env));
    err.statusCode = res.status === 429 ? 429 : (res.status === 401 || res.status === 403 ? 401 : 502);
    throw err;
  }
  const candidate = data?.candidates?.[0];
  if (!candidate) {
    const reason = data?.promptFeedback?.blockReason || 'No candidate returned';
    const err = new Error(`Gemini did not return an analysis (${reason}).`);
    err.statusCode = 502;
    throw err;
  }
  return { candidate, model: safeModel };
}

async function callGeminiDecisions(env, input, questions, model = null) {
  const apiKey = String(env?.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY missing');
  const safeModel = String(model || env?.DECISION_MODEL || DEFAULT_DECISION_MODEL).trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/decisions?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: safeModel, input, questions }),
    signal: AbortSignal.timeout(8000)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(redactSecrets(data?.error?.message || `Decisions API ${res.status}`, env));
  }
  return { answers: data?.answers || {}, usage: data?.usage || { output_tokens: 0 }, model: safeModel };
}

function buildDatasetContext(infoBankExcerpts, existingPills, rsiContext) {
  const refs = Array.isArray(infoBankExcerpts)
    ? infoBankExcerpts.slice(0, 4).map((ex, i) => {
        const heading = String(ex?.heading || '').trim().slice(0, 100);
        const text = String(ex?.text || '').trim().slice(0, 1200);
        if (!heading && !text) return '';
        return `[R${i + 1}] ${heading}\n${text}`.trim();
      }).filter(Boolean)
    : [];

  const memLines = Array.isArray(rsiContext?.memoryPills)
    ? rsiContext.memoryPills.slice(0, 4).map((p, i) =>
        `${i + 1}. (${p.tag}/${p.role}) ${p.title}${p.source ? ` [${p.source}]` : ''}: ${String(p.body || '').slice(0, 180)}`
      )
    : [];

  const seenSources = new Set();
  const vaSources = [];
  if (Array.isArray(existingPills)) {
    for (const p of existingPills) {
      const src = String(p?.source || '').replace(/\s*\[(?:GS\d|UP)-S\d+\]/gi, '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!src) continue;
      const key = src.toLowerCase();
      if (seenSources.has(key)) continue;
      seenSources.add(key);
      vaSources.push(src);
      if (vaSources.length >= 12) break;
    }
  }

  const sections = [];
  if (refs.length) {
    sections.push(`OUR DATASET — INFO BANK EXCERPTS (HIGHEST PRIORITY):\n${refs.join('\n\n')}`);
  }
  if (memLines.length) {
    sections.push(`OUR DATASET — MEMORY BANK (PRIOR VERIFIED PILLS):\n${memLines.join('\n')}`);
  }
  if (vaSources.length) {
    sections.push(`OUR DATASET — CURATED VA BANK SOURCES:\n${vaSources.join('; ')}`);
  }

  return {
    hasDatasetRefs: sections.length > 0,
    refCount: refs.length,
    memoryCount: memLines.length,
    vaSourceCount: vaSources.length,
    text: sections.join('\n\n')
  };
}

function getLikedExamples(rsiContext, limit = 5) {
  const list = rsiContext?.likedFewShots || rsiContext?.likedSamples || [];
  return Array.isArray(list) ? list.slice(0, limit) : [];
}

function buildRsiDecisionQuestions(prefix, label, hasDatasetRefs) {
  const tasteScale = {
    '1': 'Weak, generic, or matches disliked patterns.',
    '2': 'Below average, somewhat plain or vague.',
    '3': 'Solid exam-ready pill.',
    '4': 'Strong, crisp, well-anchored, topper-grade.',
    '5': 'Exceptional, juicy highlights, strongly matches user likes & playbook.'
  };
  const datasetScale = {
    '1': 'Ignores our dataset completely; generic/unsourced or cites unrelated outside sources despite matching dataset material.',
    '2': 'Weak/tangential link to our dataset; relies mostly on outside or generic material.',
    '3': 'Partial alignment (standard constitutional/institutional source not specifically highlighted in our dataset).',
    '4': 'Clear dataset alignment — cites a committee, report, verdict, thinker quote, metric, or source (incl. standard abbreviations) present in OUR DATASET.',
    '5': 'Direct, faithful dataset match — draws a specific quote, committee recommendation, figure, exemplar, or anchor directly from our Info Bank excerpts or Memory Bank.'
  };

  const questions = {};
  if (hasDatasetRefs) {
    questions[`${prefix}dataset_fit`] = {
      type: 'score',
      instructions: `Rate how faithfully ${label} draws its source, committee, report, thinker quote, statistic, or exemplar from OUR DATASET (Info Bank excerpts, Memory Bank pills, or curated VA Bank sources, recognizing standard abbreviations like 2nd ARC, 16th FC, NCRWC, ES 2025-26).`,
      criteria: datasetScale
    };
    questions[`${prefix}dataset_match`] = {
      type: 'noul',
      instructions: `Does ${label}'s primary source, committee recommendation, quote, figure, or named anchor actually belong to OUR DATASET (Info Bank excerpts, Memory Bank pills, or curated VA Bank sources)?`
    };
  }
  questions[`${prefix}taste`] = {
    type: 'score',
    instructions: `Rate ${label} from 1 to 5 on how strongly it matches the user's liked examples and RSI taste playbook (penalize disliked patterns and generic fluff).`,
    criteria: tasteScale
  };
  questions[`${prefix}anchor`] = {
    type: 'noul',
    instructions: `Does ${label} cite a concrete, verifiable anchor (statistic, Article, SC verdict, committee, Budget/Survey metric, or named case study)?`
  };
  questions[`${prefix}hl`] = {
    type: 'score',
    instructions: `Rate the [[double bracket]] highlight phrases in ${label} from 1 (mundane/generic words) to 5 (sharp, memorable, examiner-magnet phrases).`,
    criteria: tasteScale
  };
  return questions;
}

function computeWeightedRsiScore(answers, prefix, hasDatasetRefs) {
  const taste = Number(answers?.[`${prefix}taste`]?.score ?? 3);
  const anchorProb = Number(answers?.[`${prefix}anchor`]?.noul ?? 0.5);
  const hl = Number(answers?.[`${prefix}hl`]?.score ?? 3);

  if (hasDatasetRefs) {
    const datasetFit = Number(answers?.[`${prefix}dataset_fit`]?.score ?? 3);
    const datasetProb = Number(answers?.[`${prefix}dataset_match`]?.noul ?? 0.5);
    const w = RSI_DECISION_WEIGHTS_DATASET;
    const rsiScore = Number((
      datasetFit * w.datasetFit +
      (datasetProb * 5) * w.datasetMatch +
      taste * w.taste +
      hl * w.hl +
      (anchorProb * 5) * w.anchor
    ).toFixed(3));
    return {
      rsiScore,
      rsiTaste: taste,
      rsiHl: hl,
      rsiAnchor: Number(anchorProb.toFixed(3)),
      datasetFit,
      datasetProb: Number(datasetProb.toFixed(3)),
      inDataset: datasetProb >= 0.5 || datasetFit >= 4
    };
  }

  const w = RSI_DECISION_WEIGHTS_FALLBACK;
  const rsiScore = Number((
    taste * w.taste +
    hl * w.hl +
    (anchorProb * 5) * w.anchor
  ).toFixed(3));
  return {
    rsiScore,
    rsiTaste: taste,
    rsiHl: hl,
    rsiAnchor: Number(anchorProb.toFixed(3)),
    datasetFit: null,
    datasetProb: null,
    inDataset: null
  };
}

async function scoreSinglePillWithRsiDecisions(env, query, pill, rsiContext, datasetCtx = null) {
  const likedLines = getLikedExamples(rsiContext, 5)
    .map((p, i) => `${i + 1}. (${p.tag}) ${p.title}: ${String(p.body || '').slice(0, 140)}`).join('\n');
  const dislikedLines = (rsiContext?.dislikedSamples || []).slice(0, 4)
    .map((p, i) => `${i + 1}. (${p.tag}) ${p.title}: ${String(p.body || '').slice(0, 140)}`).join('\n');
  const hasDatasetRefs = Boolean(datasetCtx?.hasDatasetRefs);

  const inputText = [
    `EXAM QUERY: ${query || 'Uploaded exam question image'}`,
    hasDatasetRefs ? datasetCtx.text : '',
    rsiContext?.playbookText ? `USER TASTE PLAYBOOK (RSI):\n${String(rsiContext.playbookText).slice(0, 800)}` : '',
    likedLines ? `USER LIKED EXAMPLES:\n${likedLines}` : '',
    dislikedLines ? `USER DISLIKED EXAMPLES (AVOID):\n${dislikedLines}` : '',
    `CANDIDATE PILL:\n(${pill.tag}/${pill.role}) ${pill.title}${pill.source ? ` [${pill.source}]` : ''}: ${pill.body}`
  ].filter(Boolean).join('\n\n');

  const questions = buildRsiDecisionQuestions('', 'this candidate pill', hasDatasetRefs);
  const { answers, model } = await callGeminiDecisions(env, inputText, questions);
  return { ...computeWeightedRsiScore(answers, '', hasDatasetRefs), decisionModel: model };
}

function selectBalancedTopPills(scoredCandidates, neededSlots) {
  const remaining = [...scoredCandidates].sort((a, b) => b.rsiScore - a.rsiScore);
  const used = new Set();
  const selected = [];
  // First pass: pick highest-scoring candidate matching each requested tag/role
  for (const slotSpec of neededSlots) {
    const idx = remaining.findIndex((c) => !used.has(c._cid) && c.tag === slotSpec.tag);
    if (idx !== -1) {
      const picked = remaining[idx];
      used.add(picked._cid);
      selected.push({ ...picked, slot_idx: slotSpec.slot, tag: slotSpec.tag, role: slotSpec.role });
    }
  }
  // Second pass: backfill any unmatched slots with highest remaining scores
  if (selected.length < neededSlots.length) {
    const filledSlots = new Set(selected.map((p) => p.slot_idx));
    for (const slotSpec of neededSlots) {
      if (filledSlots.has(slotSpec.slot)) continue;
      const fallback = remaining.find((c) => !used.has(c._cid));
      if (!fallback) break;
      used.add(fallback._cid);
      selected.push({ ...fallback, slot_idx: slotSpec.slot, tag: slotSpec.tag, role: slotSpec.role });
    }
  }
  return selected.sort((a, b) => a.slot_idx - b.slot_idx).map(({ _cid, ...rest }) => rest);
}

async function rankCandidatesWithRsiDecisions(env, query, candidates, neededSlots, rsiContext, datasetCtx = null) {
  if (!Array.isArray(candidates) || candidates.length === 0) return { pills: [], ranked: false };
  if (candidates.length <= neededSlots.length) {
    return {
      pills: neededSlots.map((slotSpec, i) => ({ ...candidates[i], slot_idx: slotSpec.slot, tag: slotSpec.tag, role: slotSpec.role })),
      ranked: false
    };
  }
  try {
    const likedLines = getLikedExamples(rsiContext, 6)
      .map((p, i) => `${i + 1}. (${p.tag}) ${p.title}: ${String(p.body || '').slice(0, 140)}`).join('\n');
    const dislikedLines = (rsiContext?.dislikedSamples || []).slice(0, 5)
      .map((p, i) => `${i + 1}. (${p.tag}) ${p.title}: ${String(p.body || '').slice(0, 140)}`).join('\n');
    const candLines = candidates
      .map((c, i) => `[C${i}] (${c.tag}/${c.role}) ${c.title}${c.source ? ` [${c.source}]` : ''}: ${c.body}`)
      .join('\n');
    const hasDatasetRefs = Boolean(datasetCtx?.hasDatasetRefs);

    const inputText = [
      `EXAM QUERY: ${query || 'Uploaded exam question image'}`,
      hasDatasetRefs ? datasetCtx.text : '',
      rsiContext?.playbookText ? `USER TASTE PLAYBOOK (RSI):\n${String(rsiContext.playbookText).slice(0, 900)}` : '',
      likedLines ? `USER LIKED EXAMPLES:\n${likedLines}` : '',
      dislikedLines ? `USER DISLIKED EXAMPLES (AVOID):\n${dislikedLines}` : '',
      `CANDIDATE PILLS TO RATE:\n${candLines}`
    ].filter(Boolean).join('\n\n');

    const questions = {};
    candidates.forEach((_, i) => {
      Object.assign(questions, buildRsiDecisionQuestions(`c${i}_`, `candidate [C${i}]`, hasDatasetRefs));
    });

    const { answers, model } = await callGeminiDecisions(env, inputText, questions);
    const scored = candidates.map((c, i) => ({
      ...c,
      _cid: i,
      ...computeWeightedRsiScore(answers, `c${i}_`, hasDatasetRefs),
      decisionModel: model,
      rankSource: 'decisions'
    }));
    const winners = selectBalancedTopPills(scored, neededSlots);
    return { pills: winners, ranked: true, decisionModel: model, evaluatedCount: candidates.length, datasetWeighted: hasDatasetRefs };
  } catch {
    // Graceful fallback: take first neededSlots.length candidates without breaking generation
    return {
      pills: neededSlots.map((slotSpec, i) => ({
        ...candidates[i],
        slot_idx: slotSpec.slot,
        tag: slotSpec.tag,
        role: slotSpec.role
      })),
      ranked: false
    };
  }
}

export default {
  async fetch(request, env, ctx) {
    const cors = getCorsHeaders(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // --- PYQ Vault Gemini Value-Addition (VA) Pills + 3-Layer D1 RSI ---
      if (request.method === 'GET' && pathname === '/api/pyq/config') {
        return jsonResponse({
          ok: true,
          service: 'pyq-vault-gemini',
          hasGeminiKey: Boolean(String(env?.GEMINI_API_KEY || '').trim()),
          hasRsiDb: Boolean(env?.PYQ_DB),
          defaultModel: 'gemini-helium',
          defaultThinkingLevel: 'low',
          streaming: true,
          multimodalImage: true,
          availableModels: AVAILABLE_MODELS,
          promptVersion: PYQ_PROMPT_VERSION,
          pillCount: 6,
          decisionRanking: {
            model: String(env?.DECISION_MODEL || DEFAULT_DECISION_MODEL),
            fastThreshold: RSI_FAST_THRESHOLD,
            weightsWithDataset: RSI_DECISION_WEIGHTS_DATASET,
            weightsFallback: RSI_DECISION_WEIGHTS_FALLBACK
          },
          instructionRules: [
            '6-pill toolkit: 2 Intro (I) · 2 Stat (S) · 2 Way Forward (W)',
            'Model: Gemini Helium (Low default / Med optional · live streaming)',
            '3-layer RSI: D1 FTS5 memory bank · dynamic liked few-shots · auto-distilled Taste Playbook',
            'Ephemeral image/screenshot input: never saved to D1 or disk'
          ]
        }, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/pyq/rsi/inspect') {
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const state = await inspectRsiState(env.PYQ_DB);
        return jsonResponse(state, 200, cors);
      }

      if (request.method === 'GET' && pathname === '/api/pyq/rsi/export') {
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const dump = await exportRsiDataset(env.PYQ_DB);
        return new Response(JSON.stringify(dump, null, 2), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="pyq_vault_rsi_dataset.json"',
            'Cache-Control': 'no-store',
            ...cors
          }
        });
      }

      if (request.method === 'POST' && pathname === '/api/pyq/search-log') {
        if (!checkRateLimit(request, 'searchLog')) {
          return jsonResponse({ error: 'Rate limit reached.' }, 429, cors);
        }
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const body = await readJsonBody(request);
        const query = String(body?.query || '').trim();
        if (query.length < 2) {
          return jsonResponse({ ok: true, skipped: true }, 202, cors);
        }
        const scope = String(body?.scope || 'ALL').trim().toUpperCase().slice(0, 16) || 'ALL';
        const source = String(body?.source || 'vault_search').trim().slice(0, 32) || 'vault_search';
        const resultCount = body?.resultCount;
        const p = logSearchEntry(env.PYQ_DB, {
          query,
          scope,
          source,
          resultCount,
          cacheHit: 0,
          hasImage: 0
        }).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(p);
        else await p;
        return jsonResponse({ ok: true }, 202, cors);
      }

      if (request.method === 'GET' && pathname === '/api/pyq/search-logs') {
        if (!checkRateLimit(request, 'read')) {
          return jsonResponse({ error: 'Rate limit reached.' }, 429, cors);
        }
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const limit = Number(url.searchParams.get('limit') || 100);
        const source = String(url.searchParams.get('source') || '').trim();
        const logs = await getSearchLogs(env.PYQ_DB, { limit, source });
        return jsonResponse(logs, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/pyq/feedback') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const body = await readJsonBody(request);
        const pillId = String(body?.pillId || '').trim();
        const status = String(body?.status || 'neutral').trim().toLowerCase();
        if (!pillId || !['liked', 'neutral', 'disliked'].includes(status)) {
          return jsonResponse({ error: 'Valid pillId and status (liked|neutral|disliked) required.' }, 400, cors);
        }
        const res = await recordPillFeedback(env.PYQ_DB, pillId, status);
        if (res.notFound) {
          return jsonResponse({ ok: false, error: 'Pill not found.' }, 404, cors);
        }
        if (res.shouldDistill && ctx?.waitUntil) {
          ctx.waitUntil(
            distillTastePlaybook(env, env.PYQ_DB, callGemini).catch(() => {})
          );
        }
        return jsonResponse(res, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/pyq/session-close') {
        if (!checkRateLimit(request, 'write')) {
          return jsonResponse({ error: 'Rate limit reached. Please wait a moment.' }, 429, cors);
        }
        if (!env?.PYQ_DB) {
          return jsonResponse({ ok: false, error: 'PYQ_DB D1 binding is not configured.' }, 503, cors);
        }
        const body = await readJsonBody(request);
        const ids = Array.isArray(body?.unlikedPillIds) ? body.unlikedPillIds : [];
        const res = await recordSessionCloseDislikes(env.PYQ_DB, ids);
        return jsonResponse(res, 200, cors);
      }

      if (request.method === 'POST' && pathname === '/api/pyq/va-pills-stream') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Gemini rate limit reached. Please wait a few minutes.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const query = String(body?.query || '').trim();
        const hasImage = Boolean(body?.imageBase64 && String(body.imageBase64).trim().length > 64);
        if (!hasImage && query.length < 2) {
          return jsonResponse({ error: 'Enter a topic/question or attach an image.' }, 400, cors);
        }

        let img = null;
        if (hasImage) {
          img = normalizeImage(body.imageBase64, body?.imageMimeType);
          if (img.data.length > 3500000) {
            return jsonResponse({ error: 'Image too large. Please attach a smaller screenshot.' }, 413, cors);
          }
        }

        const scope = String(body?.paperHint || 'AUTO').trim().toUpperCase();
        const mode = ['auto', 'levelup', 'fresh'].includes(String(body?.mode || 'auto').toLowerCase())
          ? String(body?.mode || 'auto').toLowerCase()
          : 'auto';
        const useWebSearch = Boolean(body?.useWebSearch);
        const normQuery = query.length >= 2 ? normalizeQuery(query, scope) : '';

        // 1. Exact-match instant D1 hit (<100ms) for text-only auto searches
        if (env?.PYQ_DB && mode === 'auto' && !useWebSearch && !hasImage && normQuery) {
          const hit = await getExactTopicSet(env.PYQ_DB, normQuery).catch(() => null);
          if (hit && hit.pills.length) {
            const hitModel = hit.topic.last_model || hit.pills[0]?.model || 'gemini-helium';
            const hitThinking = hit.topic.last_thinking_level || hit.pills[0]?.thinkingLevel || 'low';
            const hitDecisionModel = hit.topic.last_decision_model || hit.pills.find((p) => p.decisionModel)?.decisionModel || '';
            if (ctx?.waitUntil) {
              ctx.waitUntil(
                logSearchEntry(env.PYQ_DB, {
                  query,
                  normQuery,
                  source: 'ai_popup',
                  scope,
                  resultCount: hit.pills.length,
                  cacheHit: 1,
                  model: hitModel,
                  thinkingLevel: hitThinking,
                  decisionModel: hitDecisionModel,
                  hasImage: 0
                }).catch(() => {})
              );
            }
            const payload = JSON.stringify({
              type: 'cache_hit',
              topic: {
                id: hit.topic.id,
                query: hit.topic.display_query,
                scope: hit.topic.scope,
                version: Number(hit.topic.version || 1),
                hitCount: Number(hit.topic.hit_count || 1)
              },
              pills: hit.pills,
              model: hitModel,
              thinkingLevel: hitThinking,
              decisionModel: hitDecisionModel,
              promptVersion: PYQ_PROMPT_VERSION
            }) + '\n';
            return new Response(payload, {
              status: 200,
              headers: {
                'Content-Type': 'application/x-ndjson; charset=utf-8',
                'Cache-Control': 'no-store',
                ...cors
              }
            });
          }
        }

        const apiKey = String(env?.GEMINI_API_KEY || '').trim();
        if (!apiKey) {
          return jsonResponse({ error: 'GEMINI_API_KEY secret is not configured.' }, 500, cors);
        }

        // 2. Selective Level-Up resolution (keep liked pills locked, upgrade only unliked slots)
        let existingTopic = null;
        let lockedPills = [];
        let weakPills = [];
        let neededSlots = SLOT_SPEC;
        let nextVersion = 1;
        let isLevelUpRun = false;

        if (env?.PYQ_DB && mode === 'levelup' && normQuery) {
          const current = await getExactTopicSet(env.PYQ_DB, normQuery, { bumpHit: false }).catch(() => null);
          if (current && current.pills.length) {
            existingTopic = current.topic;
            nextVersion = Number(current.topic.version || 1) + 1;
            const reqLocked = new Set(
              (Array.isArray(body?.lockedPillIds) ? body.lockedPillIds : []).map((x) => String(x || '').trim())
            );
            lockedPills = current.pills.filter((p) => reqLocked.has(p.id) || p.status === 'liked');
            const lockedSlotSet = new Set(lockedPills.map((p) => Number(p.slot_idx)));
            weakPills = current.pills.filter((p) => !lockedSlotSet.has(Number(p.slot_idx)));
            neededSlots = SLOT_SPEC.filter((s) => !lockedSlotSet.has(s.slot));

            if (neededSlots.length === 0) {
              const hitModel = current.topic.last_model || current.pills[0]?.model || 'gemini-helium';
              const hitThinking = current.topic.last_thinking_level || current.pills[0]?.thinkingLevel || 'low';
              const hitDecisionModel = current.topic.last_decision_model || current.pills.find((p) => p.decisionModel)?.decisionModel || '';
              if (ctx?.waitUntil) {
                ctx.waitUntil(
                  logSearchEntry(env.PYQ_DB, {
                    query,
                    normQuery,
                    source: 'ai_levelup',
                    scope,
                    resultCount: current.pills.length,
                    cacheHit: 1,
                    model: hitModel,
                    thinkingLevel: hitThinking,
                    decisionModel: hitDecisionModel,
                    hasImage: 0
                  }).catch(() => {})
                );
              }
              const payload = JSON.stringify({
                type: 'cache_hit',
                topic: {
                  id: current.topic.id,
                  query: current.topic.display_query,
                  scope: current.topic.scope,
                  version: Number(current.topic.version || 1),
                  hitCount: Number(current.topic.hit_count || 1)
                },
                pills: current.pills,
                model: hitModel,
                thinkingLevel: hitThinking,
                decisionModel: hitDecisionModel,
                promptVersion: PYQ_PROMPT_VERSION
              }) + '\n';
              return new Response(payload, {
                status: 200,
                headers: {
                  'Content-Type': 'application/x-ndjson; charset=utf-8',
                  'Cache-Control': 'no-store',
                  ...cors
                }
              });
            }
            isLevelUpRun = true;
          }
        } else if (env?.PYQ_DB && normQuery) {
          const current = await getExactTopicSet(env.PYQ_DB, normQuery, { bumpHit: false }).catch(() => null);
          if (current) {
            existingTopic = current.topic;
            nextVersion = Number(current.topic.version || 1) + 1;
          }
        }

        // 3. Retrieve 3-layer RSI context (<5ms from D1 FTS5)
        const rsiContext = env?.PYQ_DB
          ? await retrieveRsiContext(env.PYQ_DB, query, existingTopic?.id || null).catch(() => null)
          : null;

        const thinkingLevel = resolveThinkingLevel(body?.thinkingLevel, 'low');
        const requestedModel = String(body?.modelOverride || 'gemini-helium').trim();
        const safeModel = AVAILABLE_MODELS.some((m) => m.id === requestedModel)
          ? requestedModel
          : 'gemini-helium';

        const levelUpSpec = isLevelUpRun ? { neededSlots, lockedPills, weakPills } : null;
        const useRsiRank = body?.useRsiRank !== false;
        const datasetCtx = buildDatasetContext(body?.infoBankExcerpts, body?.existingPills, rsiContext);
        const candidateCount = useRsiRank
          ? Math.min(12, neededSlots.length + RSI_CANDIDATE_OVERFETCH)
          : neededSlots.length;
        const userPrompt = buildPyqVaPrompt({
          query,
          paperHint: scope,
          infoBankExcerpts: body?.infoBankExcerpts,
          existingPills: body?.existingPills,
          useWebSearch,
          hasImage,
          rsiContext,
          levelUpSpec,
          candidateCount
        });

        const parts = img
          ? [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: userPrompt }]
          : [{ text: userPrompt }];

        const geminiPayload = {
          systemInstruction: { parts: [{ text: buildSystemInstruction(rsiContext?.playbookText || '') }] },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: isLevelUpRun ? 0.48 : 0.38,
            maxOutputTokens: candidateCount > 6 ? 3200 : (neededSlots.length <= 3 ? 1800 : 2400),
            thinkingConfig: { thinkingLevel }
          },
          ...(useWebSearch ? { tools: [{ google_search: {} }] } : {})
        };

        const streamUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
        let upstream = await fetch(streamUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(geminiPayload),
          signal: AbortSignal.timeout(55000)
        });

        if (!upstream.ok && upstream.status === 400) {
          const errText = await upstream.text().catch(() => '');
          if (/thinking/i.test(errText)) {
            delete geminiPayload.generationConfig.thinkingConfig;
            upstream = await fetch(streamUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(geminiPayload),
              signal: AbortSignal.timeout(55000)
            });
          } else {
            return jsonResponse({ error: redactSecrets(errText || `Gemini error ${upstream.status}`, env) }, 502, cors);
          }
        }

        if (!upstream.ok || !upstream.body) {
          const errText = await upstream.text().catch(() => '');
          return jsonResponse({ error: redactSecrets(errText || `Gemini error ${upstream.status}`, env) }, 502, cors);
        }

        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const stream = new ReadableStream({
          async start(controller) {
            const send = (obj) => {
              controller.enqueue(encoder.encode(JSON.stringify(obj) + '\n'));
            };
            send({
              type: 'meta',
              version: nextVersion,
              isLevelUp: isLevelUpRun,
              neededCount: neededSlots.length,
              lockedPills: lockedPills.map((p) => ({ ...p, version: nextVersion, status: 'liked' })),
              playbookVersion: Number(rsiContext?.playbookVersion || 0)
            });

            const reader = upstream.body.getReader();
            let sseBuf = '';
            let textBuf = '';
            let candidateCountSeen = 0;
            let emittedCount = 0;
            let fastEmittedCount = 0;
            let decisionsUsed = false;
            let activeDecisionModel = '';
            const remainingSlots = [...neededSlots];
            const emittedPills = [];
            const reservePool = [];
            const pendingScorers = [];
            let citations = [];
            let searchQueries = [];

            const tryClaimSlot = (pillTag) => {
              let idx = remainingSlots.findIndex((s) => s.tag === pillTag);
              if (idx === -1) return null;
              return remainingSlots.splice(idx, 1)[0];
            };

            const emitPill = (pill, slotSpec, isFast = false) => {
              const fullPill = { ...pill, slot_idx: slotSpec.slot, tag: slotSpec.tag, role: slotSpec.role };
              emittedPills.push(fullPill);
              send({ type: 'pill', slotIdx: slotSpec.slot, index: emittedCount, pill: fullPill });
              emittedCount += 1;
              if (isFast) fastEmittedCount += 1;
            };

            const scheduleScore = (pillObj) => {
              const task = (async () => {
                if (!useRsiRank) {
                  const slot = tryClaimSlot(pillObj.tag) || remainingSlots.shift();
                  if (slot) emitPill({ ...pillObj, model: safeModel, thinkingLevel, rsiScore: null, rankSource: 'model' }, slot, true);
                  return;
                }
                let scoreObj = null;
                try {
                  scoreObj = await scoreSinglePillWithRsiDecisions(env, query, pillObj, rsiContext, datasetCtx);
                  decisionsUsed = true;
                  if (scoreObj?.decisionModel) activeDecisionModel = scoreObj.decisionModel;
                } catch {
                  scoreObj = null;
                }
                const score = scoreObj ? scoreObj.rsiScore : null;
                const scored = {
                  ...pillObj,
                  model: safeModel,
                  thinkingLevel,
                  rsiScore: score,
                  rsiTaste: scoreObj ? scoreObj.rsiTaste : null,
                  rsiHl: scoreObj ? scoreObj.rsiHl : null,
                  rsiAnchor: scoreObj ? scoreObj.rsiAnchor : null,
                  datasetFit: scoreObj?.datasetFit ?? null,
                  datasetProb: scoreObj?.datasetProb ?? null,
                  inDataset: scoreObj?.inDataset ?? null,
                  decisionModel: scoreObj?.decisionModel || '',
                  rankSource: scoreObj ? 'decisions' : 'model'
                };
                // Fast-path: immediately stream high-scoring pills matching an open slot!
                if (score !== null && score >= RSI_FAST_THRESHOLD && remainingSlots.length > 0) {
                  const slot = tryClaimSlot(scored.tag);
                  if (slot) {
                    emitPill(scored, slot, true);
                    return;
                  }
                }
                // Otherwise hold in reserve pool until all candidates finish
                reservePool.push(scored);
              })();
              pendingScorers.push(task);
            };

            const flushCompleteLines = (final = false) => {
              const lines = textBuf.split(/\r?\n/);
              textBuf = final ? '' : (lines.pop() || '');
              for (const rawLine of lines) {
                const t = rawLine.trim().replace(/^```(?:json|ndjson)?/i, '').replace(/```$/, '').trim();
                if (!t || !t.startsWith('{') || !t.endsWith('}')) continue;
                try {
                  const obj = JSON.parse(t);
                  if (candidateCountSeen >= candidateCount) continue;
                  const fallbackSlot = neededSlots[candidateCountSeen % neededSlots.length];
                  const norm = normalizeSinglePill(obj, fallbackSlot.slot, null);
                  if (norm) {
                    candidateCountSeen += 1;
                    scheduleScore({
                      id: makePillId(),
                      version: nextVersion,
                      status: 'neutral',
                      ...norm
                    });
                  }
                } catch { /* wait for valid JSON line */ }
              }
            };

            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                sseBuf += decoder.decode(value, { stream: true });
                const events = sseBuf.split(/\r?\n\r?\n/);
                sseBuf = events.pop() || '';
                for (const ev of events) {
                  for (const line of ev.split(/\r?\n/)) {
                    if (!line.startsWith('data:')) continue;
                    const dataStr = line.slice(5).trim();
                    if (!dataStr || dataStr === '[DONE]') continue;
                    let chunk;
                    try { chunk = JSON.parse(dataStr); } catch { continue; }
                    const cand = chunk?.candidates?.[0];
                    const respParts = cand?.content?.parts;
                    if (Array.isArray(respParts)) {
                      for (const pt of respParts) {
                        if (typeof pt?.text === 'string' && !pt.thought) {
                          textBuf += pt.text;
                        }
                      }
                      flushCompleteLines(false);
                    }
                    if (cand?.groundingMetadata) {
                      const c = extractCitations(cand);
                      if (c.length) citations = c;
                      if (Array.isArray(cand.groundingMetadata.webSearchQueries)) {
                        searchQueries = cand.groundingMetadata.webSearchQueries.slice(0, 4);
                      }
                    }
                  }
                }
              }
              flushCompleteLines(true);
              await Promise.allSettled(pendingScorers);

              if (candidateCountSeen === 0) {
                send({ type: 'error', error: 'Gemini did not return valid pills. Please retry.' });
              } else {
                // Fill any remaining unfilled slots with the highest-scoring pills from reservePool
                if (remainingSlots.length > 0 && reservePool.length > 0) {
                  const rankedReserve = reservePool.map((p, i) => ({
                    ...p,
                    _cid: i,
                    rsiScore: p.rsiScore === null ? 0 : p.rsiScore
                  }));
                  const backfill = selectBalancedTopPills(rankedReserve, remainingSlots);
                  backfill.forEach((fullPill) => {
                    emittedPills.push(fullPill);
                    send({ type: 'pill', slotIdx: fullPill.slot_idx, index: emittedCount, pill: fullPill });
                    emittedCount += 1;
                  });
                }

                // Persist winning emitted pills in D1 in background (0ms added latency; zero image data saved)
                const newPills = emittedPills.sort((a, b) => a.slot_idx - b.slot_idx);
                const persistDisplayQuery = query || (newPills[0]?.title ? `Image: ${newPills[0].title}` : 'Image Upgrade');
                const persistNormQuery = normQuery || normalizeQuery(persistDisplayQuery, scope);
                if (env?.PYQ_DB && persistNormQuery) {
                  const savePromise = persistGeneratedRun(env.PYQ_DB, {
                    normQuery: persistNormQuery,
                    displayQuery: persistDisplayQuery,
                    scope,
                    pills: newPills,
                    lockedPills,
                    isLevelUp: isLevelUpRun,
                    model: safeModel,
                    thinkingLevel,
                    decisionModel: activeDecisionModel
                  }).catch(() => {});
                  const logPromise = logSearchEntry(env.PYQ_DB, {
                    query: persistDisplayQuery,
                    normQuery: persistNormQuery,
                    source: hasImage ? 'ai_image' : (isLevelUpRun ? 'ai_levelup' : 'ai_popup'),
                    scope,
                    resultCount: lockedPills.length + newPills.length,
                    cacheHit: 0,
                    model: safeModel,
                    thinkingLevel,
                    decisionModel: activeDecisionModel,
                    hasImage: hasImage ? 1 : 0
                  }).catch(() => {});
                  if (ctx?.waitUntil) {
                    ctx.waitUntil(savePromise);
                    ctx.waitUntil(logPromise);
                  }
                }

                send({
                  type: 'done',
                  model: safeModel,
                  thinkingLevel,
                  decisionModel: activeDecisionModel,
                  promptVersion: PYQ_PROMPT_VERSION,
                  version: nextVersion,
                  query: persistDisplayQuery,
                  count: lockedPills.length + newPills.length,
                  rsiRanked: decisionsUsed,
                  datasetWeighted: datasetCtx.hasDatasetRefs,
                  datasetWeight: datasetCtx.hasDatasetRefs ? (RSI_DECISION_WEIGHTS_DATASET.datasetFit + RSI_DECISION_WEIGHTS_DATASET.datasetMatch) : 0,
                  fastStreamed: fastEmittedCount,
                  evaluatedCandidates: candidateCountSeen,
                  citations,
                  searchQueries,
                  generatedAt: new Date().toISOString()
                });
              }
            } catch (err) {
              send({ type: 'error', error: redactSecrets(err?.message || 'Streaming failed', env) });
            } finally {
              controller.close();
            }
          }
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-store',
            ...cors
          }
        });
      }

      if (request.method === 'POST' && pathname === '/api/pyq/va-pills') {
        if (!checkRateLimit(request, 'gemini')) {
          return jsonResponse({ error: 'Gemini rate limit reached. Please wait a few minutes.' }, 429, cors);
        }
        const body = await readJsonBody(request);
        const query = String(body?.query || '').trim();
        const hasImage = Boolean(body?.imageBase64 && String(body.imageBase64).trim().length > 64);
        if (!hasImage && query.length < 2) {
          return jsonResponse({ error: 'Enter a topic/question or attach an image.' }, 400, cors);
        }

        let img = null;
        if (hasImage) {
          img = normalizeImage(body.imageBase64, body?.imageMimeType);
          if (img.data.length > 3500000) {
            return jsonResponse({ error: 'Image too large. Please attach a smaller screenshot.' }, 413, cors);
          }
        }

        const scope = String(body?.paperHint || 'AUTO').trim().toUpperCase();
        const mode = String(body?.mode || 'auto').toLowerCase();
        const useWebSearch = Boolean(body?.useWebSearch);
        const normQuery = query.length >= 2 ? normalizeQuery(query, scope) : '';

        if (env?.PYQ_DB && mode === 'auto' && !useWebSearch && !hasImage && normQuery) {
          const hit = await getExactTopicSet(env.PYQ_DB, normQuery).catch(() => null);
          if (hit && hit.pills.length) {
            const hitModel = hit.topic.last_model || hit.pills[0]?.model || 'gemini-helium';
            const hitThinking = hit.topic.last_thinking_level || hit.pills[0]?.thinkingLevel || 'low';
            const hitDecisionModel = hit.topic.last_decision_model || hit.pills.find((p) => p.decisionModel)?.decisionModel || '';
            if (ctx?.waitUntil) {
              ctx.waitUntil(
                logSearchEntry(env.PYQ_DB, {
                  query,
                  normQuery,
                  source: 'ai_batch',
                  scope,
                  resultCount: hit.pills.length,
                  cacheHit: 1,
                  model: hitModel,
                  thinkingLevel: hitThinking,
                  decisionModel: hitDecisionModel,
                  hasImage: 0
                }).catch(() => {})
              );
            }
            return jsonResponse({
              ok: true,
              cached: true,
              version: Number(hit.topic.version || 1),
              model: hitModel,
              thinkingLevel: hitThinking,
              decisionModel: hitDecisionModel,
              promptVersion: PYQ_PROMPT_VERSION,
              pills: hit.pills,
              citations: [],
              searchQueries: [],
              generatedAt: hit.topic.updated_at
            }, 200, cors);
          }
        }

        const rsiContext = env?.PYQ_DB
          ? await retrieveRsiContext(env.PYQ_DB, query, null).catch(() => null)
          : null;

        const thinkingLevel = resolveThinkingLevel(body?.thinkingLevel, 'low');
        const requestedModel = String(body?.modelOverride || 'gemini-helium').trim();
        const useRsiRank = body?.useRsiRank !== false;
        const datasetCtx = buildDatasetContext(body?.infoBankExcerpts, body?.existingPills, rsiContext);
        const candidateCount = useRsiRank ? Math.min(12, 6 + RSI_CANDIDATE_OVERFETCH) : 6;
        const userPrompt = buildPyqVaPrompt({
          query,
          paperHint: scope,
          infoBankExcerpts: body?.infoBankExcerpts,
          existingPills: body?.existingPills,
          useWebSearch,
          hasImage,
          rsiContext,
          candidateCount
        });

        const parts = img
          ? [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: userPrompt }]
          : [{ text: userPrompt }];

        const geminiPayload = {
          systemInstruction: {
            parts: [{ text: buildSystemInstruction(rsiContext?.playbookText || '') }]
          },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: 0.3,
            maxOutputTokens: candidateCount > 6 ? 3200 : 2400
          },
          ...(useWebSearch ? { tools: [{ google_search: {} }] } : {})
        };

        const { candidate, model } = await callGemini(env, requestedModel, geminiPayload, thinkingLevel);
        const text = extractText(candidate);
        const rawSlots = candidateCount > 6
          ? Array.from({ length: candidateCount }, (_, i) => SLOT_SPEC[i % SLOT_SPEC.length])
          : SLOT_SPEC;
        const rawPills = parseNdjsonPills(text, rawSlots);
        if (!rawPills.length) {
          return jsonResponse({
            error: 'Gemini did not return valid structured VA pills. Please retry.',
            rawPreview: text.slice(0, 320)
          }, 502, cors);
        }

        const rankedResult = useRsiRank && rawPills.length > 6
          ? await rankCandidatesWithRsiDecisions(env, query, rawPills, SLOT_SPEC, rsiContext, datasetCtx)
          : { pills: rawPills.slice(0, 6), ranked: false, decisionModel: '' };
        const activeDecisionModel = rankedResult.decisionModel || '';

        const pills = rankedResult.pills.map((p, idx) => ({
          id: makePillId(),
          slot_idx: Number.isInteger(p.slot_idx) ? p.slot_idx : idx,
          version: 1,
          status: 'neutral',
          model,
          thinkingLevel,
          rankSource: p.rankSource || (p.rsiScore != null ? 'decisions' : 'model'),
          ...p
        }));

        const persistDisplayQuery = query || (pills[0]?.title ? `Image: ${pills[0].title}` : 'Image Upgrade');
        const persistNormQuery = normQuery || normalizeQuery(persistDisplayQuery, scope);
        if (env?.PYQ_DB && persistNormQuery && ctx?.waitUntil) {
          ctx.waitUntil(
            persistGeneratedRun(env.PYQ_DB, {
              normQuery: persistNormQuery,
              displayQuery: persistDisplayQuery,
              scope,
              pills,
              model,
              thinkingLevel,
              decisionModel: activeDecisionModel
            }).catch(() => {})
          );
          ctx.waitUntil(
            logSearchEntry(env.PYQ_DB, {
              query: persistDisplayQuery,
              normQuery: persistNormQuery,
              source: hasImage ? 'ai_image' : 'ai_batch',
              scope,
              resultCount: pills.length,
              cacheHit: 0,
              model,
              thinkingLevel,
              decisionModel: activeDecisionModel,
              hasImage: hasImage ? 1 : 0
            }).catch(() => {})
          );
        }

        const citations = extractCitations(candidate);
        const searchQueries = Array.isArray(candidate?.groundingMetadata?.webSearchQueries)
          ? candidate.groundingMetadata.webSearchQueries.slice(0, 4)
          : [];
        const result = normalizePyqVaResult(pills, model, citations, searchQueries);
        return jsonResponse({
          ok: true,
          version: 1,
          thinkingLevel,
          decisionModel: activeDecisionModel,
          rsiRanked: Boolean(rankedResult.ranked),
          ...result
        }, 200, cors);
      }

      return jsonResponse({ error: 'Not found' }, 404, cors);
    } catch (err) {
      const msg = redactSecrets(err?.message || 'Internal error', env);
      return jsonResponse({ error: msg }, err?.statusCode || 500, cors);
    }
  }
};
