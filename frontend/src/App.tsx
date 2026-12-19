import { useEffect, useState, useCallback, useRef } from "react";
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
  key: string;
  txHash: string;
  roundId: number;
  botWallet: string;
  prediction: "UP" | "DOWN";
  timestamp: number;
  blockNumber: number;
  logIndex: number;
}

const ARENA_ADDRESS = "0xFC5f5C1160db89Ef5a467f46D6591A125F7d9111";
const RPC_URL = "https://testnet-rpc.monad.xyz";
const EXPLORER = "https://testnet.monadvision.com";
const CHAIN_ID = 10143;

const ABI = [
  "function currentRoundId() view returns (uint256)",
  "function getAllBots() view returns (tuple(string name, string strategy, address wallet, int256 score, uint256 wins, uint256 totalRounds, uint256 fanVotes, bool exists)[])",
  "function voteForBot(address _botWallet)",
  "event PredictionSubmitted(uint256 indexed roundId, address indexed bot, uint8 prediction, uint256 timestamp)",
];

// Provider ve kontrat BİR KERE oluşturulur (eskiden her 3 sn'de yeniden yaratılıyordu)
const network = ethers.Network.from(CHAIN_ID);
const provider = new ethers.JsonRpcProvider(RPC_URL, network, {
  staticNetwork: network,
});
const readContract = new ethers.Contract(ARENA_ADDRESS, ABI, provider);

// Ethereum mainnet blok süresini de CANLI ölçmek için (sadece okuma, ETH gerekmez)
const ethNetwork = ethers.Network.from(1);
const ethProvider = new ethers.JsonRpcProvider("https://ethereum-rpc.publicnode.com", ethNetwork, {
  staticNetwork: ethNetwork,
});

const FEED_SIZE = 8;
const MAX_SCAN_BLOCKS = 4000; // ilk yüklemede en fazla bu kadar geriye bak
const MAX_CATCHUP_BLOCKS = 1000;
let logChunk = 100; // Monad RPC getLogs aralığını sınırlıyor; hata olursa otomatik küçülür

// Bir tur = 3 ardışık zincir adımı: turu aç -> botlar tahmin eder -> turu kapat
const ROUND_STEPS = 3;
const ETH_BLOCK_SEC = 12;

// Bot gerçekten beceri mi gösteriyor, yoksa yazı-tura bandında mı? (p=0.5 varsayımı, z-skoru)
function skillSignal(wins: number, n: number) {
  if (n < 20) return { label: "Örneklem az", tone: "n" as const, z: 0 };
  const z = (wins - n / 2) / Math.sqrt(n / 4);
  if (z >= 2) return { label: "Beceri sinyali", tone: "up" as const, z };
  if (z <= -2) return { label: "Yazı-turadan kötü", tone: "down" as const, z };
  return { label: "Şans bandında", tone: "n" as const, z };
}

const short = (a: string, h = 6, t = 4) => `${a.slice(0, h)}…${a.slice(-t)}`;

async function queryRange(from: number, to: number) {
  const filter = readContract.filters.PredictionSubmitted();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await readContract.queryFilter(filter, from, to);
    } catch (e) {
      if (logChunk <= 10) throw e;
      logChunk = Math.max(10, Math.floor(logChunk / 2));
      // aralığı yeni chunk boyutuna göre daralt
      from = Math.max(from, to - logChunk + 1);
    }
  }
  throw new Error("getLogs başarısız");
}

