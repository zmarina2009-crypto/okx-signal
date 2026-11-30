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
