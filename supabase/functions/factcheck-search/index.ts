// factcheck-search — the LIBRARY and RULEBOOK for the Google Docs fact-checker.
//
// From Nov 2026 the Docs add-on does its own AI on Gemini, through Tom's school
// AI Studio key. Student essay text must never reach Supabase, Anthropic or OpenAI.
// So this function makes NO AI call and never sees the essay. It receives:
//   - one Gemini embedding (1536 numbers) per essay paragraph, and
//   - a short list of proper-noun keywords per paragraph,
// and returns:
//   - the matching corpus passages (hybrid vector + keyword, migration 54),
//   - the current checking RULES (rules.ts), and
//   - the current SETTINGS (model, generation config, thresholds),
// so the rules can be tuned by redeploying this function, with no add-on republish.
//
// AUTH is the same shared secret as `factcheck` (x-factcheck-secret). The student
// app's Claude/OpenAI functions (potemkin-chat, zhukovsky) are untouched.
//
// No spend cap here on purpose: this function spends nothing. The old £2/day cap
// existed to stop Docs use eating the students' Anthropic budget; Gemini spend is
// on a separate prepaid AI Studio balance, which is its own hard ceiling.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { buildRules, type EvidenceMode } from "./rules.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-factcheck-secret",
};

// ---- the two switches ---------------------------------------------------------
// EVIDENCE MODE
//   "off"      the model flags from real history; the corpus is scope context only
//              (today's validated behaviour, word for word).
//   "require"  every flag must also quote a corpus passage, and the add-on drops
//              any flag whose quote is not in the passages returned here.
// Measured on Gemini, 72 items x 3 passes (2026-11-26): "off" caught 8/8 planted
// errors in a long essay on every pass; "require" caught 2-3 of 8, because the
// model goes quiet when it must also find a quote. So "off" ships. To change it,
// edit the default here and redeploy.
const DEFAULT_EVIDENCE_MODE: EvidenceMode = "off";
// THINKING LEVEL. Same test: LOW matched the default level on accuracy, at about
// 12s and 1.1p for a 1,100-word essay instead of 35-60s and 2.5p. The default
// level's slowest case (65s) is past what Apps Script will reliably wait for.
const DEFAULT_THINKING = "LOW";
// Both can be overridden by environment variable. That exists so the regression
// harness can test each mode against one codebase; production sets neither.
const ENV_MODE = "FACTCHECK_EVIDENCE_MODE";
const ENV_THINKING = "FACTCHECK_THINKING_LEVEL";   // LOW | MEDIUM | HIGH

const EMBED_DIMS = 1536;             // gemini-embedding-001 @ outputDimensionality 1536
const MAX_QUERIES = 15;              // paragraphs per essay (the add-on caps at the same)
const MAX_KEYWORD_CHARS = 2_000;     // per paragraph
const RETRIEVE_K = 4;                // chunks per paragraph
// Big enough that all 15 paragraphs keep at least their best passage (the longest
// chunk is ~2,300 chars). Filled round-robin by rank — see below.
const MAX_CORPUS_CHARS = 36_000;

