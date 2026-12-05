// =============================================================================
// daily-backup — Netlify scheduled function
// =============================================================================
// Does the two things the Free plan stops doing for us:
//
//   1. HEARTBEAT. Free pauses a project after 7 days of inactivity. This writes
//      to backup_state every day, from OUTSIDE Supabase. Outside matters:
//      pg_cron lives in the database, so it dies exactly when the project is
//      paused or spend-restricted — the moment you need it most.
//   2. BACKUP. Free has no backups of any kind. This emails a gzipped JSON
//      snapshot to Tom daily, so the worst case is losing one day rather than
//      everything since the last time someone remembered to run a script.
//
// WHY EMAIL. At this size (~200 KB a day) an attachment is the whole storage
// problem solved: Resend is already wired up and already the alerting channel,
// so there is no new account, no new credential and no new bill, and a mailbox
// gives free retention and search. Object storage (R2/B2) is the upgrade path
// if the daily ever outgrows an inbox.
//
// WHAT IT DELIBERATELY DOES NOT COVER
// The corpus (potemkin_chunks) and the content tables are not in the daily.
// They change only when Tom changes them, so a snapshot of them never goes
// stale on its own — `_rebuild/09_potemkin_corpus/export_backup.py` remains the
// on-change/monthly full. To make drift in them VISIBLE rather than silent,
// the email reports their row counts every day: if a count moves and no full
// snapshot was taken, it is there in writing.
//
// KNOWN GAP, stated rather than papered over: user_wrong_answers rows are
// UPDATED in place by the spaced-repetition logic (resolved_at, interval_days,
// next_review_at) without any column that reliably marks the update. An
// incremental keyed on missed_at therefore misses review-state drift on older
// rows. Impact if restored: a student's review intervals revert to their state
// at the last full snapshot and self-correct within a week of normal use. That
// is judged immaterial; the alternative is an updated_at trigger on a 42k-row
// live table, which is a bigger change than the problem.
//
// ENV (Netlify → Site configuration → Environment variables)
//   SUPABASE_URL                 e.g. https://prmpzclkdjtrphsemrgm.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY    service_role key — bypasses RLS, keep secret
//   RESEND_API_KEY               same key the edge functions use
//   BACKUP_EMAIL_TO              optional, defaults to ALERT_EMAIL below
// =============================================================================

import { gzipSync } from "node:zlib";

const ALERT_EMAIL = "tom.bradshaw@ucs.org.uk";
const ALERT_FROM = "Tom <tom@tsarist-communist-russia-1h.co.uk>";

const PAGE = 1000; // PostgREST caps a page at 1000 rows whatever `limit` asks
const OVERLAP_MS = 60 * 60 * 1000; // re-fetch the last hour: clock skew, rows
// written mid-run, and a session that started before the watermark and
// completed after it. Duplicates are free — the restore keys on primary key.
const FIRST_RUN_DAYS = 30; // no watermark yet: bound the first email
const MAX_WINDOW_DAYS = 60; // a longer gap than this is not an incremental
// problem, it is a "take a full snapshot" problem, and the email says so.

// Small, or mutated in place, so an incremental would miss edits. Pulled whole
// every run. ~155 KB gzipped between them, measured 2026-11-10.
const FULL = [
  "user_profiles",
  "user_entitlements", // paid memberships — small and the most costly to lose
  "user_spec_confidence", // updated in place, no insert timestamp
  "user_extract_attempts",
  "classes",
  "class_members",
  "question_flags",
  "user_feedback",
  "school_requests",
  "content_reports",
  "potemkin_usage_daily",
  "factcheck_usage_daily",
  "email_sends",
];

// Large and append-mostly: only rows newer than the watermark.
const INCREMENTAL = {
  user_wrong_answers: "missed_at",
  user_sessions: "started_at",
  user_blank_recalls: "submitted_at",
  potemkin_conversations: "created_at",
};

// Not backed up here — counted only, so drift is visible. See the header.
const COUNT_ONLY = [
  "potemkin_chunks",
  "potemkin_lexeme_df",
  "zhukovsky_exemplars",
  "spec_points",
  "recall_content",
  "fact_questions",
  "concept_questions",
  "chronology_questions",
  "exam_questions",
  "extracts",
  "extract_sets",
  "exam_guides",
  "extract_vault",
  "schools",
  "question_review_queue",
  "igcse_profiles",
];

