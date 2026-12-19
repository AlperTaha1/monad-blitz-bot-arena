import { useEffect, useState, useCallback } from "react";
import { ethers } from "ethers";
import "./App.css";

declare global {
  interface Window {
    ethereum?: any;
  }
}

interface Bot {
  name: string;
  strategy: string;
  wallet: string;
  score: number;
  wins: number;
  totalRounds: number;
  fanVotes: number;
}

interface TxFeedItem {
  txHash: string;
  roundId: number;
  botWallet: string;
  prediction: "UP" | "DOWN";
  timestamp: number;
}

const ARENA_ADDRESS = "0xFC5f5C1160db89Ef5a467f46D6591A125F7d9111";
const RPC_URL = "https://testnet-rpc.monad.xyz";
const EXPLORER = "https://testnet.monadvision.com";

const ABI = [
  "function currentRoundId() view returns (uint256)",
  "function getAllBots() view returns (tuple(string name, string strategy, address wallet, int256 score, uint256 wins, uint256 totalRounds, uint256 fanVotes, bool exists)[])",
  "function voteForBot(address _botWallet)",
  "event PredictionSubmitted(uint256 indexed roundId, address indexed bot, uint8 prediction, uint256 timestamp)"
];

export default function App() {
  const [bots, setBots] = useState<Bot[]>([]);
  const [allBotsMap, setAllBotsMap] = useState<Record<string, string>>({});
  const [feed, setFeed] = useState<TxFeedItem[]>([]);
  const [roundId, setRoundId] = useState<number>(0);
  const [ethPrice, setEthPrice] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("");
  const [votingBot, setVotingBot] = useState<string | null>(null);
  const [lastUpdate, setLastUpdate] = useState<string>("");
  const [realRoundSpeed, setRealRoundSpeed] = useState<number | null>(null);
  const [rpcFetchTimeMs, setRpcFetchTimeMs] = useState<number | null>(null);

  const fetchArenaData = useCallback(async () => {
    try {
      const tStart = performance.now();
      const provider = new ethers.JsonRpcProvider(RPC_URL);
      const contract = new ethers.Contract(ARENA_ADDRESS, ABI, provider);

      const [rId, botData, latestBlock] = await Promise.all([
        contract.currentRoundId(),
        contract.getAllBots(),
        provider.getBlockNumber(),
      ]);

      setRpcFetchTimeMs(Math.round(performance.now() - tStart));
      setRoundId(Number(rId));

      // Tx Feed'de bot isimlerini eşleştirmek için tüm adresleri tut
      const nameMap: Record<string, string> = {};
      const allFormatted: Bot[] = botData.map((b: any) => {
        nameMap[b.wallet.toLowerCase()] = b.name;
        return {
          name: b.name,
          strategy: b.strategy,
          wallet: b.wallet,
          score: Number(b.score),
          wins: Number(b.wins),
          totalRounds: Number(b.totalRounds),
          fanVotes: Number(b.fanVotes),
        };
      });
      setAllBotsMap(nameMap);

      // ÇÖZÜM 1: Aynı isimdeki eski test botlarını temizle!
      // Her bot isminden sadece EN ÇOK TUR OYNAMIŞ (veya en yüksek skorlu) 1 tanesini göster.
      const uniqueByName = new Map<string, Bot>();
      for (const bot of allFormatted) {
        const existing = uniqueByName.get(bot.name);
        if (
          !existing ||
          bot.totalRounds > existing.totalRounds ||
          (bot.totalRounds === existing.totalRounds && bot.score > existing.score)
        ) {
          uniqueByName.set(bot.name, bot);
        }
      }

      const cleanBots = Array.from(uniqueByName.values()).sort(
        (a, b) => b.score - a.score
      );
      setBots(cleanBots);
      setLastUpdate(new Date().toLocaleTimeString("tr-TR"));

      // ÇÖZÜM 2: Gerçek PredictionSubmitted eventlerini çek (daha geniş aralık + fallback)
      let events: any[] = [];
      const ranges = [5000, 2000, 500];
      for (const range of ranges) {
        try {
          const fromBlock = Math.max(0, latestBlock - range);
          events = await contract.queryFilter(
            contract.filters.PredictionSubmitted(),
            fromBlock,
            latestBlock
          );
          if (events.length > 0) break;
        } catch {
          // RPC aralık sınırı verirse bir sonraki daha küçük aralığı dene
        }
      }

      const recentFeed: TxFeedItem[] = events
        .slice(-12)
        .reverse()
        .map((ev: any) => ({
          txHash: ev.transactionHash,
          roundId: Number(ev.args[0]),
          botWallet: ev.args[1],
          prediction: Number(ev.args[2]) === 1 ? "UP" : "DOWN",
          timestamp: Number(ev.args[3]),
        }));

      setFeed(recentFeed);

      // ÇÖZÜM 3: Gerçek tur süresini (on-chain timestamp farkından) hesapla
      if (recentFeed.length >= 2) {
        const roundTimes = new Map<number, number[]>();
        for (const item of recentFeed) {
          if (!roundTimes.has(item.roundId)) roundTimes.set(item.roundId, []);
          roundTimes.get(item.roundId)!.push(item.timestamp);
        }
        const sortedRounds = Array.from(roundTimes.entries()).sort(
          (a, b) => b[0] - a[0]
        );
        if (sortedRounds.length >= 2) {
          const tNew = Math.max(...sortedRounds[0][1]);
          const tPrev = Math.max(...sortedRounds[1][1]);
          const diff = tNew - tPrev;
          if (diff > 0 && diff < 120) {
            setRealRoundSpeed(diff);
          }
        }
      }
    } catch (err) {
      console.error("Veri çekme hatası:", err);
    }
  }, []);

  const fetchPrice = useCallback(async () => {
    try {
      const res = await fetch(
        "https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT"
      );
      const data = await res.json();
      setEthPrice(parseFloat(data.price).toFixed(2));
    } catch {
      // Sessiz geç
    }
  }, []);

  useEffect(() => {
    fetchArenaData();
    fetchPrice();
    const timer = setInterval(() => {
      fetchArenaData();
      fetchPrice();
    }, 3000);
    return () => clearInterval(timer);
  }, [fetchArenaData, fetchPrice]);

  const getBotName = (wallet: string) => {
    return allBotsMap[wallet.toLowerCase()] || `${wallet.slice(0, 6)}...`;
  };

  const connectWallet = async () => {
    if (!window.ethereum) {
      setStatus("MetaMask yüklü değil! Lütfen Chrome'da MetaMask ile aç.");
      return;
    }
    try {
      const accounts = await window.ethereum.request({
        method: "eth_requestAccounts",
      });
      try {
        await window.ethereum.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: "0x279f" }],
        });
      } catch (switchErr: any) {
        if (switchErr?.code === 4902) {
          await window.ethereum.request({
            method: "wallet_addEthereumChain",
            params: [
              {
                chainId: "0x279f",
                chainName: "Monad Testnet",
                rpcUrls: [RPC_URL],
                nativeCurrency: { name: "MON", symbol: "MON", decimals: 18 },
                blockExplorerUrls: [EXPLORER],
              },
            ],
          });
        }
      }
      setAccount(accounts[0]);
      setStatus("Cüzdan bağlandı! Favori botuna oy verebilirsin.");
    } catch {
      setStatus("Bağlantı reddedildi.");
    }
  };

  const handleVote = async (botWallet: string, botName: string) => {
    if (!account) {
      await connectWallet();
      return;
    }
    setVotingBot(botWallet);
    setStatus(`${botName} için Monad Testnet'e oy gönderiliyor...`);
    try {
      const provider = new ethers.BrowserProvider(window.ethereum);
      const signer = await provider.getSigner();
      const contract = new ethers.Contract(ARENA_ADDRESS, ABI, signer);
      const tx = await contract.voteForBot(botWallet);
      await tx.wait();
      setStatus(`Başarılı! ${botName} için oyun zincire yazıldı.`);
      fetchArenaData();
    } catch (err: any) {
      if (err?.message?.includes("nonce")) {
        setStatus("Nonce çakışması: Bot runner aktifken farklı bir MetaMask hesabıyla oy ver.");
      } else {
        setStatus("Oy gönderilemedi veya iptal edildi.");
      }
    } finally {
      setVotingBot(null);
    }
  };

  const monadSeconds = realRoundSpeed ?? 4;
  const ethSeconds = 48; // 4 blok × 12 sn
  const monadPercent = Math.min(100, Math.max(8, Math.round((monadSeconds / ethSeconds) * 100)));
  const speedup = Math.max(1, Math.round(ethSeconds / monadSeconds));

  return (
    <div className="container">
      <header className="header">
        <div>
          <div className="badge">MONAD TESTNET • LIVE ON-CHAIN</div>
          <h1>BOT ARENA</h1>
          <p className="subtitle">
            {bots.length || 5} otonom strateji botu, ETH/USDT fiyat hareketlerini Monad hızında
            gerçek zamanlı tahmin ediyor.
          </p>
        </div>
        <div className="wallet-area">
          {account ? (
            <div className="connected-pill">
              <span className="dot"></span>
              {account.slice(0, 6)}...{account.slice(-4)}
            </div>
          ) : (
            <button className="connect-btn" onClick={connectWallet}>
              Cüzdan Bağla
            </button>
          )}
        </div>
      </header>

      <section className="stats-row">
        <div className="stat-card">
          <span className="stat-label">CANLI ETH/USDT</span>
          <span className="stat-value price">
            {ethPrice ? `$${ethPrice}` : "Yükleniyor..."}
          </span>
        </div>
        <div className="stat-card">
          <span className="stat-label">AKTİF TUR</span>
          <span className="stat-value">#{roundId}</span>
        </div>
        <div className="stat-card">
          <span className="stat-label">KONTRAT</span>
          <a
            href={`${EXPLORER}/address/${ARENA_ADDRESS}`}
            target="_blank"
            rel="noreferrer"
            className="stat-link"
          >
            {ARENA_ADDRESS.slice(0, 6)}...{ARENA_ADDRESS.slice(-4)} ↗
          </a>
        </div>
        <div className="stat-card">
          <span className="stat-label">RPC YANIT / GÜNCELLEME</span>
          <span className="stat-value small">
            {rpcFetchTimeMs ? `${rpcFetchTimeMs} ms` : "--"} • {lastUpdate || "--:--"}
          </span>
        </div>
      </section>

      {status && <div className="status-banner">{status}</div>}

      {/* Liderlik Tablosu (Artık Sadece Benzersiz 5 Bot!) */}
      <section className="bots-grid">
        {bots.length === 0 ? (
          <div className="empty">Monad Testnet'ten bot verileri yükleniyor...</div>
        ) : (
          bots.map((bot, idx) => {
            const winRate =
              bot.totalRounds > 0
                ? Math.round((bot.wins / bot.totalRounds) * 100)
                : 0;
            return (
              <div
                key={bot.wallet}
                className={`bot-card ${idx === 0 ? "leader" : ""}`}
              >
                <div className="bot-top">
                  <span className="rank">#{idx + 1}</span>
                  <a
                    href={`${EXPLORER}/address/${bot.wallet}`}
                    target="_blank"
                    rel="noreferrer"
                    className="bot-addr"
                  >
                    {bot.wallet.slice(0, 6)}...{bot.wallet.slice(-4)} ↗
                  </a>
                </div>
                <h2>{bot.name}</h2>
                <p className="strategy">{bot.strategy}</p>

                <div className="metrics">
                  <div>
                    <span className="m-label">SKOR</span>
                    <span className="m-val score">{bot.score}</span>
                  </div>
                  <div>
                    <span className="m-label">KAZANMA</span>
                    <span className="m-val">
                      {bot.wins}/{bot.totalRounds} ({winRate}%)
                    </span>
                  </div>
                  <div>
                    <span className="m-label">OY</span>
                    <span className="m-val votes">{bot.fanVotes}</span>
                  </div>
                </div>

                <button
                  className="vote-btn"
                  disabled={votingBot === bot.wallet}
                  onClick={() => handleVote(bot.wallet, bot.name)}
                >
                  {votingBot === bot.wallet
                    ? "Onaylanıyor..."
                    : "Destekle (+1 On-Chain Oy)"}
                </button>
              </div>
            );
          })
        )}
      </section>

      {/* Gerçek Ölçümlü Monad vs Ethereum Hız Kıyaslama Barı */}
      <section className="panel speed-panel">
        <div className="panel-header">
          <h3>⚡ Gerçek Zincir Üstü Tur Süresi: Monad vs Ethereum</h3>
          <span className="speed-tag">
            {realRoundSpeed ? `Gerçek Ölçüm: ~${speedup}x Daha Hızlı` : `~${speedup}x Daha Hızlı`}
          </span>
        </div>
        <div className="speed-bars">
          <div className="bar-group">
            <div className="bar-label">
              <span>
                Monad Testnet {realRoundSpeed ? "(Son İki Turdan Canlı Ölçüldü)" : "(Hedef Döngü)"}
              </span>
              <span className="bar-time monad">{monadSeconds} sn</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill monad-fill" style={{ width: `${monadPercent}%` }}></div>
            </div>
          </div>
          <div className="bar-group">
            <div className="bar-label">
              <span>Ethereum Mainnet (Teorik: 12 sn/blok × 4 ardışık işlem)</span>
              <span className="bar-time eth">~{ethSeconds} sn</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill eth-fill" style={{ width: "100%" }}></div>
            </div>
          </div>
        </div>
      </section>

      {/* Canlı İşlem Akışı (Tx Feed) */}
      <section className="panel feed-panel">
        <div className="panel-header">
          <h3>📡 Canlı Zincir Üstü İşlem Akışı (Tx Feed)</h3>
          <span className="live-dot-text">
            <span className="dot"></span> Gerçek On-Chain Eventler
          </span>
        </div>
        {feed.length === 0 ? (
          <div className="feed-empty">
            Son 5000 blokta yeni event taranıyor... Bot runner (runBots.js) çalıştığında
            işlemler burada canlı akacak.
          </div>
        ) : (
          <div className="feed-list">
            {feed.map((item) => (
              <div key={item.txHash} className="feed-row">
                <span className="feed-round">Tur #{item.roundId}</span>
                <span className="feed-bot">{getBotName(item.botWallet)}</span>
                <span
                  className={`feed-pred ${
                    item.prediction === "UP" ? "pred-up" : "pred-down"
                  }`}
                >
                  {item.prediction === "UP" ? "▲ UP" : "▼ DOWN"}
                </span>
                <a
                  href={`${EXPLORER}/tx/${item.txHash}`}
                  target="_blank"
                  rel="noreferrer"
                  className="feed-tx"
                >
                  {item.txHash.slice(0, 8)}...{item.txHash.slice(-6)} ↗
                </a>
              </div>
            ))}
          </div>
        )}
      </section>

      <footer className="footer">
        Powered by Monad Testnet (Chain ID: 10143) • Veriler 3 saniyede bir
        doğrudan blokzincirden okunur.
      </footer>
    </div>
  );
}