function buildSettings(mode: EvidenceMode, thinking: string) {
  const issueFields: Record<string, { type: string }> = {
    quote: { type: "string" },
    anchor: { type: "string" },
    correction: { type: "string" },
    replacement: { type: "string" },
    why: { type: "string" },
    confidence: { type: "number" },
  };
  if (mode === "require") issueFields.evidence = { type: "string" };
  return {
    model: "gemini-3.8-flash",
    fallback_models: [] as string[],   // tried in order on 429/5xx, after one retry
    evidence_mode: mode,
    // Passed to Gemini verbatim as generationConfig.
    generation_config: {
      responseMimeType: "application/json",
      responseJsonSchema: {
        type: "object",
        properties: {
          issues: {
            type: "array",
            items: { type: "object", properties: issueFields, required: Object.keys(issueFields) },
          },
        },
        required: ["issues"],
      },
      // Thinking tokens count against this, and a truncated reply is unparseable,
      // so leave real headroom.
      maxOutputTokens: 12_000,
      thinkingConfig: { thinkingLevel: thinking },
    },
    confidence_floor: 0.7,             // drop anything the model is unsure about
    min_evidence_chars: 40,            // letters+digits; shorter "evidence" proves nothing
    max_essay_chars: 12_000,           // ~2,000 words; longer docs are checked by selection
    passages_header: mode === "require"
      ? 'SOURCE MATERIAL (shows the SCOPE and EMPHASIS of this course ONLY — it contains teaching notes and student-written answers and is NOT a fact or spelling authority. It is also the ONLY place an "evidence" quote may be copied from):'
      : "SOURCE MATERIAL (shows the SCOPE and EMPHASIS of this course ONLY — it contains teaching notes and student-written answers and is NOT a fact or spelling authority):",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ---- alerting (mirrors factcheck/alertError) --------------------------------
// Best-effort, never throws, rate limited. Now that the AI call happens inside
// the add-on, a Gemini failure (key revoked, credit exhausted, model retired) is
// invisible to this server unless the add-on reports it — see `client_error`.
const ALERT_EMAIL = "tom.bradshaw@ucs.org.uk";
const ALERT_FROM = "Tom <tom@tsarist-communist-russia-1h.co.uk>";
const ALERT_COOLDOWN_MS = 15 * 60_000;
const ALERT_TIMEOUT_MS = 10_000;

let lastAlertAt = 0;
async function alertTom(subject: string, detail: string): Promise<void> {
  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) return;
  const now = Date.now();
  if (now - lastAlertAt < ALERT_COOLDOWN_MS) return;
  lastAlertAt = now;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ALERT_TIMEOUT_MS);
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: ALERT_FROM,
        to: ALERT_EMAIL,
        subject,
        text: `${detail}\n\nLogs:\nhttps://supabase.com/dashboard/project/prmpzclkdjtrphsemrgm/functions/factcheck-search/logs\n\n(Further alerts muted for ${ALERT_COOLDOWN_MS / 60_000} minutes.)`,
      }),
      signal: ctl.signal,
    });
  } catch (_) {
    // swallow — alerting must not break the request
  } finally {
    clearTimeout(timer);
  }
}

// A client report carries a stage, an HTTP status and a short code — never essay
// text. Strip to a safe alphabet and length regardless of what was sent.
function safeField(v: unknown): string {
  return String(v ?? "").replace(/[^A-Za-z0-9_ .:\-]/g, "").slice(0, 120);
}

