// PYQ Vault — Cloudflare D1 (SQLite + FTS5) Recursive Self-Improvement Store
// Manages exact-match caching, FTS5 cross-topic memory, tag-balanced liked
// few-shots, disliked anti-patterns, selective Level-Up lineage, implicit
// close-to-dislike feedback, and background Taste Playbook distillation.
// Never stores images or secrets.

const FTS_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'about', 'what',
  'when', 'where', 'which', 'who', 'why', 'how', 'does', 'have', 'has', 'had',
  'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'are', 'was', 'were', 'been', 'being', 'its', 'their', 'there', 'they', 'them',
  'our', 'not', 'but', 'also', 'more', 'most', 'some', 'such', 'only', 'over',
  'under', 'between', 'among', 'discuss', 'explain', 'analyse', 'analyze',
  'examine', 'comment', 'critically', 'evaluate', 'highlight', 'role', 'need',
  'india', 'indian', 'answer', 'marks', 'words', 'question', 'image', 'upgrade'
]);

export function normalizeQuery(q, scope = 'AUTO') {
  const clean = String(q || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const s = String(scope || 'AUTO').trim().toUpperCase();
  if (!clean) return '';
  return s && s !== 'AUTO' ? `${s}::${clean}` : clean;
}

export function buildFtsQuery(rawQuery) {
  const tokens = String(rawQuery || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !FTS_STOPWORDS.has(t));
  const unique = Array.from(new Set(tokens)).slice(0, 8);
  if (!unique.length) return '';
  return unique.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

export function makePillId() {
  return 'p_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
}

function nowIso() {
  return new Date().toISOString();
}

function nullableNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function mapPillRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    slot_idx: Number(row.slot_idx ?? 0),
    version: Number(row.version ?? 1),
    tag: row.tag,
    role: row.role,
    title: row.title,
    source: row.source || '',
    confidence: row.confidence || 'high',
    body: row.body,
    status: row.status || 'neutral',
    model: row.model || 'gemini-helium',
    thinkingLevel: row.thinking_level || 'low',
    rsiScore: nullableNum(row.rsi_score),
    decisionModel: row.decision_model || '',
    rsiTaste: nullableNum(row.rsi_taste),
    rsiHl: nullableNum(row.rsi_hl),
    rsiAnchor: nullableNum(row.rsi_anchor),
    rankSource: row.rank_source || 'model'
  };
}

export async function getExactTopicSet(db, normQuery, { bumpHit = true } = {}) {
  if (!db || !normQuery) return null;
  const topic = await db
    .prepare(
      'SELECT id, norm_query, display_query, scope, version, hit_count, last_model, last_thinking_level, last_decision_model, avg_rsi_score, created_at, updated_at FROM pyq_topics WHERE norm_query = ?'
    )
    .bind(normQuery)
    .first();
  if (!topic) return null;

  const pillsRes = await db
    .prepare(
      'SELECT id, slot_idx, version, tag, role, title, source, confidence, body, status, model, thinking_level, rsi_score, decision_model, rsi_taste, rsi_hl, rsi_anchor, rank_source FROM pyq_pills WHERE topic_id = ? AND is_active = 1 ORDER BY slot_idx ASC'
    )
    .bind(topic.id)
    .all();
  const pills = (pillsRes?.results || []).map(mapPillRow).filter(Boolean);
  if (!pills.length) return null;

  if (bumpHit) {
    try {
      await db
        .prepare('UPDATE pyq_topics SET hit_count = hit_count + 1, updated_at = ? WHERE id = ?')
        .bind(nowIso(), topic.id)
        .run();
    } catch { /* non-fatal */ }
  }

  return { topic, pills };
}

