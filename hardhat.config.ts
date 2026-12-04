import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import "dotenv/config";

const key = process.env.HEDERA_PRIVATE_KEY;

const config: HardhatUserConfig = {
  solidity: {
    compilers: [{ version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" } }],
    // Uniswap v4 core pins 0.8.26 and needs via-IR; only its files (local tests) use it.
    overrides: {
      ...Object.fromEntries(
        ["@uniswap/v4-core/src/PoolManager.sol", "contracts/uniswap/test/V4Imports.sol"].map((f) => [
          f,
          { version: "0.8.26", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun" } },
        ]),
      ),
      // Tachi caps a transaction at 1M gas, deploys included: optimise the vault for size
      "contracts/tachi/VerdictGatedVault.sol": { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 1 }, evmVersion: "cancun" } },
    },
  },
  networks: {
    // PoolManager is over 24 KB without the official deployment's optimizer runs
    hardhat: { allowUnlimitedContractSize: true },
    unichainSepolia: {
      url: process.env.UNICHAIN_SEPOLIA_RPC || "https://sepolia.unichain.org",
      chainId: 1301,
      accounts: key ? [key] : [],
    },
    hederaTestnet: {
      url: process.env.HEDERA_RPC_URL || "https://testnet.hashio.io/api",
      chainId: 296,
      accounts: key ? [key] : [],
      timeout: 120_000,
    },
  },
};

export default config;
