import { expect } from "chai";
import { ethers } from "hardhat";
import { time, loadFixture } from "@nomicfoundation/hardhat-network-helpers";

// Local chain: native unit is wei (1e18). On Hedera it is tinybars (1e8); the
// market takes this as `nativeUnit`, so the maths is the same.
const NATIVE_UNIT = 10n ** 18n;
const HB = (n: number) => ethers.parseEther(String(n));
const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const BPS = 10_000n;
const SCORE_ONE = BPS * BPS;
const PRICE = USDC(0.2); // oracle: 0.2 USDC per whole native unit (matches the mock router)
const RATE = USDC(0.2); // MockRouter: stable units per 1e18 native

const POLICY = {
  thresholdBps: 6000,
  maxDrawdownBps: 500, // 5% risk budget
  kBps: 5000,
  minForecasters: 2,
  maxForecasters: 10,
  fastLanePerDay: 2,
  forecastWindow: 300,
  horizon: 3600,
  execWindow: 600,
  maxPriceAge: 900,
  minStake: HB(1),
  minTotalStake: HB(2),
  influenceCap: HB(10),
  fastLaneHbar: HB(5),
  fastLaneStable: USDC(2),
};
const PRIOR = { n0: 5, s0Bps: 1000, cMinBps: 100 };

