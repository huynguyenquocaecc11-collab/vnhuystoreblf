const admin = require("firebase-admin");

const DATABASE_URL = "https://huystore-97055-default-rtdb.asia-southeast1.firebasedatabase.app";

function getAdminApp() {
  if (admin.apps.length > 0) return admin.app();
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    throw new Error("MISSING_ENV_FIREBASE_SERVICE_ACCOUNT");
  }
  const cred = JSON.parse(raw);
  return admin.initializeApp({
    credential: admin.credential.cert(cred),
    databaseURL: DATABASE_URL
  });
}

function maskName(name) {
  const s = String(name || "Khách");
  if (s.length <= 3) return s[0] + "**";
  return s.slice(0, 2) + "***" + s.slice(-1);
}

function isBigWinPrize(prize) {
  if (!prize) return false;
  if (prize.type === "money" && Number(prize.val || 0) >= 50000) return true;
  if (prize.type === "voucher" && Number(prize.percent || prize.val || 0) >= 30) return true;
  return Boolean(prize.bigWin);
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  try {
    getAdminApp();
  } catch (err) {
    return res.status(500).json({
      ok: false,
      code: "MISSING_CONFIG",
      error: "Server vòng quay chưa được cấu hình biến FIREBASE_SERVICE_ACCOUNT trên Vercel."
    });
  }

  const authHeader = req.headers.authorization || "";
  const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!idToken) {
    return res.status(401).json({ ok: false, error: "Vui lòng đăng nhập lại để quay thưởng!" });
  }

  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(idToken);
  } catch (err) {
    return res.status(401).json({ ok: false, error: "Phiên đăng nhập hết hạn. Vui lòng đăng nhập lại!" });
  }

  const uid = decoded.uid;
  const db = admin.database();

  try {
    const [pubSnap, userSnap] = await Promise.all([
      db.ref("shop_public/main").once("value"),
      db.ref("users/" + uid).once("value")
    ]);

    const pub = pubSnap.val() || {};
    const prizes = Array.isArray(pub.wheelPrizes) ? pub.wheelPrizes : [];
    if (prizes.length < 2) {
      return res.status(400).json({ ok: false, error: "Vòng quay chưa được cấu hình giải thưởng." });
    }
    const spinCost = Math.max(0, Number(pub.spinCost || 0));
    const user = userSnap.val();
    if (!user) {
      return res.status(404).json({ ok: false, error: "Không tìm thấy tài khoản người dùng." });
    }
    if (user.banned === true) {
      return res.status(403).json({ ok: false, error: "Tài khoản đang bị khóa!" });
    }

    // Weighted random roll securely on server
    const totalWeight = prizes.reduce((sum, p) => sum + Number(p.weight || 1), 0);
    let r = Math.random() * totalWeight;
    let idx = 0;
    for (let i = 0; i < prizes.length; i++) {
      r -= Number(prizes[i].weight || 1);
      if (r <= 0) {
        idx = i;
        break;
      }
    }
    const prize = prizes[idx];
    const prizeMoney = prize.type === "money" ? Math.max(0, Number(prize.val || 0)) : 0;
    const prizeSpins = prize.type === "spin" ? Math.max(0, Number(prize.val || 0)) : 0;

    let paidWith = null;
    let finalBalance = 0;
    let finalFreeSpins = 0;

    // Atomic transaction: deduct cost / freeSpin AND add won money / spins in one step
    const txRes = await db.ref("users/" + uid).transaction((current) => {
      if (!current) return current;
      if (current.banned === true) return; // abort
      const curSpins = Number(current.freeSpins || 0);
      const curBal = Number(current.balance || 0);

      if (curSpins > 0) {
        paidWith = "freeSpin";
        current.freeSpins = curSpins - 1 + prizeSpins;
        current.balance = curBal + prizeMoney;
      } else if (curBal >= spinCost) {
        paidWith = "balance";
        current.freeSpins = curSpins + prizeSpins;
        current.balance = curBal - spinCost + prizeMoney;
      } else {
        paidWith = "insufficient";
        return; // abort
      }
      finalBalance = Number(current.balance || 0);
      finalFreeSpins = Number(current.freeSpins || 0);
      return current;
    });

    if (!txRes.committed || paidWith === "insufficient") {
      return res.status(400).json({
        ok: false,
        code: "INSUFFICIENT_BALANCE",
        error: `Số dư không đủ ${spinCost.toLocaleString("vi-VN")}đ, vui lòng nạp thêm!`
      });
    }

    let wonCode = null;
    let finalWonVouchers = Array.isArray(user.wonVouchers) ? user.wonVouchers.slice() : [];
    if (prize.type === "voucher") {
      const pct = Number(prize.percent || prize.val || 20);
      wonCode = prize.code || ("QUAY" + pct);
      if (!finalWonVouchers.some(v => v && v.code === wonCode)) {
        finalWonVouchers.push({ code: wonCode, type: "percent", value: pct });
        await db.ref("users/" + uid + "/wonVouchers").set(finalWonVouchers);
      }
    }

    const bigWin = isBigWinPrize(prize);
    if (prize.type !== "none") {
      const feedId = "feed-" + Date.now() + "-" + Math.floor(Math.random() * 1000);
      const text = bigWin
        ? `🏆 ${maskName(user.username)} vừa NỔ HŨ trúng ${prize.label}!`
        : `🎡 ${maskName(user.username)} vừa quay trúng ${prize.label}!`;
      await db.ref("public_feed/" + feedId).set({
        text,
        bigWin,
        at: Date.now()
      }).catch(() => {});
    }

    return res.status(200).json({
      ok: true,
      idx,
      prize,
      wonCode,
      bigWin,
      paidWith,
      spinCost,
      balance: finalBalance,
      freeSpins: finalFreeSpins,
      wonVouchers: finalWonVouchers
    });
  } catch (err) {
    console.error("api/spin error:", err);
    return res.status(500).json({ ok: false, error: "Lỗi máy chủ khi quay thưởng. Vui lòng thử lại!" });
  }
};
