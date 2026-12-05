import { expect } from "chai";
import { ethers } from "hardhat";
import { time, loadFixture } from "@nomicfoundation/hardhat-network-helpers";

// Local chain: native unit is wei (1e18). On Hedera it is tinybars (1e8).
const NATIVE_UNIT = 10n ** 18n;
const HB = (n: number) => ethers.parseEther(String(n));
const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const BPS = 10_000n;
const SCORE_ONE = BPS * BPS;
const PRICE = USDC(0.2); // oracle: 0.2 USDC per whole native unit (matches the mock router)
const RATE = USDC(0.2);

const POLICY = {
  thresholdBps: 6000,
  fullSizeBps: 9000,
  maxDrawdownBps: 500, // 5% risk budget
  kBps: 5000,
  newcomerShareBps: 2000, // newcomers together hold at most 20% of the weight
  minForecasters: 2,
  fastLanePerDay: 2,
  derisk: true,
  forecastWindow: 300,
  horizon: 3600,
  execWindow: 600,
  maxPriceAge: 900,
  resolveGrace: 86_400,
  minStake: HB(1),
  minTotalStake: HB(2),
  influenceCap: HB(10),
  fastLaneHbar: HB(5),
  fastLaneStable: USDC(2),
};
const PRIOR = { s0Bps: 5000, cMinBps: 100, kappa: 4, priorStake: HB(50), veteranStake: HB(30) };

async function deploy() {
  const [owner, operator, f1, f2, f3, whale, stranger, ...rest] = await ethers.getSigners();
  const sybils = rest.slice(0, 12);

  const stable = await ethers.deployContract("MockStable");
  const router = await ethers.deployContract("MockRouter", [await stable.getAddress(), RATE]);
  await stable.mint(await router.getAddress(), USDC(1_000_000));
  await owner.sendTransaction({ to: await router.getAddress(), value: HB(1000) });

  const vault = await ethers.deployContract("GuardedVault", [
    await router.getAddress(),
    ethers.Wallet.createRandom().address,
    await stable.getAddress(),
    operator.address,
    {
      maxHbarPerTrade: HB(100),
      maxStablePerTrade: USDC(20),
      maxHbarPerDay: HB(250),
      maxStablePerDay: USDC(50),
      cooldown: 600,
      maxSlippageBps: 100,
    },
  ]);
  // 500 HBAR at $0.20 + 500 USDC: value $600, HBAR exposure 16.7%
  await owner.sendTransaction({ to: await vault.getAddress(), value: HB(500) });
  await stable.mint(owner.address, USDC(500));
  await stable.approve(await vault.getAddress(), USDC(500));
  await vault.depositStable(USDC(500));

  const oracle = await ethers.deployContract("PriceOracle", [owner.address]);
  const registry = await ethers.deployContract("ForecasterRegistryV2", [PRIOR]);
  const market = await ethers.deployContract("VerdictMarketV2", [
    await vault.getAddress(),
    await oracle.getAddress(),
    await registry.getAddress(),
    NATIVE_UNIT,
    operator.address,
    owner.address, // resolver
    POLICY,
  ]);
  await vault.setAgent(await market.getAddress());
  await registry.setMarket(await market.getAddress(), true);
  // the house forecasters are known agents: not newcomers
  for (const f of [f1, f2, f3]) await registry.setTrusted(f.address, true);

  return { owner, operator, f1, f2, f3, whale, stranger, sybils, stable, router, vault, oracle, registry, market };
}

type F = Awaited<ReturnType<typeof deploy>>;
type Bet = { who: any; p: number; stake: bigint };

const HASH = ethers.id("proposal text on HCS");
const BUY = false;
const SELL = true;

async function propose(fx: F, sell = BUY, maxAmountIn = sell ? HB(100) : USDC(20), subsidy = HB(1)) {
  await fx.market.connect(fx.operator).propose(sell, maxAmountIn, HASH, { value: subsidy });
  return fx.market.marketCount();
}

async function bet(fx: F, id: bigint, bets: Bet[]) {
  for (const b of bets) await fx.market.connect(b.who).forecast(id, b.p, { value: b.stake });
}

