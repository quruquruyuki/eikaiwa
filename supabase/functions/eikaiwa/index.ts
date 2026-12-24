// 英会話アプリ用 Supabase Edge Function
// action:
//   transcribe（話した英語の聞き取り・multipart） / chat（会話の相手） / hint（詰まったときの助け舟）
//   review（会話後の添削） / material（ディクテーション・シャドーイングの教材） / tts（英語の読み上げ）
//   pron（発音の採点：読み上げた音声を聞き取り、お題の単語ごとに点数をつける）
// 使うシークレット: ALLOWED_EMAIL, OPENAI_API_KEY（openai_api_key でも可）, ANTHROPIC_API_KEY, SUPABASE_ANON_KEY
// モデルは共通設定（app_settings / eikaiwa）で切り替える
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const APP = "eikaiwa";

const env = (...keys: string[]) => {
  for (const k of keys) {
    const v = Deno.env.get(k) ?? Deno.env.get(k.toLowerCase()) ?? Deno.env.get(k.toUpperCase());
    if (v) return v;
  }
  return "";
};

// ── 全アプリ共通の設定（app_settings）。1分間は使い回す ──
const SETTINGS_TTL = 60_000;
let settingsCache: { at: number; map: Record<string, unknown> } | null = null;
async function appSettings(): Promise<Record<string, unknown>> {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL) return settingsCache.map;
  const map: Record<string, unknown> = {};
  try {
    const key = env("SUPABASE_SERVICE_ROLE_KEY");
    const q = `select=app,key,value&app=in.${encodeURIComponent(`("global","${APP}")`)}`;
    const r = await fetch(`${env("SUPABASE_URL")}/rest/v1/app_settings?${q}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (r.ok) for (const row of await r.json()) map[row.app === "global" ? `global.${row.key}` : row.key] = row.value;
    else console.error("app_settings", r.status, await r.text());
  } catch (e) { console.error("app_settings", e); }
  settingsCache = { at: Date.now(), map };
  return map;
}
async function setting(key: string, fallback: string): Promise<string> {
  const v = (await appSettings())[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}
async function usdOf(model: string, tin: number, tout: number, ain = 0): Promise<number | null> {
  const prices = ((await appSettings())["global.prices"] ?? {}) as Record<string, any>;
  const p = prices[model];
  if (!p || typeof p.in !== "number") return null;
  return (ain * (p.ain ?? p.in) + tin * p.in + tout * p.out) / 1e6;
}

// ログイン中のユーザーが ALLOWED_EMAIL 本人かを確かめる
async function isAllowedUser(req: Request) {
  const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const r = await fetch(`${env("SUPABASE_URL")}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: env("SUPABASE_ANON_KEY") },
  });
  if (!r.ok) return false;
  const u = await r.json();
  // ALLOWED_EMAIL（全アプリ共通）に加えて、英会話だけ使える人を EIKAIWA_ALLOWED_EMAIL に書ける（カンマ区切り）
  const allowed = `${env("ALLOWED_EMAIL")},${env("EIKAIWA_ALLOWED_EMAIL")}`.toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  return !!u.email && allowed.includes(String(u.email).toLowerCase());
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  if (!(await isAllowedUser(req))) return json({ error: "ログインし直してください" }, 401);
  try {
    const ct = req.headers.get("content-type") ?? "";
    if (ct.includes("multipart/form-data")) return json(await transcribe(await req.formData()));
    const b = await req.json();
    switch (b.action) {
      case "chat": return json(await chat(b));
      case "hint": return json(await hint(b));
      case "review": return json(await review(b));
      case "material": return json(await material(b));
      case "tts": return json(await tts(b));
      case "lesson": return json(await lesson(b));
      case "handwriting": return json(await handwriting(b));
      case "pron": return json(await pron(b));
    }
    return json({ error: "不明な処理" }, 400);
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});

// ---------- 聞き取り ----------
async function transcribe(form: FormData) {
  const file = form.get("file") as File;
  if (!file) throw new Error("音声がありません");
  const model = await setting("transcribe_model", "gpt-transcribe");
  const fd = new FormData();
  fd.append("file", file, file.name || "speech.m4a");
  fd.append("model", model);
  fd.append("language", "en");
  fd.append("response_format", "json");
  const prompt = String(form.get("prompt") ?? "");
  // 言い間違いもそのまま書き起こしてほしい（添削・採点に使うため）
  fd.append("prompt", `Transcribe exactly what the speaker says, including grammar mistakes and fillers. Do not correct. ${prompt}`.slice(0, 800));
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST", headers: { Authorization: `Bearer ${env("OPENAI_API_KEY")}` }, body: fd,
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`聞き取り: ${d.error?.message ?? r.status}`);
  const sec = Number(form.get("seconds") ?? 0);
  const prices = ((await appSettings())["global.prices"] ?? {}) as Record<string, any>;
  const perMin = prices[`${model}_per_min`];
  const usd = typeof perMin === "number" && sec ? (sec / 60) * perMin : null;
  return { text: (d.text ?? "").trim(), usd };
}

