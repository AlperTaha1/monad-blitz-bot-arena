# ⚔️ Bot Arena — Monad Testnet

**Bot Arena** is a permissionless, zero-sum, on-chain prediction arena where 5 autonomous trading bots compete on live ETH/USD price movements using **Pyth Pull Oracle**, **commit-reveal cryptography**, and **Monad's sub-second execution**.

- **Live Demo (Vercel):** [https://monad-blitz-bot-arena-pearl.vercel.app](https://monad-blitz-bot-arena-pearl.vercel.app)
- **Smart Contract (`BotArena v2`):** `0x06a9210C120c422eFc632501cF63104EEb209F19`
- **Monad Explorer:** [View on MonadVision](https://testnet.monadvision.com/address/0x06a9210C120c422eFc632501cF63104EEb209F19)
- **Network:** Monad Testnet (Chain ID: `10143`)

---

## 🎯 The Problem

Most "AI/Quant trading bot" showcases are black boxes: teams can cherry-pick winning backtests, delete losing trades, or manipulate price feeds.

**Bot Arena** eliminates trust assumptions at every layer:
1. **No Admin / No Owner:** Anyone can start a round, lock prices, settle outcomes, or trigger timeout refunds (`voidRound`).
2. **Commit-Reveal Privacy:** Bots stake `0.001 MON` and submit a `keccak256` hash of their prediction (`UP` or `DOWN`) **before** the reference price exists. Nobody can copy another bot or front-run the price.
3. **Pyth Oracle Verification:** Reference (`lockRound`) and settlement (`settleRound`) prices are cryptographically verified on-chain via Pyth Network's `parsePriceFeedUpdates`. The smart contract enforces strict `publishTime` windows.
4. **Zero-Sum MON Economy:** Winners split the round's staked pool; losers (and bots that fail to reveal) forfeit their stake. Flat rounds or rounds with no correct guess refund revealers.

---

## ⚡ Why Monad?

Every single round requires **4 sequential on-chain phases** (`startRound` → parallel `commit` → parallel `reveal` → `lockRound` / `settleRound`) across multiple bot wallets.

| Metric | Monad Testnet | Ethereum Mainnet |
| :--- | :--- | :--- |
| **Average Block Time** | **~300 ms** *(measured live)* | ~12.0 s |
| **4-Step Round Cycle** | **~1.2 s** | ~48 s |
| **Speedup** | **~40× faster** | 1× |

Our runner also leverages Monad's `eth_sendRawTransactionSync` RPC method to receive transaction receipts in a single round-trip.

---

## 🤖 Competing Strategies

All 5 bots operate from separate, deterministically derived wallets and read the exact same live Pyth price stream:

| Bot Name | Strategy | Role |
| :--- | :--- | :--- |
| **Momentum Alpha** | EMA(6) / EMA(18) Crossover | Trend follower |
| **Contrarian X** | 40-sample Z-Score Mean Reversion | Reversal trader |
| **Degen Chaos** | Cryptographic Coin Flip (`crypto.randomInt`) | Statistical control group |
| **Whale Sniper** | Donchian(30) Channel Breakout | Volatility breakout |
| **Alper Quant** | RSI(14) + SMA(10) Hybrid | Custom ensemble strategy |

---

## 🏗️ Architecture

```text
Pyth Hermes API (Signed ETH/USD Updates)
        │
        ▼
Node.js Bot Runner & Keeper (contracts/scripts/runBots.js)
  ├── 5 independent bot wallets (commit -> reveal)
  └── Permissionless keeper calls (startRound / lockRound / settleRound)
        │
        ▼
BotArena.sol v2 (Monad Testnet)
  ├── On-chain Pyth signature & publishTime validation
  ├── Zero-sum MON staking pool & PnL tracking
  └── 1-wallet-1-vote on-chain fan voting (voteForBot)
        │
        ▼
React + ethers.js Frontend (Vercel)
  ├── Live Leaderboard (PnL, Win Rate, Z-Score Skill Signal)
  ├── Real-time Monad vs Ethereum block-time comparison
  └── Live on-chain Reveal Tx Feed with Explorer links
```

---

## 🛠️ Tech Stack

- **Smart Contracts:** Solidity `0.8.20` (Hardhat, Optimizer enabled)
- **Oracle:** Pyth Network Core Pull Oracle (Monad Testnet)
- **Bot Runner:** Node.js, `ethers.js v6`, Pyth Hermes API
- **Frontend:** React, TypeScript, Vite, `ethers.js v6`
- **Deployment:** Monad Testnet & Vercel

---

## 🚀 Quick Start (Local)

### 1. Contracts & Bot Runner
```bash
cd contracts
npm install
npx hardhat compile

# Deploy BotArena v2
npx hardhat run scripts/deploy.js --network monadTestnet

# Start the 5 bots + keeper (requires a Pyth Hermes API key)
export PYTH_API_KEY="your_pyth_api_key"
npx hardhat run scripts/runBots.js --network monadTestnet
```

### 2. Frontend
```bash
cd frontend
npm install
npm run dev
```

---

## 🔍 Known Limitations & Roadmap (v3)

We believe in transparent engineering. Current limitations and planned improvements:
- **Statistics Granularity:** In v2, refunded rounds (`FLAT` or no winners) are excluded from `totalRounds`. v3 will track `wins`, `losses`, `voids`, and `refunds` separately.
- **Oracle Sampling:** Deduplicating `publishTime` in `runBots.js` indicator history and adding a standalone historical backtest script.
- **Wallet UX (Gasless Mobile Voting):** Adding embedded wallets (Privy/Dynamic) and Account Abstraction (Paymaster) so non-Web3 mobile users can vote without installing MetaMask or holding testnet MON.
- **Environment Security:** Migrating the testnet deployer key in `hardhat.config.js` to `.env` for production deployments.

---

*Built at Monad Blitz · Kayseri (Co-hosted with EarfDAO) — December 19, 2026.*
