import test from "node:test";
import assert from "node:assert/strict";
import {
  averageVolume,
  createInitialState,
  evaluateScalpingBars,
  hiddenDivergenceRsiSeries,
  detectHiddenDivergence,
  normalizePair,
  normalizeTimeframe,
  rsiSeries
} from "./scalping-engine.mjs";

function candles(closes, volumes = []) {
  return closes.map((close, index) => ({
    ts: 1_700_000_000_000 + index * 60_000,
    o: index === 0 ? close : closes[index - 1],
    h: Math.max(close, index === 0 ? close : closes[index - 1]) + 0.5,
    l: Math.min(close, index === 0 ? close : closes[index - 1]) - 0.5,
    c: close,
    v: volumes[index] ?? 10,
    confirm: "1"
  }));
}
function pivotCandles(closes) {
  return closes.map((close, index) => ({
    ts: 1_700_000_000_000 + index * 60_000,
    o: close, h: close + 0.1, l: close - 0.1, c: close, v: 10, confirm: "1"
  }));
}

test("normalizes perpetual pair symbols and supported timeframe strings", () => {
  assert.equal(normalizePair("zec"), "ZEC-USDT-SWAP");
  assert.equal(normalizePair("ETHUSDT"), "ETH-USDT-SWAP");
  assert.equal(normalizePair("SOL-USDT"), "SOL-USDT-SWAP");
  assert.equal(normalizeTimeframe("1M"), "1m");
  assert.equal(normalizeTimeframe("15m"), "15m");
});

test("average volume excludes the current signal candle", () => {
  const bars = candles([10, 11, 12], [100, 200, 9999]);
  assert.equal(averageVolume(bars, 2), 150);
});

test("RSI follows the first-version Wilder smoothing implementation", () => {
  const bars = candles([100, 99, 98, 97, 98]);
  const values = rsiSeries(bars, 2);
  assert.equal(values[2], 0);
  assert.equal(values[3], 0);
  assert.equal(values[4], 50);
});

test("emits a LONG Volume + RSI signal only after a confirmed candle", () => {
  const bars = candles([100, 99, 98, 97, 98], [10, 10, 10, 10, 100]);
  const result = evaluateScalpingBars(bars, "ZEC", "1m", {
    now: 1_700_000_300_000,
    config: {
      volumePeriod: 2,
      volumeMultiplier: 2,
      rsiLength: 2,
      rsiOversold: 40,
      rsiOverbought: 60,
      swingLength: 1,
      bosEnabled: false,
      bosAlerts: false,
      groupSignals: false,
      cooldownSeconds: 60
    }
  });

  assert.equal(result.processed, true);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].kind, "scalping");
  assert.equal(result.events[0].direction, "LONG");
  assert.ok(result.events[0].message.includes("Volume ×10.00 + RSI 50.0"));
});

test("emits a momentum RSI signal for trend continuation without requiring RSI 70/30 extremes", () => {
  const closes = [100, 101, 102, 103, 104, 103, 102, 103, 104, 105, 106];
  const volumes = closes.map((_, index) => index === closes.length - 1 ? 100 : 10);
  const bars = candles(closes, volumes);
  const result = evaluateScalpingBars(bars, "ZEC", "1m", {
    now: bars.at(-1).ts + 60_000,
    config: {
      volumePeriod: 2, volumeMultiplier: 2, rsiLength: 3,
      rsiOversold: 30, rsiOverbought: 70, swingLength: 1,
      bosEnabled: false, bosAlerts: false, groupSignals: false
    }
  });

  assert.ok(result.events.some(event =>
    event.kind === "scalping" && event.label === "VOL+RSI-MOMENTUM" && event.direction === "LONG"
  ));
  assert.ok(result.events.every(event => event.label !== "VOL+RSI" || event.direction !== "SHORT"));
});

