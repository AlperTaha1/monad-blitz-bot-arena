const hre = require("hardhat");
const fs = require("fs");

// Pyth Core — Monad Testnet (docs.pyth.network/price-feeds/core/contract-addresses/evm)
const PYTH = process.env.PYTH_ADDRESS || "0x2880aB155794e7179c9eE2e38200202908C17B43";
// ETH/USD Pyth price feed id
const ETH_USD = "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";

const STAKE = hre.ethers.parseEther("0.001"); // bot başına tur stake'i
const COMMIT_WINDOW = 15; // sn
const REVEAL_WINDOW = 15; // sn
const HORIZON = 10; // sn: referans fiyat -> bitiş fiyatı
const MAX_DELAY = 5; // sn: Pyth fiyatı kabul penceresi
const VOID_AFTER = 180; // sn: takılı turu iade et

async function main() {
  const code = await hre.ethers.provider.getCode(PYTH);
  if (code === "0x") throw new Error(`Pyth kontratı bu ağda yok: ${PYTH}. Doğru ağda mısın?`);

  const BotArena = await hre.ethers.getContractFactory("BotArena");
  const arena = await BotArena.deploy(
    PYTH, ETH_USD, STAKE, COMMIT_WINDOW, REVEAL_WINDOW, HORIZON, MAX_DELAY, VOID_AFTER
  );
  await arena.waitForDeployment();
  const address = await arena.getAddress();

  const info = {
    address, pyth: PYTH, priceId: ETH_USD,
    stake: STAKE.toString(), commitWindow: COMMIT_WINDOW, revealWindow: REVEAL_WINDOW,
    horizon: HORIZON, maxDelay: MAX_DELAY, voidAfter: VOID_AFTER,
  };
  fs.writeFileSync("deployment.json", JSON.stringify(info, null, 2));

  console.log("BotArena deployed to:", address);
  console.log("Explorer:", `https://testnet.monadvision.com/address/${address}`);
  console.log("deployment.json yazıldı. App.tsx içindeki ARENA_ADDRESS'i de güncelle!");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});