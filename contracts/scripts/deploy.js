const hre = require("hardhat");

async function main() {
  const BotArena = await hre.ethers.getContractFactory("BotArena");
  const arena = await BotArena.deploy();
  await arena.waitForDeployment();

  const address = await arena.getAddress();
  console.log("BotArena deployed to:", address);
  console.log("Explorer:", `https://testnet.monadvision.com/address/${address}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});