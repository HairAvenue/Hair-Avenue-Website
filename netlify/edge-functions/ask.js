// Hair Avenue "Ask me anything" assistant (6 Dec 2026).
// Netlify Edge Function at /api/ask. The visitor's question comes in, the salon knowledge is added,
// Claude answers, and the answer streams back as plain text. The API key lives in the Netlify
// environment variable ANTHROPIC_API_KEY (or is injected by Netlify's AI Gateway), never in the page.
//   GET  /api/ask  -> health check (no tokens spent)
//   POST /api/ask  -> { messages: [{ role: "user" | "assistant", content: "..." }], page: "/", cid: "random chat id" }
// Since 7 Dec 2026 each question and its answer is also saved for the salon to review: see "Saving questions and
// answers" below.
// The official Claude SDK, loaded by URL: this site has no build step or package.json, and a URL import is the
// route Netlify documents for edge functions in that case. The version is pinned so a deploy never changes it.
import Anthropic from "https://esm.sh/@anthropic-ai/sdk@1.17.0?target=es2022";
import { INSTRUCTIONS } from "./prompt.js";
import { KNOWLEDGE, BUILT } from "./knowledge.js";

export const config = { path: "/api/ask" };

const MODEL = "claude-opus-5-5";
// A backstop only, not the length of an answer: the instructions keep answers short. Claude Opus 5.5 always thinks
// before it writes and that thinking counts towards this limit, so the old limit of 700 cut some answers off
// part-way, or before the first word (seen in the chat log on 8 Dec 2026).
const MAX_OUTPUT_TOKENS = 4000;
const MAX_MESSAGE_CHARS = 600;      // per visitor message
const MAX_HISTORY = 8;              // messages kept from the conversation
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 20;                // questions per visitor per window (best effort, per edge isolate)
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

// ---- Saving questions and answers (7 Dec 2026) -----------------------------------------------------------------
// Every question and its answer is added to one text file per month in Netlify Blobs: store "ask-log", file
// "chat-2026-12.txt" and so on. The salon reads or downloads it in Netlify under Data & Storage > Blobs.
// Nothing that identifies the visitor is saved: no name, no IP address, only the random id the page makes up for
// each chat so the questions of one conversation can be read together.
// The storage library is loaded at the moment something is saved, inside try/catch, so a problem with it can never
// stop the chat from answering. The same record also goes to the function log, which Netlify keeps for about a day.
const LOG_STORE = "ask-log";
const LOG_MAX_FILE_CHARS = 3_000_000;  // a month this busy falls back to one small file per question
const LOG_TIMEOUT_MS = 8000;
let blobsModule = null;

async function loadBlobs() {
  // Pinned, like the SDK above. 10.0.0 is the last small build that has "only write if nobody else has" (etag) writes.
  if (!blobsModule) blobsModule = await import("https://esm.sh/@netlify/blobs@10.0.0?target=es2022");
  return blobsModule;
}

function errText(err) {
  return String((err && err.message) || err).slice(0, 200);
}

