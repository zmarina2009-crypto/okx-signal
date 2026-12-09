import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultWorkerConfig, normalizeWorkerConfig } from "./worker-config.mjs";

test("default v3 monitor is not active until the user configures it", () => {
  const config = createDefaultWorkerConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.targets.length, 0);
  assert.equal(config.notificationSchedule.enabled, false);
  assert.equal(config.scalping.hiddenDivergenceEnabled, true);
  assert.equal(config.scalping.hiddenDivergenceMinRsiDelta, 2);
});

test("hidden divergence can be disabled independently and its RSI threshold is bounded", () => {
  const config = normalizeWorkerConfig({ scalping: { hiddenDivergenceEnabled: false, hiddenDivergenceMinRsiDelta: 99 } });
  assert.equal(config.scalping.hiddenDivergenceEnabled, false);
  assert.equal(config.scalping.hiddenDivergenceMinRsiDelta, 25);
});


import { filterScalpingSignalsByMarketRegime } from "./regime-signal-filter.mjs";

const hiddenLong = { alertType: "hidden-divergence", label: "HIDDEN-BULLISH-DIVERGENCE", direction: "LONG" };
const hiddenShort = { alertType: "hidden-divergence", label: "HIDDEN-BEARISH-DIVERGENCE", direction: "SHORT" };
const volumeLong = { alertType: "volume-rsi", label: "VOL+RSI", direction: "LONG" };
const bosShort = { alertType: "bos", label: "BOS ↓", direction: "SHORT" };

test("hidden divergence passes WAIT/FLAT regime while ordinary signals remain blocked", () => {
  for (const state of ["WAIT", "FLAT"]) {
    const result = filterScalpingSignalsByMarketRegime(
      [hiddenLong, hiddenShort, volumeLong, bosShort],
      { state, blockSignals: true, actionable: false, direction: null }
    );
    assert.deepEqual(result, [hiddenLong, hiddenShort]);
  }
});

test("hidden divergence bypasses directional regime veto but ordinary signals do not", () => {
  const result = filterScalpingSignalsByMarketRegime(
    [hiddenLong, hiddenShort, volumeLong, bosShort],
    { state: "TREND", blockSignals: false, actionable: true, direction: "SHORT" }
  );
  assert.deepEqual(result, [hiddenLong, hiddenShort, bosShort]);
});

test("all signal types retain normal behavior when regime has no blocking decision", () => {
  const signals = [hiddenLong, hiddenShort, volumeLong, bosShort];
  assert.deepEqual(filterScalpingSignalsByMarketRegime(signals, {
    state: "WAIT", blockSignals: false, actionable: false, direction: null
  }), signals);
});