// ---------- Claude 呼び出し（決まった入れ物に記入させる） ----------
// 「入れ物を必ず使う」指定ができないモデルがあるので、そのときは指定なし（auto）でやり直す
const noForcedTool = new Set<string>();
async function claude(model: string, system: string, messages: any[], tool: any, maxTokens = 1200) {
  const call = (forced: boolean) => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model, max_tokens: forced ? maxTokens : maxTokens + 4000,
      system: forced ? system : `${system}\n\nAlways answer by calling the "${tool.name}" tool exactly once. Do not answer in plain text.`,
      messages, tools: [tool],
      tool_choice: forced ? { type: "tool", name: tool.name } : { type: "auto" },
    }),
  });
  let forced = !noForcedTool.has(model);
  let r = await call(forced);
  let d = await r.json();
  if (!r.ok && forced && /tool_choice/i.test(d.error?.message ?? "")) {
    noForcedTool.add(model); forced = false;
    r = await call(false); d = await r.json();
  }
  if (!r.ok) throw new Error(`AI: ${d.error?.message ?? r.status}`);
  const use = (d.content ?? []).find((c: any) => c.type === "tool_use");
  let out = use?.input;
  if (!out) {
    // 入れ物を使わず文章で返ってきたときは、中のJSONを探す
    const text = (d.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
    const m = text.match(/\{[\s\S]*\}/);
    try { out = m ? JSON.parse(m[0]) : null; } catch { out = null; }
  }
  if (!out) { console.error("no tool_use", model, JSON.stringify(d).slice(0, 1500)); throw new Error("AIの返事を読み取れませんでした"); }
  const usd = await usdOf(model, d.usage?.input_tokens ?? 0, d.usage?.output_tokens ?? 0);
  return { out, usd, model };
}

// レベル（画面の8段階）。古い名前も受け付ける
const LEVEL: Record<string, string> = {
  a1: "The learner is a true beginner (CEFR A1). Use only very basic words (junior high school level), very short sentences (5-8 words), present tense mostly. One idea per sentence. Speak very slowly.",
  a2: "The learner is elementary (CEFR A2). Use basic everyday words and short, simple sentences (up to about 10 words). Avoid idioms and phrasal verbs.",
  a2p: "The learner is pre-intermediate (CEFR A2+). Use common everyday words and short sentences; you may use simple past and future. Avoid idioms.",
  b1: "The learner is intermediate (CEFR B1). Use natural but clear English; avoid rare idioms and slang.",
  b1p: "The learner is intermediate-plus (CEFR B1+). Use natural English with some longer sentences and common phrasal verbs.",
  b2: "The learner is upper-intermediate (CEFR B2). Speak naturally as you would with a colleague, including common idioms and work vocabulary.",
  c1: "The learner is advanced (CEFR C1). Speak at natural speed with idioms, nuance, and varied sentence structures.",
  c2: "The learner is near-native (CEFR C2). Speak exactly as you would with another native speaker, including slang, humor, and fast, complex sentences.",
};
const OLD_LEVEL: Record<string, string> = { starter: "a1", beginner: "a2", intermediate: "b1", upper: "b2", advanced: "c1" };
const levelOf = (l: string) => LEVEL[l] ?? LEVEL[OLD_LEVEL[l]] ?? LEVEL.b1;

// 会話の履歴をClaudeの形に（先頭は必ずユーザー）
function toMessages(history: { role: string; text: string }[]) {
  const msgs = history.filter((m) => m.text?.trim()).map((m) => ({ role: m.role === "ai" ? "assistant" : "user", content: m.text }));
  if (!msgs.length || msgs[0].role !== "user") msgs.unshift({ role: "user", content: "(The learner is ready. Please start the conversation.)" });
  // 同じ役割が続くとエラーになるのでまとめる
  const merged: any[] = [];
  for (const m of msgs) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content += "\n" + m.content; else merged.push({ ...m });
  }
  if (merged[merged.length - 1].role !== "user") merged.push({ role: "user", content: "(continue)" });
  return merged;
}

// ---------- 会話の相手 ----------
const CHAT_TOOL = {
  name: "reply",
  description: "Your next line in the conversation",
  input_schema: {
    type: "object",
    properties: {
      en: { type: "string", description: "What you say, in English. 1-3 sentences. Usually end with a question so the learner keeps talking." },
      ja: { type: "string", description: "Natural Japanese translation of en" },
    },
    required: ["en", "ja"],
  },
};
async function chat(b: any) {
  const { scene = "Casual small talk", level = "b1", history = [] } = b;
  const system = `You are an English conversation partner for a Japanese learner. Stay in role for this scene:
${scene}
${levelOf(level)}
Rules:
- Keep each turn short (1-3 sentences) so the learner speaks more than you.
- Do not correct mistakes during the conversation; just respond naturally (corrections come later).
- If the learner writes in Japanese or seems stuck, gently help in simple English and keep going.
- If this is the first turn, open the scene naturally in character.`;
  const model = await setting("chat_model", "claude-haiku-5-5");
  const r = await claude(model, system, toMessages(history), CHAT_TOOL, 500);
  return { en: r.out.en, ja: r.out.ja, usd: r.usd };
}

