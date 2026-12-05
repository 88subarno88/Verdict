import { expect } from "chai";
import { ethers } from "hardhat";
import type { Signer } from "ethers";
import { decodeGateError, hookData, remainingOf, revertData, signVerdict, verdictKey, type VerdictMsg } from "../runner/attest";
import { MAX_SQRT_PRICE, MIN_SQRT_PRICE, NO_CLAIMS, mineHookSalt, sortTokens } from "../runner/v4";

const E18 = 10n ** 18n;
// the deciding market (Hedera testnet, VerdictMarketV2): part of every Verdict and of its spending key
const SRC = { sourceChainId: 296n, market: "0x00000000000000000000000000000000000c0ffe" };
const keyOf = (marketId: bigint, src = SRC) => verdictKey({ ...src, marketId });

async function gateError(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return decodeGateError(revertData(e));
  }
  throw new Error("expected a revert");
}

async function now() {
  return (await ethers.provider.getBlock("latest"))!.timestamp;
}

describe("Verdict attestation on Uniswap v4 (VerdictHook)", () => {
  async function deploy() {
    const [owner, agent, stranger] = await ethers.getSigners();
    const attester = ethers.Wallet.createRandom();
    const pm = await (await ethers.getContractFactory("PoolManager")).deploy(owner.address);
    const swapRouter = await (await ethers.getContractFactory("PoolSwapTest")).deploy(pm);
    const liqRouter = await (await ethers.getContractFactory("PoolModifyLiquidityTest")).deploy(pm);
    const Token = await ethers.getContractFactory("TestERC20");
    const a = await Token.deploy(10n ** 30n);
    const b = await Token.deploy(10n ** 30n);
    const [c0, c1] = sortTokens(await a.getAddress(), await b.getAddress());
    const risk = c0; // the "HBAR" side; the other token is the stable

    const deployer = await (await ethers.getContractFactory("HookDeployer")).deploy();
    const Hook = await ethers.getContractFactory("VerdictHook");
    const initCode = (
      await Hook.getDeployTransaction(await pm.getAddress(), attester.address, risk, owner.address, await swapRouter.getAddress())
    ).data;
    const { salt, address } = mineHookSalt(await deployer.getAddress(), initCode);
    await deployer.deploy(salt, initCode);
    const hook = Hook.attach(address) as Awaited<ReturnType<typeof Hook.deploy>>;

    const key = { currency0: c0, currency1: c1, fee: 3000, tickSpacing: 60, hooks: address };
    await pm.initialize(key, 1n << 96n); // price 1
    for (const t of [a, b]) {
      await t.approve(liqRouter, ethers.MaxUint256);
      await t.transfer(agent.address, 1000n * E18);
      await t.connect(agent).approve(swapRouter, ethers.MaxUint256);
      await t.transfer(stranger.address, 1000n * E18);
      await t.connect(stranger).approve(swapRouter, ethers.MaxUint256);
    }
    await liqRouter["modifyLiquidity((address,address,uint24,int24,address),(int24,int24,int256,bytes32),bytes)"](key, { tickLower: -6000, tickUpper: 6000, liquidityDelta: 10n ** 24n, salt: ethers.ZeroHash }, "0x");

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const verdict = async (o: Partial<VerdictMsg> = {}) => {
      const v: VerdictMsg = {
        ...SRC,
        marketId: 7n,
        actionHash: ethers.id("sell <= 10 HBAR"),
        side: 1,
        maxAmountIn: 10n * E18,
        expiry: BigInt((await now()) + 3600),
        agent: agent.address,
        ...o,
      };
      return { v, data: hookData(v, await signVerdict(attester, chainId, address, v)) };
    };
    // side 1 = sell the risk asset = currency0 in (zeroForOne)
    const swap = (who: typeof agent, sell: boolean, amount: bigint, data: string) =>
      swapRouter.connect(who).swap(
        key,
        { zeroForOne: sell, amountSpecified: -amount, sqrtPriceLimitX96: sell ? MIN_SQRT_PRICE + 1n : MAX_SQRT_PRICE - 1n },
        NO_CLAIMS,
        data,
      );
    return { pm, hook, key, agent, stranger, owner, attester, verdict, swap, risk: a.attach(risk) as typeof a };
  }

  it("lands on an address whose flags enable only beforeSwap", async () => {
    const { hook } = await deploy();
    expect(BigInt(await hook.getAddress()) & ((1n << 14n) - 1n)).to.equal(1n << 7n);
  });

  it("lets an approved swap through and records what was spent", async () => {
    const { hook, agent, verdict, swap, risk, attester } = await deploy();
    const { v, data } = await verdict();
    const before = await risk.balanceOf(agent.address);
    await expect(swap(agent, true, 6n * E18, data)).to.emit(hook, "VerdictUsed").withArgs(7n, v.actionHash, agent.address, 1, 6n * E18, 6n * E18);
    expect(before - (await risk.balanceOf(agent.address))).to.equal(6n * E18);
    expect(await hook.spent(keyOf(7n))).to.equal(6n * E18);
    // what the demo scripts compute off-chain: signature + expiry + spent
    const sig = ethers.AbiCoder.defaultAbiCoder().decode(
      ["tuple(uint256,address,uint256,bytes32,uint8,uint256,uint64,address)", "bytes"],
      data,
    )[1] as string;
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const hookAddr = await hook.getAddress();
    expect(remainingOf(v, sig, chainId, hookAddr, attester.address, await hook.spent(keyOf(7n)), await now())).to.equal(4n * E18);
    expect(remainingOf(v, sig, chainId, hookAddr, agent.address, 0n, await now())).to.equal(0n); // not the attester
    expect(remainingOf(v, sig, 1n, hookAddr, attester.address, 0n, await now())).to.equal(0n); // other chain
    // the rest of the approval can still be used, but not more
    await swap(agent, true, 4n * E18, data);
    expect(await gateError(swap(agent, true, 1n, data))).to.equal("OverBudget(1, 0)");
  });

  it("rejects a swap with no verdict, a forged one, the wrong side, an expired one, another agent, or exact-output", async () => {
    const { agent, stranger, verdict, swap, key, attester } = await deploy();
    const { data } = await verdict();
    expect(await gateError(swap(agent, true, E18, "0x"))).to.equal("NoVerdict");

    const forger = ethers.Wallet.createRandom();
    const { v } = await verdict();
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const forged = hookData(v, await signVerdict(forger, chainId, key.hooks, v));
    expect(await gateError(swap(agent, true, E18, forged))).to.equal(`BadSignature(${forger.address})`);

    // signed for another chain: recovers to some other address
    const otherChain = hookData(v, await signVerdict(attester, 1n, key.hooks, v));
    expect(await gateError(swap(agent, true, E18, otherChain))).to.match(/^BadSignature/);

    expect(await gateError(swap(agent, false, E18, data))).to.equal("WrongSide(1, 0)");
    expect(await gateError(swap(stranger, true, E18, data))).to.equal(`WrongAgent(${agent.address}, ${stranger.address})`);

    const old = await verdict({ expiry: BigInt((await now()) - 1) });
    expect(await gateError(swap(agent, true, E18, old.data))).to.match(/^Expired/);

    // exact-output (positive amountSpecified): the input is unknown up front, so it is refused
    expect(await gateError(swap(agent, true, -E18, data))).to.equal("ExactInputOnly");
  });

  it("a buy approval is used by paying the stable in; anyone may use an approval with agent = 0", async () => {
    const { stranger, verdict, swap, hook } = await deploy();
    const { data } = await verdict({ side: 0, agent: ethers.ZeroAddress, marketId: 9n });
    await swap(stranger, false, 2n * E18, data);
    expect(await hook.spent(keyOf(9n))).to.equal(2n * E18);
  });

  it("market ids of different deciding markets (v1, v2) have separate budgets", async () => {
    const { agent, verdict, swap, hook } = await deploy();
    const v2 = await verdict({ maxAmountIn: 2n * E18 });
    await swap(agent, true, 2n * E18, v2.data);
    expect(await gateError(swap(agent, true, 1n, v2.data))).to.equal("OverBudget(1, 0)");
    // same id 7, but decided by another market contract: its own approval, its own budget
    const other = { sourceChainId: 296n, market: "0x0000000000000000000000000000000000000bad" };
    const v1 = await verdict({ ...other, maxAmountIn: 2n * E18 });
    await swap(agent, true, 2n * E18, v1.data);
    expect(await hook.spent(keyOf(7n, other))).to.equal(2n * E18);
  });

  it("only routers the owner allows may swap through the hook", async () => {
    const { pm, hook, key, agent, owner, verdict } = await deploy();
    const { data } = await verdict();
    const rogue = await (await ethers.getContractFactory("PoolSwapTest")).deploy(pm);
    const a0 = await ethers.getContractAt("TestERC20", key.currency0);
    await a0.connect(agent).approve(rogue, ethers.MaxUint256);
    const viaRogue = () =>
      rogue.connect(agent).swap(key, { zeroForOne: true, amountSpecified: -E18, sqrtPriceLimitX96: MIN_SQRT_PRICE + 1n }, NO_CLAIMS, data);
    expect(await gateError(viaRogue())).to.equal(`RouterNotAllowed(${await rogue.getAddress()})`);
    await expect(hook.connect(agent).setRouter(await rogue.getAddress(), true)).to.be.revertedWithCustomError(hook, "NotOwner");
    await hook.connect(owner).setRouter(await rogue.getAddress(), true);
    await viaRogue();
  });
});

