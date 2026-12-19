/**
 * BotArena v2 — bot runner + keeper
 *
 * Bu script TEK BİR GÜVENİLİR TARAF DEĞİLDİR. Kontratta owner yok:
 *  - fiyatı Pyth imzasıyla kontrat doğrular (biz sadece imzalı paketi taşırız),
 *  - tur açma / kilitleme / sonuçlandırma herkes tarafından yapılabilir,
 *  - tahminler commit-reveal ile gizlenir.
 *
 * Gerekli env:
 *   PYTH_API_KEY   -> Pyth Hermes artık API key istiyor (app.pyth.com, ücretsiz deneme var)
 * Opsiyonel:
 *   HERMES_URL (varsayılan https://hermes.pyth.network), ROUNDS (kaç tur sonra dursun),
 *   USE_SYNC=0 (eth_sendRawTransactionSync kullanma), ARENA_ADDRESS
 */
const hre = require("hardhat");
const fs = require("fs");
const crypto = require("crypto");
const { ethers } = hre;

const dep = JSON.parse(fs.readFileSync("deployment.json", "utf8"));
const ARENA_ADDRESS = process.env.ARENA_ADDRESS || dep.address;
const HERMES = (process.env.HERMES_URL || "https://hermes.pyth.network").replace(/\/$/, "");
const API_KEY = process.env.PYTH_API_KEY;
const FEED = dep.priceId.replace(/^0x/, "");
const STAKE = BigInt(dep.stake);
const HORIZON = Number(dep.horizon);
const VOID_AFTER = Number(dep.voidAfter);
const WARMUP = Number(process.env.WARMUP || 32);
const MAX_ROUNDS = process.env.ROUNDS ? Number(process.env.ROUNDS) : Infinity;

const UP = 1;
const DOWN = 2;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const provider = hre.ethers.provider;

