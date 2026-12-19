const hre = require("hardhat");

// Deploy ettiğimiz gerçek kontrat adresi
const ARENA_ADDRESS = "0xFC5f5C1160db89Ef5a467f46D6591A125F7d9111";

// 5 farklı bot stratejisi
const BOT_CONFIGS = [
  { name: "Momentum Alpha", strategy: "Trend Takipçisi" },
  { name: "Contrarian X", strategy: "Tersçi (Mean-Reversion)" },
  { name: "Degen Chaos", strategy: "Rastgele (Yazı-Tura)" },
  { name: "Whale Sniper", strategy: "Muhafazakar Dalga" },
  { name: "Alper Quant", strategy: "SMA-5 & RSI Hibrit" },
];

// Gerçek canlı fiyat çekme (Binance public API - ETH/USDT)
// Not: 100 ile çarpıp tam sayı yapıyoruz (Solidity uint256 için)
async function getLivePrice() {
  try {
    const res = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT");
    const data = await res.json();
    return Math.round(parseFloat(data.price) * 100);
  } catch (e) {
    // API erişim sorunu olursa yedek ufak dalgalanma
    return Math.round((3000 + (Math.random() - 0.5) * 10) * 100);
  }
}

// Gerçek Teknik Analiz Fonksiyonları (Hareketli Ortalama & RSI)
function calculateSMA(prices, period = 5) {
  if (prices.length === 0) return 0;
  const slice = prices.slice(-period);
  const sum = slice.reduce((acc, p) => acc + p, 0);
  return sum / slice.length;
}

function calculateRSI(prices, period = 6) {
  if (prices.length < 2) return 50; // Yetersiz veride nötr (50)
  const slice = prices.slice(-period - 1);
  let gains = 0;
  let losses = 0;

  for (let i = 1; i < slice.length; i++) {
    const diff = slice[i] - slice[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }

  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

// Strateji Karar Motoru (1 = UP, 2 = DOWN)
function decidePrediction(strategy, prevPrice, currentPrice, priceHistory) {
  if (strategy.includes("Trend")) {
    return currentPrice >= prevPrice ? 1 : 2;
  } else if (strategy.includes("Tersçi")) {
    return currentPrice >= prevPrice ? 2 : 1;
  } else if (strategy.includes("Rastgele")) {
    return Math.random() > 0.5 ? 1 : 2;
  } else if (strategy.includes("SMA-5 & RSI")) {
    // GERÇEK HİBRİT TEKNİK ANALİZ STRATEJİSİ
    const sma5 = calculateSMA(priceHistory, 5);
    const rsi = calculateRSI(priceHistory, 6);

    // Aşırı satım (RSI < 35) -> Tepki yükselişi bekle (UP)
    if (rsi < 35) return 1;
    // Aşırı alım (RSI > 65) -> Düzeltme düşüşü bekle (DOWN)
    if (rsi > 65) return 2;
    // Fiyat SMA-5'in üstündeyse yükseliş trendi (UP), altındaysa (DOWN)
    return currentPrice >= sma5 ? 1 : 2;
  } else {
    // Whale Sniper (Muhafazakar Dalga)
    const diff = Math.abs(currentPrice - prevPrice);
    return diff > 50 ? 2 : 1;
  }
}

async function main() {
  const [owner] = await hre.ethers.getSigners();
  console.log("Owner (Ana Cüzdan):", owner.address);

  const BotArena = await hre.ethers.getContractFactory("BotArena");
  const arena = BotArena.attach(ARENA_ADDRESS);

  // 1. 5 Bot Cüzdanı Oluştur & Kaydet & MON Gönder
  const bots = [];
  console.log("\n--- Botlar hazırlanıyor ve gas gönderiliyor ---");
  for (let i = 0; i < BOT_CONFIGS.length; i++) {
    const wallet = hre.ethers.Wallet.createRandom().connect(hre.ethers.provider);
    const cfg = BOT_CONFIGS[i];

    // Bot cüzdanına 0.5 MON gönder
    const txFund = await owner.sendTransaction({
      to: wallet.address,
      value: hre.ethers.parseEther("0.5"),
    });
    await txFund.wait();

    // Kontrata botu kaydet
    const txReg = await arena.connect(owner).registerBot(wallet.address, cfg.name, cfg.strategy);
    await txReg.wait();

    bots.push({ ...cfg, wallet });
    console.log(`[OK] ${cfg.name} (${wallet.address}) kaydedildi ve 0.5 MON yüklendi.`);
  }

  console.log("\n--- ARENA BAŞLIYOR! Her tur ~8 saniye sürecek ---");
  let prevPrice = await getLivePrice();
  const priceHistory = [prevPrice];

  // Sonsuz döngü: Her turu gerçek Monad işlemi olarak yürüt
  let roundNum = 1;
  while (true) {
    const startPrice = await getLivePrice();
    priceHistory.push(startPrice);
    if (priceHistory.length > 15) priceHistory.shift(); // Son 15 fiyatı tut

    console.log(`\n=== TUR #${roundNum} BAŞLADI | Başlangıç Fiyatı: $${(startPrice / 100).toFixed(2)} ===`);

    const txStart = await arena.connect(owner).startRound(startPrice);
    await txStart.wait();
    const currentRoundId = await arena.currentRoundId();

    // 5 Bot AYNI ANDA (paralel) Monad'a tahmin fırlatsın!
    const t0 = Date.now();
    await Promise.all(
      bots.map(async (bot) => {
        const pred = decidePrediction(bot.strategy, prevPrice, startPrice, priceHistory);
        const label = pred === 1 ? "UP" : "DOWN";
        try {
          const tx = await arena.connect(bot.wallet).submitPrediction(currentRoundId, pred);
          const receipt = await tx.wait();
          const ms = Date.now() - t0;
          console.log(`  -> ${bot.name}: ${label} | Onaylandı: ${ms} ms | Tx: ${receipt.hash}`);
        } catch (err) {
          console.log(`  -> ${bot.name} hata:`, err.message);
        }
      })
    );

    // Fiyatın biraz değişmesi için 6 saniye bekle
    await new Promise((r) => setTimeout(r, 6000));

    const endPrice = await getLivePrice();
    const txResolve = await arena.connect(owner).resolveRound(currentRoundId, endPrice);
    await txResolve.wait();
    console.log(`=== TUR #${roundNum} BİTTİ | Bitiş Fiyatı: $${(endPrice / 100).toFixed(2)} ===`);

    prevPrice = endPrice;
    roundNum++;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});