async function close(fx: F, id: bigint) {
  await time.increase(POLICY.forecastWindow);
  await fx.oracle.push(PRICE, 1);
  await fx.market.close(id);
  return fx.market.getMarket(id);
}

// Off-chain mirror of the settlement maths (Lambert et al. weighted-score wagering + fixed-rate subsidy)
const score = (p: bigint, within: boolean) => {
  const o = within ? BPS : 0n;
  const d = p > o ? p - o : o - p;
  return SCORE_ONE - d * d;
};
function settle(bets: { p: bigint; stake: bigint; counted: bigint }[], within: boolean, k: bigint, subsidy: bigint) {
  const T = bets.reduce((a, b) => a + b.stake, 0n);
  const C = bets.reduce((a, b) => a + b.counted, 0n);
  const A = bets.reduce((a, b) => a + b.stake * score(b.p, within), 0n);
  const denom = BPS * SCORE_ONE * T;
  return bets.map((b) => {
    const sc = score(b.p, within);
    return (b.stake * (denom + k * sc * T - k * A)) / denom + (subsidy * b.counted * sc) / (C * SCORE_ONE);
  });
}
const brier = (p: bigint, within: boolean) => {
  const o = within ? BPS : 0n;
  const d = p > o ? p - o : o - p;
  return (d * d) / BPS;
};

