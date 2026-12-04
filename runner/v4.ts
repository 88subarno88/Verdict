/** Uniswap v4 helpers shared by the tests and the testnet demo. */
import { ethers } from "ethers";

/** v4 reads hook permissions from the low 14 bits of the hook's address. */
export const ALL_HOOK_MASK = (1n << 14n) - 1n;
export const BEFORE_SWAP_FLAG = 1n << 7n;

/** TickMath bounds; a swap's price limit must lie strictly inside them. */
export const MIN_SQRT_PRICE = 4295128739n;
export const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;

/** Find a CREATE2 salt whose address has exactly `flags` in its permission bits. */
export function mineHookSalt(deployer: string, initCode: string, flags = BEFORE_SWAP_FLAG, start = 0n): { salt: string; address: string } {
  const codeHash = ethers.keccak256(initCode);
  for (let i = start; i < start + 2_000_000n; i++) {
    const salt = ethers.zeroPadValue(ethers.toBeHex(i), 32);
    const address = ethers.getCreate2Address(deployer, salt, codeHash);
    if ((BigInt(address) & ALL_HOOK_MASK) === flags) return { salt, address };
  }
  throw new Error("no salt found");
}

/** Sort two token addresses the way v4 orders a pool's currencies. */
export const sortTokens = (a: string, b: string): [string, string] => (BigInt(a) < BigInt(b) ? [a, b] : [b, a]);

/** sqrt(price) in Q64.96, price = token1 per token0 (both 18 dp). */
export function sqrtPriceX96(price: number): bigint {
  const scaled = BigInt(Math.round(Math.sqrt(price) * 1e18));
  return (scaled * (1n << 96n)) / 10n ** 18n;
}

export const NO_CLAIMS = { takeClaims: false, settleUsingBurn: false };
