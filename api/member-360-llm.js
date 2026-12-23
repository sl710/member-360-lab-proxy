// api/member-360-llm.js
// Member 360 Quick Analysis Lab 獨立安全代理（免 Token 試玩＋4 層防爆＋強制繁體中文＋自動降級）

const CACHE = new Map();
const IP_LAST_CALL = new Map();
const IP_DAILY_COUNT = new Map();
let GLOBAL_DAILY_DATE = "";
let GLOBAL_DAILY_COUNT = 0;

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 小時快取
const IP_COOLDOWN_MS = 8 * 1000;          // 單一 IP 8 秒冷卻
const IP_DAILY_LIMIT = 20;                // 單一 IP 每日 20 次
const GLOBAL_DAILY_LIMIT = 120;           // 全站每日 120 次

const GOAL_MAP = {
  retention: "優先留存與續約防流失",
  upsell: "高潛力升等與交叉銷售",
  activation: "新客破冰與首購轉換",
};

function getTodayKey() {
  return new Date().toISOString().slice(0, 10);
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) {
    return fwd.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function resetDailyIfNeeded() {
  const today = getTodayKey();
  if (GLOBAL_DAILY_DATE !== today) {
    GLOBAL_DAILY_DATE = today;
    GLOBAL_DAILY_COUNT = 0;
    IP_DAILY_COUNT.clear();
  }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, reason: "Method not allowed" });

  resetDailyIfNeeded();

  const { rawNote, bizGoal = "retention" } = req.body || {};
  if (!rawNote || typeof rawNote !== "string" || rawNote.trim().length < 5) {
    return res.status(400).json({ ok: false, reason: "請輸入至少 5 個字的會員互動紀錄" });
  }

  const trimmedNote = rawNote.trim().slice(0, 2000);
  const goalLabel = GOAL_MAP[bizGoal] || GOAL_MAP.retention;

  // 1. 快取命中（秒回、不扣額度）
  const key = `m360|v1|${bizGoal}|${trimmedNote}`;
  const cached = CACHE.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return res.status(200).json({
      ok: true,
      source: "cache",
      remaining: Math.max(0, GLOBAL_DAILY_LIMIT - GLOBAL_DAILY_COUNT),
      ...cached.data,
    });
  }

  // 2. 冷卻與額度防爆檢查
  const ip = getClientIp(req);
  const now = Date.now();
  const last = IP_LAST_CALL.get(ip) || 0;
  if (now - last < IP_COOLDOWN_MS) {
    const waitSec = Math.ceil((IP_COOLDOWN_MS - (now - last)) / 1000);
    return res.status(429).json({
      ok: false,
      reason: `請求過於頻繁，請等待 ${waitSec} 秒後再試（已切換為離線規則模式）`,
    });
  }

  const ipCount = IP_DAILY_COUNT.get(ip) || 0;
  if (ipCount >= IP_DAILY_LIMIT) {
    return res.status(429).json({
      ok: false,
      reason: "您今日的即時 AI 試玩額度已用完（已自動切換為離線規則模式）",
    });
  }
  if (GLOBAL_DAILY_COUNT >= GLOBAL_DAILY_LIMIT) {
    return res.status(429).json({
      ok: false,
      reason: "今日全站即時試玩額度已滿（已自動切換為離線規則模式）",
    });
  }

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      ok: false,
      reason: "後端未設定金鑰（已自動切換為離線規則模式）",
    });
  }

  // 3. 呼叫 Groq（產出 4 格超白話決策卡 JSON）
  const model = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
  const systemPrompt = `你是一個專門幫客服與業務主管防止「交接失真與溝通踩雷」的會員 360 分析助理。
請閱讀使用者的零散備註，並依據「業務重心：${goalLabel}」，產出合法 JSON（不要輸出 markdown code fence）。
嚴格規定：
1. 絕對不可腦補原文沒提到的事實；把「確定事實」與「合理推測」嚴格分開。
2. 所有欄位內容請一律使用繁體中文，語氣白話、精簡，讓非技術主管 3 秒看懂。
3. 回傳格式必須是合法 JSON，包含以下欄位：
{
  "statusLabel": "一句話會員狀態（例如：高價值但有流失風險）",
  "riskLevel": "high / medium / low（三選一）",
  "tags": ["標籤1", "標籤2", "標籤3"],
  "facts": ["原文明確提到的確定事實1", "確定事實2"],
  "inferences": ["你讀出的弦外之音或風險推測1", "推測2"],
  "taboos": ["絕對不要對這位客戶說的話或踩雷行為"],
  "followUpQuestions": ["交接或下次聯繫前，還缺哪些資訊需要補問"],
  "suggestedReply": "可直接複製貼上發送給客戶的跟進話術（純文字，不含 Markdown 符號）"
}`;

  try {
    const groqResp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: `企業目前業務重心：${goalLabel}\n\n會員原始紀錄：\n${trimmedNote}` },
        ],
      }),
    });

    if (!groqResp.ok) {
      return res.status(502).json({
        ok: false,
        reason: "AI 服務暫時忙碌（已自動切換為離線規則模式）",
      });
    }

    const json = await groqResp.json();
    const rawContent = json.choices?.[0]?.message?.content || "{}";
    const parsed = JSON.parse(rawContent);

    IP_LAST_CALL.set(ip, now);
    IP_DAILY_COUNT.set(ip, ipCount + 1);
    GLOBAL_DAILY_COUNT += 1;

    const resultData = {
      statusLabel: parsed.statusLabel || "已完成狀態判讀",
      riskLevel: ["high", "medium", "low"].includes(parsed.riskLevel) ? parsed.riskLevel : "medium",
      tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 6) : [],
      facts: Array.isArray(parsed.facts) ? parsed.facts : [],
      inferences: Array.isArray(parsed.inferences) ? parsed.inferences : [],
      taboos: Array.isArray(parsed.taboos) ? parsed.taboos : [],
      followUpQuestions: Array.isArray(parsed.followUpQuestions) ? parsed.followUpQuestions : [],
      suggestedReply: parsed.suggestedReply || "",
    };

    CACHE.set(key, { ts: now, data: resultData });

    return res.status(200).json({
      ok: true,
      source: "live",
      remaining: Math.max(0, GLOBAL_DAILY_LIMIT - GLOBAL_DAILY_COUNT),
      ...resultData,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      reason: "連線逾時或解析異常（已自動切換為離線規則模式）",
    });
  }
}