export async function retrieveRsiContext(db, query, excludeTopicId = null) {
  const empty = {
    playbookVersion: 0,
    playbookText: '',
    memoryPills: [],
    likedFewShots: [],
    dislikedSamples: []
  };
  if (!db) return empty;

  const ftsQuery = buildFtsQuery(query);

  const profilePromise = db
    .prepare('SELECT playbook_version, playbook_text, likes_at_last_distill, total_likes, total_dislikes, total_runs FROM rsi_profile WHERE id = 1')
    .first()
    .catch(() => null);

  const memoryPromise = ftsQuery
    ? (async () => {
        try {
          const sql = excludeTopicId
            ? `SELECT p.id, p.tag, p.role, p.title, p.source, p.body, p.status,
                      p.rsi_score, p.model, p.decision_model, p.rank_source
               FROM pyq_pills_fts f
               JOIN pyq_pills p ON p.id = f.pill_id
               WHERE pyq_pills_fts MATCH ?
                 AND p.status != 'disliked'
                 AND p.is_active = 1
                 AND p.topic_id != ?
               ORDER BY (CASE WHEN p.status = 'liked' THEN 0 ELSE 1 END), COALESCE(p.rsi_score, 0) DESC, bm25(pyq_pills_fts)
               LIMIT 12`
            : `SELECT p.id, p.tag, p.role, p.title, p.source, p.body, p.status,
                      p.rsi_score, p.model, p.decision_model, p.rank_source
               FROM pyq_pills_fts f
               JOIN pyq_pills p ON p.id = f.pill_id
               WHERE pyq_pills_fts MATCH ?
                 AND p.status != 'disliked'
                 AND p.is_active = 1
               ORDER BY (CASE WHEN p.status = 'liked' THEN 0 ELSE 1 END), COALESCE(p.rsi_score, 0) DESC, bm25(pyq_pills_fts)
               LIMIT 12`;
          const stmt = excludeTopicId
            ? db.prepare(sql).bind(ftsQuery, excludeTopicId)
            : db.prepare(sql).bind(ftsQuery);
          const res = await stmt.all();
          return (res?.results || []).slice(0, 4);
        } catch {
          return [];
        }
      })()
    : Promise.resolve([]);

  const likedFtsPromise = ftsQuery
    ? (async () => {
        try {
          const res = await db
            .prepare(
              `SELECT p.id, p.tag, p.role, p.title, p.source, p.body, p.feedback_at,
                      p.rsi_score, p.model, p.decision_model, p.rank_source
               FROM pyq_pills_fts f
               JOIN pyq_pills p ON p.id = f.pill_id
               WHERE pyq_pills_fts MATCH ?
                 AND p.status = 'liked'
               ORDER BY COALESCE(p.rsi_score, 0) DESC, p.feedback_at DESC, bm25(pyq_pills_fts)
               LIMIT 9`
            )
            .bind(ftsQuery)
            .all();
          return res?.results || [];
        } catch {
          return [];
        }
      })()
    : Promise.resolve([]);

  const dislikedPromise = db
    .prepare(
      `SELECT tag, role, title, source, body
       FROM pyq_pills
       WHERE status = 'disliked'
       ORDER BY feedback_at DESC, created_at DESC
       LIMIT 2`
    )
    .all()
    .then((r) => r?.results || [])
    .catch(() => []);

  const [profile, memoryPills, likedFts, dislikedSamples] = await Promise.all([
    profilePromise,
    memoryPromise,
    likedFtsPromise,
    dislikedPromise
  ]);

  // Tag-balanced gold liked few-shots: 1 I, 1 S, 1 W
  const pickedByTag = new Map();
  for (const row of likedFts) {
    if (!pickedByTag.has(row.tag) && ['I', 'S', 'W'].includes(row.tag)) {
      pickedByTag.set(row.tag, row);
    }
  }
  const missingTags = ['I', 'S', 'W'].filter((t) => !pickedByTag.has(t));
  if (missingTags.length) {
    const fallbacks = await Promise.all(
      missingTags.map((t) =>
        db
          .prepare(
            `SELECT id, tag, role, title, source, body, rsi_score, model, decision_model, rank_source
             FROM pyq_pills
             WHERE status = 'liked' AND tag = ?
             ORDER BY COALESCE(rsi_score, 0) DESC, feedback_at DESC, created_at DESC
             LIMIT 1`
          )
          .bind(t)
          .first()
          .catch(() => null)
      )
    );
    fallbacks.forEach((row) => {
      if (row && !pickedByTag.has(row.tag)) pickedByTag.set(row.tag, row);
    });
  }

  const likedFewShots = ['I', 'S', 'W']
    .map((t) => pickedByTag.get(t))
    .filter(Boolean);

  return {
    playbookVersion: Number(profile?.playbook_version || 0),
    playbookText: String(profile?.playbook_text || '').trim(),
    memoryPills,
    likedFewShots,
    dislikedSamples
  };
}