// ---------- 助け舟 ----------
const HINT_TOOL = {
  name: "hint",
  description: "Help the stuck learner",
  input_schema: {
    type: "object",
    properties: {
      ja: { type: "string", description: "何をどう答えればよいかの日本語のヒント（1〜2文）" },
      examples: { type: "array", items: { type: "string" }, description: "The learner could say one of these (2 short English examples at their level)" },
    },
    required: ["ja", "examples"],
  },
};
async function hint(b: any) {
  const { scene = "", level = "b1", history = [], want = "" } = b;
  const log = history.map((m: any) => `${m.role === "ai" ? "Partner" : "Learner"}: ${m.text}`).join("\n");
  const system = `You help a Japanese learner of English who is stuck in a role-play conversation. Scene: ${scene}\n${levelOf(level)}`;
  const content = `Conversation so far:\n${log || "(none)"}\n\n${want ? `The learner wants to say (in Japanese): ${want}\n` : ""}Give a hint for the learner's next reply.`;
  const model = await setting("chat_model", "claude-haiku-5-5");
  const r = await claude(model, system, [{ role: "user", content }], HINT_TOOL, 500);
  return { ...r.out, usd: r.usd };
}

// ---------- 会話後の添削 ----------
const REVIEW_TOOL = {
  name: "review",
  description: "Feedback on the learner's English after the conversation",
  input_schema: {
    type: "object",
    properties: {
      overall_ja: { type: "string", description: "全体の講評（日本語で2〜4文。良かった点と次に意識する点）" },
      score: { type: "integer", minimum: 0, maximum: 100, description: "伝わりやすさと正確さの目安点" },
      corrections: {
        type: "array",
        description: "学習者の発言のうち、直すとよいもの（最大8件、重要な順）。問題ない発言は入れない",
        items: {
          type: "object",
          properties: {
            said: { type: "string", description: "学習者が実際に言った英文" },
            better: { type: "string", description: "より自然・正確な言い方" },
            point_ja: { type: "string", description: "どこをなぜ直したか（日本語で短く）" },
          },
          required: ["said", "better", "point_ja"],
        },
      },
      good_ja: { type: "array", items: { type: "string" }, description: "上手に言えていた表現（日本語で短く、最大3件）" },
      phrases: {
        type: "array",
        description: "この場面で覚えておくと役立つ英語表現（4〜6件）。添削で出た言い方を含めてよい",
        items: {
          type: "object",
          properties: { en: { type: "string" }, ja: { type: "string" }, note: { type: "string", description: "使いどころ（日本語で短く）" } },
          required: ["en", "ja"],
        },
      },
    },
    required: ["overall_ja", "score", "corrections", "good_ja", "phrases"],
  },
};
async function review(b: any) {
  const { scene = "", level = "b1", history = [] } = b;
  const log = history.map((m: any) => `${m.role === "ai" ? "Partner" : "Learner"}: ${m.text}`).join("\n");
  if (!history.some((m: any) => m.role !== "ai" && m.text?.trim())) throw new Error("まだ話していません");
  const system = `あなたは日本人の英語学習者を教える、優しく的確な英会話コーチです。場面: ${scene}\n${levelOf(level)}
学習者の発言（Learner）は音声の書き起こしなので、句読点や大文字小文字の違いは指摘しないでください。文法・語彙・自然さに集中してください。`;
  const model = await setting("review_model", "claude-sonnet-5-5");
  const r = await claude(model, system, [{ role: "user", content: `Conversation:\n${log}\n\nPlease review the learner's English.` }], REVIEW_TOOL, 3000);
  return { ...r.out, usd: r.usd };
}

// ---------- 教材（ディクテーション・シャドーイング） ----------
const MATERIAL_TOOL = {
  name: "material",
  description: "Practice sentences for dictation and shadowing",
  input_schema: {
    type: "object",
    properties: {
      title: { type: "string", description: "教材の短いタイトル（日本語）" },
      sentences: {
        type: "array",
        items: {
          type: "object",
          properties: { en: { type: "string" }, ja: { type: "string", description: "自然な日本語訳" } },
          required: ["en", "ja"],
        },
      },
    },
    required: ["title", "sentences"],
  },
};
async function material(b: any) {
  const { scene = "Casual small talk", level = "b1", count = 6, text = "", style = "dialogue" } = b;
  const n = Math.min(12, Math.max(3, Number(count) || 6));
  let content: string;
  if (text.trim()) {
    content = `Split the following English text into practice sentences (one sentence each, keep the original wording; fix only obvious typos). Translate each into Japanese.\n\n${text.slice(0, 6000)}`;
  } else {
    content = `Write ${n} English sentences for listening (dictation) and shadowing practice.
Scene: ${scene}
${levelOf(level)}
Style: ${style === "monologue" ? "a short, coherent talk by one speaker" : "a natural dialogue between two people (do not write speaker names)"}.
Use expressions people really use in this scene. Each sentence 6-20 words.`;
  }
  const model = await setting("review_model", "claude-sonnet-5-5");
  const r = await claude(model, "You create English listening materials for Japanese learners.", [{ role: "user", content }], MATERIAL_TOOL, 3000);
  return { ...r.out, usd: r.usd };
}

