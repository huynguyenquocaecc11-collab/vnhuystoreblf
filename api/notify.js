const MAX_PER_MINUTE = 20;
const recentCalls = [];

function checkRateLimit() {
  const now = Date.now();
  while (recentCalls.length > 0 && now - recentCalls[0] > 60000) {
    recentCalls.shift();
  }
  if (recentCalls.length >= MAX_PER_MINUTE) return false;
  recentCalls.push(now);
  return true;
}

function cleanText(val, maxLen) {
  return String(val || "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, maxLen);
}

const COLOR_MAP = {
  deposit_bank: 0x10b981, // emerald
  deposit_card: 0xf59e0b, // amber
  order_boost: 0xd946ef,  // fuchsia
  order_fruit: 0xec4899,  // pink
  order_robux: 0x06b6d4,  // cyan
  order_acc: 0x8b5cf6,    // violet
  chat: 0x3b82f6          // blue
};

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  if (!checkRateLimit()) {
    return res.status(429).json({ ok: false, error: "Rate limited" });
  }

  const discordUrl = String(process.env.DISCORD_WEBHOOK_URL || "").trim();
  const tgToken = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const tgChatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();

  if (!discordUrl && !(tgToken && tgChatId)) {
    return res.status(200).json({ ok: false, configured: false });
  }

  const body = typeof req.body === "string"
    ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })()
    : (req.body || {});

  const type = cleanText(body.type || "info", 40);
  const title = cleanText(body.title || "Thông báo mới từ HuyGameShop", 120);
  const details = cleanText(body.details || "", 800);
  const vnTime = new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
  const color = COLOR_MAP[type] || 0xa855f7;

  const tasks = [];

  if (discordUrl && /^https:\/\/(ptb\.|canary\.)?discord(app)?\.com\/api\/webhooks\//i.test(discordUrl)) {
    tasks.push(
      fetch(discordUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: "HuyGameShop Bot",
          embeds: [{
            title,
            description: details || "(Không có chi tiết thêm)",
            color,
            footer: { text: `HuyGameShop • ${vnTime}` }
          }]
        })
      }).catch((e) => console.error("Discord notify err:", e && e.message))
    );
  }

  if (tgToken && tgChatId) {
    const tgText = `${title}\n${details ? details + "\n" : ""}⏰ ${vnTime}`;
    tasks.push(
      fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: tgChatId,
          text: tgText
        })
      }).catch((e) => console.error("Telegram notify err:", e && e.message))
    );
  }

  if (tasks.length === 0) {
    return res.status(200).json({ ok: false, configured: false });
  }

  await Promise.all(tasks);
  return res.status(200).json({ ok: true });
};
