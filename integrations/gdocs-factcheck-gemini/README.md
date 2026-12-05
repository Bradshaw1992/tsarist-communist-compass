# Zhukovsky fact-check for Google Docs — Gemini edition

Replaces `../gdocs-factcheck/` (Haiku via the `factcheck` edge function). Same notes
block; two fact-check levels (the third, "correct in place", was removed 2026-11-28). What changed is where the AI runs.

**The rule this satisfies:** student essay text goes only to Gemini, through the
school AI Studio key. It never reaches Supabase, Anthropic or OpenAI.

```
Google Doc
  │ 1. each paragraph ──────────────▶ Gemini (gemini-embedding-001, 1536 dims)
  │ 2. numbers + proper-noun keywords ▶ Supabase factcheck-search
  │       ◀── corpus passages + rules + settings
  │ 3. essay + passages + rules ─────▶ Gemini (model named in settings)
  │       ◀── flags, each with an "evidence" quote from the passages
  │ 4. drop any flag whose evidence is not in the passages; mark the rest
```

| Piece | Where | Changes take effect |
|---|---|---|
| Rules, model, thresholds | `supabase/functions/factcheck-search/` (`rules.ts`, `buildSettings` in `index.ts`) | on `npm run deploy:fn factcheck-search` — no republish |
| Corpus search | `_rebuild/05_phase1/54_gemini_embeddings.sql` | paste into the SQL Editor |
| Corpus Gemini vectors | `_rebuild/09_potemkin_corpus/backfill_gemini_embeddings.py` | re-run after any ingest or corpus edit |
| Client | `Code.gs` here | new Apps Script version + Marketplace version bump |

Script Properties (Apps Script → Project Settings): `FACTCHECK_SECRET` (already
there) and `GEMINI_API_KEY`. Changing either needs no redeploy.

## Two modes (a server setting: `evidence_mode`)

- **`off` (the default):** today's validated logic, word for word. The model flags from
  real history; the corpus passages show the course's scope and emphasis only.
  `check_rules.ts` proves these rules equal the live `CHECKER` exactly.
- **`require`:** every flag must also quote a corpus passage stating the correct fact,
  and `validateIssues_` drops any flag whose quote is not in the passages (comparing
  letters and digits only). If every flag is dropped the add-on says "not checked",
  never "no errors", and Tom is emailed.

Why `off` is the default: a stand-in run on Haiku (2026-11-26) found `require` gave
more wrong corrections (the corpus contains lines that contradict correct claims, and
the rule turns them into "verified evidence") and missed far more real errors. The
Gemini regression decides which ships. To switch, change `DEFAULT_EVIDENCE_MODE` in
`factcheck-search/index.ts` and redeploy.

## Testing

```bash
node _app/integrations/gdocs-factcheck-gemini/test_pure.mjs      # logic only: no network, no keys
python3 _rebuild/09_potemkin_corpus/audit/fc_baseline_haiku.py   # current checker, for comparison
deno run --allow-read --no-lock _app/supabase/functions/factcheck-search/check_rules.ts
node _rebuild/09_potemkin_corpus/audit/gemini_regression.mjs --mode off --runs 3
node _rebuild/09_potemkin_corpus/audit/gemini_regression.mjs --mode require --runs 3
```

The regression run executes this `Code.gs` and the real edge function (locally, under
deno) against the live corpus, so it works before anything is deployed. It needs
migration 54 applied, the backfill run, and `GEMINI_API_KEY` in
`_rebuild/09_potemkin_corpus/.env`. Its texts are Tom's gold sentences and synthetic
essays — never student work.

## Mark with Pobedonostsev (added 2026-11-28, an experiment)

A second menu item in the same add-on. One click runs the fact check (highlights +
comments) and writes a suggested level and suggested feedback for a 25-mark essay at
the end of the Doc, under `— Pobedonostsev: suggested marking —`. For a teacher to
compare with their own marking: it is not a mark.

```
Google Doc
  │ 1. access code ───────────────────▶ Supabase pob  ◀── rulebook + settings + 33 question stems
  │ 2. match the question locally (Doc title + opening lines against the stems)
  │ 3. question id only ──────────────▶ Supabase pob  ◀── AQA mark scheme + examiner's comments
  │ 4. essay + rulebook + mark scheme ▶ Gemini        ◀── level, working notes, feedback
  │ 5. drop any quotation not found in the Doc; write the block; then run the fact check
```

| Piece | Where | Changes take effect |
|---|---|---|
| Rulebook, output rules, reply schema | `_build/pob/rulebook/` (essay.md, output.md, schema.json) | `python3 _build/pob/build_function_data.py`, then `npm run deploy:fn pob` |
| AQA mark schemes and examiner comments | `_build/pob/lookup/questions.json` (built by `lookup/build_lookup.py`) | same |
| Model, thinking level, time limit, limits | `buildSettings` in `supabase/functions/pob/index.ts` | `npm run deploy:fn pob` |
| Teacher access code | Supabase secret `POB_ACCESS_CODE`; copy in `_build/pob/ACCESS_CODE.txt` (git-ignored) | `supabase secrets set …` |
| Client | `Code.gs` here | new Apps Script version + Marketplace version bump |

A question that only resembles a past paper is confirmed with the teacher (Yes/No) before
its mark scheme is used; the block ends with a "Marked against:" line. A block is its
heading and its own lines only, so re-running or clearing never removes anything a
student wrote. Deployed 2026-11-29 (function version 1).

The `pob` function refuses any request over 4,000 characters, so an essay cannot be
sent to it even by mistake. `data.ts` is generated: never edit it by hand.

Tests: `node test_pure.mjs` (logic and document handling, no network) and
`node _build/pob/trial/pob_e2e.mjs` (this Code.gs + the real `pob` function run
locally + real Gemini, on three typed scripts; costs a few pence). The rulebook's
agreement with Tom's marking is measured by `_build/pob/trial/pob_trial.py`; see
`_build/pob/FIRST_TRIAL_REPORT.md`. Set-up steps for Tom: `_build/pob/MONDAY_SETUP.md`.

The third fact-check level ("correct in place") was removed at the same time.

## When it breaks

- The search function emails Tom on any 500.
- A failed Gemini call (credit exhausted, key revoked, model retired) is reported by
  the add-on to the search function, which emails Tom. The report carries a stage, an
  HTTP status and a code — no essay text.
- A truncated or unparseable Gemini reply is an error, never "no errors found".

## Rollback

Set the Marketplace "Script version" back. Version 5 is this file with Pobedonostsev;
version 4 is the Gemini fact check alone (three levels); version 3 is the old client,
which calls the Anthropic `factcheck` function and must not be used for student essays.
