const admin = require("firebase-admin");

const DATABASE_URL = "https://huystore-97055-default-rtdb.asia-southeast1.firebasedatabase.app";

function getAdminApp() {
  if (admin.apps.length > 0) return admin.app();

  let raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw || !String(raw).trim()) {
    const e = new Error("MISSING_ENV");
    e.configCode = "MISSING_ENV";
    throw e;
  }

  raw = String(raw).trim();
  // Remove accidental wrapping quotes if pasted as a quoted string
  if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
    raw = raw.slice(1, -1).trim();
  }

  let cred;
  try {
    cred = JSON.parse(raw);
  } catch (parseErr) {
    const e = new Error(parseErr.message || "JSON parse error");
    e.configCode = "INVALID_JSON";
    throw e;
  }

  if (cred && typeof cred.private_key === "string") {
    cred.private_key = cred.private_key.replace(/\\n/g, "\n");
  }

  if (!cred || !cred.project_id || !cred.client_email || !cred.private_key) {
    const e = new Error("Thiếu trường project_id / client_email / private_key trong JSON.");
    e.configCode = "INVALID_CERT";
    throw e;
  }

  try {
    return admin.initializeApp({
      credential: admin.credential.cert(cred),
      databaseURL: DATABASE_URL
    });
  } catch (certErr) {
    const e = new Error(certErr.message || "Credential init error");
    e.configCode = "INVALID_CERT";
    throw e;
  }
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
    const code = err && err.configCode ? err.configCode : "MISSING_CONFIG";
    console.error("api/spin config error:", code, err && err.message ? err.message : err);
    let userMsg = "Server vòng quay chưa được cấu hình biến FIREBASE_SERVICE_ACCOUNT trên Vercel.";
    if (code === "MISSING_ENV") {
      userMsg = "Chưa tìm thấy biến FIREBASE_SERVICE_ACCOUNT trên Vercel (kiểm tra tên Key, tích Production và bấm Redeploy).";
    } else if (code === "INVALID_JSON") {
      userMsg = "Biến FIREBASE_SERVICE_ACCOUNT bị lỗi JSON (có thể bị thiếu dấu ngoặc hoặc cắt bớt khi dán trên điện thoại).";
    } else if (code === "INVALID_CERT") {
      userMsg = "Khóa Firebase không hợp lệ: " + String(err.message || "kiểm tra lại file JSON Service Account").slice(0, 120);
    }
    return res.status(500).json({
      ok: false,
      code,
      error: userMsg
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

    // Anti-clone check: free spins are only usable after at least 1 approved real deposit
    let hasRealDeposit = false;
    if (Number(user.freeSpins || 0) > 0) {
      const depsSnap = await db.ref("deposits").once("value");
      const allDeps = depsSnap.val() || {};
      hasRealDeposit = Object.values(allDeps).some(d =>
        d &&
        typeof d === "object" &&
        d.uid === uid &&
        d.approved === true &&
        d.revoked !== true &&
        d.isWheelPrize !== true &&
        d.method !== "wheel" &&
        Number(d.amount || 0) > 0
      );
    }

    // Atomic transaction: deduct cost / freeSpin AND add won money / spins in one step
    const txRes = await db.ref("users/" + uid).transaction((current) => {
      if (!current) return current;
      if (current.banned === true) return; // abort
      const curSpins = Number(current.freeSpins || 0);
      const curBal = Number(current.balance || 0);

      if (curSpins > 0 && hasRealDeposit) {
        paidWith = "freeSpin";
        current.freeSpins = curSpins - 1 + prizeSpins;
        current.balance = curBal + prizeMoney;
      } else if (curBal >= spinCost) {
        paidWith = "balance";
        current.freeSpins = curSpins + prizeSpins;
        current.balance = curBal - spinCost + prizeMoney;
      } else if (curSpins > 0 && !hasRealDeposit) {
        paidWith = "need_deposit";
        return; // abort
      } else {
        paidWith = "insufficient";
        return; // abort
      }
      finalBalance = Number(current.balance || 0);
      finalFreeSpins = Number(current.freeSpins || 0);
      return current;
    });

    if (!txRes.committed || paidWith === "need_deposit") {
      if (paidWith === "need_deposit") {
        return res.status(400).json({
          ok: false,
          code: "DEPOSIT_REQUIRED_FOR_FREE_SPIN",
          error: "Tài khoản cần nạp tiền thật ít nhất 1 lần (đã duyệt) để mở khóa lượt quay miễn phí!"
        });
      }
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

    // Log money prize into deposits/ so Admin can view & revoke it anytime (no Rules change needed)
    let prizeRecordId = null;
    if (prizeMoney > 0) {
      prizeRecordId = "vqmm-" + Date.now() + "-" + Math.floor(Math.random() * 1000);
      const vnTime = new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
      await db.ref("deposits/" + prizeRecordId).set({
        id: prizeRecordId,
        uid,
        username: user.username || "Khách",
        method: "wheel",
        isWheelPrize: true,
        prizeLabel: String(prize.label || `+${prizeMoney.toLocaleString("vi-VN")}đ`),
        amount: prizeMoney,
        note: `Trúng thưởng VQMM: ${prize.label || (prizeMoney.toLocaleString("vi-VN") + "đ")}`,
        approved: true,
        approvedAtMs: Date.now(),
        revoked: false,
        time: vnTime
      }).catch((e) => console.error("log wheel prize deposit err:", e && e.message));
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
