import { expect } from "chai";
import {
  normCdf,
  ewmaSigma,
  breachProbability,
  afterTrade,
  exposureOf,
  quantForecast,
} from "../runner/forecasters/quant";

// Deterministic RNG so the Monte Carlo check is reproducible.
function rng(seed: number) {
  let s = seed >>> 0;
  const u = () => ((s = (1664525 * s + 1013904223) >>> 0) + 0.5) / 2 ** 32;
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u()); // standard normal
}

describe("Quant forecaster", () => {
  it("normal CDF matches known values", () => {
    expect(normCdf(0)).to.be.closeTo(0.5, 1e-7);
    expect(normCdf(1.959964)).to.be.closeTo(0.975, 1e-6);
    expect(normCdf(-1)).to.be.closeTo(1 - normCdf(1), 1e-9);
  });

  it("EWMA recovers the volatility of a constant-vol series", () => {
    const r = 0.004; // per 5-min step
    const pts = [{ t: 0, p: 1 }];
    for (let i = 1; i <= 400; i++) pts.push({ t: i * 300, p: pts[i - 1].p * Math.exp(i % 2 ? r : -r) });
    expect(ewmaSigma(pts, 6 * 3600, 0)).to.be.closeTo(r / Math.sqrt(300), 1e-7);
  });

  it("breach probability: zero without exposure, rises with vol and horizon, falls with budget", () => {
    const s = 0.8 / Math.sqrt(365 * 24 * 3600); // 80% annual
    expect(breachProbability(0, 0.01, s, 3600)).to.equal(0);
    expect(breachProbability(0.005, 0.01, s, 3600)).to.equal(0); // budget > exposure
    const base = breachProbability(0.5, 0.01, s, 4 * 3600);
    expect(breachProbability(0.5, 0.01, 2 * s, 4 * 3600)).to.be.greaterThan(base);
    expect(breachProbability(0.5, 0.01, s, 24 * 3600)).to.be.greaterThan(base);
    expect(breachProbability(0.5, 0.02, s, 4 * 3600)).to.be.lessThan(base);
  });

  it("the reflection-principle formula agrees with a Monte Carlo simulation", () => {
    const sigma = 0.02; // per sqrt(unit time), H = 1
    const exposure = 0.6;
    const X = 0.012; // budget breaks if the price falls 2%
    const formula = breachProbability(exposure, X, sigma, 1);
    const normal = rng(42);
    const paths = 4000;
    const steps = 400;
    const dt = 1 / steps;
    const barrier = Math.log(1 - X / exposure);
    let hits = 0;
    for (let i = 0; i < paths; i++) {
      let x = 0;
      for (let j = 0; j < steps; j++) {
        x += sigma * Math.sqrt(dt) * normal();
        if (x <= barrier) {
          hits++;
          break;
        }
      }
    }
    const mc = hits / paths;
    // discrete monitoring misses some crossings, so MC sits slightly below the formula
    expect(mc).to.be.lessThan(formula + 0.02);
    expect(mc).to.be.greaterThan(formula - 0.06);
  });

  it("with prices sampled every dt (as the keeper resolves), the BGK-corrected formula matches Monte Carlo", () => {
    // 1 h horizon sampled every 2 min = 30 samples; fine simulation grid inside each interval is not observed
    const sigma = 0.012 / Math.sqrt(3600); // 1.2% per hour
    const exposure = 0.8;
    const X = 0.01; // breaks at a 1.25% fall, about 1 sigma
    const H = 3600;
    const dtSample = 120;
    const continuous = breachProbability(exposure, X, sigma, H);
    const corrected = breachProbability(exposure, X, sigma, H, dtSample);
    const normal = rng(7);
    const paths = 20000;
    const samples = H / dtSample;
    const barrier = Math.log(1 - X / exposure);
    let hits = 0;
    for (let i = 0; i < paths; i++) {
      let x = 0;
      for (let j = 0; j < samples; j++) {
        x += sigma * Math.sqrt(dtSample) * normal();
        if (x <= barrier) {
          hits++;
          break;
        }
      }
    }
    const mc = hits / paths;
    expect(corrected).to.be.lessThan(continuous);
    expect(Math.abs(mc - corrected)).to.be.lessThan(0.012); // the corrected formula is close
    expect(continuous - mc).to.be.greaterThan(0.02); // the uncorrected one overstates the risk
  });

  it("buying HBAR raises exposure and lowers p; selling does the opposite", () => {
    const vault = { hbar: 600, stable: 20 };
    const price = 0.05;
    const history = Array.from({ length: 289 }, (_, i) => ({ t: i * 300, p: price * (1 + 0.003 * Math.sin(i)) }));
    const common = { vault, priceUsd: price, history, maxDrawdown: 0.01, horizonSec: 4 * 3600 };
    const buy = quantForecast({ ...common, hbarToStable: false, amountIn: 10, quotedOut: 4 });
    const sell = quantForecast({ ...common, hbarToStable: true, amountIn: 50, quotedOut: 120 });
    expect(buy.exposure).to.be.greaterThan(exposureOf(vault, price));
    expect(sell.exposure).to.be.lessThan(exposureOf(vault, price));
    expect(buy.p).to.be.lessThan(sell.p);
    expect(buy.pBps).to.be.within(300, 9700);
    expect(buy.reason.length).to.be.lessThan(300);
    expect(afterTrade(vault, true, 50, 120)).to.deep.equal({ hbar: 550, stable: 140 });
  });
});

describe("price coverage", () => {
  it("finds the parts of a horizon with no HCS price sample", async () => {
    const { coverageGaps } = await import("../runner/price");
    // samples every 2 min, then the runner stops 10 min before the end of the hour
    const times = Array.from({ length: 25 }, (_, i) => 1000 + 120 * (i + 1));
    expect(coverageGaps(1000, 4600, times, 360)).to.deep.equal([[4000, 4600]]);
    expect(coverageGaps(1000, 4600, [...times, 4300, 4500], 360)).to.deep.equal([]);
    expect(coverageGaps(1000, 4600, [], 360)).to.deep.equal([[1000, 4600]]);
  });
});
