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
  const [feed, setFeed] = useState<TxFeedItem[]>([]);
  const [roundId, setRoundId] = useState<number>(0);
  const [ethPrice, setEthPrice] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("");
  const [votingBot, setVotingBot] = useState<string | null>(null);
  const [lastUpdate, setLastUpdate] = useState<string>("");

  const fetchArenaData = useCallback(async () => {
    try {
      const provider = new ethers.JsonRpcProvider(RPC_URL);
      const contract = new ethers.Contract(ARENA_ADDRESS, ABI, provider);
      const [rId, botData, latestBlock] = await Promise.all([
        contract.currentRoundId(),
        contract.getAllBots(),
        provider.getBlockNumber(),
      ]);

      setRoundId(Number(rId));
      const formatted: Bot[] = botData
        .map((b: any) => ({
          name: b.name,
          strategy: b.strategy,
          wallet: b.wallet,
          score: Number(b.score),
          wins: Number(b.wins),
          totalRounds: Number(b.totalRounds),
          fanVotes: Number(b.fanVotes),
        }))
        .sort((a: Bot, b: Bot) => b.score - a.score);

      setBots(formatted);
      setLastUpdate(new Date().toLocaleTimeString("tr-TR"));

      // Son 1000 bloktaki gerçek PredictionSubmitted eventlerini çek
      const fromBlock = Math.max(0, latestBlock - 1000);
      const events = await contract.queryFilter(
        contract.filters.PredictionSubmitted(),
        fromBlock,
        latestBlock
      );

      const recentFeed: TxFeedItem[] = events
        .slice(-10)
        .reverse()
        .map((ev: any) => ({
          txHash: ev.transactionHash,
          roundId: Number(ev.args[0]),
          botWallet: ev.args[1],
          prediction: Number(ev.args[2]) === 1 ? "UP" : "DOWN",
          timestamp: Number(ev.args[3]),
        }));

      setFeed(recentFeed);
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
    const found = bots.find(
      (b) => b.wallet.toLowerCase() === wallet.toLowerCase()
    );
    return found ? found.name : `${wallet.slice(0, 6)}...`;
  };

  const connectWallet = async () => {
    if (!window.ethereum) {
      setStatus("MetaMask yüklü değil!");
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
    } catch {
      setStatus("Oy gönderilemedi veya iptal edildi.");
    } finally {
      setVotingBot(null);
    }
  };

  return (
    <div className="container">
      <header className="header">
        <div>
          <div className="badge">MONAD TESTNET • LIVE ON-CHAIN</div>
          <h1>BOT ARENA</h1>
          <p className="subtitle">
            4 otonom strateji botu, ETH/USDT fiyat hareketlerini Monad hızında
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
          <span className="stat-label">SON GÜNCELLEME</span>
          <span className="stat-value small">{lastUpdate || "--:--:--"}</span>
        </div>
      </section>

      {status && <div className="status-banner">{status}</div>}

      {/* Liderlik Tablosu */}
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

      {/* Monad vs Ethereum Hız Kıyaslama Barı */}
      <section className="panel speed-panel">
        <div className="panel-header">
          <h3>⚡ Neden Monad? (4 Paralel Bot Tahmini Onay Süresi)</h3>
          <span className="speed-tag">~12x Daha Hızlı Tur Döngüsü</span>
        </div>
        <div className="speed-bars">
          <div className="bar-group">
            <div className="bar-label">
              <span>Monad Testnet (Paralel Yürütme)</span>
              <span className="bar-time monad">~3.4 sn</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill monad-fill" style={{ width: "8%" }}></div>
            </div>
          </div>
          <div className="bar-group">
            <div className="bar-label">
              <span>Ethereum Mainnet (~12 sn/blok × 4 sıra)</span>
              <span className="bar-time eth">~48 sn</span>
            </div>
            <div className="bar-track">
              <div className="bar-fill eth-fill" style={{ width: "100%" }}></div>
            </div>
          </div>
        </div>
        <p className="speed-note">
          Bot Arena gibi her 5-8 saniyede bir tüm botların aynı anda tahmin
          attığı gerçek zamanlı sistemler yalnızca Monad hızında çalışabilir.
        </p>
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
            Son 1000 blokta henüz yeni tahmin bulunamadı. Botları çalıştırdığında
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