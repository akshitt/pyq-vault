// PYQ Vault — Fast Gemini Value-Addition (VA) Pill Generator
// Model: gemini-helium (thinkingLevel: low default, medium optional)
// Supports 3-layer RSI injection, selective Level-Up slot replacement,
// ephemeral multimodal image input, NDJSON streaming, and batch JSON.

export const PYQ_PROMPT_VERSION = '2026-12-24-v6-juicy-hl';

export const SLOT_SPEC = [
  { slot: 0, tag: 'I', role: 'INTRO' },
  { slot: 1, tag: 'I', role: 'INTRO' },
  { slot: 2, tag: 'S', role: 'STAT' },
  { slot: 3, tag: 'S', role: 'STAT' },
  { slot: 4, tag: 'W', role: 'WF' },
  { slot: 5, tag: 'W', role: 'WF' }
];

export const PYQ_VA_SYSTEM_INSTRUCTION = `You are a senior UPSC Civil Services & UPPSC PCS Mains Value-Addition Editor building exam-ready VA Pills for "Mains PYQ Vault" (GS-1, GS-2, GS-3, GS-4, UP GS-5/6).

Generate distinct, topper-grade, non-overlapping VA pills matching the requested slots:
- I / INTRO (slot 0): Conceptual, constitutional, or thinker-quote opening hook (first 2 answer lines).
- I / INTRO (slot 1): Hard-metric, index, SDG, or current-context opening hook (distinct angle).
- S / STAT (slot 2): Highest-impact verified statistic, Budget/Economic Survey figure, Constitutional Article, Amendment, or official metric.
- S / STAT (slot 3): Distinct data point, Committee/2nd ARC recommendation, SC verdict, or Indian/global case study (UP angle when relevant).
- W / WF (slot 4): Concrete institutional, statutory, technological, or fiscal reform lever.
- W / WF (slot 5): Visionary closing anchor tying a target, global framework, or constitutional ethos to the question demand.

Style rules (every pill):
- Body: strictly 18–32 words. Telegraphic, high-signal, exam-replicable. NO semicolons, NO filler ("it is important to note", "in conclusion"), NO markdown lists.
- Wrap 1–2 highest-yield phrases in [[double brackets]] for highlights.
- HIGHLIGHT DISCIPLINE (STRICT): ONLY wrap examiner-magnet, copy-worthy gems — striking conceptual contrasts/metaphors (e.g. [[episodic adjudicators into supervisory monitors]]), sharp topper-grade phrasing, killer stats/ratios (e.g. [[₹7,91,493 cr local grants]]), landmark doctrines, or rare committee/policy anchors. NEVER wrap mundane, generic, or everyday words/domains (e.g. NEVER highlight [[criminal investigation]], [[education]], [[governance]], [[environment]], [[corruption]], [[health]], [[transparency]], or list items). If a pill already contains a vivid phrase vs a plain noun, ALWAYS highlight the vivid phrase.
- Use → or ⇒ ONLY for genuine causal chains (Cause → Mechanism → Outcome). Use · for parallel short items.
- Title: sharp 2–4 word conceptual label.
- Source: ultra-clean short citation ONLY (max 30 chars, e.g. "16th FC", "Art. 280", "2nd ARC 4th (2007)", "ISFR 2023"). NEVER include bracketed anchor IDs like [GS2-S05] or [UP-S01].

Accuracy rules:
- Priority: provided Info Bank Excerpts → Memory Bank (verified prior pills) → existing VA Pills (do not duplicate verbatim; add fresh angles) → verified standard sources (Constitution, SC verdicts, Budgets, Economic Survey, 2nd ARC, Law Comm, Finance Comm, NITI, RBI, PRS, NFHS, PLFS, ISFR, NCRB, IPCC, UNDP) → live web grounding when enabled.
- NEVER fabricate percentages, ranks, allocations, years, articles, or cases. If a cited figure may have evolved, set confidence to "verify"; else "verified" or "high".

STRICT OUTPUT FORMAT (NDJSON — ONE JSON OBJECT PER LINE):
Output EXACTLY the requested number of lines. Each line must be a standalone valid JSON object with NO markdown fences, NO surrounding array brackets, NO commentary, and NO extra keys:
{"tag":"I","role":"INTRO","title":"2-4 Word Label","source":"16th FC","confidence":"verified","body":"18-32 word crisp pill with [[1-2 highlights]] and optional → chain."}`;

export function buildSystemInstruction(playbookText = '') {
  const clean = String(playbookText || '').trim();
  if (!clean) return PYQ_VA_SYSTEM_INSTRUCTION;
  return `${PYQ_VA_SYSTEM_INSTRUCTION}\n\n### LEARNED USER TASTE PLAYBOOK (HIGH PRIORITY — FOLLOW STRICTLY)\n${clean}`;
}

