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

const RATE_LIMITS = {
  gemini: { windowMs: 10 * 60 * 1000, max: 20 },
  write: { windowMs: 10 * 60 * 1000, max: 60 },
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
              model: 'gemini-helium',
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
                model: 'gemini-helium',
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
        const userPrompt = buildPyqVaPrompt({
          query,
          paperHint: scope,
          infoBankExcerpts: body?.infoBankExcerpts,
          existingPills: body?.existingPills,
          useWebSearch,
          hasImage,
          rsiContext,
          levelUpSpec
        });

        const parts = img
          ? [{ inline_data: { mime_type: img.mimeType, data: img.data } }, { text: userPrompt }]
          : [{ text: userPrompt }];

        const geminiPayload = {
          systemInstruction: { parts: [{ text: buildSystemInstruction(rsiContext?.playbookText || '') }] },
          contents: [{ role: 'user', parts }],
          generationConfig: {
            temperature: isLevelUpRun ? 0.42 : 0.3,
            maxOutputTokens: neededSlots.length <= 3 ? 1600 : 2400,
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
            const newPills = [];
            let citations = [];
            let searchQueries = [];

            const flushCompleteLines = (final = false) => {
              const lines = textBuf.split(/\r?\n/);
              textBuf = final ? '' : (lines.pop() || '');
              for (const rawLine of lines) {
                const t = rawLine.trim().replace(/^```(?:json|ndjson)?/i, '').replace(/```$/, '').trim();
                if (!t || !t.startsWith('{') || !t.endsWith('}')) continue;
                try {
                  const obj = JSON.parse(t);
                  const targetSlot = neededSlots[newPills.length];
                  if (!targetSlot) continue;
                  const norm = normalizeSinglePill(obj, targetSlot.slot, targetSlot);
                  if (norm) {
                    const fullPill = {
                      id: makePillId(),
                      slot_idx: targetSlot.slot,
                      version: nextVersion,
                      status: 'neutral',
                      ...norm
                    };
                    newPills.push(fullPill);
                    send({ type: 'pill', slotIdx: targetSlot.slot, index: newPills.length - 1, pill: fullPill });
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

              if (newPills.length === 0) {
                send({ type: 'error', error: 'Gemini did not return valid pills. Please retry.' });
              } else {
                // Persist text pills in D1 in background (0ms added latency; zero image data saved)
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
                    thinkingLevel
                  }).catch(() => {});
                  if (ctx?.waitUntil) ctx.waitUntil(savePromise);
                }

                send({
                  type: 'done',
                  model: safeModel,
                  promptVersion: PYQ_PROMPT_VERSION,
                  version: nextVersion,
                  query: persistDisplayQuery,
                  count: lockedPills.length + newPills.length,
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
            return jsonResponse({
              ok: true,
              cached: true,
              version: Number(hit.topic.version || 1),
              model: 'gemini-helium',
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
        const userPrompt = buildPyqVaPrompt({
          query,
          paperHint: scope,
          infoBankExcerpts: body?.infoBankExcerpts,
          existingPills: body?.existingPills,
          useWebSearch,
          hasImage,
          rsiContext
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
            maxOutputTokens: 2400
          },
          ...(useWebSearch ? { tools: [{ google_search: {} }] } : {})
        };

        const { candidate, model } = await callGemini(env, requestedModel, geminiPayload, thinkingLevel);
        const text = extractText(candidate);
        const rawPills = parseNdjsonPills(text);
        if (!rawPills.length) {
          return jsonResponse({
            error: 'Gemini did not return valid structured VA pills. Please retry.',
            rawPreview: text.slice(0, 320)
          }, 502, cors);
        }

        const pills = rawPills.map((p, idx) => ({
          id: makePillId(),
          slot_idx: Number.isInteger(p.slot_idx) ? p.slot_idx : idx,
          version: 1,
          status: 'neutral',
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
              thinkingLevel
            }).catch(() => {})
          );
        }

        const citations = extractCitations(candidate);
        const searchQueries = Array.isArray(candidate?.groundingMetadata?.webSearchQueries)
          ? candidate.groundingMetadata.webSearchQueries.slice(0, 4)
          : [];
        const result = normalizePyqVaResult(pills, model, citations, searchQueries);
        return jsonResponse({ ok: true, version: 1, ...result }, 200, cors);
      }

      return jsonResponse({ error: 'Not found' }, 404, cors);
    } catch (err) {
      const msg = redactSecrets(err?.message || 'Internal error', env);
      return jsonResponse({ error: msg }, err?.statusCode || 500, cors);
    }
  }
};
