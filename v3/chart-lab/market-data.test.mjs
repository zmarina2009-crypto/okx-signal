import test from "node:test";
import assert from "node:assert/strict";
import {
  auditCandleContinuity,
  parseOkxCandleRows,
  toOkxBar
} from "./market-data.mjs";

const minute = 60_000;
const t0 = 1_700_000_000_000;

function row(ts, values = {}) {
  const open = values.open ?? 100;
  const high = values.high ?? 105;
  const low = values.low ?? 98;
  const close = values.close ?? 103;
  return [
    String(ts), String(open), String(high), String(low), String(close),
    "12", "2.5", "250", values.confirm ?? "1"
  ];
}

test("maps OKX timeframes to exchange bar values", () => {
  assert.equal(toOkxBar("1m"), "1m");
  assert.equal(toOkxBar("15m"), "15m");
  assert.equal(toOkxBar("1h"), "1H");
  assert.equal(toOkxBar("1D"), "1D");
  assert.throws(() => toOkxBar("7m"), RangeError);
});

test("normalizes candle rows, sorts them and uses quote volume", () => {
  const parsed = parseOkxCandleRows([
    row(t0 + minute, { close: 104 }),
    row(t0, { close: 102 })
  ]);

  assert.equal(parsed.candles.length, 2);
  assert.equal(parsed.candles[0].timestampMs, t0);
  assert.equal(parsed.candles[0].time, Math.floor(t0 / 1000));
  assert.equal(parsed.candles[0].volume, 250);
  assert.equal(parsed.candles[0].volumeUnit, "USDT");
  assert.equal(parsed.invalidRows, 0);
});

test("keeps a confirmed candle when timestamps are duplicated", () => {
  const parsed = parseOkxCandleRows([
    row(t0, { close: 101, confirm: "0" }),
    row(t0, { close: 103, confirm: "1" })
  ]);

  assert.equal(parsed.candles.length, 1);
  assert.equal(parsed.duplicateRows, 1);
  assert.equal(parsed.candles[0].close, 103);
  assert.equal(parsed.candles[0].confirm, "1");
});

test("rejects malformed OHLC rows", () => {
  const parsed = parseOkxCandleRows([
    row(t0, { high: 90, low: 98 }),
    ["bad"]
  ]);

  assert.equal(parsed.candles.length, 0);
  assert.equal(parsed.invalidRows, 2);
});

test("audits missing intervals without inventing candles", () => {
  const parsed = parseOkxCandleRows([
    row(t0),
    row(t0 + minute),
    row(t0 + minute * 3)
  ]);
  const audit = auditCandleContinuity(parsed.candles, "1m");

  assert.equal(audit.loadedCandles, 3);
  assert.equal(audit.missingCandles, 1);
  assert.equal(audit.isContinuous, false);
});

test("accepts a continuous candle sequence", () => {
  const parsed = parseOkxCandleRows([
    row(t0),
    row(t0 + minute),
    row(t0 + minute * 2)
  ]);
  const audit = auditCandleContinuity(parsed.candles, "1m");

  assert.equal(audit.missingCandles, 0);
  assert.equal(audit.isContinuous, true);
});