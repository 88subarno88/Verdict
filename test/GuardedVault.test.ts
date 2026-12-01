import { expect } from "chai";
import { ethers, network } from "hardhat";
import { time, loadFixture } from "@nomicfoundation/hardhat-network-helpers";

const E18 = 10n ** 18n;
const USDC = (n: number) => BigInt(Math.round(n * 1e6));
// Local chain uses wei for native; on Hedera it is tinybars. Logic is unit-agnostic.
const HB = (n: number) => ethers.parseEther(String(n));
// 1 native = 0.2 stable  ->  rate = 0.2e6 stable-units per 1e18 wei, scaled 1e18
const RATE = (USDC(0.2) * E18) / E18;

async function deploy() {
  const [owner, agent, stranger] = await ethers.getSigners();
  const stable = await ethers.deployContract("MockStable");
  const router = await ethers.deployContract("MockRouter", [await stable.getAddress(), RATE]);
  await stable.mint(await router.getAddress(), USDC(1_000_000));
  await owner.sendTransaction({ to: await router.getAddress(), value: HB(1000) });

  const limits = {
    maxHbarPerTrade: HB(100),
    maxStablePerTrade: USDC(20),
    maxHbarPerDay: HB(250),
    maxStablePerDay: USDC(50),
    cooldown: 600,
    maxSlippageBps: 100,
  };
  const whbar = ethers.Wallet.createRandom().address; // only used as a path marker
  const vault = await ethers.deployContract("GuardedVault", [
    await router.getAddress(),
    whbar,
    await stable.getAddress(),
    agent.address,
    limits,
  ]);
  await owner.sendTransaction({ to: await vault.getAddress(), value: HB(500) });
  await stable.mint(owner.address, USDC(500));
  await stable.approve(await vault.getAddress(), USDC(500));
  await vault.depositStable(USDC(500));
  return { owner, agent, stranger, stable, router, vault, limits };
}

const minOutFor = async (vault: any, hbarToStable: boolean, amt: bigint, bps = 50n) =>
  ((await vault.quote(hbarToStable, amt)) * (10_000n - bps)) / 10_000n;

describe("GuardedVault", () => {
  it("lets the agent sell HBAR within limits and emits Traded with the reason", async () => {
    const { vault, agent, stable } = await loadFixture(deploy);
    const amt = HB(50);
    const minOut = await minOutFor(vault, true, amt);
    await expect(vault.connect(agent).sellHbar(amt, minOut, "dca:rebalance"))
      .to.emit(vault, "Traded")
      .withArgs(agent.address, true, amt, USDC(10), USDC(10), "dca:rebalance");
    expect(await stable.balanceOf(await vault.getAddress())).to.equal(USDC(510));
  });

  it("lets the agent buy HBAR with stable (DCA direction)", async () => {
    const { vault, agent } = await loadFixture(deploy);
    const before = await ethers.provider.getBalance(await vault.getAddress());
    const amt = USDC(10);
    await vault.connect(agent).buyHbar(amt, await minOutFor(vault, false, amt), "dca:buy");
    const after = await ethers.provider.getBalance(await vault.getAddress());
    expect(after - before).to.equal(HB(50));
  });

  it("rejects strangers", async () => {
    const { vault, stranger } = await loadFixture(deploy);
    await expect(vault.connect(stranger).sellHbar(HB(1), 0, "x")).to.be.revertedWithCustomError(vault, "NotAgent");
    await expect(vault.connect(stranger).setPaused(true)).to.be.revertedWithCustomError(vault, "NotOwner");
    await expect(vault.connect(stranger).withdraw(stranger.address, 1, 0)).to.be.revertedWithCustomError(
      vault,
      "NotOwner",
    );
  });

  it("enforces the per-trade cap", async () => {
    const { vault, agent } = await loadFixture(deploy);
    await expect(vault.connect(agent).sellHbar(HB(101), 0, "too big"))
      .to.be.revertedWithCustomError(vault, "TradeTooLarge")
      .withArgs(HB(101), HB(100));
  });

  it("enforces the cooldown between trades", async () => {
    const { vault, agent } = await loadFixture(deploy);
    await vault.connect(agent).sellHbar(HB(10), await minOutFor(vault, true, HB(10)), "1");
    await expect(
      vault.connect(agent).sellHbar(HB(10), await minOutFor(vault, true, HB(10)), "2"),
    ).to.be.revertedWithCustomError(vault, "Cooldown");
    await time.increase(601);
    await vault.connect(agent).sellHbar(HB(10), await minOutFor(vault, true, HB(10)), "3");
  });

  it("enforces the rolling 24h cap and resets after a day", async () => {
    const { vault, agent } = await loadFixture(deploy);
    const sell = async (n: number) =>
      vault.connect(agent).sellHbar(HB(n), await minOutFor(vault, true, HB(n)), "cap");
    await sell(100);
    await time.increase(601);
    await sell(100);
    await time.increase(601);
    await expect(sell(100)).to.be.revertedWithCustomError(vault, "DailyCapExceeded").withArgs(HB(300), HB(250));
    await time.increase(24 * 3600);
    await sell(100);
  });

  it("rejects a minOut looser than the slippage limit", async () => {
    const { vault, agent } = await loadFixture(deploy);
    const amt = HB(10);
    const loose = await minOutFor(vault, true, amt, 500n); // 5% > 1% limit
    await expect(vault.connect(agent).sellHbar(amt, loose, "loose")).to.be.revertedWithCustomError(
      vault,
      "SlippageTooLoose",
    );
  });

  it("reverts when execution is worse than minOut (router check)", async () => {
    const { vault, agent, router } = await loadFixture(deploy);
    await router.setHaircut(200); // fills 2% below quote
    const amt = HB(10);
    await expect(vault.connect(agent).sellHbar(amt, await minOutFor(vault, true, amt), "bad fill")).to.be.revertedWith(
      "INSUFFICIENT_OUTPUT_AMOUNT",
    );
  });

  it("pause blocks trading; failed trades do not consume caps", async () => {
    const { vault, agent, owner } = await loadFixture(deploy);
    await vault.connect(owner).setPaused(true);
    await expect(vault.connect(agent).sellHbar(HB(10), 0, "p")).to.be.revertedWithCustomError(vault, "IsPaused");
    await vault.connect(owner).setPaused(false);
    expect(await vault.hbarSoldInWindow()).to.equal(0);
  });

  it("owner can withdraw both assets", async () => {
    const { vault, owner, stable } = await loadFixture(deploy);
    await vault.connect(owner).withdraw(owner.address, HB(100), USDC(100));
    const [h, s] = await vault.balances();
    expect(h).to.equal(HB(400));
    expect(s).to.equal(USDC(400));
    expect(await stable.balanceOf(owner.address)).to.equal(USDC(100));
  });

  it("associateStable calls the HTS precompile at 0x167", async () => {
    const { vault, owner } = await loadFixture(deploy);
    const mock = await ethers.deployContract("MockHTS");
    const code = await ethers.provider.getCode(await mock.getAddress());
    await network.provider.send("hardhat_setCode", ["0x0000000000000000000000000000000000000167", code]);
    await expect(vault.connect(owner).associateStable()).to.not.be.reverted;
  });
});