test("detects confirmed hidden bullish divergence independently of market regime, like v2", () => {
  const closes = [100,101.548,102.341,105.056,101.992,98.672,100.902,103.697,100.251,101.472,104.619,109.258,112.105,111.652,111.474,110.048,109.628,109.264,106.633,111.497,115.976,119.157,122.193,126.173,129.516,134.42,138.788,135.238,138.571,142.614,145.659,140.903,138.843,135.91,136.694,133.26,129.257,130.11,128.825,132.162,134.311];
  const bars = pivotCandles(closes);
  const config = { volumeRsiEnabled:false, hiddenDivergenceEnabled:true, hiddenDivergenceSwingLength:2, hiddenDivergenceMinRsiDelta:2, rsiLength:14, swingLength:2, bosEnabled:false, bosAlerts:false, groupSignals:false };
  const options = { now:bars.at(-1).ts+60000, config };
  const result = evaluateScalpingBars(bars,"ZEC","1m",options);
  const signal = result.events.find(event=>event.label==="HIDDEN-BULLISH-DIVERGENCE");
  assert.ok(signal); assert.equal(signal.direction,"LONG"); assert.equal(signal.alertType,"hidden-divergence");
  assert.equal(signal.details.previousPivotTs,bars[18].ts);
  assert.equal(signal.details.currentPivotTs,bars[38].ts);
  assert.equal(signal.candleTs,bars[40].ts);
  const reversal = evaluateScalpingBars(bars,"ZEC","1m",{...options,marketRegime:{state:"REVERSAL",direction:"SHORT"}});
  assert.ok(reversal.events.some(event=>event.label==="HIDDEN-BULLISH-DIVERGENCE"));
});

test("detects hidden bearish divergence as a separate SHORT trend-continuation signal", () => {
  const closes = [150,154.747,156.24,155.137,159.456,160.289,160.835,160.014,161.508,158.874,157.106,157.581,158.987,155.004,157.913,161.121,157.04,157.408,159.891,156.697,152.066,151.947,149.422,154.132,153.401,155.637,152.971,149.662,146.368,146.025,147.194,142.568,141.405,136.617,139.301,138.409,139.089,136.337,139.844,135.953,136.615];
  const bars = pivotCandles(closes);
  const result = evaluateScalpingBars(bars,"NEAR","1m",{now:bars.at(-1).ts+60000,config:{volumeRsiEnabled:false,hiddenDivergenceEnabled:true,hiddenDivergenceSwingLength:2,hiddenDivergenceMinRsiDelta:2,rsiLength:5,swingLength:2,bosEnabled:false,bosAlerts:false,groupSignals:false}});
  const signal=result.events.find(event=>event.label==="HIDDEN-BEARISH-DIVERGENCE");
  assert.ok(signal); assert.equal(signal.direction,"SHORT"); assert.equal(signal.alertType,"hidden-divergence");
  assert.equal(signal.details.previousPivotTs,bars[30].ts);
  assert.equal(signal.details.currentPivotTs,bars[38].ts);
});

test("hidden divergence waits for full pivot confirmation and configured RSI delta", () => {
  const closes = [100,101.548,102.341,105.056,101.992,98.672,100.902,103.697,100.251,101.472,104.619,109.258,112.105,111.652,111.474,110.048,109.628,109.264,106.633,111.497,115.976,119.157,122.193,126.173,129.516,134.42,138.788,135.238,138.571,142.614,145.659,140.903,138.843,135.91,136.694,133.26,129.257,130.11,128.825,132.162,134.311];
  const bars=pivotCandles(closes);
  const config={volumeRsiEnabled:false,hiddenDivergenceEnabled:true,hiddenDivergenceSwingLength:2,hiddenDivergenceMinRsiDelta:2,rsiLength:14,swingLength:2,bosEnabled:false,bosAlerts:false,groupSignals:false};
  const incomplete=evaluateScalpingBars(bars.slice(0,40),"ZEC","1m",{config});
  const strict=evaluateScalpingBars(bars,"ZEC","1m",{config:{...config,hiddenDivergenceMinRsiDelta:20}});
  assert.equal(incomplete.events.some(event=>event.label?.startsWith("HIDDEN-")),false);
  assert.equal(strict.events.some(event=>event.label?.startsWith("HIDDEN-")),false);
});
test("does not emit the same candle twice after the state is restored", () => {
  const bars = candles([100, 99, 98, 97, 98], [10, 10, 10, 10, 100]);
  const options = {
    now: 1_700_000_300_000,
    config: {
      volumePeriod: 2,
      volumeMultiplier: 2,
      rsiLength: 2,
      rsiOversold: 40,
      rsiOverbought: 60,
      swingLength: 1,
      bosEnabled: false,
      bosAlerts: false,
      groupSignals: false
    }
  };
  const first = evaluateScalpingBars(bars, "ZEC", "1m", options);
  const second = evaluateScalpingBars(bars, "ZEC", "1m", { ...options, state: first.state });

  assert.equal(first.events.length, 1);
  assert.equal(second.events.length, 0);
  assert.equal(second.reason, "duplicate_candle");
});