export async function persistGeneratedRun(db, {
  normQuery,
  displayQuery,
  scope = 'AUTO',
  pills = [],
  lockedPills = [],
  isLevelUp = false,
  model = 'gemini-helium',
  thinkingLevel = 'low',
  decisionModel = ''
}) {
  if (!db || !normQuery || !pills.length) return null;
  const ts = nowIso();
  const safeDisplay = String(displayQuery || normQuery).trim().slice(0, 400);
  const safeScope = String(scope || 'AUTO').trim().toUpperCase().slice(0, 16);
  const safeModel = String(model || 'gemini-helium').trim();
  const safeThinking = String(thinkingLevel || 'low').trim();
  const safeDecisionModel = String(decisionModel || '').trim();

  const numericScores = pills
    .map((p) => nullableNum(p?.rsiScore))
    .filter((n) => n !== null);
  const avgRsiScore = numericScores.length
    ? Number((numericScores.reduce((a, b) => a + b, 0) / numericScores.length).toFixed(3))
    : null;

  const existing = await db
    .prepare('SELECT id, version FROM pyq_topics WHERE norm_query = ?')
    .bind(normQuery)
    .first();

  let topicId;
  let nextVersion = 1;
  const lockedIds = new Set(lockedPills.map((p) => p?.id).filter(Boolean));
  const stmts = [];

  if (existing) {
    topicId = existing.id;
    nextVersion = Number(existing.version || 1) + 1;
    stmts.push(
      db
        .prepare(
          'UPDATE pyq_topics SET display_query = ?, scope = ?, version = ?, last_model = ?, last_thinking_level = ?, last_decision_model = ?, avg_rsi_score = ?, updated_at = ? WHERE id = ?'
        )
        .bind(safeDisplay, safeScope, nextVersion, safeModel, safeThinking, safeDecisionModel, avgRsiScore, ts, topicId)
    );

    if (isLevelUp && lockedIds.size > 0) {
      // Mark all currently active pills NOT in lockedIds as inactive (and implicit disliked if neutral)
      const placeholders = Array.from(lockedIds).map(() => '?').join(', ');
      stmts.push(
        db
          .prepare(
            `UPDATE pyq_pills
             SET is_active = 0,
                 status = CASE WHEN status = 'neutral' THEN 'disliked' ELSE status END,
                 feedback_at = COALESCE(feedback_at, ?)
             WHERE topic_id = ? AND is_active = 1 AND id NOT IN (${placeholders})`
          )
          .bind(ts, topicId, ...Array.from(lockedIds))
      );
      stmts.push(
        db
          .prepare(
            `UPDATE pyq_pills
             SET version = ?, status = 'liked', rank_source = 'user'
             WHERE topic_id = ? AND id IN (${placeholders})`
          )
          .bind(nextVersion, topicId, ...Array.from(lockedIds))
      );
    } else {
      stmts.push(
        db
          .prepare(
            `UPDATE pyq_pills
             SET is_active = 0,
                 status = CASE WHEN status = 'neutral' THEN 'disliked' ELSE status END,
                 feedback_at = COALESCE(feedback_at, ?)
             WHERE topic_id = ? AND is_active = 1`
          )
          .bind(ts, topicId)
      );
    }
  } else {
    const ins = await db
      .prepare(
        'INSERT INTO pyq_topics (norm_query, display_query, scope, version, hit_count, last_model, last_thinking_level, last_decision_model, avg_rsi_score, created_at, updated_at) VALUES (?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?)'
      )
      .bind(normQuery, safeDisplay, safeScope, safeModel, safeThinking, safeDecisionModel, avgRsiScore, ts, ts)
      .run();
    topicId = ins?.meta?.last_row_id;
    if (!topicId) {
      const refetch = await db
        .prepare('SELECT id FROM pyq_topics WHERE norm_query = ?')
        .bind(normQuery)
        .first();
      topicId = refetch?.id;
    }
  }

  if (!topicId) return null;

  for (const p of pills) {
    const pid = p.id || makePillId();
    const slotIdx = Number.isInteger(p.slot_idx) ? p.slot_idx : 0;
    const rsiScore = nullableNum(p?.rsiScore);
    const rsiTaste = nullableNum(p?.rsiTaste);
    const rsiHl = nullableNum(p?.rsiHl);
    const rsiAnchor = nullableNum(p?.rsiAnchor);
    const pillDecisionModel = String(p?.decisionModel || (rsiScore !== null ? safeDecisionModel : '') || '').trim();
    const rankSource = String(p?.rankSource || (rsiScore !== null ? 'decisions' : 'model')).trim();
    stmts.push(
      db
        .prepare(
          `INSERT OR REPLACE INTO pyq_pills
           (id, topic_id, version, slot_idx, tag, role, title, source, confidence, body, model, thinking_level, rsi_score, decision_model, rsi_taste, rsi_hl, rsi_anchor, rank_source, status, is_active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'neutral', 1, ?)`
        )
        .bind(
          pid,
          topicId,
          nextVersion,
          slotIdx,
          String(p.tag || 'S'),
          String(p.role || 'STAT'),
          String(p.title || ''),
          String(p.source || ''),
          String(p.confidence || 'high'),
          String(p.body || ''),
          String(p.model || safeModel),
          String(p.thinkingLevel || safeThinking),
          rsiScore,
          pillDecisionModel,
          rsiTaste,
          rsiHl,
          rsiAnchor,
          rankSource,
          ts
        )
    );
    stmts.push(
      db
        .prepare('INSERT INTO pyq_pills_fts (pill_id, query_text, title, source, body) VALUES (?, ?, ?, ?, ?)')
        .bind(pid, safeDisplay, String(p.title || ''), String(p.source || ''), String(p.body || ''))
    );
  }

  stmts.push(
    db
      .prepare('UPDATE rsi_profile SET total_runs = total_runs + 1, updated_at = ? WHERE id = 1')
      .bind(ts)
  );

  // Also recompute total_dislikes cleanly when replacing prior neutral pills
  if (existing) {
    stmts.push(
      db
        .prepare("UPDATE rsi_profile SET total_dislikes = (SELECT COUNT(*) FROM pyq_pills WHERE status = 'disliked'), total_likes = (SELECT COUNT(*) FROM pyq_pills WHERE status = 'liked'), updated_at = ? WHERE id = 1")
        .bind(ts)
    );
  }

  await db.batch(stmts);
  return { topicId, version: nextVersion };
}