// ---------- カリキュラムの「今日のレッスン」 ----------
const LESSON_TOOL = {
  name: "lesson",
  description: "Today's lesson for a Japanese adult relearning English",
  input_schema: {
    type: "object",
    properties: {
      point_title: { type: "string", description: "今日のポイントの見出し（日本語、15字以内）" },
      point_ja: { type: "string", description: "今日の文法・表現のミニ解説（日本語、中学英語があやしい大人向けにやさしく。3〜6行、改行で区切る）" },
      examples: {
        type: "array", description: "ポイントを使った大事な例文3つ（今日の場面で実際に使える文）",
        items: { type: "object", properties: { en: { type: "string" }, ja: { type: "string" } }, required: ["en", "ja"] },
      },
      sentences: {
        type: "array", description: "聞き取り・シャドーイング用の練習文5つ（今日のポイントを使い、場面に沿った自然な流れ）",
        items: { type: "object", properties: { en: { type: "string" }, ja: { type: "string" } }, required: ["en", "ja"] },
      },
      roleplay_ja: { type: "string", description: "会話練習の説明（日本語1〜2文。相手は誰で、学習者は何をするか。今日のポイントを使うミッションを含める）" },
      roleplay_en: { type: "string", description: "Instructions for the AI conversation partner: who you are, the situation, and naturally create chances for the learner to use today's point." },
      quiz: {
        type: "array", description: "TOEIC Part 2 style: 4 questions. Each is a short question or statement, with 3 spoken responses; exactly one is the natural response. Wrong choices should be plausible traps (similar words, wrong tense, unrelated).",
        items: {
          type: "object",
          properties: {
            q: { type: "string" }, choices: { type: "array", items: { type: "string" }, minItems: 3, maxItems: 3 },
            answer: { type: "integer", minimum: 0, maximum: 2 }, ja: { type: "string", description: "問題文と正解の日本語訳、なぜ正解か（短く）" },
          },
          required: ["q", "choices", "answer", "ja"],
        },
      },
    },
    required: ["point_title", "point_ja", "examples", "sentences", "roleplay_ja", "roleplay_en", "quiz"],
  },
};
const DAY_FOCUS: Record<number, string> = {
  1: "Day 1 of 5: introduce the basic form (affirmative sentences) clearly.",
  2: "Day 2 of 5: focus on questions and how to answer them.",
  3: "Day 3 of 5: focus on negative sentences and common mistakes Japanese learners make.",
  4: "Day 4 of 5: apply the point in a slightly longer, realistic exchange.",
  5: "Day 5 of 5: review the whole week's point and combine it with earlier basics. Make the roleplay a bit longer.",
};
async function lesson(b: any) {
  const { title = "", grammar = "", scene = "", level = "a1", day = 1, goal = "" } = b;
  const system = `あなたは、中学英語からやり直す日本人の大人のための英語の先生です。1日15〜20分のカリキュラムの「今日のレッスン」を作ります。
学習者の目的：${goal || "海外旅行・仕事（学会・医師との会話・英語論文）・日常会話・TOEIC"}
英文はレベルに合わせること：${levelOf(level)}
日本語の解説はやさしく、専門用語（「三人称単数」など）を使うときは一言で意味を添えてください。`;
  const content = `今週のテーマ：${title}
今週の文法・表現：${grammar}
場面：${scene}
${DAY_FOCUS[Number(day)] ?? DAY_FOCUS[1]}
Make the content different from a generic textbook: use the scene, and keep every English sentence at the learner's level.`;
  const model = await setting("review_model", "claude-sonnet-5-5");
  const r = await claude(model, system, [{ role: "user", content }], LESSON_TOOL, 4000);
  return { ...r.out, usd: r.usd };
}

// ---------- 手書きの読み取り（ディクテーション） ----------
async function handwriting(b: any) {
  const image = String(b.image ?? "");
  if (image.length < 100) throw new Error("手書きの画像がありません");
  if (image.length > 6_000_000) throw new Error("画像が大きすぎます");
  const model = await setting("hand_model", "claude-sonnet-5-5");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model, max_tokens: 4000,
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: image } },
        { type: "text", text: "This is English handwriting by a learner doing a dictation exercise. Transcribe exactly what is written, letter by letter. Keep every spelling mistake, missing word, and wrong word exactly as written — do NOT correct anything or guess the intended sentence. If a letter is unclear, choose what it most looks like. Output only the transcribed text on one line, nothing else. If nothing is written, output an empty line." },
      ] }],
    }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`読み取り: ${d.error?.message ?? r.status}`);
  const text = (d.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim().replace(/^["“]|["”]$/g, "");
  const usd = await usdOf(model, d.usage?.input_tokens ?? 0, d.usage?.output_tokens ?? 0);
  return { text, usd };
}

