import { BrowserProvider, Contract, parseUnits, type Eip1193Provider, type InterfaceAbi } from "ethers";
import { CONFIG } from "./config";

declare global {
  interface Window {
    ethereum?: Eip1193Provider & { on?: (ev: string, fn: (...a: any[]) => void) => void };
  }
}

const CHAIN_HEX = "0x" + CONFIG.chainId.toString(16);

export const hasWallet = () => typeof window !== "undefined" && !!window.ethereum;

/** Ask for an account and make sure the wallet is on Hedera testnet (adding the network if needed). */
export async function connect(): Promise<string> {
  const eth = window.ethereum;
  if (!eth) throw new Error("No browser wallet found. Install MetaMask (or another EVM wallet) to bet.");
  const [account] = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: CHAIN_HEX }] });
  } catch (e: any) {
    if (e?.code !== 4902 && e?.data?.originalError?.code !== 4902) throw e;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: CHAIN_HEX,
          chainName: "Hedera Testnet",
          nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
          rpcUrls: [CONFIG.rpc],
          blockExplorerUrls: [CONFIG.hashscan],
        },
      ],
    });
  }
  return account;
}

async function market() {
  const provider = new BrowserProvider(window.ethereum!, CONFIG.chainId);
  const signer = await provider.getSigner();
  return new Contract(CONFIG.market, CONFIG.abi.market as InterfaceAbi, signer);
}

/** Readable message for a revert (custom errors from VerdictMarket) or a wallet rejection. */
export function explainError(e: any): string {
  if (e?.code === "ACTION_REJECTED" || e?.code === 4001) return "You rejected the transaction in your wallet.";
  const name: string | undefined = e?.revert?.name;
  const known: Record<string, string> = {
    TooLate: "Forecasting has closed for this market.",
    BadState: "This market is no longer open.",
    AlreadyForecast: "This address has already forecast on this market.",
    ProposerCannotForecast: "The proposer cannot forecast on its own proposal.",
    StakeTooSmall: "The stake is below the market's minimum.",
    MarketFull: "This market has reached its maximum number of forecasters.",
    NothingToClaim: "Nothing to claim for this address.",
  };
  if (name && known[name]) return known[name];
  if (name) return `The contract rejected it: ${name}.`;
  const msg = String(e?.shortMessage ?? e?.message ?? e);
  if (/insufficient funds/i.test(msg)) return "Not enough testnet HBAR. Get some free at portal.hedera.com.";
  return msg.length > 200 ? msg.slice(0, 200) + "…" : msg;
}

/**
 * Stake HBAR on p. Simulated first so contract errors show before signing.
 * Values over JSON-RPC are 18-decimal weibars; Hedera keeps 8, so the stake is
 * rounded to 8 decimals.
 */
export async function placeForecast(id: number, pBps: number, stakeHbar: number): Promise<string> {
  const c = await market();
  const value = parseUnits(stakeHbar.toFixed(8), 18);
  await c.forecast.staticCall(id, pBps, { value });
  const tx = await c.forecast(id, pBps, { value, gasLimit: 600_000n });
  await tx.wait();
  return tx.hash;
}

export async function claim(id: number): Promise<string> {
  const c = await market();
  await c.claim.staticCall(id);
  const tx = await c.claim(id, { gasLimit: 400_000n });
  await tx.wait();
  return tx.hash;
}