function canberraStamp(d) {
  const zone = "Australia/Canberra";
  const parts = (opts) => {
    const out = {};
    for (const x of new Intl.DateTimeFormat("en-AU", { timeZone: zone, ...opts }).formatToParts(d)) out[x.type] = x.value;
    return out;
  };
  const a = parts({ weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
  const b = parts({ year: "numeric", month: "2-digit" });
  const c = parts({ month: "long", year: "numeric" });
  return {
    when: `${a.weekday} ${a.day} ${a.month} ${a.year}, ${a.hour}:${a.minute} ${(a.dayPeriod || "").toLowerCase()}`.trim(),
    month: `${b.year}-${b.month}`,        // 2026-12
    monthName: `${c.month} ${c.year}`,    // December 2026
  };
}

function logEntry(rec) {
  const head = [rec.when, `chat ${rec.cid}`, rec.followUp ? "follow-up question" : "first question", rec.page ? `page ${rec.page}` : ""].filter(Boolean).join(" | ");
  return `${"-".repeat(70)}\n${head}\nQ: ${rec.q}\nA: ${rec.a || "(no answer)"}${rec.note ? `\n[${rec.note}]` : ""}\n\n`;
}

async function appendToMonth(store, rec, entry) {
  const key = `chat-${rec.month}.txt`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await store.getWithMetadata(key, { type: "text", consistency: "strong" });
    const before = cur && typeof cur.data === "string" ? cur.data : "";
    if (before.length > LOG_MAX_FILE_CHARS) throw new Error("the monthly file is full");
    // The first character is a byte-order mark so Notepad and TextEdit open the file as UTF-8.
    const header = before ? "" : `\uFEFFHair Avenue chat assistant: questions and answers, ${rec.monthName} (Canberra time). Newest at the bottom.\n\n`;
    const entries = ((cur && cur.metadata && Number(cur.metadata.entries)) || 0) + 1;
    const opts = { metadata: { entries, last: rec.iso } };
    // Two visitors can finish at the same moment: write only if the file is still the one just read, else read again.
    if (cur && cur.etag) opts.onlyIfMatch = cur.etag;
    else if (!cur) opts.onlyIfNew = true;
    const res = await store.set(key, before + header + entry, opts);
    if (!res || res.modified !== false) return;
  }
  throw new Error("the monthly file was busy");
}

async function saveExchange(rec) {
  const entry = logEntry(rec);
  try { console.log("ask-log " + JSON.stringify({ t: rec.iso, chat: rec.cid, page: rec.page, q: rec.q, a: rec.a, note: rec.note || undefined })); } catch (_) { /* logging is best effort */ }
  try {
    const blobs = await loadBlobs();
    try {
      await appendToMonth(blobs.getStore({ name: LOG_STORE, consistency: "strong" }), rec, entry);
    } catch (err) {
      // The monthly file could not be updated: keep the record anyway, as a small file of its own in the same store.
      await blobs.getStore(LOG_STORE).set(`single/${rec.month}/${rec.iso.replace(/[:.]/g, "-")}-${rec.cid}.txt`, entry);
      console.log("ask-log: saved as a single file because " + errText(err));
    }
  } catch (err) {
    console.log("ask-log: not saved: " + errText(err));
  }
}

async function logHealth() {
  try {
    const blobs = await loadBlobs();
    const now = new Date();
    const meta = await blobs.getStore({ name: LOG_STORE, consistency: "strong" }).getMetadata(`chat-${canberraStamp(now).month}.txt`);
    const last = meta && meta.metadata && meta.metadata.last ? Date.parse(meta.metadata.last) : 0;
    return { ok: true, savedInLastTenMinutes: !!last && now.getTime() - last < 10 * 60 * 1000 };
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default async (req, context) => {
  if (req.method === "GET") {
    const log = await Promise.race([logHealth(), pause(5000).then(() => ({ ok: false, error: "timed out" }))]);
    return json({ ok: true, model: MODEL, keyPresent: !!env("ANTHROPIC_API_KEY"), gateway: !!env("ANTHROPIC_BASE_URL"), knowledgeBuilt: BUILT, knowledgeChars: KNOWLEDGE.length, promptChars: INSTRUCTIONS.length, maxOutputTokens: MAX_OUTPUT_TOKENS, log });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!originAllowed(req)) return json({ error: "Forbidden" }, 403);

  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || req.headers.get("x-forwarded-for") || "unknown";
  if (rateLimited(ip)) return text("That is a lot of questions in a row. Please wait a few minutes and try again.", 429);

  let body;
  try { body = await req.json(); } catch (_) { return json({ error: "Bad request" }, 400); }
  const messages = cleanMessages(body && body.messages);
  if (!messages.length) return json({ error: "No question" }, 400);
  const page = typeof (body && body.page) === "string" ? body.page.slice(0, 120) : "";
  const cid = typeof (body && body.cid) === "string" && /^[a-z0-9]{6,12}$/.test(body.cid) ? body.cid : "unknown";

  const apiKey = env("ANTHROPIC_API_KEY");
  if (!apiKey) return text("Our assistant is not switched on just yet. You can still book online.", 503);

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
      { type: "text", text: `Today in Canberra is ${todayInCanberra()}.` + (page ? ` The visitor is on the page ${page} of hairavenue.com.au.` : "")
          + " The questions and answers in this chat are saved, without names or IP addresses, so the salon can review and improve the answers. If the visitor asks whether the chat is saved, say so plainly." },
    ],
    messages,
  });

  // The record of this question. It is saved once, after the answer has gone out; context.waitUntil keeps the
  // function alive for that without holding up the visitor.
  const started = new Date();
  const stamp = canberraStamp(started);
  let answer = "", recorded = false, finishSave = () => {};
  const saveDone = new Promise((resolve) => { finishSave = resolve; });
  try { if (context && typeof context.waitUntil === "function") context.waitUntil(saveDone); } catch (_) { /* older runtimes */ }
  const record = (note) => {
    if (recorded) return;
    recorded = true;
    const rec = { iso: started.toISOString(), when: stamp.when, month: stamp.month, monthName: stamp.monthName, cid, page, followUp: messages.length > 1, q: messages[messages.length - 1].content, a: answer.trim(), note };
    Promise.race([saveExchange(rec), pause(LOG_TIMEOUT_MS)]).then(finishSave, finishSave);
  };

  const encoder = new TextEncoder();
  let closed = false, cancelled = false;
  const readable = new ReadableStream({
    start(controller) {
      const push = (s) => { if (!closed && s) controller.enqueue(encoder.encode(s)); };
      const end = () => { if (!closed) { closed = true; controller.close(); } };
      stream.on("text", (delta) => { answer += delta; push(delta); });
      stream.finalMessage().then((message) => {
        let tail = "", note = "";
        if (message.stop_reason === "refusal") { tail = "\n\nSorry, I cannot help with that one."; note = "the model declined to answer"; }
        else if (message.stop_reason === "max_tokens") {
          // The length limit was reached before the answer finished. With no words written yet, say so plainly
          // instead of showing a lone ellipsis; either way the saved record says the answer was cut off.
          tail = answer.trim() ? " …" : "Sorry, I did not manage to finish that answer. Please ask again, or put it a slightly different way.";
          const used = message.usage && message.usage.output_tokens;
          note = "the answer was cut off at the length limit" + (used ? ` (${used} output tokens used)` : "");
        }
        answer += tail;
        push(tail);
        end();
        record(note);
      }).catch((err) => {
        if (cancelled) { record("the visitor closed the chat before the answer finished"); return; }
        let msg;
        if (err instanceof Anthropic.AuthenticationError) msg = "Our assistant is not set up correctly yet. You can still book online.";
        else if (err instanceof Anthropic.RateLimitError) msg = "Lots of questions right now. Please try again in a minute.";
        else if (err instanceof Anthropic.APIConnectionError) msg = "We could not reach our assistant just now. Please try again.";
        else if (err instanceof Anthropic.APIError) msg = `Something went wrong on our side (error ${err.status}). Please try again.`;
        else msg = "Something went wrong on our side. Please try again.";
        answer += "\n\n" + msg;
        push((closed ? "" : "\n\n") + msg);
        end();
        record("the visitor saw an error message: " + ((err && (err.status || err.name)) || "unknown"));
      });
    },
    cancel() { cancelled = true; closed = true; try { stream.abort(); } catch (_) { /* already finished */ } },
  });

  return new Response(readable, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
};