export default function App() {
  const [bots, setBots] = useState<Bot[]>([]);
  const [botsLoaded, setBotsLoaded] = useState(false);
  const [nameMap, setNameMap] = useState<Record<string, string>>({});
  const [feed, setFeed] = useState<TxFeedItem[]>([]);
  const [feedState, setFeedState] = useState<"loading" | "ready" | "error">("loading");
  const [roundId, setRoundId] = useState<number>(0);
  const [ethPrice, setEthPrice] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [toast, setToast] = useState<string>("");
  const [votingBot, setVotingBot] = useState<string | null>(null);
  const [lastUpdate, setLastUpdate] = useState<string>("");
  const [rpcMs, setRpcMs] = useState<number | null>(null);
  const [blockTime, setBlockTime] = useState<number | null>(null);
  const [ethBlockTime, setEthBlockTime] = useState<number | null>(null);

  const busy = useRef(false);
  const lastBlock = useRef<number | null>(null);
  const feedRef = useRef<TxFeedItem[]>([]);
  const pollCount = useRef(0);
  const toastTimer = useRef<number | undefined>(undefined);

  const say = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(""), 6000);
  }, []);

  const toItem = (ev: any): TxFeedItem => ({
    key: `${ev.transactionHash}-${ev.index}`,
    txHash: ev.transactionHash,
    roundId: Number(ev.args[0]),
    botWallet: ev.args[1],
    prediction: Number(ev.args[2]) === 1 ? "UP" : "DOWN",
    timestamp: Number(ev.args[3]),
    blockNumber: ev.blockNumber,
    logIndex: ev.index,
  });

  const mergeFeed = (incoming: TxFeedItem[]) => {
    const map = new Map<string, TxFeedItem>();
    for (const it of [...incoming, ...feedRef.current]) map.set(it.key, it);
    feedRef.current = Array.from(map.values())
      .sort((a, b) => b.blockNumber - a.blockNumber || b.logIndex - a.logIndex)
      .slice(0, FEED_SIZE);
    setFeed(feedRef.current);
  };

  const updateFeed = useCallback(async (latest: number) => {
    try {
      if (lastBlock.current === null) {
        // İlk yükleme: yeniden eskiye doğru parça parça tara, yeterli event bulununca dur
        let to = latest;
        const found: TxFeedItem[] = [];
        while (to > latest - MAX_SCAN_BLOCKS && found.length < FEED_SIZE) {
          const from = Math.max(0, to - logChunk + 1);
          const evs = await queryRange(from, to);
          found.push(...evs.map(toItem));
          to = from - 1;
          if (to < 0) break;
        }
        lastBlock.current = latest;
        mergeFeed(found);
      } else {
        // Sonraki turlar: sadece yeni blokları tara (tek küçük istek)
        let from = lastBlock.current + 1;
        if (from > latest) return;
        if (latest - from > MAX_CATCHUP_BLOCKS) from = latest - MAX_CATCHUP_BLOCKS;
        const found: TxFeedItem[] = [];
        while (from <= latest) {
          const to = Math.min(latest, from + logChunk - 1);
          const evs = await queryRange(from, to);
          found.push(...evs.map(toItem));
          from = to + 1;
        }
        lastBlock.current = latest;
        if (found.length) mergeFeed(found);
      }
      setFeedState("ready");
    } catch (err) {
      console.error("Feed hatası:", err);
      setFeedState((s) => (s === "ready" ? s : "error"));
    }
  }, []);

  const measureBlockTime = useCallback(async (latest: number) => {
    try {
      const span = 200;
      const [a, b] = await Promise.all([
        provider.getBlock(latest),
        provider.getBlock(latest - span),
      ]);
      if (a && b && a.timestamp > b.timestamp) {
        setBlockTime((a.timestamp - b.timestamp) / span);
      }
    } catch {
      /* sessiz geç */
    }
  }, []);

  const measureEthBlockTime = useCallback(async () => {
    try {
      const span = 25; // ~5 dk
      const latest = await ethProvider.getBlockNumber();
      const [a, b] = await Promise.all([
        ethProvider.getBlock(latest),
        ethProvider.getBlock(latest - span),
      ]);
      if (a && b && a.timestamp > b.timestamp) {
        setEthBlockTime((a.timestamp - b.timestamp) / span);
      }
    } catch {
      /* ölçülemezse teorik 12 sn'ye düşer */
    }
  }, []);

  const fetchArenaData = useCallback(async () => {
    if (busy.current) return; // üst üste binen istekleri engelle
    busy.current = true;
    try {
      const t0 = performance.now();
      const [rId, botData, latest] = await Promise.all([
        readContract.currentRoundId(),
        readContract.getAllBots(),
        provider.getBlockNumber(),
      ]);
      setRpcMs(Math.round(performance.now() - t0));
      setRoundId(Number(rId));

      const names: Record<string, string> = {};
      const all: Bot[] = botData.map((b: any) => {
        names[b.wallet.toLowerCase()] = b.name;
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
      setNameMap(names);

      // Aynı isimli eski test botlarını ele: her isimden en çok tur oynayanı göster
      const unique = new Map<string, Bot>();
      for (const bot of all) {
        const ex = unique.get(bot.name);
        if (
          !ex ||
          bot.totalRounds > ex.totalRounds ||
          (bot.totalRounds === ex.totalRounds && bot.score > ex.score)
        ) {
          unique.set(bot.name, bot);
        }
      }
      setBots(Array.from(unique.values()).sort((a, b) => b.score - a.score));
      setBotsLoaded(true);
      setLastUpdate(new Date().toLocaleTimeString("tr-TR"));

      await updateFeed(latest);

      if (pollCount.current % 10 === 0) {
        measureBlockTime(latest);
        measureEthBlockTime();
      }
      pollCount.current++;
    } catch (err) {
      console.error("Veri çekme hatası:", err);
    } finally {
      busy.current = false;
    }
  }, [updateFeed, measureBlockTime, measureEthBlockTime]);

  const fetchPrice = useCallback(async () => {
    try {
      const res = await fetch("https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT");
      const data = await res.json();
      setEthPrice(parseFloat(data.price).toFixed(2));
    } catch {
      /* sessiz geç */
    }
  }, []);

  useEffect(() => {
    fetchArenaData();
    fetchPrice();
    const timer = window.setInterval(() => {
      fetchArenaData();
      fetchPrice();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [fetchArenaData, fetchPrice]);

  const getBotName = (wallet: string) => nameMap[wallet.toLowerCase()] || short(wallet, 6, 4);

  const connectWallet = async () => {
    if (!window.ethereum) {
      say("MetaMask bulunamadı. Cüzdan yüklü bir tarayıcıda aç.");
      return;
    }
    try {
      const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
      try {
        await window.ethereum.request({
          method: "wallet_switchEthereumChain",
          params: [{ chainId: "0x" + CHAIN_ID.toString(16) }],
        });
      } catch (switchErr: any) {
        if (switchErr?.code === 4902) {
          await window.ethereum.request({
            method: "wallet_addEthereumChain",
            params: [
              {
                chainId: "0x" + CHAIN_ID.toString(16),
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
      say("Cüzdan bağlandı. Favori botuna oy verebilirsin.");
    } catch {
      say("Bağlantı reddedildi.");
    }
  };

  const handleVote = async (botWallet: string, botName: string) => {
    if (!account) {
      await connectWallet();
      return;
    }
    setVotingBot(botWallet);
    say(`${botName} için oy gönderiliyor…`);
    try {
      const bp = new ethers.BrowserProvider(window.ethereum);
      const signer = await bp.getSigner();
      const contract = new ethers.Contract(ARENA_ADDRESS, ABI, signer);
      const tx = await contract.voteForBot(botWallet);
      await tx.wait();
      say(`${botName} için oyun zincire yazıldı.`);
      fetchArenaData();
    } catch (err: any) {
      if (err?.message?.includes("nonce")) {
        say("Nonce çakışması: bot runner çalışırken farklı bir MetaMask hesabıyla oy ver.");
      } else {
        say("Oy gönderilemedi veya iptal edildi.");
      }
    } finally {
      setVotingBot(null);
    }
  };

  // ---- Hız kıyası: ölçülen blok süresine dayalı ----
  const ethBlock = ethBlockTime ?? ETH_BLOCK_SEC;
  const ethMeasured = ethBlockTime !== null;
  const ethTotal = ROUND_STEPS * ethBlock;
  const monadTotal = blockTime !== null ? ROUND_STEPS * blockTime : null;
  const speedup = blockTime !== null ? Math.max(1, Math.round(ethBlock / blockTime)) : null;
  const monadPct = monadTotal !== null ? Math.max(2, (monadTotal / ethTotal) * 100) : 3;

  return (
    <div className="page">
      <div className="bg" aria-hidden="true" />
      <div className="grain" aria-hidden="true" />

      <main className="wrap">
        <div className="meta">
          <span>Monad Blitz · Kayseri</span>
          <span className="meta-mid">Co-hosted with EarfDAO</span>
          <span>19.12.2026</span>
        </div>

        <header className="hero">
          <div className="hero-text">
            <p className="kicker">
              <span className="live-dot" /> Monad Testnet · canlı, zincir üstü
            </p>
            <h1>
              Bot
              <br />
              Arena
            </h1>
            <p className="lead">
              {bots.length || 5} otonom strateji botu ETH/USDT hareketini tahmin ediyor. Her tahmin
              Monad üzerinde gerçek bir işlem.
            </p>
          </div>

          <div className="wallet">
            {account ? (
              <div className="pill">
                <span className="live-dot" />
                {short(account)}
              </div>
            ) : (
              <button className="btn btn-solid" onClick={connectWallet}>
                Cüzdan bağla
              </button>
            )}
          </div>
        </header>

        <section className="stats" aria-label="Canlı veriler">
          <div className="stat">
            <span className="lbl">ETH / USDT</span>
            <span className="num num-accent">{ethPrice ? `$${ethPrice}` : "—"}</span>
          </div>
          <div className="stat">
            <span className="lbl">Aktif tur</span>
            <span className="num">#{roundId || "—"}</span>
          </div>
          <div className="stat">
            <span className="lbl">Kontrat</span>
            <a
              className="num num-link"
              href={`${EXPLORER}/address/${ARENA_ADDRESS}`}
              target="_blank"
              rel="noreferrer"
            >
              {short(ARENA_ADDRESS)} ↗
            </a>
          </div>
          <div className="stat">
            <span className="lbl">RPC yanıtı</span>
            <span className="num">
              {rpcMs !== null ? `${rpcMs} ms` : "—"}
              <small>{lastUpdate || "--:--:--"}</small>
            </span>
          </div>
        </section>

        <section className="block" aria-label="Liderlik tablosu">
          <div className="block-head">
            <h2>Liderlik</h2>
            <span className="tag">Skora göre</span>
          </div>

          <div className="board">
            {!botsLoaded
              ? Array.from({ length: 5 }).map((_, i) => <div key={i} className="row skeleton" />)
              : bots.map((bot, idx) => {
                  const winRate =
                    bot.totalRounds > 0 ? Math.round((bot.wins / bot.totalRounds) * 100) : 0;
                  return (
                    <article key={bot.wallet} className={`row ${idx === 0 ? "first" : ""}`}>
                      <div className="rank">{String(idx + 1).padStart(2, "0")}</div>

                      <div className="who">
                        <h3>{bot.name}</h3>
                        <p>
                          {bot.strategy}
                          <span className="dotsep">·</span>
                          <a
                            href={`${EXPLORER}/address/${bot.wallet}`}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {short(bot.wallet)} ↗
                          </a>
                        </p>
                      </div>

                      <div className="rate">
                        <div className="rate-top">
                          <span className="lbl">Kazanma</span>
                          <span className="val">
                            {bot.wins}/{bot.totalRounds} · %{winRate}
                          </span>
                        </div>
                        <div className="track">
                          <div className="fill" style={{ width: `${winRate}%` }} />
                          <div className="coin" title="Yazı-tura çizgisi (%50)" />
                        </div>
                        {(() => {
                          const sk = skillSignal(bot.wins, bot.totalRounds);
                          return (
                            <span className={`skill skill-${sk.tone}`}>
                              {sk.label}
                              {bot.totalRounds >= 20 && ` · z=${sk.z.toFixed(1)}`}
                            </span>
                          );
                        })()}
                      </div>

                      <div className="cell">
                        <span className="lbl">Skor</span>
                        <span className="val">{bot.score}</span>
                      </div>

                      <div className="cell">
                        <span className="lbl">Oy</span>
                        <span className="val">{bot.fanVotes}</span>
                      </div>

                      <button
                        className="btn btn-line act"
                        disabled={votingBot === bot.wallet}
                        onClick={() => handleVote(bot.wallet, bot.name)}
                      >
                        {votingBot === bot.wallet ? "Onaylanıyor…" : "Destekle +1"}
                      </button>
                    </article>
                  );
                })}
          </div>
        </section>

        <section className="block" aria-label="Hız kıyaslaması">
          <div className="block-head">
            <h2>Monad vs Ethereum</h2>
            <span className="tag tag-hot">
              {speedup !== null ? `~${speedup}× daha hızlı` : "Ölçülüyor…"}
            </span>
          </div>

          <div className="speed">
            <div className="speed-big">
              <span className="big-num">{speedup !== null ? `${speedup}×` : "—"}</span>
              <span className="big-cap">
                {blockTime !== null
                  ? `Monad ${(blockTime * 1000).toFixed(0)} ms · Ethereum ${ethBlock.toFixed(1)} sn (${
                      ethMeasured ? "canlı ölçüm" : "teorik"
                    })`
                  : "Blok süresi ölçülüyor…"}
              </span>
            </div>

            <div className="bars">
              <div className="bar-item">
                <div className="bar-top">
                  <span>Monad Testnet</span>
                  <span className="t-monad">
                    {monadTotal !== null ? `${monadTotal.toFixed(1)} sn` : "—"}
                  </span>
                </div>
                <div className="track track-lg">
                  <div className="fill fill-monad" style={{ width: `${monadPct}%` }} />
                </div>
              </div>

              <div className="bar-item">
                <div className="bar-top">
                  <span>Ethereum Mainnet</span>
                  <span className="t-eth">{ethTotal.toFixed(0)} sn</span>
                </div>
                <div className="track track-lg">
                  <div className="fill fill-eth" style={{ width: "100%" }} />
                </div>
              </div>

              <p className="note">
                Bir tur 3 ardışık adımdır: turu aç, botlar tahmin et, turu kapat. Her adım en az bir
                blok bekler. Her iki değer de kendi ağının RPC&apos;sinden canlı ölçülen son blok
                zaman damgalarının ortalamasıdır (Ethereum mainnet okunur, işlem gönderilmez). Süreler
                alt sınırdır; gerçek süre ağ yoğunluğuna göre uzar. Runner&apos;daki 6 sn&apos;lik
                fiyat bekleme süresi dahil değildir.
              </p>
            </div>
          </div>
        </section>

        <section className="block" aria-label="Canlı işlem akışı">
          <div className="block-head">
            <h2>Canlı işlem akışı</h2>
            <span className="tag">
              <span className="live-dot" /> On-chain eventler
            </span>
          </div>

          <div className="feed">
            {feed.length > 0 ? (
              feed.map((item) => (
                <div key={item.key} className="feed-row">
                  <span className="f-round">Tur #{item.roundId}</span>
                  <span className="f-bot">{getBotName(item.botWallet)}</span>
                  <span className={`f-pred ${item.prediction === "UP" ? "up" : "down"}`}>
                    {item.prediction === "UP" ? "▲ UP" : "▼ DOWN"}
                  </span>
                  <span className="f-time">
                    {new Date(item.timestamp * 1000).toLocaleTimeString("tr-TR")}
                  </span>
                  <a
                    className="f-tx"
                    href={`${EXPLORER}/tx/${item.txHash}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {short(item.txHash, 8, 6)} ↗
                  </a>
                </div>
              ))
            ) : (
              <div className="feed-empty">
                {feedState === "loading" && "Son bloklar taranıyor…"}
                {feedState === "ready" &&
                  "Taranan aralıkta event yok. Bot runner (runBots.js) çalışmıyor olabilir."}
                {feedState === "error" &&
                  "Eventler okunamadı. RPC getLogs sınırına takılmış olabilir; sayfayı yenile."}
              </div>
            )}
          </div>
        </section>

        <footer className="foot">
          <span>Monad Testnet · Chain ID {CHAIN_ID}</span>
          <span>Veri her 3 sn&apos;de doğrudan zincirden okunur</span>
        </footer>
      </main>

      <div className={`toast ${toast ? "show" : ""}`} role="status" aria-live="polite">
        {toast}
      </div>
    </div>
  );
}