test("ignores an unfinished current candle and keeps the previous closed candle", () => {
  const bars = candles([100, 99, 98, 97, 98], [10, 10, 10, 10, 100]);
  bars.push({ ...bars.at(-1), ts: bars.at(-1).ts + 60_000, c: 200, h: 201, v: 5000, confirm: "0" });
  const result = evaluateScalpingBars(bars, "ZEC", "1m", {
    now: 1_700_000_300_000,
    config: {
      volumePeriod: 2, volumeMultiplier: 2, rsiLength: 2,
      rsiOversold: 40, rsiOverbought: 60, swingLength: 1,
      bosEnabled: false, bosAlerts: false, groupSignals: false
    }
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].candleTs, bars[4].ts);
});

test("groups repeated RSI triggers in one trading situation into the original journal entry", () => {
  const config = {
    volumePeriod: 2, volumeMultiplier: 2, rsiLength: 2,
    rsiOversold: 40, rsiOverbought: 80, swingLength: 1,
    bosEnabled: false, bosAlerts: false, groupSignals: true,
    cooldownSeconds: 60, rsiClusterAtrMultiplier: 1
  };
  const firstBars = candles([100, 99, 98, 97, 98], [10, 10, 10, 10, 100]);
  const first = evaluateScalpingBars(firstBars, "ZEC", "1m", { config, now: 1_700_000_300_000 });
  assert.equal(first.events.length, 1);
  assert.ok(first.state.rsiClusters["ZEC-USDT-SWAP|1m"]);

  const secondBars = candles([100, 99, 98, 97, 98, 97, 98], [10, 10, 10, 10, 10, 10, 100]);
  const second = evaluateScalpingBars(secondBars, "ZEC", "1m", {
    config, state: first.state, now: 1_700_000_420_000
  });

  assert.equal(second.events.length, 0);
  assert.equal(second.historyEntries.at(-1).kind, "rsi-repeat");
  const original = second.state.history.find(item => item.kind === "scalping");
  assert.equal(original.mergedCount, 1);
  assert.equal(second.state.rsiClusterSuppressed, 1);
});

test("hidden-divergence RSI series matches v2 rolling RSI", () => {
  const bars = candles([100, 102, 101, 104, 103, 106]);
  const values = hiddenDivergenceRsiSeries(bars, 3);
  assert.equal(values[2], null);
  assert.ok(Math.abs(values[3] - 83.3333333333) < 1e-8);
  assert.equal(values[4], 60);
});


test("hidden divergence rejects pivots without valid RSI values, matching v2", () => {
  const closes = [100,101.548,102.341,105.056,101.992,98.672,100.902,103.697,100.251,101.472,104.619,109.258,112.105,111.652,111.474,110.048,109.628,109.264,106.633,111.497,115.976,119.157,122.193,126.173,129.516,134.42,138.788,135.238,138.571,142.614,145.659,140.903,138.843,135.91,136.694,133.26,129.257,130.11,128.825,132.162,134.311];
  const bars = pivotCandles(closes);
  const values = new Array(bars.length).fill(null);
  values[18] = 60;
  assert.equal(detectHiddenDivergence(bars, values, 2, 2), null);
});