describe("Verdict attestation on Tachi (VerdictGatedVault)", () => {
  async function deploy() {
    const [owner, agent, stranger] = await ethers.getSigners();
    const attester = ethers.Wallet.createRandom();
    const Token = await ethers.getContractFactory("MiniToken");
    const risk = await Token.deploy("Verdict test BTC", "vBTC", 1_000_000n * E18);
    const stable = await Token.deploy("Verdict test USD", "vUSD", 1_000_000n * E18);
    const pool = await (await ethers.getContractFactory("MiniPool")).deploy(risk, stable);
    await risk.approve(pool, ethers.MaxUint256);
    await stable.approve(pool, ethers.MaxUint256);
    await pool.addLiquidity(100n * E18, 10_000n * E18);
    const vault = await (await ethers.getContractFactory("VerdictGatedVault")).deploy(attester.address, agent.address, pool);
    await risk.transfer(vault, 10n * E18);
    await stable.transfer(vault, 1_000n * E18);

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const addr = await vault.getAddress();
    const sign = async (o: Partial<VerdictMsg> = {}, by: Signer = attester) => {
      const v: VerdictMsg = {
        ...SRC,
        marketId: 3n,
        actionHash: ethers.id("buy with <= 50 USD"),
        side: 0,
        maxAmountIn: 50n * E18,
        expiry: BigInt((await now()) + 3600),
        agent: agent.address,
        ...o,
      };
      return { v, sig: await signVerdict(by, chainId, addr, v) };
    };
    return { vault, risk, stable, pool, agent, stranger, sign };
  }

  it("trades an approved buy on the pool", async () => {
    const { vault, risk, agent, sign } = await deploy();
    const { v, sig } = await sign();
    const before = await risk.balanceOf(vault);
    await expect(vault.connect(agent).trade(v, sig, false, 50n * E18, 1n)).to.emit(vault, "Traded");
    expect((await risk.balanceOf(vault)) - before).to.be.greaterThan(0n);
    expect(await vault.spent(keyOf(3n))).to.equal(50n * E18);
  });

  it("rejects a non-agent, a bad signature, too much, the wrong side and a replay", async () => {
    const { vault, agent, stranger, sign } = await deploy();
    const { v, sig } = await sign();
    expect(await gateError(vault.connect(stranger).trade(v, sig, false, E18, 1n))).to.equal("NotAgent");
    const fake = await sign({}, ethers.Wallet.createRandom());
    expect(await gateError(vault.connect(agent).trade(fake.v, fake.sig, false, E18, 1n))).to.match(/^BadSignature/);
    expect(await gateError(vault.connect(agent).trade(v, sig, false, 51n * E18, 1n))).to.equal(`OverBudget(${51n * E18}, ${50n * E18})`);
    expect(await gateError(vault.connect(agent).trade(v, sig, true, E18, 1n))).to.equal("WrongSide(0, 1)");
    await vault.connect(agent).trade(v, sig, false, 50n * E18, 1n);
    expect(await gateError(vault.connect(agent).trade(v, sig, false, E18, 1n))).to.equal(`OverBudget(${E18}, 0)`);
  });
});
