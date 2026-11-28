// evals/run-evals.js — runs every question in tests.md through the same Claude call the
// live site uses (askClaude in api/chat.js) and writes the answers next to the expected
// answers, for a person to grade.
//
// Run from the project folder:
//   node --env-file=.env evals/run-evals.js                            (the live model)
//   node --env-file=.env evals/run-evals.js --model claude-sonnet-5-5  (another model)
// --env-file loads ANTHROPIC_API_KEY from .env; the key is never printed.
//
// Choosing a model here only affects this eval run. The live site always uses MODEL in api/chat.js.
// Each question is asked on its own, as a brand-new conversation, in the same order every run.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { askClaude, loadChatContext, MODEL, EFFORT, MAX_OUTPUT_TOKENS } from "../api/chat.js";

// Prices in dollars per million tokens, from https://platform.claude.com/docs/en/about-claude/pricing
// (checked 2026-11-28). Only models listed here can be run, so a cost is never worked out with
// another model's prices. To test a new model, add its prices here first.
const PRICES = {
  "claude-haiku-5-5": {
    name: "Claude Haiku 5.5",
    input: 0.10, cacheWrite: 0.125, cacheRead: 0.01, output: 0.50,
    // Haiku 5.5 costs more when a prompt (input + cache reads + cache writes) is over 100,000 tokens
    longPrompt: { overTokens: 100000, input: 0.50, cacheWrite: 0.625, cacheRead: 0.05, output: 2.50 },
  },
  "claude-sonnet-5-5": {
    name: "Claude Sonnet 5.5",
    input: 2.00, cacheWrite: 2.50, cacheRead: 0.10, output: 10.00,
  },
};

// ----- Which model to run: --model <id>, or the live model if none is given -----
const flagIndex = process.argv.indexOf("--model");
const requestedModel = flagIndex === -1 ? MODEL : process.argv[flagIndex + 1];
if (!PRICES[requestedModel]) {
  console.error(`Unknown model "${requestedModel}". Models with prices: ${Object.keys(PRICES).join(", ")}`);
  process.exit(1); // stop before any API call, so nothing is spent
}

// Read tests.md: section names are lines without "- "; questions are "- Question? Expected: ..."
function loadTests(text) {
  const tests = [];
  let section = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("- ") && line.includes(" Expected: ")) {
      const [question, expected] = line.slice(2).split(" Expected: ");
      tests.push({ section, question: question.trim(), expected: expected.trim() });
    } else if (line && !line.startsWith("- ")) {
      section = line;
    }
  }
  return tests;
}

// A fingerprint: a short code made from a text. Any change to the text changes the code,
// so two runs with the same fingerprints were given exactly the same inputs.
function fingerprint(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
}

// Cost of one request, using the prices of the model the API says actually answered
function costOf(usage, modelId) {
  const base = PRICES[modelId];
  if (!base || !usage) return { cost: null, longPrompt: false };
  const input = usage.input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const output = usage.output_tokens ?? 0; // includes thinking tokens
  const longPrompt = Boolean(base.longPrompt) && input + cacheWrite + cacheRead > base.longPrompt.overTokens;
  const p = longPrompt ? base.longPrompt : base;
  const cost = (input * p.input + cacheWrite * p.cacheWrite + cacheRead * p.cacheRead + output * p.output) / 1e6;
  return { cost, longPrompt };
}

// ----- Inputs and their fingerprints -----
const testsText = fs.readFileSync("tests.md", "utf8");
const tests = loadTests(testsText);
const { systemPrompt, aiDetails } = loadChatContext();
const prints = {
  prompt: fingerprint(systemPrompt),
  aiDetails: fingerprint(aiDetails),
  tests: fingerprint(testsText),
};

console.log(`Running ${tests.length} questions on ${requestedModel}...`);

const rows = [];
for (const [i, t] of tests.entries()) {
  const started = Date.now();
  let result;
  try {
    result = await askClaude([{ role: "user", content: t.question }], requestedModel);
  } catch (err) {
    result = { reply: `[ERROR] ${err.message}`, model: null, stopReason: "error", usage: null };
  }
  const seconds = (Date.now() - started) / 1000;
  const { cost, longPrompt } = costOf(result.usage, result.model);
  rows.push({ ...t, ...result, seconds, cost, longPrompt });
  console.log(`${i + 1}/${tests.length}  ${result.stopReason}  ${seconds.toFixed(1)}s  ${t.question}`);
}