// ---------- Gemini の読み上げ（Interactions API） ----------
// 文章は一字一句そのまま読む。style は読み方の指示（読み上げられない）。
// 返すのは WAV（ヘッダーなしの PCM が来たときはここで WAV にする）
const GEMINI_VOICES = ["Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe", "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi", "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi", "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat"];
function wavFromPcm(pcm: Uint8Array, rate: number) {
  const h = new DataView(new ArrayBuffer(44));
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); h.setUint32(4, 36 + pcm.length, true); w(8, "WAVE"); w(12, "fmt ");
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  w(36, "data"); h.setUint32(40, pcm.length, true);
  const out = new Uint8Array(44 + pcm.length); out.set(new Uint8Array(h.buffer), 0); out.set(pcm, 44); return out;
}
function b64ToBytes(b64: string) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
async function geminiTts(opts: { key: string; model: string; text: string; voice: string; style: string; rate?: number }) {
  if (!opts.key) throw new Error("GEMINI_API_KEY が設定されていません");
  const voice = GEMINI_VOICES.includes(opts.voice) ? opts.voice : "Kore";
  const rate = opts.rate ?? 24000;
  const call = (fmt: Record<string, unknown>) => fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
    method: "POST",
    headers: { "x-goog-api-key": opts.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: opts.model,
      input: [{ type: "user_input", content: [{ type: "text", text: opts.text, annotations: [{ type: "speech_metadata", style: opts.style }] }] }],
      response_format: fmt,
      generation_config: { speech_config: [{ voice }] },
    }),
  });
  // 標準の WAV（24kHz）で受け取る（PCMの指定はこのAPIでは断られた。2026-12-23 確認）
  const r = await call({ type: "audio" });
  const t = await r.text();
  if (!r.ok) throw new Error(`読み上げ (${r.status}): ${t.slice(0, 200)}`);
  // deno-lint-ignore no-explicit-any
  const d: any = JSON.parse(t);
  // deno-lint-ignore no-explicit-any
  const steps: any[] = (d.steps ?? []).filter((s: any) => s.type === "model_output");
  // deno-lint-ignore no-explicit-any
  const block = steps.flatMap((s: any) => s.content ?? []).filter((c: any) => c.type === "audio" && c.data).pop();
  if (!block) throw new Error("読み上げの音声を受け取れませんでした");
  const bytes = b64ToBytes(block.data);
  const mime = String(block.mime_type || "");
  const isWav = /wav/i.test(mime) || (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46);
  const m = mime.match(/rate=(\d+)/);
  const wav = isWav ? bytes : wavFromPcm(bytes, m ? Number(m[1]) : rate);
  const outTok = Number(d.usage?.total_output_tokens ?? 0), inTok = Number(d.usage?.total_input_tokens ?? 0);
  return { wav, inTok, outTok };
}