describe("VerdictMarketV2", () => {
  it("Sybils can't squat the market: no slot limit, and newcomers share at most 20% of the weight", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    // 12 fresh wallets rush in at 100% before the house forecasters...
    await bet(fx, id, fx.sybils.map((s) => ({ who: s, p: 10_000, stake: HB(1) })));
    // ...and the house can still forecast (v1 reverted with MarketFull after 10)
    await bet(fx, id, [
      { who: fx.f1, p: 5000, stake: HB(5) },
      { who: fx.f2, p: 5000, stake: HB(5) },
    ]);
    // veterans: 2 * 5 HB * 5000 = 50,000; newcomers 60,000 capped at 50,000 * 20/80 = 12,500
    // P = (50,000 * 0.5 + 12,500 * 1.0) / 62,500 = 60.00% = the threshold, so no approval
    // (uncapped it would have been 77.3%)
    expect(await fx.market.probability(id)).to.equal(6000);
    const m = await close(fx, id);
    expect(m.state).to.equal(2); // Closed
    expect(m.approved).to.equal(false);
    expect(m.amountIn).to.equal(0);
  });

  it("newcomers alone can't form a quorum", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, fx.sybils.slice(0, 5).map((s) => ({ who: s, p: 10_000, stake: HB(1) })));
    expect(await fx.market.probability(id)).to.equal(0);
    await time.increase(POLICY.forecastWindow);
    await expect(fx.market.close(id)).to.emit(fx.market, "Refunded").withArgs(id, 0, false);
    await expect(fx.market.connect(fx.sybils[0]).claim(id)).to.changeEtherBalance(fx.sybils[0], HB(1));
    await expect(fx.market.connect(fx.operator).reclaimSubsidy(id)).to.changeEtherBalance(fx.operator, HB(1));
  });

  it("a blocked trade is still settled: the cautious forecasters are paid for blocking it", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx); // buy HBAR with up to 20 USDC
    await bet(fx, id, [
      { who: fx.f1, p: 3000, stake: HB(5) },
      { who: fx.f2, p: 4000, stake: HB(5) },
    ]);
    const m = await close(fx, id);
    expect(m.approved).to.equal(false);
    await expect(fx.market.connect(fx.operator).execute(id, 0)).to.be.revertedWithCustomError(fx.market, "NotApproved");

    const o0 = await fx.market.getOutcome(id);
    expect(o0.hbarBefore).to.equal(HB(500));
    expect(o0.hbarIfFull).to.equal(HB(600)); // +20 USDC of HBAR at the oracle price
    expect(o0.stableIfFull).to.equal(USDC(480));

    await time.increase(POLICY.horizon);
    // HBAR fell 26%: the full buy would have lost 5.2% (> 5%); holding lost 4.33%
    await expect(fx.market.resolve(id, USDC(0.148), 2, 40))
      .to.emit(fx.market, "Resolved")
      .withArgs(id, false, 520, 433, USDC(0.148), 2, 40);
    expect(await fx.vault.stableSoldInWindow()).to.equal(0); // nothing was traded

    const expected = settle(
      [
        { p: 3000n, stake: HB(5), counted: HB(5) },
        { p: 4000n, stake: HB(5), counted: HB(5) },
      ],
      false,
      5000n,
      HB(1),
    );
    expect(await fx.market.payoutOf(id, fx.f1.address)).to.equal(expected[0]);
    expect(await fx.market.payoutOf(id, fx.f2.address)).to.equal(expected[1]);
    expect(expected[0]).to.be.greaterThan(expected[1]); // the more cautious one earns more
    expect(expected[0]).to.be.greaterThan(HB(5)); // and both made money for blocking

    await expect(fx.market.connect(fx.f1).claim(id)).to.changeEtherBalance(fx.f1, expected[0]);
    await fx.market.connect(fx.f2).claim(id);
    const unpaid = HB(1) - (await fx.market.subsidyPaid(id));
    await expect(fx.market.connect(fx.operator).reclaimSubsidy(id)).to.changeEtherBalance(fx.operator, unpaid);
    // payouts + returned subsidy never exceed what came in; only rounding dust stays
    const total = expected[0] + expected[1] + unpaid;
    expect(total).to.be.lte(HB(11));
    expect(HB(11) - total).to.be.lte(10n);
    // the contract keeps only dust
    expect(await ethers.provider.getBalance(await fx.market.getAddress())).to.be.lte(10n);
  });

  it("resolves on the FULL proposed trade, not the smaller size that ran (no reward for overconfidence)", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, [
      { who: fx.f1, p: 7500, stake: HB(5) },
      { who: fx.f2, p: 7500, stake: HB(5) },
    ]);
    const m = await close(fx, id);
    // size = 20 * (75 - 60) / (90 - 60) = 10 USDC
    expect(m.approved).to.equal(true);
    expect(m.amountIn).to.equal(USDC(10));
    const quoted = await fx.vault.quote(false, USDC(10));
    await expect(fx.market.connect(fx.operator).execute(id, (quoted * 9900n) / BPS)).to.emit(fx.market, "Executed");
    await expect(fx.market.connect(fx.operator).execute(id, 0)).to.be.revertedWithCustomError(fx.market, "AlreadyExecuted");

    await time.increase(POLICY.horizon);
    await fx.market.resolve(id, USDC(0.148), 2, 40);
    const o = await fx.market.getOutcome(id);
    // the 10 USDC that ran would have stayed within (4.77%), but the question was the full 20: 5.2%
    expect(o.drawdownBps).to.equal(520);
    expect(o.withinBudget).to.equal(false);
  });

  it("sells only lower HBAR exposure, so with `derisk` they pass at full size", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx, SELL);
    await bet(fx, id, [
      { who: fx.f1, p: 3000, stake: HB(5) },
      { who: fx.f2, p: 3000, stake: HB(5) },
    ]);
    const m = await close(fx, id);
    expect(m.approved).to.equal(true);
    expect(m.amountIn).to.equal(HB(100));
  });

  it("runs the full size once P reaches fullSize", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, [
      { who: fx.f1, p: 9500, stake: HB(5) },
      { who: fx.f2, p: 9200, stake: HB(5) },
    ]);
    const m = await close(fx, id);
    expect(m.amountIn).to.equal(USDC(20));
  });

  it("payouts follow the weighted-score wagering rule exactly and add up to the stakes", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, [
      { who: fx.f1, p: 9500, stake: HB(5) },
      { who: fx.f2, p: 8000, stake: HB(5) },
      { who: fx.whale, p: 9900, stake: HB(40) }, // counted only up to the 10 HB cap
    ]);
    await close(fx, id);
    await time.increase(POLICY.horizon);
    await fx.market.resolve(id, USDC(0.19), 2, 40); // -5%: within budget
    const bets = [
      { p: 9500n, stake: HB(5), counted: HB(5) },
      { p: 8000n, stake: HB(5), counted: HB(5) },
      { p: 9900n, stake: HB(40), counted: HB(10) },
    ];
    const expected = settle(bets, true, 5000n, HB(1));
    const who = [fx.f1, fx.f2, fx.whale];
    let base = 0n;
    for (let i = 0; i < 3; i++) {
      expect(await fx.market.payoutOf(id, who[i].address)).to.equal(expected[i]);
      base += expected[i];
    }
    const paid = await fx.market.subsidyPaid(id);
    expect(HB(50) + paid - base).to.be.lte(10n);
    expect(base).to.be.lte(HB(50) + paid);
  });

  it("liveness: anyone refunds a market that is never closed or never resolved", async () => {
    const fx = await loadFixture(deploy);
    const a = await propose(fx);
    await bet(fx, a, [
      { who: fx.f1, p: 9000, stake: HB(5) },
      { who: fx.f2, p: 9000, stake: HB(5) },
    ]);
    await expect(fx.market.connect(fx.stranger).abandon(a)).to.be.revertedWithCustomError(fx.market, "TooEarly");
    await time.increase(POLICY.forecastWindow + POLICY.resolveGrace);
    await expect(fx.market.connect(fx.stranger).abandon(a)).to.emit(fx.market, "Refunded").withArgs(a, 0, true);
    await expect(fx.market.connect(fx.f1).claim(a)).to.changeEtherBalance(fx.f1, HB(5));

    const b = await propose(fx);
    await bet(fx, b, [
      { who: fx.f1, p: 9000, stake: HB(5) },
      { who: fx.f2, p: 9000, stake: HB(5) },
    ]);
    await close(fx, b);
    await time.increase(POLICY.horizon);
    await expect(fx.market.connect(fx.stranger).abandon(b)).to.be.revertedWithCustomError(fx.market, "TooEarly");
    await time.increase(POLICY.resolveGrace);
    await fx.market.connect(fx.stranger).abandon(b);
    await expect(fx.market.resolve(b, USDC(0.19), 1, 2)).to.be.revertedWithCustomError(fx.market, "BadState");
    await expect(fx.market.connect(fx.f2).claim(b)).to.changeEtherBalance(fx.f2, HB(5));
  });

  it("anyone records the track record (a loser can't dodge it by not claiming); claim never locks on the registry", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, [
      { who: fx.f1, p: 9000, stake: HB(10) },
      { who: fx.f2, p: 9000, stake: HB(10) },
      { who: fx.f3, p: 5000, stake: HB(1) },
    ]);
    const m = await close(fx, id);
    await time.increase(POLICY.horizon);
    await fx.market.resolve(id, USDC(0.19), 2, 40);
    const P = BigInt(m.probBps);

    await fx.market.connect(fx.stranger).recordForecasts(id, 0, 2);
    const relF1 = brier(P, true) - brier(9000n, true);
    expect(await fx.registry.weightOf(fx.f1.address)).to.equal(5000n + (4n * HB(10) * relF1) / (HB(50) + HB(10)));
    // f1 claims later: not recorded twice
    await fx.market.connect(fx.f1).claim(id);
    expect((await fx.registry.records(fx.f1.address)).count).to.equal(1);

    // the owner de-authorises the market: f3's claim still pays (v1's resolve would have reverted)
    await fx.registry.setMarket(await fx.market.getAddress(), false);
    const pay = await fx.market.payoutOf(id, fx.f3.address);
    await expect(fx.market.connect(fx.f3).claim(id)).to.changeEtherBalance(fx.f3, pay);
  });

  it("registry: copying the consensus earns nothing, dust barely counts, and a confident miss costs a lot", async () => {
    const [owner, a, b, c, d] = await ethers.getSigners();
    const reg = await ethers.deployContract("ForecasterRegistryV2", [PRIOR]);
    await reg.setMarket(owner.address, true);
    // copycat: always reports the consensus
    for (let i = 0; i < 5; i++) await reg.record(a.address, 8000, 8000, true, HB(10));
    expect(await reg.weightOf(a.address)).to.equal(PRIOR.s0Bps);
    // "always 99%" with dust on safe markets: barely moves
    for (let i = 0; i < 5; i++) await reg.record(b.address, 9900, 8000, true, HB(1));
    const wb = await reg.weightOf(b.address);
    expect(wb).to.be.greaterThan(PRIOR.s0Bps);
    expect(wb).to.be.lessThan(PRIOR.s0Bps + 600);
    expect(await reg.isNewcomer(b.address)).to.equal(true); // 5 HB resolved < 30 HB
    // the same with real stake moves more, and makes it a veteran
    for (let i = 0; i < 3; i++) await reg.record(c.address, 9900, 8000, true, HB(10));
    expect(await reg.weightOf(c.address)).to.be.greaterThan(wb);
    expect(await reg.isNewcomer(c.address)).to.equal(false);
    // ...but one confident miss wipes it out
    await reg.record(c.address, 9900, 8000, false, HB(10));
    expect(await reg.weightOf(c.address)).to.be.lessThan(PRIOR.s0Bps);
    // trusted addresses are never newcomers
    expect(await reg.isNewcomer(d.address)).to.equal(true);
    await reg.setTrusted(d.address, true);
    expect(await reg.isNewcomer(d.address)).to.equal(false);
    await expect(reg.connect(a).record(a.address, 1, 1, true, 1)).to.be.revertedWithCustomError(reg, "NotMarket");
  });

  it("guards: stale price at close, resolution timing and inputs, execution window", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, [
      { who: fx.f1, p: 9500, stake: HB(5) },
      { who: fx.f2, p: 9500, stake: HB(5) },
    ]);
    await time.increase(POLICY.forecastWindow);
    await expect(fx.market.close(id)).to.be.revertedWithCustomError(fx.market, "StalePrice");
    await fx.oracle.push(PRICE, 1);
    await fx.market.close(id);
    await expect(fx.market.resolve(id, USDC(0.19), 1, 2)).to.be.revertedWithCustomError(fx.market, "TooEarly");
    await time.increase(POLICY.execWindow + 1);
    await expect(fx.market.connect(fx.operator).execute(id, 0)).to.be.revertedWithCustomError(fx.market, "TooLate");
    await time.increase(POLICY.horizon);
    await expect(fx.market.connect(fx.stranger).resolve(id, USDC(0.19), 1, 2)).to.be.revertedWithCustomError(
      fx.market,
      "NotResolver",
    );
    await expect(fx.market.resolve(id, USDC(0.21), 1, 2)).to.be.revertedWithCustomError(fx.market, "BadMinPrice");
    await expect(fx.market.resolve(id, USDC(0.19), 5, 2)).to.be.revertedWithCustomError(fx.market, "BadSeqRange");
    await fx.market.resolve(id, USDC(0.19), 1, 2); // not executed (window passed), still resolved and scored
    expect((await fx.market.getMarket(id)).state).to.equal(3);
    await expect(fx.market.connect(fx.f1).forecast(id, 5000, { value: HB(1) })).to.be.revertedWithCustomError(
      fx.market,
      "BadState",
    );
  });

  it("policy validation and maths helpers", async () => {
    const fx = await loadFixture(deploy);
    expect(await fx.market.sizeFor(USDC(20), 6000, 6000, 9000)).to.equal(0);
    expect(await fx.market.sizeFor(USDC(20), 7500, 6000, 9000)).to.equal(USDC(10));
    expect(await fx.market.sizeFor(USDC(20), 9000, 6000, 9000)).to.equal(USDC(20));
    expect(await fx.market.drawdownBps(HB(600), USDC(480), USDC(0.2), USDC(0.148))).to.equal(520);
    await expect(fx.market.setPolicy({ ...POLICY, fullSizeBps: 6000 })).to.be.revertedWithCustomError(fx.market, "BadPolicy");
    await expect(fx.market.setPolicy({ ...POLICY, newcomerShareBps: 10_001 })).to.be.revertedWithCustomError(fx.market, "BadPolicy");
    await expect(fx.market.connect(fx.stranger).setPolicy(POLICY)).to.be.revertedWithCustomError(fx.market, "NotOwner");
    await expect(fx.market.connect(fx.stranger).propose(true, 1, HASH)).to.be.revertedWithCustomError(fx.market, "NotOperator");
  });
});