export async function recordPillFeedback(db, pillId, nextStatus) {
  if (!db) return { ok: false, error: 'D1 not configured' };
  const id = String(pillId || '').trim();
  const status = ['liked', 'neutral', 'disliked'].includes(nextStatus) ? nextStatus : 'neutral';
  if (!id) return { ok: false, error: 'pillId required' };

  const existing = await db.prepare('SELECT id, status FROM pyq_pills WHERE id = ?').bind(id).first();
  if (!existing) return { ok: false, notFound: true };

  const ts = nowIso();
  await db.batch([
    db
      .prepare(
        `UPDATE pyq_pills
         SET status = ?,
             rank_source = CASE
               WHEN ? = 'liked' THEN 'user'
               WHEN rsi_score IS NOT NULL THEN 'decisions'
               ELSE 'model'
             END,
             feedback_at = ?
         WHERE id = ?`
      )
      .bind(status, status, ts, id),
    db
      .prepare(
        `UPDATE rsi_profile
         SET total_likes = (SELECT COUNT(*) FROM pyq_pills WHERE status = 'liked'),
             total_dislikes = (SELECT COUNT(*) FROM pyq_pills WHERE status = 'disliked'),
             updated_at = ?
         WHERE id = 1`
      )
      .bind(ts)
  ]);

  const profile = await db
    .prepare('SELECT total_likes, total_dislikes, likes_at_last_distill, playbook_version FROM rsi_profile WHERE id = 1')
    .first();

  const totalLikes = Number(profile?.total_likes || 0);
  const lastLikes = Number(profile?.likes_at_last_distill || 0);
  const shouldDistill = totalLikes >= 5 && (totalLikes - lastLikes) >= 5;

  return {
    ok: true,
    pillId: id,
    status,
    totalLikes,
    totalDislikes: Number(profile?.total_dislikes || 0),
    playbookVersion: Number(profile?.playbook_version || 0),
    shouldDistill
  };
}