// ---------- 読み上げ ----------
// モデル名が gemini で始まるときは Gemini、それ以外は OpenAI（gpt-4o-mini-tts は 2027-01-06 に提供終了）
async function tts(b: any) {
  const text = String(b.text ?? "").slice(0, 1500);
  if (!text.trim()) throw new Error("読み上げる文がありません");
  const model = await setting("tts_model", "gemini-3.8-flash-tts");
  const voice = b.voice || await setting("tts_voice", "Kore");
  if (model.startsWith("gemini")) {
    const gv = GEMINI_VOICES.includes(b.voice) ? b.voice : await setting("tts_voice", "Kore");
    const { wav } = await geminiTts({ key: env("GEMINI_API_KEY"), model, text, voice: gv,
      style: "Read exactly as written in clear, natural American English at a moderate pace, like a friendly English teacher." });
    return { audio: encodeBase64(wav), mime: "audio/wav" };
  }
  const body: any = { model, voice, input: text, response_format: "mp3" };
  if (model.includes("tts") && !model.startsWith("tts-")) body.instructions = "Speak clear, natural American English at a moderate pace, like a friendly teacher.";
  const r = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { Authorization: `Bearer ${env("OPENAI_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const t = await r.text();
    throw new Error(`読み上げ: ${t.slice(0, 200)}`);
  }
  const buf = new Uint8Array(await r.arrayBuffer());
  return { audio: encodeBase64(buf), mime: "audio/mpeg" };
}


// ---------- 発音の採点 ----------
// しくみ：読み上げた音声を、お題を教えずに OpenAI の聞き取り（pron_model）にかける。
//   ・聞き取れた単語とお題を並べて、合っている／別の語に聞こえた／抜けた を判定
//   ・合っている語は、聞き取りの確かさ（logprobs）を点数にする（はっきり聞こえた語ほど高い）
//   ・別の語に聞こえた語は、つづりを比べて違う所を赤く（例：light が right に聞こえた → l が赤）
//   ・単語ごとの自分の声の位置（秒）は whisper-1 の単語タイムスタンプ（pron_timing_model、空にすると使わない）
//   ・点数の低い語には、AI（pron_tip_model）が日本語で発音のコツをつける
// 音素（舌の位置など）を直接測るものではなく、「英語の聞き取りAIに、言いたい語として確かに聞こえたか」を測る
const PRON_CONTR: Record<string, string> = { "i'm":"i am","you're":"you are","we're":"we are","they're":"they are","he's":"he is","she's":"she is","it's":"it is","that's":"that is",
  "there's":"there is","what's":"what is","let's":"let us","i've":"i have","you've":"you have","we've":"we have","they've":"they have","i'll":"i will",
  "you'll":"you will","we'll":"we will","they'll":"they will","it'll":"it will","i'd":"i would","you'd":"you would","we'd":"we would","don't":"do not",
  "doesn't":"does not","didn't":"did not","can't":"can not","cannot":"can not","won't":"will not","isn't":"is not","aren't":"are not","wasn't":"was not",
  "weren't":"were not","haven't":"have not","hasn't":"has not","wouldn't":"would not","shouldn't":"should not","couldn't":"could not","gonna":"going to","wanna":"want to" };
const PRON_NUM = ["zero","one","two","three","four","five","six","seven","eight","nine","ten","eleven","twelve","thirteen","fourteen","fifteen","sixteen","seventeen","eighteen","nineteen","twenty"];
const pnorm = (w: string) => w.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9'%-]/g, "").replace(/^'+|'+$/g, "");
// 表示用の単語（元の形）ごとに、比べる用のキー列を作る
function pronWords(s: string) {
  const out: { show: string; keys: string[] }[] = [];
  for (const raw of String(s).replace(/[—–]/g, " ").split(/\s+/)) {
    const n = pnorm(raw); if (!n) continue;
    const keys = (PRON_CONTR[n] || (/^\d+$/.test(n) && +n <= 20 ? PRON_NUM[+n] : n)).split(/[\s-]+/).filter(Boolean);
    out.push({ show: raw, keys });
  }
  return out;
}
function editDist(a: string, b: string) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d;
}
const simOf = (a: string, b: string) => { const m = Math.max(a.length, b.length); return m ? 1 - editDist(a, b)[a.length][b.length] / m : 1; };
// お手本の語 a のうち、聞こえた語 b と違う文字に印をつける
function letterDiff(a: string, b: string) {
  const d = editDist(a, b); const bad = Array(a.length).fill(false);
  let i = a.length, j = b.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) { if (a[i - 1] !== b[j - 1]) bad[i - 1] = true; i--; j--; }
    else if (i > 0 && d[i][j] === d[i - 1][j] + 1) { bad[i - 1] = true; i--; }
    else { if (i > 0) bad[i - 1] = true; else if (a.length) bad[0] = true; j--; }
  }
  return bad;
}
async function openaiTranscribe(file: Blob, name: string, model: string, extra: Record<string, string | string[]>) {
  const fd = new FormData();
  fd.append("file", file, name); fd.append("model", model); fd.append("language", "en");
  for (const [k, v] of Object.entries(extra)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${env("OPENAI_API_KEY")}` }, body: fd });
  const t = await r.text();
  if (!r.ok) throw new Error(`聞き取り（${model}）: ${t.slice(0, 200)}`);
  return JSON.parse(t);
}
const PRON_TIP_TOOL = {
  name: "pron_tips",
  description: "Japanese pronunciation tips for words the learner got wrong",
  input_schema: {
    type: "object",
    properties: {
      overall_ja: { type: "string", description: "全体へのひとこと（日本語、60字以内、やさしく具体的に）" },
      words: { type: "array", items: { type: "object", properties: {
        i: { type: "integer", description: "word index given" },
        sound: { type: "string", description: "その語で気をつける音（例: L / th / 語尾の d / 母音 æ）" },
        tip_ja: { type: "string", description: "日本語の短いコツ（50字以内）。口や舌の動かし方を具体的に" },
      }, required: ["i", "sound", "tip_ja"] } },
    },
    required: ["overall_ja", "words"],
  },
};
// deno-lint-ignore no-explicit-any
async function pron(b: any) {
  const target = String(b.target ?? "").trim().slice(0, 400);
  if (!target) throw new Error("お題の英文がありません");
  const words = pronWords(target);
  if (!words.length) throw new Error("お題に英単語がありません");
  const bytes = b64ToBytes(String(b.audio ?? ""));
  if (bytes.length < 2000) throw new Error("声が短すぎるか、録音できていません");
  const mime = String(b.mime || "audio/wav");
  const ext = mime.includes("wav") ? "wav" : mime.includes("webm") ? "webm" : "m4a";
  const file = new Blob([bytes], { type: mime });
  const seconds = Math.max(0.5, Math.min(120, Number(b.seconds) || 5));
  const model = await setting("pron_model", await setting("transcribe_model", "gpt-transcribe"));
  const timingModel = await setting("pron_timing_model", "whisper-1");
  const prices = ((await appSettings())["global.prices"] ?? {}) as Record<string, any>;
  const notes: string[] = [];

  // 1) お題を教えずに聞き取る（教えると、言えていなくても正しい語に直されてしまうため）
  const prompt = "Transcribe exactly what the speaker pronounces, word by word. If a word is mispronounced, write the word it actually sounds like. Do not correct or guess the intended word.";
  const main = (async () => {
    try {
      return { d: await openaiTranscribe(file, `speech.${ext}`, model, { response_format: "json", prompt, "include[]": "logprobs", temperature: "0" }), lp: true };
    } catch (e) {
      notes.push(`確かさ（logprobs）なしで聞き取りました: ${(e as Error).message.slice(0, 120)}`);
      return { d: await openaiTranscribe(file, `speech.${ext}`, model, { response_format: "json", prompt }), lp: false };
    }
  })();
  // 2) 単語ごとの位置（自分の声をその語だけ聞き直すため）
  const timing = timingModel ? openaiTranscribe(file, `speech.${ext}`, timingModel, { response_format: "verbose_json", "timestamp_granularities[]": "word", prompt, temperature: "0" })
    .catch((e) => { notes.push(`単語の位置は取れませんでした: ${(e as Error).message.slice(0, 120)}`); return null; }) : Promise.resolve(null);
  const [{ d, lp }, tm] = await Promise.all([main, timing]);
  const heardText = String(d.text ?? "").trim();

  // 聞こえた単語に「確かさ」をつける（トークンの logprob を文字の位置で単語に割り当て、平均する）
  // deno-lint-ignore no-explicit-any
  const lps: { token: string; logprob: number }[] = lp && Array.isArray(d.logprobs) ? d.logprobs.map((x: any) => ({ token: String(x.token ?? ""), logprob: Number(x.logprob ?? 0) })) : [];
  const joined = lps.map((x) => x.token).join("");
  const base = joined && heardText && joined.trim() === heardText ? joined.indexOf(heardText.charAt(0)) : -1;
  const heard: { k: string; conf: number | null }[] = [];
  {
    const re = /\S+/g; let m: RegExpExecArray | null;
    while ((m = re.exec(heardText))) {
      const n = pnorm(m[0]); if (!n) continue;
      let conf: number | null = null;
      if (base >= 0) {
        const s0 = base + m.index, s1 = s0 + m[0].length; let pos = 0; const got: number[] = [];
        for (const t of lps) { const a = pos, z = pos + t.token.length; pos = z; if (z > s0 && a < s1 && /[A-Za-z0-9]/.test(t.token)) got.push(t.logprob); }
        if (got.length) conf = Math.exp(got.reduce((x, y) => x + y, 0) / got.length);
      }
      const keys = (PRON_CONTR[n] || (/^\d+$/.test(n) && +n <= 20 ? PRON_NUM[+n] : n)).split(/[\s-]+/).filter(Boolean);
      for (const k of keys) heard.push({ k, conf });
    }
  }
  if (lp && base < 0 && heardText) notes.push("確かさを単語に割り当てられなかったので、合っている語は一律の点です");

  // お題のキー列（どの表示語に属するか）
  const ref: { k: string; wi: number }[] = [];
  words.forEach((w, wi) => w.keys.forEach((k) => ref.push({ k, wi })));
  // 並べる（置き換えは、つづりが近いほど安い）
  const n = ref.length, mm = heard.length;
  const C = Array.from({ length: n + 1 }, () => new Float64Array(mm + 1));
  const sub = (i: number, j: number) => ref[i].k === heard[j].k ? 0 : 1.6 - 0.8 * simOf(ref[i].k, heard[j].k);
  for (let i = 0; i <= n; i++) C[i][0] = i; for (let j = 0; j <= mm; j++) C[0][j] = j;
  for (let i = 1; i <= n; i++) for (let j = 1; j <= mm; j++) C[i][j] = Math.min(C[i - 1][j] + 1, C[i][j - 1] + 1, C[i - 1][j - 1] + sub(i - 1, j - 1));
  type Op = { t: "ok" | "sub" | "miss"; ri: number; hj?: number } | { t: "extra"; hj: number };
  const ops: Op[] = []; let i = n, j = mm;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && Math.abs(C[i][j] - (C[i - 1][j - 1] + sub(i - 1, j - 1))) < 1e-9) { ops.push({ t: ref[i - 1].k === heard[j - 1].k ? "ok" : "sub", ri: i - 1, hj: j - 1 }); i--; j--; }
    else if (i > 0 && Math.abs(C[i][j] - (C[i - 1][j] + 1)) < 1e-9) { ops.push({ t: "miss", ri: i - 1 }); i--; }
    else { ops.push({ t: "extra", hj: j - 1 }); j--; }
  }
  ops.reverse();

  // 単語ごとの点数（お題の表示語ごと。短縮形は中の語の平均）
  // deno-lint-ignore no-explicit-any
  const per: any[] = words.map((w) => ({ w: w.show, parts: [] as any[] }));
  const extras: string[] = [];
  for (const o of ops) {
    if (o.t === "extra") { extras.push(heard[o.hj].k); continue; }
    const r = ref[o.ri];
    if (o.t === "ok") {
      const c = heard[o.hj!].conf;
      // 確かさ 1.0 → 100点、0.5 → 約75点、0.2 → 約60点（合っている語は最低 50 点）
      const sc = c == null ? 90 : Math.round(50 + 50 * Math.pow(c, 0.6));
      per[r.wi].parts.push({ k: r.k, t: "ok", conf: c, score: sc, hj: o.hj });
    } else if (o.t === "sub") {
      const h = heard[o.hj!].k, sim = simOf(r.k, h);
      per[r.wi].parts.push({ k: r.k, t: "sub", heard: h, score: Math.round(10 + 35 * sim), bad: letterDiff(r.k, h), hj: o.hj });
    } else per[r.wi].parts.push({ k: r.k, t: "miss", score: 0 });
  }
  // 単語の位置（whisper の単語を、聞こえた単語の順番で対応させる）
  // deno-lint-ignore no-explicit-any
  const tw: { k: string; start: number; end: number }[] = (tm?.words ?? []).flatMap((x: any) => {
    const n = pnorm(String(x.word ?? "")); if (!n) return [];
    const keys = (PRON_CONTR[n] || (/^\d+$/.test(n) && +n <= 20 ? PRON_NUM[+n] : n)).split(/[\s-]+/).filter(Boolean);
    return keys.map((k) => ({ k, start: Number(x.start), end: Number(x.end) }));
  });
  const hjTime = new Map<number, { start: number; end: number }>();
  if (tw.length) {
    // heard と tw をつづりで並べて対応づける
    const A = heard.map((h) => h.k), B = tw.map((t) => t.k);
    const L = Array.from({ length: A.length + 1 }, () => new Int16Array(B.length + 1));
    for (let x = A.length - 1; x >= 0; x--) for (let y = B.length - 1; y >= 0; y--) L[x][y] = A[x] === B[y] ? L[x + 1][y + 1] + 1 : Math.max(L[x + 1][y], L[x][y + 1]);
    let x = 0, y = 0;
    while (x < A.length && y < B.length) { if (A[x] === B[y]) { hjTime.set(x, tw[y]); x++; y++; } else if (L[x + 1][y] >= L[x][y + 1]) x++; else y++; }
  }
  const out = per.map((p, wi) => {
    const parts = p.parts;
    const score = parts.length ? Math.round(parts.reduce((s: number, x: any) => s + x.score, 0) / parts.length) : 0;
    const status = parts.every((x: any) => x.t === "ok") ? "ok" : parts.some((x: any) => x.t === "ok" || x.t === "sub") ? "sub" : "miss";
    const heardW = parts.filter((x: any) => x.t !== "miss").map((x: any) => x.t === "sub" ? x.heard : x.k).join(" ");
    // 表示語の文字ごとに赤印（1語だけのときに、つづりの違う所）
    let marks: boolean[] | null = null;
    const letters = p.w.replace(/[^A-Za-z']/g, "");
    if (parts.length === 1 && parts[0].t === "sub" && letters.toLowerCase().replace(/'/g, "") === parts[0].k.replace(/'/g, "")) marks = parts[0].bad;
    const times = parts.map((x: any) => x.hj != null ? hjTime.get(x.hj) : null).filter(Boolean) as { start: number; end: number }[];
    const confs = parts.map((x: any) => x.conf).filter((c: any) => typeof c === "number");
    return { i: wi, w: p.w, score, status, heard: heardW, conf: confs.length ? Math.round(Math.min(...confs) * 100) / 100 : null, marks,
      start: times.length ? Math.max(0, times[0].start - 0.05) : null, end: times.length ? times[times.length - 1].end + 0.08 : null };
  });
  const score = Math.round(out.reduce((s, x) => s + x.score, 0) / out.length);
  const completeness = Math.round(out.filter((x) => x.status !== "miss").length / out.length * 100);

  // 3) 点数の低い語に、日本語のコツ
  const weak = out.filter((x) => x.score < 80).slice(0, 8);
  let tips: { overall_ja: string; words: { i: number; sound: string; tip_ja: string }[] } | null = null;
  let tipUsd: number | null = 0; let tipModel = "";
  if (weak.length) {
    try {
      tipModel = await setting("pron_tip_model", await setting("chat_model", "claude-haiku-5-5"));
      const list = weak.map((x) => `#${x.i} "${x.w}": ${x.status === "miss" ? "not heard at all" : x.heard && x.heard !== pnorm(x.w) ? `heard as "${x.heard}"` : `recognized but unclear (confidence ${x.conf ?? "?"})`}`).join("\n");
      const r = await claude(tipModel,
        "You are a pronunciation coach for Japanese adult learners of American English. Based ONLY on how a speech recognizer heard each word, say which sound most likely went wrong and give a short, concrete tip in Japanese (mouth/tongue/lips). Typical Japanese issues: L/R, th, f/v, final consonants with extra vowels, æ/ʌ/ɑ, word stress. Be honest that it's a likely cause.",
        [{ role: "user", content: `Target sentence: "${target}"\nWhat the recognizer heard: "${heardText}"\nWeak words:\n${list}` }], PRON_TIP_TOOL, 900);
      tips = r.out; tipUsd = r.usd;
    } catch (e) { notes.push(`コツをつけられませんでした: ${(e as Error).message.slice(0, 100)}`); }
  }
  const pm = prices[`${model}_per_min`], tpm = timingModel ? prices[`${timingModel}_per_min`] : 0;
  const cost = {
    listen: typeof pm === "number" ? seconds / 60 * pm : null,
    timing: timingModel ? (typeof tpm === "number" && tm ? seconds / 60 * tpm : tm ? null : 0) : 0,
    tips: weak.length ? tipUsd : 0,
  };
  const usd = Object.values(cost).every((v) => typeof v === "number") ? Object.values(cost).reduce((a: number, v) => a + (v as number), 0) : null;
  return { target, heard: heardText, words: out, extras, score, completeness, tips, notes,
    engine: { listen: model, logprobs: lp && base >= 0, timing: tm ? timingModel : "", tips: tipModel }, cost, usd };
}