type Query = { embedding?: unknown; keywords?: unknown };
type Row = { id: number; source: string; content: string; similarity: number };

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const secret = Deno.env.get("FACTCHECK_SECRET");
    if (!secret) throw new Error("FACTCHECK_SECRET is not configured");
    if (req.headers.get("x-factcheck-secret") !== secret) return json({ error: "Unauthorized" }, 401);

    const body = (await req.json()) as { queries?: unknown; client_error?: Record<string, unknown> };

    // ---- the add-on telling us a check failed or could not be trusted ----
    if (body.client_error) {
      const e = body.client_error;
      await alertTom(
        "🔴 The Docs fact-checker reported a problem",
        `The add-on reported a failed or unverifiable check.\n\nstage: ${safeField(e.stage)}\nhttp status: ${safeField(e.status)}\ncode: ${safeField(e.code)}\nmodel: ${safeField(e.model)}\n\n429 / RESOURCE_EXHAUSTED usually means the AI Studio prepaid credit has run out.\n403 / 400 API_KEY_INVALID means the key in Script Properties is wrong or revoked.\n404 means the model name in factcheck-search SETTINGS has been retired.\nALL_FLAGS_UNVERIFIED means the model raised flags but none had a corpus quote that checked out (evidence mode "require").`,
      );
      return json({ ok: true });
    }

    const mode = (Deno.env.get(ENV_MODE) ?? DEFAULT_EVIDENCE_MODE) as EvidenceMode;
    if (mode !== "off" && mode !== "require") throw new Error(`${ENV_MODE} must be "off" or "require"`);
    const thinking = Deno.env.get(ENV_THINKING) || DEFAULT_THINKING;
    if (!["LOW", "MEDIUM", "HIGH"].includes(thinking)) {
      throw new Error(`${ENV_THINKING} must be LOW, MEDIUM or HIGH`);
    }

    // ---- validate: vectors and keywords only ----
    const queries = body.queries;
    if (!Array.isArray(queries) || queries.length === 0 || queries.length > MAX_QUERIES) {
      return json({ error: `Send 1 to ${MAX_QUERIES} queries` }, 400);
    }
    const clean: { embedding: number[]; keywords: string }[] = [];
    for (const q of queries as Query[]) {
      const emb = q?.embedding;
      if (
        !Array.isArray(emb) || emb.length !== EMBED_DIMS ||
        !emb.every((x) => typeof x === "number" && Number.isFinite(x))
      ) {
        return json({ error: `Each embedding must be ${EMBED_DIMS} finite numbers` }, 400);
      }
      clean.push({
        embedding: emb as number[],
        keywords: typeof q.keywords === "string" ? q.keywords.slice(0, MAX_KEYWORD_CHARS) : "",
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceKey) throw new Error("Server env not configured");
    const sb = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

    // ---- retrieval: one hybrid search per paragraph ----
    const [missing, ...results] = await Promise.all([
      // Chunks with no Gemini vector are invisible to the vector arm. That happens
      // after any ingest until the backfill is re-run, and nothing else would say so.
      sb.from("potemkin_chunks").select("id", { count: "exact", head: true }).is("embedding_gemini", null),
      ...clean.map((q) =>
        sb.rpc("factcheck_search_gemini", {
          query_embedding: q.embedding,
          query_text: q.keywords,
          match_count: RETRIEVE_K,
        })
      ),
    ]);
    const perQuery: Row[][] = results.map((r) => {
      if (r.error) throw new Error(`factcheck_search_gemini failed: ${r.error.message}`);
      return (r.data ?? []) as Row[];
    });
    const all = perQuery.flat();
    if (all.length === 0) throw new Error("search returned no passages");
    // similarity is 0 for a row found by keyword alone. If EVERY row is like that the
    // vector arm is dead (backfill never run, or the column emptied) — fail loudly
    // rather than check essays against keyword hits only.
    if (all.every((row) => !row.similarity)) {
      throw new Error("vector search returned nothing — embedding_gemini is not backfilled");
    }
    if (missing.error) throw new Error(`could not count un-embedded chunks: ${missing.error.message}`);
    if ((missing.count ?? 0) > 0) {
      await alertTom(
        "🟠 Fact-checker: some corpus chunks have no Gemini vector",
        `${missing.count} chunk(s) in potemkin_chunks have no embedding_gemini, so the Docs fact-checker cannot find them by meaning.\n\nFix: python3 _rebuild/09_potemkin_corpus/backfill_gemini_embeddings.py`,
      );
    }

    // Fill the budget ROUND-ROBIN BY RANK: every paragraph's best passage first, then
    // every paragraph's second, and so on. Filling paragraph by paragraph (as the old
    // factcheck did) spends the whole budget on the first three paragraphs.
    const seen = new Set<string>();
    const passages: { id: number; source: string; content: string }[] = [];
    let corpusChars = 0;
    for (let rank = 0; rank < RETRIEVE_K; rank++) {
      for (const rows of perQuery) {
        const row = rows[rank];
        if (!row) continue;
        const key = row.content.slice(0, 80);
        if (seen.has(key)) continue;
        const cost = row.source.length + row.content.length + 10;
        if (corpusChars + cost > MAX_CORPUS_CHARS) continue;
        seen.add(key);
        passages.push({ id: row.id, source: row.source, content: row.content });
        corpusChars += cost;
      }
    }

    return json({ rules: buildRules(mode), settings: buildSettings(mode, thinking), passages });
  } catch (err) {
    console.error("factcheck-search error:", err);
    await alertTom(
      "🔴 The fact-checker's corpus search is erroring",
      `The factcheck-search function threw and returned a 500.\n\n${err instanceof Error ? err.message : "Unknown error"}`,
    );
    return json({ error: "Fact-checking is temporarily unavailable. Please try again." }, 500);
  }
});