export async function recordSessionCloseDislikes(db, unlikedPillIds = []) {
  if (!db) return { ok: false, error: 'D1 not configured' };
  const cleanIds = Array.from(
    new Set(
      (Array.isArray(unlikedPillIds) ? unlikedPillIds : [])
        .map((x) => String(x || '').trim())
        .filter((x) => x.length >= 4 && x.length <= 48)
    )
  ).slice(0, 24);

  if (!cleanIds.length) return { ok: true, updated: 0 };

  const ts = nowIso();
  const placeholders = cleanIds.map(() => '?').join(', ');
  const res = await db
    .prepare(
      `UPDATE pyq_pills
       SET status = 'disliked', feedback_at = ?
       WHERE id IN (${placeholders}) AND status = 'neutral'`
    )
    .bind(ts, ...cleanIds)
    .run();

  const updated = Number(res?.meta?.changes || 0);
  if (updated > 0) {
    await db
      .prepare(
        `UPDATE rsi_profile
         SET total_dislikes = (SELECT COUNT(*) FROM pyq_pills WHERE status = 'disliked'),
             updated_at = ?
         WHERE id = 1`
      )
      .bind(ts)
      .run();
  }

  return { ok: true, updated };
}

export async function distillTastePlaybook(env, db, callGeminiFn) {
  if (!db || typeof callGeminiFn !== 'function') return null;

  const [likedRes, dislikedRes, profile] = await Promise.all([
    db
      .prepare(
        `SELECT tag, role, title, source, body
         FROM pyq_pills
         WHERE status = 'liked'
         ORDER BY feedback_at DESC, created_at DESC
         LIMIT 18`
      )
      .all(),
    db
      .prepare(
        `SELECT tag, role, title, source, body
         FROM pyq_pills
         WHERE status = 'disliked'
         ORDER BY feedback_at DESC, created_at DESC
         LIMIT 18`
      )
      .all(),
    db
      .prepare('SELECT playbook_version, total_likes FROM rsi_profile WHERE id = 1')
      .first()
  ]);

  const liked = likedRes?.results || [];
  const disliked = dislikedRes?.results || [];
  if (liked.length < 3) return null;

  const fmt = (rows) =>
    rows
      .map(
        (r, i) =>
          `${i + 1}. (${r.tag}/${r.role}) ${r.title}${r.source ? ` [${r.source}]` : ''}: ${r.body}`
      )
      .join('\n');

  const prompt = [
    'You are optimizing a UPSC/UPPSC Mains Value-Addition Pill generator.',
    'Compare the USER-LIKED pills (gold standard) against USER-DISLIKED pills (rejected/replaced).',
    'Output EXACTLY 6 to 8 ultra-crisp imperative style/content rules (plain text lines starting with "- ", max 150 words total, zero intro or outro commentary).',
    'Capture concrete preferences: phrasing density, stat/number specificity, source style, committee/SC/UP anchors, causal arrows, highlight phrase choice, and clichés/weaknesses to avoid.',
    `\nLIKED PILLS (${liked.length}):\n${fmt(liked)}`,
    `\nDISLIKED PILLS (${disliked.length}):\n${disliked.length ? fmt(disliked) : '(none yet)'}`
  ].join('\n');

  const { candidate, model: usedModel } = await callGeminiFn(
    env,
    'gemini-helium',
    {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.25, maxOutputTokens: 500 }
    },
    'medium'
  );

  const parts = candidate?.content?.parts || [];
  const rawText = parts
    .filter((pt) => typeof pt?.text === 'string' && !pt.thought)
    .map((pt) => pt.text)
    .join('\n')
    .trim();

  if (!rawText || rawText.length < 20) return null;
  const playbookText = rawText.slice(0, 1200);
  const nextVer = Number(profile?.playbook_version || 0) + 1;
  const totalLikes = Number(profile?.total_likes || liked.length);
  const distillModel = String(usedModel || 'gemini-helium').trim();
  const ts = nowIso();

  await db.batch([
    db
      .prepare(
        `UPDATE rsi_profile
         SET playbook_version = ?, playbook_text = ?, likes_at_last_distill = ?, updated_at = ?
         WHERE id = 1`
      )
      .bind(nextVer, playbookText, totalLikes, ts),
    db
      .prepare(
        `INSERT INTO rsi_distill_log (playbook_version, liked_sample_count, disliked_sample_count, playbook_text, model, thinking_level, created_at)
         VALUES (?, ?, ?, ?, ?, 'medium', ?)`
      )
      .bind(nextVer, liked.length, disliked.length, playbookText, distillModel, ts)
  ]);

  return { playbookVersion: nextVer, playbookText, model: distillModel, thinkingLevel: 'medium' };
}