function env(name, fallback) {
  const v = process.env[name];
  if (!v && fallback === undefined) throw new Error(`missing env ${name}`);
  return v || fallback;
}

function rest(key) {
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
}

// HEAD with count=exact, and deliberately no `select`: four of the counted
// tables (potemkin_lexeme_df, recall_content, exam_guides, schools) have no
// `id` column, so `select=id` 400s on them. No column names, no body, no rows.
async function countOf(base, headers, table) {
  const res = await fetch(`${base}/rest/v1/${table}`, {
    method: "HEAD",
    headers: { ...headers, Prefer: "count=exact" },
  });
  if (!res.ok) throw new Error(`${table}: count HTTP ${res.status}`);
  return Number(res.headers.get("content-range").split("/")[1]);
}

// Pages until the server's own count is reached, rather than trusting that a
// short page means the end. A truncated backup that looks complete is worse
// than no backup.
async function fetchAll(base, headers, table, filter = "") {
  const rows = [];
  let total = null;
  for (let from = 0; ; from += PAGE) {
    const res = await fetch(
      `${base}/rest/v1/${table}?select=*${filter}&limit=${PAGE}&offset=${from}`,
      { headers: { ...headers, Prefer: "count=exact" } },
    );
    if (!res.ok) throw new Error(`${table}: HTTP ${res.status} ${await res.text()}`);
    total ??= Number(res.headers.get("content-range").split("/")[1]);
    const batch = await res.json();
    rows.push(...batch);
    if (!batch.length || rows.length >= total) break;
  }
  if (rows.length !== total) {
    throw new Error(`${table}: got ${rows.length} rows, server said ${total}`);
  }
  return rows;
}

async function sendMail(key, { subject, text, attachments }) {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: ALERT_FROM,
      to: env("BACKUP_EMAIL_TO", ALERT_EMAIL),
      subject,
      text,
      ...(attachments ? { attachments } : {}),
    }),
  });
  if (!res.ok) throw new Error(`Resend HTTP ${res.status} ${await res.text()}`);
}