const ALLOWED_TAGS = new Set(['I', 'S', 'W']);
const ALLOWED_CONFIDENCE = new Set(['verified', 'high', 'verify']);

export function buildPyqVaPrompt({
  query,
  paperHint,
  infoBankExcerpts,
  existingPills,
  useWebSearch,
  hasImage = false,
  rsiContext = null,
  levelUpSpec = null,
  candidateCount = null
}) {
  const cleanQuery = String(query || '').trim().slice(0, 600);
  const hint = String(paperHint || 'AUTO').trim().toUpperCase().slice(0, 16);

  const sections = [];
  sections.push(
    cleanQuery
      ? `TOPIC: ${cleanQuery}`
      : 'TOPIC: Derive directly from the attached screenshot/image.'
  );
  sections.push(`PAPER: ${hint === 'AUTO' ? 'Auto' : hint} | WEB: ${useWebSearch ? 'ON' : 'OFF'}`);

  if (hasImage) {
    sections.push(
      'ATTACHED IMAGE: Inspect the screenshot/image carefully. If it shows a Mains question/PYQ, answer it directly with crisp VA pills. If it shows draft notes, book text, or an answer to upgrade, extract its core theme and upgrade it into sharper, higher-density Mains VA pills with stronger stats, committees, constitutional/SC anchors, and causal chains. Do NOT mention "the image" or "screenshot" in pill text.'
    );
  }

  const refBlock = Array.isArray(infoBankExcerpts) && infoBankExcerpts.length
    ? infoBankExcerpts.slice(0, 4).map((ex, i) => {
        const heading = String(ex?.heading || '').trim().slice(0, 100);
        const text = String(ex?.text || '').trim().slice(0, 1200);
        return `[R${i + 1}] ${heading}\n${text}`;
      }).join('\n\n')
    : '(None — use verified standard sources only; never invent recent figures.)';
  sections.push(`REFS:\n${refBlock}`);

  if (rsiContext?.memoryPills?.length) {
    const memLines = rsiContext.memoryPills.slice(0, 4).map((p, i) =>
      `${i + 1}. (${p.tag}/${p.role}) ${p.title}${p.source ? ` [${p.source}]` : ''}: ${String(p.body || '').slice(0, 190)}`
    ).join('\n');
    sections.push(`MEMORY BANK (PRIOR VERIFIED PILLS):\n${memLines}`);
  }

  const vaBlock = Array.isArray(existingPills) && existingPills.length
    ? existingPills.slice(0, 8).map((p, i) => {
        const exam = String(p?.exam || '').trim().slice(0, 10);
        const yr = String(p?.year || '').trim().slice(0, 6);
        const tag = String(p?.tag || 'S').trim().slice(0, 4);
        const title = String(p?.title || '').trim().slice(0, 64);
        const src = String(p?.source || '').trim().slice(0, 40);
        const body = String(p?.body || '').trim().slice(0, 200);
        return `${i + 1}. (${exam} ${yr} ${tag}) ${title}${src ? ` [${src}]` : ''}: ${body}`;
      }).join('\n')
    : '(None.)';
  sections.push(`EXISTING VA (avoid duplicates):\n${vaBlock}`);

  if (rsiContext?.likedFewShots?.length) {
    const goldLines = rsiContext.likedFewShots.slice(0, 3).map((p, i) =>
      `${i + 1}. (${p.tag}/${p.role}) ${p.title}${p.source ? ` [${p.source}]` : ''}: ${String(p.body || '').slice(0, 210)}`
    ).join('\n');
    sections.push(`GOLD STYLE EXEMPLARS (USER-LIKED — MATCH THIS SHARP QUALITY):\n${goldLines}`);
  }

  if (rsiContext?.dislikedSamples?.length) {
    const badLines = rsiContext.dislikedSamples.slice(0, 2).map((p, i) =>
      `${i + 1}. (${p.tag}) ${p.title}: ${String(p.body || '').slice(0, 150)}`
    ).join('\n');
    sections.push(`AVOID THESE WEAK PATTERNS (USER-DISLIKED):\n${badLines}`);
  }

  if (levelUpSpec && Array.isArray(levelUpSpec.neededSlots) && levelUpSpec.neededSlots.length > 0 && levelUpSpec.neededSlots.length < 6) {
    const locked = (levelUpSpec.lockedPills || [])
      .map((p) => `- (${p.tag}/${p.role}) ${p.title}${p.source ? ` [${p.source}]` : ''}: ${p.body}`)
      .join('\n');
    const weak = (levelUpSpec.weakPills || [])
      .map((p) => `- (${p.tag}/${p.role}) ${p.title}: ${String(p.body || '').slice(0, 150)}`)
      .join('\n');
    if (locked) sections.push(`LOCKED LIKED PILLS (KEEP — DO NOT REPEAT OR PARAPHRASE):\n${locked}`);
    if (weak) sections.push(`WEAK/UNLIKED PILLS TO UPGRADE:\n${weak}`);
    const slotOrder = levelUpSpec.neededSlots.map((s) => `${s.tag}/${s.role}`).join(', ');
    const targetN = candidateCount && candidateCount > levelUpSpec.neededSlots.length ? candidateCount : levelUpSpec.neededSlots.length;
    sections.push(
      targetN > levelUpSpec.neededSlots.length
        ? `OUTPUT: Generate ${targetN} diverse, distinct candidate NDJSON lines covering these needed roles (${slotOrder}) with varied angles, stats, and sources so the best ${levelUpSpec.neededSlots.length} can be selected.`
        : `OUTPUT: Exactly ${levelUpSpec.neededSlots.length} NDJSON lines replacing ONLY these slots in order: ${slotOrder}. Make every replacement noticeably sharper, more specific, and better sourced than the weak pills.`
    );
  } else {
    const targetN = candidateCount && candidateCount > 6 ? candidateCount : 6;
    sections.push(
      targetN > 6
        ? `OUTPUT: Generate ${targetN} diverse, distinct candidate NDJSON lines covering INTRO (tag "I", ~3 pills), STAT (tag "S", ~4 pills), and WF (tag "W", ~3 pills) with non-overlapping angles, sources, and vivid [[highlights]] so the top 6 can be selected.`
        : 'OUTPUT: Exactly 6 NDJSON lines (I, I, S, S, W, W) now.'
    );
  }

  return sections.join('\n\n');
}

