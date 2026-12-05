// pob — the RULEBOOK and MARK-SCHEME LIBRARY for "Mark with Pobedonostsev" in the
// Google Docs add-on (an experiment: a suggested level and suggested feedback on a
// 25-mark 7042/1H essay, for a teacher to compare with their own marking).
//
// Same rule as factcheck-search: student essay text goes only to Gemini, through
// Tom's school AI Studio key, from inside the add-on. This function makes NO AI
// call and never sees the essay. Requests are capped at a few KB so an essay
// cannot be sent here even by mistake. It answers two questions:
//   { action: "rules" }               -> the rulebook, the settings, and the list of
//                                        past-paper essay questions (id + wording)
//   { action: "question", id: "..." } -> AQA's mark scheme and examiner's comments
//                                        for that question
// The add-on matches the question itself, so only an id comes here.
//
// The rulebook and look-up live in data.ts, GENERATED from _build/pob/ by
//   python3 _build/pob/build_function_data.py
// Tune the rulebook there, rebuild, and `npm run deploy:fn pob`: no add-on republish.
//
// AUTH: the add-on's shared secret (x-factcheck-secret), plus a teacher access code
// (x-pob-code) that each teacher types once. The add-on listing is visible to the
// whole school, students included; without the code nothing is returned.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { QUESTIONS, RESPONSE_SCHEMA, RULEBOOK, RULEBOOK_VERSION } from "./data.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, x-factcheck-secret, x-pob-code",
};

// THINKING LEVEL. Measured on Tom's typed scripts with rulebook v3 (2026-11-28):
// HIGH agreed with his level on 21 of 28 runs, MEDIUM on 9 of 14, LOW on 9 of 14
// (small samples: the differences are within run-to-run noise). But HIGH is
// erratic: 37s to 281s for one essay and up to 10p, against Apps Script's hard
// 6-minute limit for the whole run. MEDIUM took 25-42s and about 1p, so MEDIUM
// ships. A call that passes TIMEOUT_SECONDS is abandoned and retried once at
// FALLBACK_THINKING (10-20s).
const DEFAULT_THINKING = "MEDIUM";
const FALLBACK_THINKING = "LOW";
const TIMEOUT_SECONDS = 150;
const ENV_THINKING = "POB_THINKING_LEVEL";   // LOW | MEDIUM | HIGH, for testing

const MAX_BODY_CHARS = 4_000;        // far too small for an essay: that is the point

function buildSettings(thinking: string) {
  return {
    model: "gemini-3.8-flash",
    fallback_models: [] as string[],
    generation_config: {
      responseMimeType: "application/json",
      responseJsonSchema: RESPONSE_SCHEMA,
      maxOutputTokens: 32_000,
      thinkingConfig: { thinkingLevel: thinking },
    },
    fallback_thinking: FALLBACK_THINKING,
    timeout_seconds: TIMEOUT_SECONDS,
    rulebook_version: RULEBOOK_VERSION,
    max_doc_chars: 24_000,           // about 4,000 words; longer documents are marked by selection
    min_doc_chars: 600,              // about 100 words: less than this is not an essay
    // Share of a question's distinctive words that must appear near the top of the
    // document (or in its title) for the add-on to treat it as that past-paper question.
    match_threshold: 0.8,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// ---- alerting (same pattern as factcheck-search) ------------------------------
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
        text: `${detail}\n\nLogs:\nhttps://supabase.com/dashboard/project/prmpzclkdjtrphsemrgm/functions/pob/logs\n\n(Further alerts muted for ${ALERT_COOLDOWN_MS / 60_000} minutes.)`,
      }),
      signal: ctl.signal,
    });
  } catch (_) {
    // swallow: alerting must not break the request
  } finally {
    clearTimeout(timer);
  }
}

// A client report carries a stage, an HTTP status and a short code, never essay
// text. Strip to a safe alphabet and length regardless of what was sent.
function safeField(v: unknown): string {
  return String(v ?? "").replace(/[^A-Za-z0-9_ .:\-]/g, "").slice(0, 120);
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const secret = Deno.env.get("FACTCHECK_SECRET");
    if (!secret) throw new Error("FACTCHECK_SECRET is not configured");
    if (req.headers.get("x-factcheck-secret") !== secret) return json({ error: "Unauthorized" }, 401);

    const raw = await req.text();
    if (raw.length > MAX_BODY_CHARS) return json({ error: "Request too large" }, 413);
    let body: { action?: unknown; id?: unknown; client_error?: Record<string, unknown> };
    try {
      body = JSON.parse(raw);
    } catch (_) {
      return json({ error: "Bad request" }, 400);
    }
    if (!body || typeof body !== "object") return json({ error: "Bad request" }, 400);

    // ---- the add-on telling us a marking call failed ----
    if (body.client_error) {
      const e = body.client_error;
      await alertTom(
        "🔴 Pobedonostsev (Docs marking) reported a problem",
        `The add-on reported a failed marking call.\n\nstage: ${safeField(e.stage)}\nhttp status: ${safeField(e.status)}\ncode: ${safeField(e.code)}\nmodel: ${safeField(e.model)}\n\n429 / RESOURCE_EXHAUSTED usually means the AI Studio prepaid credit has run out.\n403 / 400 API_KEY_INVALID means the key in Script Properties is wrong or revoked.\n404 means the model name in the pob function's settings has been retired.\nTIMEOUT_OR_NETWORK means a call ran too long: consider a lower thinking level.`,
      );
      return json({ ok: true });
    }

    // ---- the teacher access code ----
    // Trimmed on both sides: a stray space or line ending in the stored secret
    // must not lock every teacher out.
    const code = (Deno.env.get("POB_ACCESS_CODE") ?? "").trim();
    if (!code) throw new Error("POB_ACCESS_CODE is not configured");
    if ((req.headers.get("x-pob-code") ?? "").trim() !== code) return json({ error: "BAD_CODE" }, 403);

    if (body.action === "rules") {
      const thinking = Deno.env.get(ENV_THINKING) || DEFAULT_THINKING;
      if (!["LOW", "MEDIUM", "HIGH"].includes(thinking)) throw new Error(`${ENV_THINKING} must be LOW, MEDIUM or HIGH`);
      if (!RULEBOOK || RULEBOOK.length < 5_000) throw new Error("data.ts holds no rulebook: rebuild it");
      return json({
        rulebook: RULEBOOK,
        settings: buildSettings(thinking),
        questions: Object.values(QUESTIONS).map((q) => ({ id: q.id, stem: q.stem })),
      });
    }

    if (body.action === "question") {
      const q = typeof body.id === "string" ? QUESTIONS[body.id] : undefined;
      if (!q) return json({ error: "Unknown question" }, 404);
      return json({ question: q });
    }

    return json({ error: "Bad request" }, 400);
  } catch (err) {
    console.error("pob error:", err);
    await alertTom(
      "🔴 Pobedonostsev's rulebook endpoint is erroring",
      `The pob function threw and returned a 500.\n\n${err instanceof Error ? err.message : "Unknown error"}`,
    );
    return json({ error: "Marking is temporarily unavailable. Please try again." }, 500);
  }
});