export async function logSearchEntry(db, entry = {}) {
  if (!db) return { ok: false, error: 'D1 not configured' };
  const query = String(entry?.query || '').trim().slice(0, 400);
  if (!query) return { ok: false, skipped: true };

  const scope = String(entry?.scope || 'ALL').trim().toUpperCase().slice(0, 16) || 'ALL';
  const source = String(entry?.source || 'vault_search').trim().slice(0, 32) || 'vault_search';
  const normQuery = String(entry?.normQuery || '').trim() || normalizeQuery(query, scope);
  const rawCount = entry?.resultCount;
  const resultCount =
    rawCount !== null && rawCount !== undefined && rawCount !== '' && Number.isFinite(Number(rawCount))
      ? Math.max(0, Math.round(Number(rawCount)))
      : null;
  const cacheHit = entry?.cacheHit ? 1 : 0;
  const hasImage = entry?.hasImage ? 1 : 0;
  const model = String(entry?.model || '').trim().slice(0, 64);
  const thinkingLevel = String(entry?.thinkingLevel || '').trim().slice(0, 16);
  const decisionModel = String(entry?.decisionModel || '').trim().slice(0, 64);
  const ts = nowIso();

  await db
    .prepare(
      `INSERT INTO search_logs
       (query, norm_query, source, scope, result_count, cache_hit, model, thinking_level, decision_model, has_image, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(query, normQuery, source, scope, resultCount, cacheHit, model, thinkingLevel, decisionModel, hasImage, ts)
    .run();

  return { ok: true };
}

export async function getSearchLogs(db, { limit = 100, source = '' } = {}) {
  if (!db) return { ok: false, error: 'D1 not configured' };
  const safeLimit = Math.min(500, Math.max(1, Math.round(Number(limit) || 100)));
  const cleanSource = String(source || '').trim();

  const recentPromise = cleanSource
    ? db
        .prepare(
          'SELECT id, query, norm_query, source, scope, result_count, cache_hit, model, thinking_level, decision_model, has_image, created_at FROM search_logs WHERE source = ? ORDER BY id DESC LIMIT ?'
        )
        .bind(cleanSource, safeLimit)
        .all()
    : db
        .prepare(
          'SELECT id, query, norm_query, source, scope, result_count, cache_hit, model, thinking_level, decision_model, has_image, created_at FROM search_logs ORDER BY id DESC LIMIT ?'
        )
        .bind(safeLimit)
        .all();

  const topPromise = cleanSource
    ? db
        .prepare(
          `SELECT norm_query, source, MAX(query) AS sample_query, COUNT(*) AS count,
                  SUM(cache_hit) AS cache_hits, MAX(created_at) AS last_seen_at
           FROM search_logs
           WHERE source = ? AND norm_query != ''
           GROUP BY norm_query, source
           ORDER BY count DESC, last_seen_at DESC
           LIMIT 50`
        )
        .bind(cleanSource)
        .all()
    : db
        .prepare(
          `SELECT norm_query, source, MAX(query) AS sample_query, COUNT(*) AS count,
                  SUM(cache_hit) AS cache_hits, MAX(created_at) AS last_seen_at
           FROM search_logs
           WHERE norm_query != ''
           GROUP BY norm_query, source
           ORDER BY count DESC, last_seen_at DESC
           LIMIT 50`
        )
        .all();

  const [recentRes, topRes] = await Promise.all([recentPromise, topPromise]);
  return {
    ok: true,
    count: (recentRes?.results || []).length,
    sourceFilter: cleanSource || null,
    recent: recentRes?.results || [],
    topQueries: topRes?.results || []
  };
}

export async function inspectRsiState(db) {
  if (!db) return { ok: false, error: 'D1 not configured' };
  const [profile, countsRes, logsRes, topicsRes, topRankedRes, recentSearchesRes, topSearchesRes] = await Promise.all([
    db.prepare('SELECT * FROM rsi_profile WHERE id = 1').first(),
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM pyq_topics) AS topics,
           (SELECT COUNT(*) FROM pyq_pills) AS pills,
           (SELECT COUNT(*) FROM pyq_pills WHERE is_active = 1) AS activePills,
           (SELECT COUNT(*) FROM pyq_pills WHERE status = 'liked') AS liked,
           (SELECT COUNT(*) FROM pyq_pills WHERE status = 'disliked') AS disliked,
           (SELECT COUNT(*) FROM pyq_pills WHERE status = 'neutral') AS neutral,
           (SELECT COUNT(*) FROM search_logs) AS searchLogs`
      )
      .first(),
    db
      .prepare('SELECT playbook_version, liked_sample_count, disliked_sample_count, playbook_text, model, thinking_level, created_at FROM rsi_distill_log ORDER BY id DESC LIMIT 5')
      .all(),
    db
      .prepare('SELECT id, norm_query, display_query, scope, version, hit_count, last_model, last_thinking_level, last_decision_model, avg_rsi_score, updated_at FROM pyq_topics ORDER BY updated_at DESC LIMIT 12')
      .all(),
    db
      .prepare(
        `SELECT id, tag, title, status, rank_source, rsi_score, model, thinking_level, decision_model
         FROM pyq_pills
         WHERE is_active = 1
         ORDER BY (CASE WHEN status = 'liked' THEN 0 ELSE 1 END), COALESCE(rsi_score, 0) DESC, created_at DESC
         LIMIT 12`
      )
      .all(),
    db
      .prepare(
        'SELECT id, query, norm_query, source, scope, result_count, cache_hit, model, thinking_level, decision_model, has_image, created_at FROM search_logs ORDER BY id DESC LIMIT 30'
      )
      .all(),
    db
      .prepare(
        `SELECT norm_query, source, MAX(query) AS sample_query, COUNT(*) AS count, MAX(created_at) AS last_seen_at
         FROM search_logs
         WHERE norm_query != ''
         GROUP BY norm_query, source
         ORDER BY count DESC, last_seen_at DESC
         LIMIT 15`
      )
      .all()
  ]);

  return {
    ok: true,
    profile: profile || {},
    counts: countsRes || { topics: 0, pills: 0, activePills: 0, liked: 0, disliked: 0, neutral: 0, searchLogs: 0 },
    recentDistillLogs: logsRes?.results || [],
    recentTopics: topicsRes?.results || [],
    topRankedPills: topRankedRes?.results || [],
    recentSearches: recentSearchesRes?.results || [],
    topSearchQueries: topSearchesRes?.results || []
  };
}

export async function exportRsiDataset(db) {
  if (!db) return { ok: false, error: 'D1 not configured' };
  const [profile, topicsRes, pillsRes, logsRes, searchLogsRes] = await Promise.all([
    db.prepare('SELECT * FROM rsi_profile WHERE id = 1').first(),
    db.prepare('SELECT * FROM pyq_topics ORDER BY id ASC').all(),
    db.prepare('SELECT * FROM pyq_pills ORDER BY topic_id ASC, version ASC, slot_idx ASC').all(),
    db.prepare('SELECT * FROM rsi_distill_log ORDER BY id ASC').all(),
    db.prepare('SELECT * FROM search_logs ORDER BY id ASC').all()
  ]);
  return {
    ok: true,
    exportedAt: nowIso(),
    profile: profile || {},
    topics: topicsRes?.results || [],
    pills: pillsRes?.results || [],
    distillLogs: logsRes?.results || [],
    searchLogs: searchLogsRes?.results || []
  };
}