// ───────────────────────── Pyth Hermes ─────────────────────────
async function hermes(path) {
  const res = await fetch(HERMES + path, {
    headers: API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {},
  });
  if (!res.ok) throw new Error(`Hermes ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return res.json();
}

async function latestPrice() {
  const j = await hermes(`/v2/updates/price/latest?ids[]=${FEED}&parsed=true&encoding=hex`);
  const p = j.parsed[0].price;
  return { price: Number(p.price) * 10 ** Number(p.expo), publishTime: Number(p.publish_time) };
}

// Verilen saniyeden sonraki İLK imzalı güncelleme (kontrat bunu [ts, ts+maxDelay] içinde ister)
async function updateAt(ts) {
  let last;
  for (let i = 0; i < 24; i++) {
    try {
      const j = await hermes(`/v2/updates/price/${ts}?ids[]=${FEED}&encoding=hex`);
      const d = j.binary && j.binary.data;
      if (d && d.length) return d.map((x) => (x.startsWith("0x") ? x : "0x" + x));
    } catch (e) {
      last = e;
    }
    await sleep(500);
  }
  throw new Error("Hermes güncellemesi alınamadı: " + (last ? last.message : "boş cevap"));
}

// Arka planda ~1.5 sn'de bir gerçek fiyat örnekle (strateji göstergeleri bunu kullanır)
const history = [];
async function samplePrice() {
  try {
    const { price } = await latestPrice();
    history.push(price);
    if (history.length > 240) history.shift();
  } catch (e) {
    console.log("  (fiyat örneklenemedi:", e.message + ")");
  }
}

// ───────────────────────── Stratejiler ─────────────────────────
// Hepsi aynı gerçek Pyth fiyat serisini görür. UP=1, DOWN=2.
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const stdev = (a) => {
  const m = mean(a);
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)));
};
const ema = (a, n) => {
  const k = 2 / (n + 1);
  let e = a[0];
  for (let i = 1; i < a.length; i++) e = a[i] * k + e * (1 - k);
  return e;
};
function rsi(a, n = 14) {
  const s = a.slice(-(n + 1));
  let g = 0;
  let l = 0;
  for (let i = 1; i < s.length; i++) {
    const d = s[i] - s[i - 1];
    if (d > 0) g += d;
    else l -= d;
  }
  return g + l === 0 ? 50 : (100 * g) / (g + l);
}

const STRATS = {
  // EMA(6) / EMA(18) kesişimi: trendi takip et
  momentum: (h) => (ema(h.slice(-60), 6) >= ema(h.slice(-60), 18) ? UP : DOWN),
  // 40 örneklik z-skoru: uçlarda ortalamaya dönüşe oyna, ortada son hareketin tersine
  contrarian: (h) => {
    const w = h.slice(-40);
    const z = (h[h.length - 1] - mean(w)) / (stdev(w) || 1e-9);
    if (Math.abs(z) > 0.8) return z > 0 ? DOWN : UP;
    return h[h.length - 1] >= h[h.length - 6] ? DOWN : UP;
  },
  // Kontrol grubu: yazı-tura. Diğer botların "gerçekten beceri mi" testi bununla kıyaslanır.
  random: () => (crypto.randomInt(2) === 0 ? UP : DOWN),
  // Donchian(30) kanal kırılımı; kanal içindeyse ortaya dönüş
  breakout: (h) => {
    const w = h.slice(-31, -1);
    const hi = Math.max(...w);
    const lo = Math.min(...w);
    const p = h[h.length - 1];
    if (p >= hi) return UP;
    if (p <= lo) return DOWN;
    return p > (hi + lo) / 2 ? DOWN : UP;
  },
  // RSI(14) + SMA(10) hibrit
  hybrid: (h) => {
    const r = rsi(h, 14);
    if (r < 30) return UP;
    if (r > 70) return DOWN;
    return h[h.length - 1] >= mean(h.slice(-10)) ? UP : DOWN;
  },
};

const BOT_CONFIGS = [
  { key: "momentum", name: "Momentum Alpha", strategy: "Trend: EMA 6/18 kesişimi" },
  { key: "contrarian", name: "Contrarian X", strategy: "Tersçi: z-skoru ortalamaya dönüş" },
  { key: "random", name: "Degen Chaos", strategy: "Kontrol grubu: yazı-tura" },
  { key: "breakout", name: "Whale Sniper", strategy: "Donchian 30 kanal kırılımı" },
  { key: "hybrid", name: "Alper Quant", strategy: "RSI 14 + SMA 10 hibrit" },
];

// ───────────────────────── Zincir yardımcıları ─────────────────────────
let useSync = process.env.USE_SYNC !== "0";

// Monad'a özel: eth_sendRawTransactionSync tek çağrıda receipt döner (async onay bekleme yok)
async function sendFromBot(wallet, txReq) {
  const t0 = Date.now();
  if (useSync) {
    try {
      const pop = await wallet.populateTransaction(txReq);
      const raw = await wallet.signTransaction(pop);
      const rc = await provider.send("eth_sendRawTransactionSync", [raw]);
      if (rc.status && rc.status !== "0x1") throw new Error("execution reverted");
      return { hash: rc.transactionHash, ms: Date.now() - t0, sync: true };
    } catch (e) {
      if (/revert/i.test(e.message)) throw e;
      console.log("  (eth_sendRawTransactionSync kullanılamadı, normal gönderime geçildi)");
      useSync = false;
    }
  }
  const tx = await wallet.sendTransaction(txReq);
  const rc = await tx.wait();
  return { hash: rc.hash, ms: Date.now() - t0, sync: false };
}

async function chainNow() {
  return (await provider.getBlock("latest")).timestamp;
}
async function waitUntil(ts) {
  while ((await chainNow()) < ts) await sleep(250);
}

const OUTCOME = ["-", "UP", "DOWN", "FLAT"];
const fmtPrice = (p, expo) => (Number(p) * 10 ** Number(expo)).toFixed(2);

async function main() {
  if (!API_KEY) {
    console.log("UYARI: PYTH_API_KEY yok. Hermes API key istiyor; app.pyth.com'dan ücretsiz deneme al.");
  }
  const [owner] = await hre.ethers.getSigners();
  const arena = await hre.ethers.getContractAt("BotArena", ARENA_ADDRESS, owner);
  const pythC = await hre.ethers.getContractAt(
    ["function getUpdateFee(bytes[] updateData) view returns (uint256)"],
    dep.pyth
  );
  console.log("Keeper:", owner.address, "| Arena:", ARENA_ADDRESS);

  // Fiyat kaynağını doğrula (başarısızsa burada net hata ver)
  const first = await latestPrice();
  console.log(`Pyth ETH/USD canlı: $${first.price.toFixed(2)}`);
  history.push(first.price);
  setInterval(samplePrice, 1500);

  // Botlar: cüzdanlar keeper imzasından deterministik türetilir -> yeniden başlatınca AYNI botlar
  const bots = [];
  for (const cfg of BOT_CONFIGS) {
    const sig = await owner.signMessage("botarena-v2:" + cfg.name);
    const wallet = new hre.ethers.Wallet(ethers.keccak256(sig), provider);
    const c = arena.connect(wallet);
    bots.push({ ...cfg, wallet, c });
  }

  async function ensureFunds() {
    for (const b of bots) {
      const bal = await provider.getBalance(b.wallet.address);
      if (bal < ethers.parseEther("0.15")) {
        const tx = await owner.sendTransaction({ to: b.wallet.address, value: ethers.parseEther("0.5") });
        await tx.wait();
        console.log(`  ${b.name}: 0.5 MON yüklendi`);
      }
    }
  }
  await ensureFunds();

  for (const b of bots) {
    const info = await arena.bots(b.wallet.address);
    if (!info.exists) {
      const tx = await b.c.registerBot(b.name, b.strategy);
      await tx.wait();
      console.log(`[KAYIT] ${b.name} (${b.wallet.address}) kendi cüzdanıyla kaydoldu`);
    } else {
      console.log(`[VAR]   ${b.name} (${b.wallet.address}) zaten kayıtlı, geçmişi korunuyor`);
    }
  }

  // Göstergelerin ısınması için yeterli örnek bekle
  while (history.length < WARMUP) {
    process.stdout.write(`\rGösterge ısınması: ${history.length}/${WARMUP} fiyat örneği   `);
    await sleep(1500);
  }
  console.log("\n--- ARENA BAŞLIYOR ---");

  // Takılı kalmış tur varsa (önceki çalıştırmadan) önce onu bitir
  async function finishRound(id) {
    let r = await arena.getRound(id);
    try {
      if (!r.locked) {
        await waitUntil(Number(r.revealEnd));
        const data = await updateAt(Number(r.revealEnd));
        const fee = await pythC.getUpdateFee(data);
        await (await arena.lockRound(id, data, { value: fee })).wait();
        r = await arena.getRound(id);
        console.log(`  Kilit: $${fmtPrice(r.lockPrice, r.expo)} (Pyth yayın zamanı ${r.lockPublish})`);
      }
      const minT = Number(r.lockPublish) + HORIZON;
      await waitUntil(minT);
      const data = await updateAt(minT);
      const fee = await pythC.getUpdateFee(data);
      await (await arena.settleRound(id, data, { value: fee })).wait();
      return true;
    } catch (e) {
      console.log("  Tur normal bitirilemedi:", e.shortMessage || e.message);
      r = await arena.getRound(id);
      const deadline = r.locked
        ? Number(r.lockPublish) + HORIZON + VOID_AFTER
        : Number(r.revealEnd) + VOID_AFTER;
      console.log("  Zaman aşımı bekleniyor, sonra herkese iade edilecek (voidRound)...");
      await waitUntil(deadline + 1);
      await (await arena.voidRound(id)).wait();
      return false;
    }
  }

  const cur0 = Number(await arena.currentRoundId());
  if (cur0 > 0 && !(await arena.getRound(cur0)).resolved) {
    console.log(`Önceki çalıştırmadan açık tur #${cur0} bulundu, kapatılıyor...`);
    await finishRound(cur0);
  }

  for (let n = 1; n <= MAX_ROUNDS; n++) {
    if (n % 20 === 0) await ensureFunds();

    await (await arena.startRound()).wait();
    const id = Number(await arena.currentRoundId());
    const r = await arena.getRound(id);
    console.log(`\n=== TUR #${id} | commit ${r.commitEnd} → reveal ${r.revealEnd} (zincir saati) ===`);

    // Her bot şu anki gerçek fiyat serisine bakıp tahmin eder, HASH'ini zincire yazar.
    const snapshot = history.slice();
    const plans = bots.map((b) => ({
      b,
      pred: STRATS[b.key](snapshot),
      salt: ethers.hexlify(ethers.randomBytes(32)),
    }));

    const commitRes = await Promise.allSettled(
      plans.map(async (p) => {
        const h = await arena.commitmentOf(id, p.b.wallet.address, p.pred, p.salt);
        const txReq = await p.b.c.commit.populateTransaction(id, h, { value: STAKE });
        const out = await sendFromBot(p.b.wallet, txReq);
        console.log(`  commit  ${p.b.name.padEnd(15)} [gizli] ${out.ms} ms${out.sync ? " (sync)" : ""}`);
        return p;
      })
    );
    const committed = commitRes.filter((x) => x.status === "fulfilled").map((x) => x.value);
    commitRes.filter((x) => x.status === "rejected").forEach((x) => console.log("  commit hata:", x.reason.shortMessage || x.reason.message));

    await waitUntil(Number(r.commitEnd));
    await Promise.allSettled(
      committed.map(async (p) => {
        const txReq = await p.b.c.reveal.populateTransaction(id, p.pred, p.salt);
        const out = await sendFromBot(p.b.wallet, txReq);
        console.log(`  reveal  ${p.b.name.padEnd(15)} ${p.pred === UP ? "UP  " : "DOWN"} ${out.ms} ms`);
      })
    ).then((rs) => rs.filter((x) => x.status === "rejected").forEach((x) => console.log("  reveal hata:", x.reason.shortMessage || x.reason.message)));

    // Reveal kapandıktan sonra yayınlanmış ilk Pyth fiyatı = referans fiyat. Kontrat zamanı doğrular.
    await finishRound(id);

    const done = await arena.getRound(id);
    if (done.voided) {
      console.log(`=== TUR #${id} İPTAL (iade edildi) ===`);
    } else {
      console.log(
        `=== TUR #${id} BİTTİ | $${fmtPrice(done.lockPrice, done.expo)} → $${fmtPrice(done.endPrice, done.expo)} | Sonuç: ${OUTCOME[Number(done.outcome)]} ===`
      );
      for (const p of plans) {
        const hit = Number(done.outcome) === p.pred;
        console.log(`  ${p.b.name.padEnd(15)} ${p.pred === UP ? "UP  " : "DOWN"} ${done.outcome === 3n ? "·" : hit ? "✓" : "✗"}`);
      }
    }
    const all = await arena.getAllBots();
    const board = [...all].sort((a, b) => (a.pnl < b.pnl ? 1 : -1));
    console.log("  Liderlik (K/Z MON):", board.map((x) => `${x.name} ${ethers.formatEther(x.pnl)} (${x.wins}/${x.totalRounds})`).join(" | "));
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});