import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../scalping-trigger.js", import.meta.url), "utf8");

function createHarness() {
  const store = new Map();
  const localStorage = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => store.set(key, String(value))
  };
  const window = { __OKX_SCALPING_TEST__: true };
  const document = { readyState: "loading", getElementById: () => null, addEventListener() {} };
  vm.runInNewContext(source, {
    window, document, localStorage, Date, Math, Number, String, Object, Array,
    JSON, Promise, CustomEvent: class {}, console, setInterval() { return 0; }
  }, { filename: "scalping-trigger.js" });
  assert.ok(window.__OKXScalpingTest);
  return window.__OKXScalpingTest;
}

const BULLISH_CLOSES = [100,101.548,102.341,105.056,101.992,98.672,100.902,103.697,100.251,101.472,104.619,109.258,112.105,111.652,111.474,110.048,109.628,109.264,106.633,111.497,115.976,119.157,122.193,126.173,129.516,134.42,138.788,135.238,138.571,142.614,145.659,140.903,138.843,135.91,136.694,133.26,129.257,130.11,128.825,132.162,134.311];
const BEARISH_CLOSES = [150,154.747,156.24,155.137,159.456,160.289,160.835,160.014,161.508,158.874,157.106,157.581,158.987,155.004,157.913,161.121,157.04,157.408,159.891,156.697,152.066,151.947,149.422,154.132,153.401,155.637,152.971,149.662,146.368,146.025,147.194,142.568,141.405,136.617,139.301,138.409,139.089,136.337,139.844,135.953,136.615];
const BULLISH_CONFIRMATION_CLOSES = BULLISH_CLOSES.slice(0, 39).concat([129.0, 129.0]);

function candles(closes, lastVolume = 10) {
  return closes.map((close, index) => ({
    ts: 1_700_000_000_000 + index * 60_000,
    o: close, h: close + 0.1, l: close - 0.1, c: close,
    v: index === closes.length - 1 ? lastVolume : 10
  }));
}

const BASE_CONFIG = {
  enabled: true, volumeRsiEnabled: false, hiddenDivergenceEnabled: true,
  hiddenDivergenceMinRsiDelta: 2, volumePeriod: 20, volumeMultiplier: 2,
  rsiLength: 5, rsiOversold: 30, rsiOverbought: 70,
  bosEnabled: false, bosAlerts: false, swingLength: 2, requireBos: false,
  longEnabled: true, shortEnabled: true, groupSignals: false, cooldownSeconds: 60
};

function evaluate(closes, pair = "ZEC", config = {}, lastVolume = 10) {
  const api = createHarness();
  api.setConfig({ ...BASE_CONFIG, ...config });
  const bars = candles(closes, lastVolume);
  api.evaluateBars(bars, pair, "1m");
  return { api, bars, history: api.getHistory(), markers: api.getMarkers() };
}

test("detects hidden bullish divergence as a separate LONG scalping alert", () => {
  const result = evaluate(BULLISH_CLOSES);
  const alert = result.history.find(item => item.label === "HIDDEN-BULLISH-DIVERGENCE");
  assert.ok(alert);
  assert.equal(alert.kind, "scalping");
  assert.equal(alert.direction, "LONG");
  assert.ok(alert.details.currentPivotPrice > alert.details.previousPivotPrice);
  assert.ok(alert.details.currentRsi < alert.details.previousRsi);
  assert.equal(result.markers[0].label, "HIDDEN-BULLISH-DIVERGENCE");
});

test("detects hidden bearish divergence as a separate SHORT scalping alert", () => {
  const result = evaluate(BEARISH_CLOSES, "NEAR");
  const alert = result.history.find(item => item.label === "HIDDEN-BEARISH-DIVERGENCE");
  assert.ok(alert);
  assert.equal(alert.direction, "SHORT");
  assert.ok(alert.details.currentPivotPrice < alert.details.previousPivotPrice);
  assert.ok(alert.details.currentRsi > alert.details.previousRsi);
});

test("does not alert before the right-side swing candles close or below the RSI difference threshold", () => {
  const api = createHarness();
  const allBars = candles(BULLISH_CLOSES);
  const incompleteBars = allBars.slice(0, 40);
  const incompleteRsi = api.rsiSeries(incompleteBars, 5);
  assert.equal(api.detectHiddenDivergence(incompleteBars, incompleteRsi, 2, 2), null);
  const completeRsi = api.rsiSeries(allBars, 5);
  assert.equal(api.detectHiddenDivergence(allBars, completeRsi, 2, 20), null);
});

test("hidden divergence can be disabled without changing the existing Volume + RSI trigger", () => {
  const disabled = evaluate(BULLISH_CONFIRMATION_CLOSES, "ZEC", { hiddenDivergenceEnabled: false });
  assert.equal(disabled.history.some(item => String(item.label || "").startsWith("HIDDEN-")), false);
  const normal = evaluate(BULLISH_CONFIRMATION_CLOSES, "ZEC", { volumeRsiEnabled: true, rsiOversold: 40 }, 1000);
  assert.ok(normal.history.some(item => item.label === "VOL+RSI"));
  assert.ok(normal.history.some(item => item.label === "HIDDEN-BULLISH-DIVERGENCE"));
});

test("a hidden divergence and a Volume + RSI alert on the same candle are both recorded", () => {
  const closes = BULLISH_CONFIRMATION_CLOSES;
  const result = evaluate(closes, "ZEC", { volumeRsiEnabled: true, rsiOversold: 40 }, 1000);
  const labels = result.history.map(item => item.label);
  assert.ok(labels.includes("HIDDEN-BULLISH-DIVERGENCE"));
  assert.ok(labels.includes("VOL+RSI"));
  assert.equal(result.history.filter(item => item.kind === "scalping").length, 2);
});
test("hidden divergence and Volume + RSI use independent cooldowns and remain separate journal entries", () => {
  const result = evaluate(BULLISH_CONFIRMATION_CLOSES, "ZEC", { volumeRsiEnabled: true, rsiOversold: 40 }, 1000);
  const labels = result.history.map(item => item.label);
  assert.ok(labels.includes("VOL+RSI"));
  assert.ok(labels.includes("HIDDEN-BULLISH-DIVERGENCE"));
  assert.equal(result.history.filter(item => item.kind === "scalping").length, 2);
});