async function deploy() {
  const [owner, operator, f1, f2, f3, whale, stranger] = await ethers.getSigners();

  const stable = await ethers.deployContract("MockStable");
  const router = await ethers.deployContract("MockRouter", [await stable.getAddress(), RATE]);
  await stable.mint(await router.getAddress(), USDC(1_000_000));
  await owner.sendTransaction({ to: await router.getAddress(), value: HB(1000) });

  const vault = await ethers.deployContract("GuardedVault", [
    await router.getAddress(),
    ethers.Wallet.createRandom().address, // whbar: only a path marker for the mock
    await stable.getAddress(),
    operator.address, // replaced by the market below
    {
      maxHbarPerTrade: HB(100),
      maxStablePerTrade: USDC(20),
      maxHbarPerDay: HB(250),
      maxStablePerDay: USDC(50),
      cooldown: 600,
      maxSlippageBps: 100,
    },
  ]);
  await owner.sendTransaction({ to: await vault.getAddress(), value: HB(500) });
  await stable.mint(owner.address, USDC(500));
  await stable.approve(await vault.getAddress(), USDC(500));
  await vault.depositStable(USDC(500));

  const oracle = await ethers.deployContract("PriceOracle", [owner.address]);
  const registry = await ethers.deployContract("ForecasterRegistry", [PRIOR]);
  const market = await ethers.deployContract("VerdictMarket", [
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

  return { owner, operator, f1, f2, f3, whale, stranger, stable, router, vault, oracle, registry, market };
}

type F = Awaited<ReturnType<typeof deploy>>;
type Bet = { who: any; p: number; stake: bigint };

const HASH = ethers.id("proposal: sell HBAR, see HCS");

async function propose(fx: F, maxAmountIn = HB(100), subsidy = HB(1), hbarToStable = true) {
  await fx.market.connect(fx.operator).propose(hbarToStable, maxAmountIn, HASH, { value: subsidy });
  return fx.market.marketCount();
}

async function bet(fx: F, id: bigint, bets: Bet[]) {
  for (const b of bets) await fx.market.connect(b.who).forecast(id, b.p, { value: b.stake });
}

async function closeAndExecute(fx: F, id: bigint) {
  await time.increase(POLICY.forecastWindow);
  await fx.market.close(id);
  await fx.oracle.push(PRICE, 1);
  const m = await fx.market.getMarket(id);
  const quoted = await fx.vault.quote(m.hbarToStable, m.amountIn);
  await fx.market.connect(fx.operator).execute(id, (quoted * 9950n) / BPS);
}

async function runMarket(fx: F, bets: Bet[], minPrice: bigint) {
  const id = await propose(fx);
  await bet(fx, id, bets);
  await closeAndExecute(fx, id);
  await time.increase(POLICY.horizon);
  await fx.market.resolve(id, minPrice, 2, 40);
  await time.increase(601); // vault cooldown before the next trade
  return id;
}

// Off-chain mirror of the contract maths, to check the numbers independently.
const score = (p: bigint, within: boolean) => {
  const o = within ? BPS : 0n;
  const d = p > o ? p - o : o - p;
  return SCORE_ONE - d * d;
};
const weightAfter = (skills: bigint[]) =>
  (BigInt(PRIOR.n0) * BigInt(PRIOR.s0Bps) + skills.reduce((a, b) => a + b, 0n)) / BigInt(PRIOR.n0 + skills.length);
const skill = (p: bigint, within: boolean) => {
  const o = within ? BPS : 0n;
  const d = p > o ? p - o : o - p;
  return BPS - 4n * ((d * d) / BPS);
};

describe("VerdictMarket", () => {
  const house = (fx: F): Bet[] => [
    { who: fx.f1, p: 9000, stake: HB(5) },
    { who: fx.f2, p: 8000, stake: HB(5) },
    { who: fx.f3, p: 5000, stake: HB(2) },
  ];

  it("aggregates forecasts, approves with a confidence-scaled size and executes through the vault", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, house(fx));

    // all three are new, so all carry the prior weight: P is the stake-weighted mean
    const P = (5n * 9000n + 5n * 8000n + 2n * 5000n) / 12n;
    expect(await fx.market.probability(id)).to.equal(P);

    await time.increase(POLICY.forecastWindow);
    const size = (HB(100) * (P - 6000n)) / (BPS - 6000n);
    await expect(fx.market.close(id)).to.emit(fx.market, "Approved").withArgs(id, P, size);

    await fx.oracle.push(PRICE, 1);
    const quoted = await fx.vault.quote(true, size);
    await expect(fx.market.connect(fx.operator).execute(id, (quoted * 9950n) / BPS))
      .to.emit(fx.vault, "Traded")
      .withArgs(await fx.market.getAddress(), true, size, quoted, quoted, "verdict:1");

    const m = await fx.market.getMarket(id);
    expect(m.state).to.equal(3); // Executed
    expect(m.amountOut).to.equal(quoted);
    const o = await fx.market.getOutcome(id);
    expect(o.hbarAfter).to.equal(HB(500) - size);
    expect(o.startPrice).to.equal(PRICE);
  });

  it("settles with the quadratic scoring rule: payouts add up to stakes + subsidy and reward accuracy", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, house(fx));
    await closeAndExecute(fx, id);
    await time.increase(POLICY.horizon);

    // HBAR fell 10%; the post-trade portfolio lost ~1.5% < 5% budget -> outcome YES
    await expect(fx.market.resolve(id, USDC(0.18), 2, 40)).to.emit(fx.market, "Resolved");
    const o = await fx.market.getOutcome(id);
    expect(o.withinBudget).to.equal(true);
    expect(o.drawdownBps).to.be.lessThan(500);

    const stakes = [HB(5), HB(5), HB(2)];
    const ps = [9000n, 8000n, 5000n];
    const T = HB(12);
    const A = stakes.reduce((a, s, i) => a + s * score(ps[i], true), 0n);
    const pool = (A * 5000n) / (BPS * SCORE_ONE);
    const expected = stakes.map((s, i) => ((T - pool) * s) / T + ((pool + HB(1)) * s * score(ps[i], true)) / A);

    const who = [fx.f1, fx.f2, fx.f3];
    let total = 0n;
    for (let i = 0; i < 3; i++) {
      const pay = await fx.market.payoutOf(id, who[i].address);
      expect(pay).to.equal(expected[i]);
      total += pay;
    }
    expect(total).to.be.lte(T + HB(1));
    expect(T + HB(1) - total).to.be.lte(10n); // rounding dust only
    expect(expected[0]).to.be.greaterThan(stakes[0]); // p=0.9 on a YES outcome profits
    expect(expected[2]).to.be.lessThan(stakes[2]); // p=0.5 loses a little

    await expect(fx.market.connect(fx.f1).claim(id)).to.changeEtherBalance(fx.f1, expected[0]);
    await expect(fx.market.connect(fx.f1).claim(id)).to.be.revertedWithCustomError(fx.market, "NothingToClaim");

    // calibration weights moved with the Brier scores
    expect(await fx.registry.weightOf(fx.f1.address)).to.equal(weightAfter([skill(9000n, true)]));
    expect(await fx.registry.weightOf(fx.f3.address)).to.equal(weightAfter([skill(5000n, true)]));
  });

  it("on a risk-budget breach the cautious forecaster wins and nobody's payout goes negative", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, house(fx));
    await closeAndExecute(fx, id);
    await time.increase(POLICY.horizon);

    await fx.market.resolve(id, USDC(0.1), 2, 40); // HBAR -50%
    const o = await fx.market.getOutcome(id);
    expect(o.withinBudget).to.equal(false);
    expect(o.drawdownBps).to.be.greaterThan(500);

    const p1 = await fx.market.payoutOf(id, fx.f1.address);
    const p3 = await fx.market.payoutOf(id, fx.f3.address);
    expect(p1).to.be.lessThan(HB(5)); // said 0.9, was wrong
    expect(p1).to.be.greaterThan(0n);
    expect(p3).to.be.greaterThan(HB(2)); // said 0.5, closest
    const total = p1 + p3 + (await fx.market.payoutOf(id, fx.f2.address));
    expect(HB(13) - total).to.be.lte(10n);
  });

  it("blocks the trade when confidence is below the threshold and refunds every stake and the subsidy", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, [
      { who: fx.f1, p: 3000, stake: HB(5) },
      { who: fx.f2, p: 4000, stake: HB(5) },
    ]);
    await time.increase(POLICY.forecastWindow);
    await expect(fx.market.close(id)).to.emit(fx.market, "Refunded").withArgs(id, 3500, true, false);

    await expect(fx.market.connect(fx.operator).execute(id, 0)).to.be.revertedWithCustomError(fx.market, "BadState");
    await expect(fx.market.connect(fx.f1).claim(id)).to.changeEtherBalance(fx.f1, HB(5));
    await expect(fx.market.connect(fx.operator).reclaimSubsidy(id)).to.changeEtherBalance(fx.operator, HB(1));
    expect(await fx.vault.hbarSoldInWindow()).to.equal(0);
  });

  it("refunds when quorum is not met, even at high confidence", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, [{ who: fx.f1, p: 9900, stake: HB(5) }]);
    await time.increase(POLICY.forecastWindow);
    await expect(fx.market.close(id)).to.emit(fx.market, "Refunded").withArgs(id, 9900, false, false);
  });

  it("refunds an approved trade that is not executed within the execution window", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, house(fx));
    await time.increase(POLICY.forecastWindow);
    await fx.market.close(id);
    await expect(fx.market.expire(id)).to.be.revertedWithCustomError(fx.market, "TooEarly");
    await time.increase(POLICY.execWindow + 1);
    await expect(fx.market.connect(fx.operator).execute(id, 0)).to.be.revertedWithCustomError(fx.market, "TooLate");
    await expect(fx.market.expire(id)).to.emit(fx.market, "Refunded");
    await expect(fx.market.connect(fx.f2).claim(id)).to.changeEtherBalance(fx.f2, HB(5));
  });

  it("whale attack: a fresh wallet staking 10x cannot force a trade the calibrated forecasters reject", async () => {
    const fx = await loadFixture(deploy);
    // f1 and f2 build a good track record first
    const good: Bet[] = [
      { who: fx.f1, p: 9000, stake: HB(5) },
      { who: fx.f2, p: 9000, stake: HB(5) },
    ];
    await runMarket(fx, good, USDC(0.19));
    await runMarket(fx, good, USDC(0.19));
    const cHouse = await fx.registry.weightOf(fx.f1.address);
    const cWhale = await fx.registry.weightOf(fx.whale.address);
    expect(cHouse).to.equal(weightAfter([skill(9000n, true), skill(9000n, true)]));
    expect(cWhale).to.equal(BigInt(PRIOR.s0Bps));

    const id = await propose(fx);
    await bet(fx, id, [
      { who: fx.f1, p: 2000, stake: HB(5) },
      { who: fx.f2, p: 2000, stake: HB(5) },
      { who: fx.whale, p: 10000, stake: HB(100) },
    ]);

    // only influenceCap (10) of the whale's 100 counts, at its low weight
    const wH = HB(5) * cHouse;
    const wW = HB(10) * cWhale;
    const P = (2n * wH * 2000n + wW * 10000n) / (2n * wH + wW);
    expect(await fx.market.probability(id)).to.equal(P);
    expect(P).to.be.lessThan(6000n);
    // with no cap, the same whale would have pushed P over the threshold
    const uncapped = (2n * wH * 2000n + HB(100) * cWhale * 10000n) / (2n * wH + HB(100) * cWhale);
    expect(uncapped).to.be.greaterThan(6000n);

    await time.increase(POLICY.forecastWindow);
    await expect(fx.market.close(id)).to.emit(fx.market, "Refunded");
  });

  it("small trades take the fast lane; larger ones must go through a market", async () => {
    const fx = await loadFixture(deploy);
    const q = await fx.vault.quote(true, HB(5));
    await expect(fx.market.connect(fx.operator).fastTrade(true, HB(5), (q * 9950n) / BPS, HASH))
      .to.emit(fx.market, "FastLane")
      .withArgs(fx.operator.address, true, HB(5), q, HASH);
    await expect(fx.market.connect(fx.operator).fastTrade(true, HB(6), 0, HASH))
      .to.be.revertedWithCustomError(fx.market, "TooLargeForFastLane")
      .withArgs(HB(5));
  });

  it("caps fast-lane trades per day, so a big trade cannot be split into small ones", async () => {
    const fx = await loadFixture(deploy);
    const fast = async () =>
      fx.market
        .connect(fx.operator)
        .fastTrade(true, HB(1), ((await fx.vault.quote(true, HB(1))) * 9950n) / BPS, HASH);
    await fast();
    await time.increase(601); // vault cooldown
    await fast();
    await time.increase(601);
    await expect(fast()).to.be.revertedWithCustomError(fx.market, "FastLaneExhausted").withArgs(2);
    await time.increase(24 * 3600);
    await fast();
  });

  it("enforces roles and timing", async () => {
    const fx = await loadFixture(deploy);
    await expect(fx.market.connect(fx.stranger).propose(true, HB(10), HASH)).to.be.revertedWithCustomError(
      fx.market,
      "NotOperator",
    );
    await expect(fx.market.connect(fx.stranger).fastTrade(true, HB(1), 0, HASH)).to.be.revertedWithCustomError(
      fx.market,
      "NotOperator",
    );
    await expect(fx.market.connect(fx.stranger).setPolicy(POLICY)).to.be.revertedWithCustomError(
      fx.market,
      "NotOwner",
    );
    await expect(fx.registry.connect(fx.stranger).record(fx.f1.address, 5000, true)).to.be.revertedWithCustomError(
      fx.registry,
      "NotMarket",
    );

    await fx.market.setPolicy({ ...POLICY, maxPriceAge: 60 }); // shorter than execWindow
    const id = await propose(fx);
    await expect(fx.market.connect(fx.operator).forecast(id, 5000, { value: HB(1) })).to.be.revertedWithCustomError(
      fx.market,
      "ProposerCannotForecast",
    );
    await expect(fx.market.connect(fx.f1).forecast(id, 10001, { value: HB(1) })).to.be.revertedWithCustomError(
      fx.market,
      "BadProbability",
    );
    await expect(fx.market.connect(fx.f1).forecast(id, 5000, { value: HB(0.5) })).to.be.revertedWithCustomError(
      fx.market,
      "StakeTooSmall",
    );
    await bet(fx, id, house(fx));
    await expect(fx.market.connect(fx.f1).forecast(id, 5000, { value: HB(1) })).to.be.revertedWithCustomError(
      fx.market,
      "AlreadyForecast",
    );
    await expect(fx.market.close(id)).to.be.revertedWithCustomError(fx.market, "TooEarly");

    await time.increase(POLICY.forecastWindow);
    await expect(fx.market.connect(fx.whale).forecast(id, 5000, { value: HB(1) })).to.be.revertedWithCustomError(
      fx.market,
      "TooLate",
    );
    await fx.market.close(id);

    // stale oracle price blocks execution
    await fx.oracle.push(PRICE, 1);
    await time.increase(61);
    await expect(fx.market.connect(fx.operator).execute(id, 0)).to.be.revertedWithCustomError(
      fx.market,
      "StalePrice",
    );
  });

  it("resolution: only the resolver, only after the horizon, and the minimum cannot exceed the start price", async () => {
    const fx = await loadFixture(deploy);
    const id = await propose(fx);
    await bet(fx, id, house(fx));
    await closeAndExecute(fx, id);

    await expect(fx.market.connect(fx.stranger).resolve(id, PRICE, 2, 40)).to.be.revertedWithCustomError(
      fx.market,
      "NotResolver",
    );
    await expect(fx.market.resolve(id, PRICE, 2, 40)).to.be.revertedWithCustomError(fx.market, "TooEarly");
    await time.increase(POLICY.horizon);
    await expect(fx.market.resolve(id, PRICE + 1n, 2, 40)).to.be.revertedWithCustomError(fx.market, "BadMinPrice");
    await fx.market.resolve(id, PRICE, 2, 40);
    await expect(fx.market.resolve(id, PRICE, 2, 40)).to.be.revertedWithCustomError(fx.market, "BadState");
  });

  it("maths helpers: size, score, drawdown, policy validation", async () => {
    const fx = await loadFixture(deploy);
    expect(await fx.market.sizeFor(HB(100), 6000, 6000)).to.equal(0);
    expect(await fx.market.sizeFor(HB(100), 10000, 6000)).to.equal(HB(100));
    expect(await fx.market.sizeFor(HB(100), 8000, 6000)).to.equal(HB(50));
    expect(await fx.market.score(10000, true)).to.equal(SCORE_ONE);
    expect(await fx.market.score(0, true)).to.equal(0);
    expect(await fx.market.score(5000, false)).to.equal((SCORE_ONE * 3n) / 4n);
    // all-HBAR portfolio worth 100 at 0.2; price drops 10% -> 10% drawdown
    expect(await fx.market.drawdownBps(HB(500), 0, USDC(0.2), USDC(0.18))).to.equal(1000);
    // all stable -> no drawdown
    expect(await fx.market.drawdownBps(0, USDC(100), USDC(0.2), USDC(0.1))).to.equal(0);
    await expect(fx.market.setPolicy({ ...POLICY, thresholdBps: 10000 })).to.be.revertedWithCustomError(
      fx.market,
      "BadPolicy",
    );
  });
});

describe("ForecasterRegistry", () => {
  it("starts new forecasters at the prior and moves the weight with Brier skill", async () => {
    const [owner, market, alice, bob] = await ethers.getSigners();
    const reg = await ethers.deployContract("ForecasterRegistry", [PRIOR]);
    await reg.setMarket(market.address, true);
    expect(await reg.weightOf(alice.address)).to.equal(PRIOR.s0Bps);

    await reg.connect(market).record(alice.address, 10000, true); // perfect
    expect(await reg.weightOf(alice.address)).to.equal(weightAfter([BPS]));

    await reg.connect(market).record(bob.address, 10000, false); // confidently wrong
    expect(await reg.weightOf(bob.address)).to.equal(PRIOR.cMinBps); // floored
    expect(await reg.meanBrier(bob.address)).to.equal(BPS);

    await expect(reg.connect(owner).setPrior({ n0: 5, s0Bps: 1000, cMinBps: 0 })).to.be.revertedWithCustomError(
      reg,
      "BadPrior",
    );
  });
});