export function normalizeSinglePill(p, fallbackSlotIdx = 0, slotSpecOverride = null) {
  if (!p || typeof p !== 'object') return null;
  const body = String(p?.body || '').trim().slice(0, 400);
  if (!body) return null;
  const spec = slotSpecOverride || SLOT_SPEC[fallbackSlotIdx] || { slot: fallbackSlotIdx, tag: 'S', role: 'STAT' };
  const rawTag = String(p?.tag || spec.tag).trim().toUpperCase();
  const tag = slotSpecOverride ? spec.tag : (ALLOWED_TAGS.has(rawTag) ? rawTag : spec.tag);
  const role = slotSpecOverride
    ? spec.role
    : String(p?.role || spec.role).trim().toUpperCase().slice(0, 12);
  const confRaw = String(p?.confidence || 'high').trim().toLowerCase();
  const confidence = ALLOWED_CONFIDENCE.has(confRaw) ? confRaw : 'high';
  const cleanSource = String(p?.source || '')
    .replace(/\s*\[(?:GS\d|UP)-S\d+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  return {
    slot_idx: spec.slot,
    tag,
    role,
    title: String(p?.title || `Value Addition ${spec.slot + 1}`).trim().slice(0, 64),
    source: cleanSource,
    confidence,
    body
  };
}

export function parseNdjsonPills(text, neededSlots = null) {
  const pills = [];
  const raw = String(text || '');
  const maxCount = Array.isArray(neededSlots) && neededSlots.length ? neededSlots.length : 6;

  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim().replace(/^```(?:json|ndjson)?/i, '').replace(/```$/, '').trim();
    if (!t || !t.startsWith('{') || !t.endsWith('}')) continue;
    try {
      const obj = JSON.parse(t);
      const spec = Array.isArray(neededSlots) ? neededSlots[pills.length] : null;
      const norm = normalizeSinglePill(obj, pills.length, spec);
      if (norm) pills.push(norm);
      if (pills.length >= maxCount) return pills;
    } catch { /* ignore incomplete/non-JSON line */ }
  }

  if (!pills.length) {
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s !== -1 && e > s) {
      try {
        const obj = JSON.parse(raw.slice(s, e + 1));
        const arr = Array.isArray(obj?.pills) ? obj.pills : (obj?.body ? [obj] : []);
        for (const item of arr.slice(0, maxCount)) {
          const spec = Array.isArray(neededSlots) ? neededSlots[pills.length] : null;
          const norm = normalizeSinglePill(item, pills.length, spec);
          if (norm) pills.push(norm);
        }
      } catch { /* fall through */ }
    }
  }
  return pills;
}

export function normalizePyqVaResult(pills, fallbackModel, citations = [], searchQueries = []) {
  return {
    model: String(fallbackModel || 'gemini-helium'),
    promptVersion: PYQ_PROMPT_VERSION,
    pills: Array.isArray(pills) ? pills.slice(0, 6) : [],
    citations: Array.isArray(citations) ? citations.slice(0, 6) : [],
    searchQueries: Array.isArray(searchQueries) ? searchQueries.slice(0, 4) : [],
    generatedAt: new Date().toISOString()
  };
}
