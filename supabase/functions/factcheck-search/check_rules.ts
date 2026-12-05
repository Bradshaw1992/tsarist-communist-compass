// deno run --allow-read --no-lock check_rules.ts
// Proves the rules cannot drift: "off" must equal the live CHECKER exactly, and
// "require" must build (every swap anchor still present) and differ as intended.
import { buildRules } from "./rules.ts";

const live = await Deno.readTextFile(new URL("../factcheck/index.ts", import.meta.url));
const m = live.match(/const CHECKER = `([\s\S]*?)`;/);
if (!m) throw new Error("CHECKER not found in factcheck/index.ts");
const checker = m[1].replace(/\\`/g, "`").replace(/\\\$/g, "$");

const off = buildRules("off"), req = buildRules("require");
if (off !== checker) throw new Error("rules 'off' differs from the live CHECKER");
for (const s of ["EVIDENCE RULE", '- "evidence":', '"evidence":"..."', "your ONLY ground", "HARD TEST and the EVIDENCE RULE"]) {
  if (!req.includes(s)) throw new Error("rules 'require' is missing: " + s);
  if (off.includes(s)) throw new Error("rules 'off' should not contain: " + s);
}
console.log(`ok — off = live CHECKER (${off.length} chars); require adds ${req.length - off.length} chars`);