// ----- Totals -----
const answered = rows.filter((r) => r.usage);
const reportedModels = [...new Set(answered.map((r) => r.model))];
const unpriced = answered.filter((r) => r.cost === null);
const totalCost = answered.reduce((sum, r) => sum + (r.cost ?? 0), 0);
const errors = rows.length - answered.length;
const avgSeconds = rows.reduce((s, r) => s + r.seconds, 0) / rows.length;
const avgOutput = answered.length
  ? answered.reduce((s, r) => s + (r.usage.output_tokens ?? 0), 0) / answered.length
  : 0;
const per1000 = answered.length ? (totalCost / answered.length) * 1000 : 0;
const price = PRICES[requestedModel];

// ----- Results file: model name in both the filename and the header -----
const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
const outFile = path.join("evals", "results", `results-${requestedModel}-${stamp}.md`);
fs.mkdirSync(path.dirname(outFile), { recursive: true });

let md = `# Eval results — ${price.name} — ${new Date().toLocaleString()}\n\n`;
md += `| | |\n|---|---|\n`;
md += `| Model requested | \`${requestedModel}\`${requestedModel === MODEL ? " (live model)" : ""} |\n`;
md += `| Model that answered (from the API) | ${reportedModels.map((m) => `\`${m}\``).join(", ") || "none"} |\n`;
md += `| Settings | effort \`${EFFORT}\`, max output tokens ${MAX_OUTPUT_TOKENS} |\n`;
md += `| Prices used (per million tokens) | input $${price.input}, cache write $${price.cacheWrite}, cache read $${price.cacheRead}, output $${price.output} |\n`;
md += `| Questions | ${rows.length} (${errors} errors) |\n`;
md += `| Total cost | $${totalCost.toFixed(4)} |\n`;
md += `| Cost per 1,000 questions | $${per1000.toFixed(2)} |\n`;
md += `| Average time / output tokens | ${avgSeconds.toFixed(1)}s / ${Math.round(avgOutput)} tokens |\n`;
md += `| Input fingerprints | prompt \`${prints.prompt}\` · AI details \`${prints.aiDetails}\` · tests \`${prints.tests}\` |\n\n`;
md += `Runs are comparable only when all three fingerprints match.\n\n`;
if (reportedModels.some((m) => m !== requestedModel)) {
  md += `**Warning:** the API reported a different model than requested. Costs use the reported model's prices.\n\n`;
}
if (unpriced.length) {
  md += `**Warning:** ${unpriced.length} answers came from a model with no prices listed, so the total leaves them out.\n\n`;
}
if (rows.some((r) => r.longPrompt)) {
  md += `**Note:** some prompts were over 100,000 tokens and were priced at the higher long-prompt rate.\n\n`;
}
md += `Grade each answer: PASS (has the expected key point, no invented facts) or FAIL.\n\n`;
for (const [i, r] of rows.entries()) {
  const costText = r.cost === null ? "cost unknown" : `$${r.cost.toFixed(5)}`;
  md += `## ${i + 1}. ${r.question}\n\n`;
  md += `*${r.section}* · ${r.seconds.toFixed(1)}s · ${r.usage?.output_tokens ?? "?"} output tokens · ${costText} · stop: ${r.stopReason}\n\n`;
  md += `**Expected:** ${r.expected}\n\n`;
  md += `**Answer:**\n\n${r.reply}\n\n`;
  md += `**Grade:** \n\n---\n\n`;
}
fs.writeFileSync(outFile, md);

console.log(`\nDone. ${price.name}: $${totalCost.toFixed(4)} total, $${per1000.toFixed(2)} per 1,000 questions`);
if (unpriced.length || errors) console.log(`Check the results file: ${errors} errors, ${unpriced.length} unpriced answers`);
console.log(`Results written to ${outFile}`);
