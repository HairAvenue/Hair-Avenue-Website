// Hair Avenue "Ask me anything" assistant (6 Dec 2026).
// Netlify Edge Function at /api/ask. The visitor's question comes in, the salon knowledge is added,
// Claude answers, and the answer streams back as plain text. The API key lives in the Netlify
// environment variable ANTHROPIC_API_KEY (or is injected by Netlify's AI Gateway), never in the page.
//   GET  /api/ask  -> health check (no tokens spent)
//   POST /api/ask  -> { messages: [{ role: "user" | "assistant", content: "..." }], page: "/" }
// The official Claude SDK, loaded by URL: this site has no build step or package.json, and a URL import is the
// route Netlify documents for edge functions in that case. The version is pinned so a deploy never changes it.
import Anthropic from "https://esm.sh/@anthropic-ai/sdk@1.17.0?target=es2022";
import { INSTRUCTIONS } from "./prompt.js";
import { KNOWLEDGE, BUILT } from "./knowledge.js";

export const config = { path: "/api/ask" };

const MODEL = "claude-opus-5-5";
const MAX_OUTPUT_TOKENS = 700;      // answers are short by design
const MAX_MESSAGE_CHARS = 600;      // per visitor message
const MAX_HISTORY = 8;              // messages kept from the conversation
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 20;                // questions per visitor per window (best effort, per edge isolate)
const PHONE = "0449 801 937";
const ALLOWED_HOSTS = [/(^|\.)hairavenue\.com\.au$/, /\.netlify\.app$/, /^localhost$/, /^127\.0\.0\.1$/];

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > RATE_MAX;
}

function env(name) {
  try {
    const n = globalThis.Netlify;
    if (n && n.env && typeof n.env.get === "function") return n.env.get(name) || undefined;
  } catch (_) { /* not on Netlify */ }
  try {
    const d = globalThis.Deno;
    if (d && d.env && typeof d.env.get === "function") return d.env.get(name) || undefined;
  } catch (_) { /* no env access */ }
  return undefined;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
function text(body, status = 200) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

function originAllowed(req) {
  const o = req.headers.get("origin") || req.headers.get("referer");
  if (!o) return true; // same-origin fetches from older browsers may omit both
  try {
    const host = new URL(o).hostname;
    return ALLOWED_HOSTS.some((re) => re.test(host));
  } catch (_) { return false; }
}

function cleanMessages(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const m of input.slice(-MAX_HISTORY)) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") continue;
    const c = m.content.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, MAX_MESSAGE_CHARS);
    if (c) out.push({ role: m.role, content: c });
  }
  while (out.length && out[0].role !== "user") out.shift();
  if (!out.length || out[out.length - 1].role !== "user") return [];
  return out;
}

function todayInCanberra() {
  return new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Canberra", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date());
}

export default async (req, context) => {
  if (req.method === "GET") {
    return json({ ok: true, model: MODEL, keyPresent: !!env("ANTHROPIC_API_KEY"), gateway: !!env("ANTHROPIC_BASE_URL"), knowledgeBuilt: BUILT, knowledgeChars: KNOWLEDGE.length });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!originAllowed(req)) return json({ error: "Forbidden" }, 403);

  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for") || "unknown";
  if (rateLimited(ip)) return text(`That is a lot of questions in a row. Please wait a few minutes and try again, or call us on ${PHONE}.`, 429);

  let body;
  try { body = await req.json(); } catch (_) { return json({ error: "Bad request" }, 400); }
  const messages = cleanMessages(body && body.messages);
  if (!messages.length) return json({ error: "No question" }, 400);
  const page = typeof (body && body.page) === "string" ? body.page.slice(0, 120) : "";

  const apiKey = env("ANTHROPIC_API_KEY");
  if (!apiKey) return text(`Our assistant is not switched on just yet. Please call us on ${PHONE} or book online.`, 503);

  const client = new Anthropic({ apiKey, baseURL: env("ANTHROPIC_BASE_URL") || undefined, timeout: 30_000, maxRetries: 1 });

  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: MAX_OUTPUT_TOKENS,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low" },
    system: [
      // Stable, cached: instructions + salon knowledge. Anything that changes per request goes after this block.
      { type: "text", text: INSTRUCTIONS + KNOWLEDGE, cache_control: { type: "ephemeral" } },
      { type: "text", text: `Today in Canberra is ${todayInCanberra()}.` + (page ? ` The visitor is on the page ${page} of hairavenue.com.au.` : "") },
    ],
    messages,
  });

  const encoder = new TextEncoder();
  const readable = new ReadableStream({
    start(controller) {
      let closed = false;
      const push = (s) => { if (!closed && s) controller.enqueue(encoder.encode(s)); };
      const end = () => { if (!closed) { closed = true; controller.close(); } };
      stream.on("text", (delta) => push(delta));
      stream.finalMessage().then((message) => {
        if (message.stop_reason === "refusal") push(`\n\nI cannot help with that one, but the salon team can: call us on ${PHONE}.`);
        else if (message.stop_reason === "max_tokens") push(" …");
        end();
      }).catch((err) => {
        let msg;
        if (err instanceof Anthropic.AuthenticationError) msg = `Our assistant is not set up correctly yet. Please call us on ${PHONE} or book online.`;
        else if (err instanceof Anthropic.RateLimitError) msg = `Lots of questions right now. Please try again in a minute, or call us on ${PHONE}.`;
        else if (err instanceof Anthropic.APIConnectionError) msg = `We could not reach our assistant just now. Please try again, or call us on ${PHONE}.`;
        else if (err instanceof Anthropic.APIError) msg = `Something went wrong on our side (error ${err.status}). Please try again, or call us on ${PHONE}.`;
        else msg = `Something went wrong on our side. Please try again, or call us on ${PHONE}.`;
        push((closed ? "" : "\n\n") + msg);
        end();
      });
    },
    cancel() { try { stream.abort(); } catch (_) { /* already finished */ } },
  });

  return new Response(readable, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
};
