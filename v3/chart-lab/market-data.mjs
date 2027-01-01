export const TIMEFRAME_BAR = Object.freeze({
  "1m": "1m",
  "3m": "3m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1H",
  "2h": "2H",
  "4h": "4H",
  "6h": "6H",
  "12h": "12H",
  "1d": "1D",
  "1w": "1W"
});

export const TIMEFRAME_MS = Object.freeze({
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "1w": 604_800_000
});

export function toOkxBar(timeframe) {
  const key = String(timeframe || "").trim();
  const normalized = key.toLowerCase();
  const bar = TIMEFRAME_BAR[normalized];
  if (!bar) throw new RangeError("Неподдерживаемый таймфрейм: " + key);
  return bar;
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function readVolume(row) {
  const quote = finiteNumber(row?.[7]);
  const base = finiteNumber(row?.[6]);
  const contracts = finiteNumber(row?.[5]);

  if (quote !== null && quote > 0) return { value: quote, unit: "USDT" };
  if (base !== null && base > 0) return { value: base, unit: "base" };
  if (contracts !== null && contracts >= 0) return { value: contracts, unit: "contracts" };
  return { value: 0, unit: "unknown" };
}

/**
 * Converts OKX V5 candle rows to one normalized, ascending chart data series.
 * Duplicate timestamps are removed; a confirmed row wins over an unfinished row.
 */
export function parseOkxCandleRows(rows) {
  if (!Array.isArray(rows)) throw new TypeError("OKX candle data must be an array.");

  const byTime = new Map();
  let invalidRows = 0;
  let duplicateRows = 0;

  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) {
      invalidRows++;
      continue;
    }

    const timestamp = finiteNumber(row[0]);
    const open = finiteNumber(row[1]);
    const high = finiteNumber(row[2]);
    const low = finiteNumber(row[3]);
    const close = finiteNumber(row[4]);

    const valid =
      timestamp !== null && timestamp > 0 &&
      open !== null && open > 0 &&
      high !== null && low !== null && close !== null && close > 0 &&
      high >= Math.max(open, low, close) &&
      low <= Math.min(open, high, close);

    if (!valid) {
      invalidRows++;
      continue;
    }

    const volume = readVolume(row);
    const candle = {
      timestampMs: Math.trunc(timestamp),
      time: Math.floor(timestamp / 1000),
      open,
      high,
      low,
      close,
      volume: volume.value,
      volumeUnit: volume.unit,
      confirm: String(row[8] ?? "0") === "1" ? "1" : "0"
    };

    const previous = byTime.get(candle.time);
    if (previous) {
      duplicateRows++;
      if (previous.confirm !== "1" || candle.confirm === "1") {
        byTime.set(candle.time, candle);
      }
    } else {
      byTime.set(candle.time, candle);
    }
  }

  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  return { candles, invalidRows, duplicateRows };
}

export function auditCandleContinuity(candles, timeframe) {
  const intervalMs = TIMEFRAME_MS[String(timeframe || "").toLowerCase()];
  if (!intervalMs) throw new RangeError("Нельзя проверить неизвестный таймфрейм.");

  const rows = Array.isArray(candles) ? candles : [];
  let duplicateTimestamps = 0;
  let missingCandles = 0;
  let outOfOrder = 0;

  for (let index = 1; index < rows.length; index++) {
    const delta = Number(rows[index].timestampMs) - Number(rows[index - 1].timestampMs);
    if (delta === 0) duplicateTimestamps++;
    else if (delta < 0) outOfOrder++;
    else if (delta > intervalMs) {
      missingCandles += Math.max(0, Math.round(delta / intervalMs) - 1);
    }
  }

  return {
    loadedCandles: rows.length,
    duplicateTimestamps,
    missingCandles,
    outOfOrder,
    isContinuous: duplicateTimestamps === 0 && missingCandles === 0 && outOfOrder === 0
  };
}