async function patchState(base, headers, patch) {
  const res = await fetch(`${base}/rest/v1/backup_state?id=eq.1`, {
    method: "PATCH",
    headers: { ...headers, Prefer: "return=minimal" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(`backup_state PATCH HTTP ${res.status} ${await res.text()}`);
}

export default async () => {
  const base = env("SUPABASE_URL").replace(/\/$/, "");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  const resendKey = env("RESEND_API_KEY");
  const headers = rest(key);
  const startedAt = new Date();

  // ---- 1. Heartbeat first, and on its own ------------------------------------
  // This is the one thing that must happen even if everything below fails: a
  // missed backup costs a day of student data, a missed heartbeat eventually
  // costs the whole app being awake.
  try {
    await patchState(base, headers, { last_heartbeat_at: startedAt.toISOString() });
  } catch (e) {
    try {
      await sendMail(resendKey, {
        subject: "🔴 Russia: heartbeat write FAILED",
        text:
          `The daily heartbeat could not write to backup_state, so the project is ` +
          `no longer being kept awake and Free will pause it after 7 days.\n\n${e.stack || e}\n`,
      });
    } catch (_) {
      /* alerting must not mask the original failure */
    }
    throw e;
  }

  // ---- 2. Work out the window ------------------------------------------------
  let state;
  try {
    const res = await fetch(`${base}/rest/v1/backup_state?id=eq.1&select=*`, { headers });
    if (!res.ok) throw new Error(`backup_state read HTTP ${res.status}`);
    [state] = await res.json();
  } catch (e) {
    await reportFailure(resendKey, base, headers, e);
    throw e;
  }

  const maxWindowStart = new Date(startedAt - MAX_WINDOW_DAYS * 86400_000);
  let since = state?.last_backup_at
    ? new Date(new Date(state.last_backup_at).getTime() - OVERLAP_MS)
    : new Date(startedAt - FIRST_RUN_DAYS * 86400_000);
  let windowCapped = false;
  if (since < maxWindowStart) {
    since = maxWindowStart;
    windowCapped = true;
  }

  // ---- 3. Fetch --------------------------------------------------------------
  try {
    const payload = { exported_at: startedAt.toISOString(), source: base, since: since.toISOString(), tables: {} };
    const lines = [];
    let rowTotal = 0;

    // Fetched concurrently, not because 30-odd sequential requests are slow in
    // themselves but because Netlify's function time limit is the one hard
    // ceiling here and a first run (a 30-day window) pages a lot more than a
    // daily one. Promise.all over map preserves table order in the report.
    const fulls = await Promise.all(
      FULL.map((t) => fetchAll(base, headers, t).then((rows) => [t, rows])),
    );
    for (const [t, rows] of fulls) {
      payload.tables[t] = { mode: "full", rows };
      rowTotal += rows.length;
      lines.push(`  full         ${t.padEnd(24)} ${rows.length}`);
    }

    const sinceIso = encodeURIComponent(since.toISOString());
    const incs = await Promise.all(
      Object.entries(INCREMENTAL).map(([t, col]) =>
        fetchAll(base, headers, t, `&${col}=gte.${sinceIso}`).then((rows) => [t, col, rows]),
      ),
    );
    for (const [t, col, rows] of incs) {
      payload.tables[t] = { mode: "incremental", since_column: col, rows };
      rowTotal += rows.length;
      lines.push(`  incremental  ${t.padEnd(24)} ${rows.length}`);
    }

    const counts = Object.fromEntries(
      await Promise.all(COUNT_ONLY.map((t) => countOf(base, headers, t).then((n) => [t, n]))),
    );
    payload.counts_only = counts;

    // ---- 4. Email ------------------------------------------------------------
    const gz = gzipSync(Buffer.from(JSON.stringify(payload)));
    const stamp = startedAt.toISOString().slice(0, 16).replace("T", "_").replace(":", "");
    const kb = (gz.length / 1024).toFixed(0);

    await sendMail(resendKey, {
      subject: `Russia backup ${stamp} — ${rowTotal} rows, ${kb} KB`,
      text: [
        `Incremental backup since ${since.toISOString()}`,
        windowCapped
          ? `\n⚠️  The window was capped at ${MAX_WINDOW_DAYS} days, which means this ` +
            `job had not run for longer than that. Rows older than the cap are NOT in ` +
            `this file. Run _rebuild/09_potemkin_corpus/export_backup.py for a full ` +
            `snapshot before relying on these.\n`
          : "",
        "",
        ...lines,
        "",
        `  ${rowTotal} rows, ${kb} KB gzipped`,
        "",
        "Not in this file — snapshot these with export_backup.py when they change:",
        ...COUNT_ONLY.map((t) => `  ${t.padEnd(24)} ${counts[t]}`),
        "",
        "Restore: gunzip, then load each table's rows by primary key (upsert —",
        "the window overlaps by an hour on purpose, so duplicates are expected).",
      ].join("\n"),
      attachments: [{ filename: `russia-backup-${stamp}.json.gz`, content: gz.toString("base64") }],
    });

    // Only now — a watermark must never move past data that was not delivered.
    await patchState(base, headers, {
      last_backup_at: startedAt.toISOString(),
      last_backup_rows: rowTotal,
      last_backup_bytes: gz.length,
      last_error: null,
      last_error_at: null,
    });

    return new Response(`ok: ${rowTotal} rows, ${kb} KB`);
  } catch (e) {
    await reportFailure(resendKey, base, headers, e);
    throw e;
  }
};

async function reportFailure(resendKey, base, headers, e) {
  const detail = String(e?.stack || e).slice(0, 2000);
  try {
    await patchState(base, headers, { last_error: detail, last_error_at: new Date().toISOString() });
  } catch (_) {
    /* the DB may be the thing that is broken */
  }
  try {
    await sendMail(resendKey, {
      subject: "🔴 Russia: daily backup FAILED",
      text:
        `The daily backup threw, so there is no backup for today and the ` +
        `watermark has NOT moved — tomorrow's run will cover both days.\n\n` +
        `${detail}\n\nLogs: Netlify → Functions → daily-backup\n`,
    });
  } catch (_) {
    /* swallow — nothing useful left to do */
  }
}

// 03:07 UTC: after midnight-UTC cron contention, before any UK school day.
export const config = { schedule: "7 3 * * *" };
