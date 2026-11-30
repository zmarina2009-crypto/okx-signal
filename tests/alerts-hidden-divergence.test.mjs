import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../alerts.js", import.meta.url), "utf8");

function createHarness(savedConfig = null) {
  const store = new Map();
  if (savedConfig) store.set("okx_alerts_v1", JSON.stringify(savedConfig));
  const localStorage = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key)
  };
  const window = { __OKX_ALERTS_TEST__: true, dispatchEvent() {} };
  class CustomEvent {
    constructor(type, init = {}) { this.type = type; this.detail = init.detail; }
  }
  vm.runInNewContext(source, {
    window, localStorage, CustomEvent,
    document: { getElementById: () => null },
    console, Date, Math, Number, String, Object, Array, JSON, Promise,
    setInterval() { return 0; },
    setTimeout() { return 0; }
  }, { filename: "alerts.js" });
  assert.ok(window.__OKXAlertsTest, "test API should be exposed in test mode");
  return window.__OKXAlertsTest;
}

const BULLISH_CLOSES = [100,101.548,102.341,105.056,101.992,98.672,100.902,103.697,100.251,101.472,104.619,109.258,112.105,111.652,111.474,110.048,109.628,109.264,106.633,111.497,115.976,119.157,122.193,126.173,129.516,134.42,138.788,135.238,138.571,142.614,145.659,140.903,138.843,135.91,136.694,133.26,129.257,130.11,128.825,132.162,134.311];
const BEARISH_CLOSES = [150,154.747,156.24,155.137,159.456,160.289,160.835,160.014,161.508,158.874,157.106,157.581,158.987,155.004,157.913,161.121,157.04,157.408,159.891,156.697,152.066,151.947,149.422,154.132,153.401,155.637,152.971,149.662,146.368,146.025,147.194,142.568,141.405,136.617,139.301,138.409,139.089,136.337,139.844,135.953,136.615];

function candles(closes) {
  return closes.map((close, index) => ({
    ts: 1_700_000_000_000 + index * 60_000,
    o: close, h: close + 0.1, l: close - 0.1, c: close, v: 10
  }));
}

test("Alerts has its own enabled-by-default hidden divergence settings", () => {
  const api = createHarness({ rsi: false });
  const config = api.config();
  assert.equal(config.hiddenDivergenceEnabled, true);
  assert.equal(config.hiddenDivergenceSwingLength, 3);
  assert.equal(config.hiddenDivergenceMinRsiDelta, 2);
  assert.equal(config.rsi, false);
});

test("detects hidden bullish divergence as a standalone LONG Alerts signal", () => {
  const api = createHarness();
  const bars = candles(BULLISH_CLOSES);
  const values = api.rsiSeries(bars, 14);
  const signal = api.detectHiddenDivergence(bars, values, 2, 2);
  assert.ok(signal);
  assert.equal(signal.direction, "LONG");
  assert.ok(signal.currentPivot.price > signal.previousPivot.price);
  assert.ok(signal.currentRsi < signal.previousRsi);
  assert.ok(signal.rsiDelta >= 2);
});

test("detects hidden bearish divergence as a standalone SHORT Alerts signal", () => {
  const api = createHarness();
  const bars = candles(BEARISH_CLOSES);
  const values = api.rsiSeries(bars, 5);
  const signal = api.detectHiddenDivergence(bars, values, 2, 2);
  assert.ok(signal);
  assert.equal(signal.direction, "SHORT");
  assert.ok(signal.currentPivot.price < signal.previousPivot.price);
  assert.ok(signal.currentRsi > signal.previousRsi);
  assert.ok(signal.rsiDelta >= 2);
});

test("waits until all right-side swing candles close and respects the RSI delta threshold", () => {
  const api = createHarness();
  const allBars = candles(BULLISH_CLOSES);
  const incompleteBars = allBars.slice(0, 40);
  assert.equal(api.detectHiddenDivergence(incompleteBars, api.rsiSeries(incompleteBars, 14), 2, 2), null);
  const completeValues = api.rsiSeries(allBars, 14);
  assert.equal(api.detectHiddenDivergence(allBars, completeValues, 2, 20), null);
  assert.ok(api.detectHiddenDivergence(allBars, completeValues, 2, 2));
});

test("the Alerts marker source is stored separately from the scalping source", () => {
  const api = createHarness();
  api.add({
    pair: "SUI-USDT-SWAP", tf: "1m", kind: "hidden-divergence-alert",
    direction: "LONG", price: 100, entryPrice: 100, ts: 1_800_000_000_000,
    zoneRadius: 1, label: "HIDDEN BULLISH DIVERGENCE"
  });
  const marker = api.read()[0];
  assert.equal(marker.situationSources["hidden-divergence-alert"], 1);
  assert.equal(marker.situationSources.scalping, 0);
  assert.equal(marker.label, "Скрытая дивергенция · Alerts");
});
