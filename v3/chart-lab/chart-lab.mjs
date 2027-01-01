import { auditCandleContinuity, parseOkxCandleRows, toOkxBar } from "./market-data.mjs";

(() => {
  "use strict";

  const OKX_CANDLES_URL = "https://www.okx.com/api/v5/market/candles";
  const REFRESH_MS = 10_000;
  const MAX_CANDLES = 300;
  const $ = id => document.getElementById(id);

  const state = {
    pair: "BTC-USDT-SWAP",
    timeframe: "15m",
    candles: [],
    loading: false,
    requestId: 0,
    chart: null,
    candleSeries: null,
    volumeSeries: null,
    refreshTimer: null,
    controller: null,
    lastVolumeUnit: "USDT"
  };

  function setStatus(message, kind = "idle") {
    $("status-text").textContent = message;
    $("status-dot").className = "status-dot" + (kind === "ok" ? " ok" : kind === "error" ? " error" : "");
  }

  function showLoading(show, message = "Загружаем свечи OKX…") {
    $("loading-text").textContent = message;
    $("loading-overlay").hidden = !show;
  }

  function showError(message) {
    const error = $("chart-error");
    error.textContent = message;
    error.hidden = !message;
  }

  function precisionFor(price) {
    if (!Number.isFinite(price) || price <= 0) return 2;
    if (price >= 1000) return 2;
    if (price >= 1) return 3;
    if (price >= 0.01) return 5;
    return 8;
  }

  function formatPrice(value) {
    if (!Number.isFinite(value)) return "—";
    const precision = precisionFor(value);
    return value.toLocaleString("ru-RU", {
      minimumFractionDigits: precision,
      maximumFractionDigits: precision
    });
  }

  function formatVolume(value, unit = "USDT") {
    if (!Number.isFinite(value)) return "—";
    const suffix = unit === "USDT" ? " USDT" : unit === "base" ? " base" : unit === "contracts" ? " контрактов" : "";
    const abs = Math.abs(value);
    const digits = abs >= 1_000_000 ? 2 : abs >= 100 ? 1 : 3;
    return value.toLocaleString("ru-RU", { maximumFractionDigits: digits }) + suffix;
  }

  function updateInstrumentLabels() {
    $("pair-title").textContent = state.pair;
  }

  function createChart() {
    const lib = window.LightweightCharts;
    if (!lib?.createChart || !lib?.CandlestickSeries || !lib?.HistogramSeries) {
      throw new Error("Библиотека графика не загрузилась. Проверь подключение к CDN.");
    }

    const chart = lib.createChart($("chart"), {
      autoSize: true,
      layout: {
        background: { type: lib.ColorType.Solid, color: "#080e15" },
        textColor: "#8998aa",
        attributionLogo: true,
        fontFamily: 'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
        fontSize: 11
      },
      grid: {
        vertLines: { color: "#172331" },
        horzLines: { color: "#172331" }
      },
      crosshair: {
        vertLine: { color: "#7d95ad", width: 1, style: 2, labelBackgroundColor: "#263c52" },
        horzLine: { color: "#7d95ad", width: 1, style: 2, labelBackgroundColor: "#263c52" }
      },
      rightPriceScale: {
        borderColor: "#253443",
        scaleMargins: { top: 0.08, bottom: 0.22 }
      },
      timeScale: {
        borderColor: "#253443",
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 7,
        rightBarStaysOnScroll: true,
        tickMarkFormatter: (time) => {
          const date = new Date(Number(time) * 1000);
          return date.toLocaleString("ru-RU", {
            timeZone: "Europe/Amsterdam",
            day: "2-digit",
            month: "2-digit",
            hour: "2-digit",
            minute: "2-digit"
          });
        }
      },
      localization: {
        locale: "ru-RU",
        priceFormatter: formatPrice
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false
      },
      handleScale: {
        axisPressedMouseMove: true,
        mouseWheel: true,
        pinch: true
      }
    });

    const candleSeries = chart.addSeries(lib.CandlestickSeries, {
      upColor: "#19b987",
      downColor: "#ee5968",
      borderVisible: false,
      wickUpColor: "#19b987",
      wickDownColor: "#ee5968",
      priceLineVisible: true,
      lastValueVisible: true,
      priceFormat: { type: "price", precision: 2, minMove: 0.01 }
    });

    const volumeSeries = chart.addSeries(lib.HistogramSeries, {
      priceScaleId: "volume",
      priceFormat: { type: "volume" },
      lastValueVisible: false,
      priceLineVisible: false,
      base: 0
    });

    chart.priceScale("volume").applyOptions({
      scaleMargins: { top: 0.82, bottom: 0 },
      visible: false,
      borderVisible: false
    });

    chart.subscribeCrosshairMove(param => {
      const candle = param?.seriesData?.get(candleSeries);
      if (!candle || !param.time) return renderCandleSummary(state.candles.at(-1));

      $("ohlc-open").textContent = formatPrice(candle.open);
      $("ohlc-high").textContent = formatPrice(candle.high);
      $("ohlc-low").textContent = formatPrice(candle.low);
      $("ohlc-close").textContent = formatPrice(candle.close);

      const volume = param.seriesData.get(volumeSeries);
      $("ohlc-volume").textContent = volume ? formatVolume(volume.value, state.lastVolumeUnit) : "—";
    });

    state.chart = chart;
    state.candleSeries = candleSeries;
    state.volumeSeries = volumeSeries;
  }

  function chartCandle(candle) {
    return {
      time: candle.time,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close
    };
  }

  function chartVolume(candle) {
    return {
      time: candle.time,
      value: candle.volume,
      color: candle.close >= candle.open ? "rgba(25,185,135,.48)" : "rgba(238,89,104,.48)"
    };
  }

  function renderCandleSummary(candle) {
    if (!candle) return;
    $("ohlc-open").textContent = formatPrice(candle.open);
    $("ohlc-high").textContent = formatPrice(candle.high);
    $("ohlc-low").textContent = formatPrice(candle.low);
    $("ohlc-close").textContent = formatPrice(candle.close);
    $("ohlc-volume").textContent = formatVolume(candle.volume, candle.volumeUnit);
    $("last-price").textContent = formatPrice(candle.close);
    $("candle-state").textContent = candle.confirm === "1" ? "Последняя свеча закрыта" : "Текущая свеча формируется";
    $("candle-state").className = "price-change " + (candle.close >= candle.open ? "up" : "down");
    state.lastVolumeUnit = candle.volumeUnit;
  }

  function renderQuality(parsed, timeframe) {
    const audit = auditCandleContinuity(parsed.candles, timeframe);
    const unit = parsed.candles.at(-1)?.volumeUnit || "—";
    $("quality-info").textContent =
      "Свечей: " + audit.loadedCandles +
      " · пропуски: " + audit.missingCandles +
      " · дубли: " + (audit.duplicateTimestamps + parsed.duplicateRows) +
      " · объём: " + unit;
    $("candle-meta").textContent =
      "Невалидных строк: " + parsed.invalidRows +
      " · время оси: Europe/Amsterdam" +
      " · закрытых: " + parsed.candles.filter(item => item.confirm === "1").length;
  }

  function applyInitialData(candles, fitContent) {
    state.candleSeries.setData(candles.map(chartCandle));
    state.volumeSeries.setData(candles.map(chartVolume));
    if (fitContent) state.chart.timeScale().fitContent();
    state.candles = candles;
    const last = candles.at(-1);
    if (last) {
      state.candleSeries.applyOptions({
        priceFormat: {
          type: "price",
          precision: precisionFor(last.close),
          minMove: 1 / (10 ** precisionFor(last.close))
        }
      });
      renderCandleSummary(last);
    }
  }

  function applyIncrementalData(candles) {
    const previousLast = state.candles.at(-1);
    if (!previousLast) {
      applyInitialData(candles, true);
      return;
    }

    const previousIndex = candles.findIndex(item => item.time === previousLast.time);
    if (previousIndex < 0) {
      const visibleRange = state.chart.timeScale().getVisibleLogicalRange();
      applyInitialData(candles, false);
      if (visibleRange) {
        try { state.chart.timeScale().setVisibleLogicalRange(visibleRange); }
        catch { state.chart.timeScale().fitContent(); }
      }
      return;
    }

    for (const candle of candles.slice(previousIndex)) {
      state.candleSeries.update(chartCandle(candle));
      state.volumeSeries.update(chartVolume(candle));
    }
    state.candles = candles;
    const last = candles.at(-1);
    if (last) {
      const precision = precisionFor(last.close);
      state.candleSeries.applyOptions({
        priceFormat: { type: "price", precision, minMove: 1 / (10 ** precision) }
      });
      renderCandleSummary(last);
    }
  }

  async function fetchCandles(pair, timeframe, signal) {
    const url = new URL(OKX_CANDLES_URL);
    url.searchParams.set("instId", pair);
    url.searchParams.set("bar", toOkxBar(timeframe));
    url.searchParams.set("limit", String(MAX_CANDLES));

    const response = await fetch(url, {
      method: "GET",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal
    });

    if (!response.ok) throw new Error("OKX вернул HTTP " + response.status + ".");
    const body = await response.json();
    if (body?.code !== "0" || !Array.isArray(body.data)) {
      throw new Error(body?.msg || "OKX вернул некорректный формат свечей.");
    }

    const parsed = parseOkxCandleRows(body.data);
    if (!parsed.candles.length) throw new Error("OKX не вернул корректных свечей для выбранной пары.");
    return parsed;
  }

  async function loadCandles({ fitContent = false, quiet = false, force = false } = {}) {
    if (state.loading && !force) return;
    if (force) state.controller?.abort();

    const requestId = ++state.requestId;
    const controller = new AbortController();
    state.loading = true;
    state.controller = controller;
    const requestStartedAt = Date.now();

    if (!quiet && !state.candles.length) showLoading(true);
    showError("");
    setStatus("Обновление данных…", "idle");

    try {
      const parsed = await fetchCandles(state.pair, state.timeframe, controller.signal);
      if (requestId !== state.requestId) return;

      if (!state.candles.length || fitContent) applyInitialData(parsed.candles, true);
      else applyIncrementalData(parsed.candles);

      renderQuality(parsed, state.timeframe);
      const updatedAt = new Date().toLocaleTimeString("ru-RU", {
        timeZone: "Europe/Amsterdam",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
      $("update-info").textContent =
        "OKX REST · опрос каждые 10 сек · обновлено " + updatedAt +
        " · " + (Date.now() - requestStartedAt) + " мс";
      setStatus("Данные получены · REST polling", "ok");
    } catch (error) {
      if (requestId === state.requestId && error?.name !== "AbortError") {
        const message = String(error?.message || error);
        showError(message + " Проверь сеть или повтори запрос.");
        setStatus("Ошибка получения данных", "error");
        $("update-info").textContent = "Последнее успешное обновление может быть устаревшим.";
      }
    } finally {
      if (requestId === state.requestId) {
        state.loading = false;
        state.controller = null;
        showLoading(false);
      }
    }
  }
  function restartRefreshTimer() {
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    state.refreshTimer = setInterval(() => {
      if (document.visibilityState === "visible") loadCandles({ quiet: true });
    }, REFRESH_MS);
  }

  function setTimeframe(timeframe) {
    state.timeframe = timeframe;
    document.querySelectorAll("#timeframes button").forEach(button => {
      const active = button.dataset.tf === timeframe;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    state.candles = [];
    loadCandles({ fitContent: true, force: true });
  }

  function bindControls() {
    $("pair-select").addEventListener("change", event => {
      state.pair = event.target.value;
      state.candles = [];
      updateInstrumentLabels();
      loadCandles({ fitContent: true, force: true });
    });

    $("timeframes").addEventListener("click", event => {
      const button = event.target.closest("button[data-tf]");
      if (button && button.dataset.tf !== state.timeframe) setTimeframe(button.dataset.tf);
    });

    $("refresh-button").addEventListener("click", () => loadCandles({ quiet: true }));
    $("fit-button").addEventListener("click", () => state.chart.timeScale().fitContent());
    $("live-button").addEventListener("click", () => state.chart.timeScale().scrollToRealTime());
    $("fullscreen-button").addEventListener("click", async () => {
      const target = $("chart-shell");
      try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await target.requestFullscreen();
      } catch {
        showError("Полноэкранный режим недоступен в этом браузере.");
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") loadCandles({ quiet: true });
    });
  }

  function start() {
    try {
      createChart();
      bindControls();
      updateInstrumentLabels();
      document.querySelector('#timeframes button[data-tf="15m"]')?.setAttribute("aria-pressed", "true");
      loadCandles({ fitContent: true });
      restartRefreshTimer();
    } catch (error) {
      showLoading(false);
      showError(String(error?.message || error));
      setStatus("График не запущен", "error");
    }
  }

  window.addEventListener("beforeunload", () => {
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    state.controller?.abort();
    state.chart?.remove();
  });

  start();
})();