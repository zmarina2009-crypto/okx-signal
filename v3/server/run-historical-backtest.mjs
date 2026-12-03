import { fetchOkxHistoricalCandles, auditCandleSeries } from "./okx-market-data.mjs";
import { runHistoricalBacktest, runStopModeComparison, normalizeBacktestConfig } from "./historical-backtest.mjs";
import { normalizeConfig } from "./scalping-engine.mjs";
import { normalizeMarketRegimeConfig, resolveProfileTimeframe } from "./market-regime.mjs";

function parseTimestamp(value, fallback) {
  if (value == null || value === "") return fallback;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readArgs(argv) {
  const values = Object.fromEntries(argv.filter(value => value.startsWith("--")).map(value => {
    const index = value.indexOf("=");
    return index < 0 ? [value.slice(2), "true"] : [value.slice(2, index), value.slice(index + 1)];
  }));
  const requestedStopMode = String(values["stop-mode"] || "swing").toLowerCase();
  return {
    pairs: String(values.pairs || "ZEC,NEAR").split(",").map(value => value.trim()).filter(Boolean),
    timeframe: values.timeframe || "1m",
    maxCandles: Math.max(300, Math.min(10_000, Number(values["max-candles"]) || 5_000)),
    stopMode: ["swing", "atr", "both"].includes(requestedStopMode) ? requestedStopMode : "swing",
    atrMultiplier: Number(values["atr-multiplier"]) || 1.5,
    swingLookback: Number(values["swing-lookback"]) || 12,
    startTime: parseTimestamp(values.start, undefined),
    endTime: parseTimestamp(values.end, Date.now())
  };
}

const args = readArgs(process.argv.slice(2));
const regimeConfig = normalizeMarketRegimeConfig({
  enabled: true,
  flatFilterEnabled: true,
  trendEnabled: true,
  reversalEnabled: true,
  volumeProfileEnabled: true,
  profileTimeframe: "auto",
  requireRetest: true
});
const scalpingConfig = normalizeConfig({ enabled: true, volumeRsiEnabled: true });
const baseBacktestConfig = normalizeBacktestConfig({
  swingLookback: args.swingLookback,
  atrMultiplier: args.atrMultiplier,
  riskPercent: 0.5,
  rewardRisk: 5,
  breakEvenAtR: 1,
  feeRate: 0.0005,
  slippageRate: 0.0002
});

const TF_MS = { "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "6h": 21_600_000, "12h": 43_200_000, "1d": 86_400_000, "1w": 604_800_000 };
const profileTimeframe = resolveProfileTimeframe(args.timeframe, regimeConfig.profileTimeframe);
const profileBarsNeeded = Math.max(300, Math.ceil(args.maxCandles * (TF_MS[args.timeframe] || 60_000) / (TF_MS[profileTimeframe] || 900_000)) + 300);

const reports = [];
for (const pair of args.pairs) {
  // Fetch each market-data series once; both stop methods reuse these exact arrays.
  const candles = await fetchOkxHistoricalCandles(pair, args.timeframe, {
    maxCandles: args.maxCandles,
    startTime: args.startTime,
    endTime: args.endTime
  });
  const profileWarmupMs = (TF_MS[profileTimeframe] || 900_000) * (regimeConfig.profileLookback + 20);
  const higherTimeframeCandles = await fetchOkxHistoricalCandles(pair, profileTimeframe, {
    maxCandles: Math.min(20_000, profileBarsNeeded),
    startTime: args.startTime ? args.startTime - profileWarmupMs : undefined,
    endTime: args.endTime
  });
  const structureBarsByTimeframe = {};
  if (regimeConfig.multiTimeframeStructureEnabled) {
    for (const structureTf of regimeConfig.structureTimeframes) {
      if (structureTf === profileTimeframe) {
        structureBarsByTimeframe[structureTf] = higherTimeframeCandles;
        continue;
      }
      const structureWarmupMs = (TF_MS[structureTf] || 900_000) * 80;
      structureBarsByTimeframe[structureTf] = await fetchOkxHistoricalCandles(pair, structureTf, {
        maxCandles: Math.min(20_000, Math.ceil(args.maxCandles * (TF_MS[args.timeframe] || 60_000) / (TF_MS[structureTf] || 900_000)) + 100),
        startTime: args.startTime ? args.startTime - structureWarmupMs : undefined,
        endTime: args.endTime
      });
    }
  }

  const dataAudit = {
    primary: auditCandleSeries(candles, args.timeframe, args.maxCandles),
    higherTimeframe: auditCandleSeries(higherTimeframeCandles, profileTimeframe),
    structureTimeframes: Object.fromEntries(Object.entries(structureBarsByTimeframe).map(([tf, bars]) => [tf, auditCandleSeries(bars, tf)]))
  };
  const sharedInput = {
    pair,
    timeframe: args.timeframe,
    candles,
    higherTimeframeCandles,
    structureBarsByTimeframe,
    scalpingConfig,
    marketRegimeConfig: regimeConfig,
    backtestConfig: baseBacktestConfig
  };
  const comparisons = args.stopMode === "both"
    ? runStopModeComparison(sharedInput)
    : {
        [args.stopMode]: runHistoricalBacktest({
          ...sharedInput,
          backtestConfig: { ...baseBacktestConfig, stopMode: args.stopMode }
        })
      };
  for (const report of Object.values(comparisons)) report.dataAudit = dataAudit;

  reports.push({
    pair: comparisons.swing?.pair || comparisons.atr?.pair || Object.values(comparisons)[0]?.pair || pair,
    timeframe: args.timeframe,
    candleWindow: {
      candles: candles.length,
      start: candles[0]?.ts ?? null,
      end: candles.at(-1)?.ts ?? null
    },
    dataAudit,
    comparisons
  });
}

if (!reports.length) throw new Error("No pairs selected for historical backtest.");
console.log(JSON.stringify({
  run: {
    pairs: args.pairs,
    timeframe: args.timeframe,
    maxCandles: args.maxCandles,
    stopMode: args.stopMode,
    endTime: args.endTime
  },
  reports
}, null, 2));
