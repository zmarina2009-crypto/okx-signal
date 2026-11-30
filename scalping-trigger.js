/* OKX Signal Pro — independent Volume + RSI + BOS module */
(function () {
  "use strict";

  const CFG_KEY = "okx_scalping_trigger_v1";
  const STATE_KEY = "okx_scalping_trigger_state_v1";
  const MARKER_KEY = "okx_v2_alert_markers";
  const DEFAULTS = {
    enabled: true,
    scope: "chart",
    volumeRsiEnabled: true,
    volumePeriod: 20,
    volumeMultiplier: 2,
    rsiLength: 14,
    rsiOversold: 30,
    rsiOverbought: 70,
    bosEnabled: true,
    bosAlerts: true,
    swingLength: 3,
    requireBos: false,
    longEnabled: true,
    shortEnabled: true,
    soundEnabled: true,
    cooldownSeconds: 60,
    rsiClusterAtrMultiplier: 1,
    groupSignals: true,
    hiddenDivergenceEnabled: true,
    hiddenDivergenceMinRsiDelta: 2,
    slots: [
      { enabled: true, pair: "", tf: "1m" },
      { enabled: false, pair: "", tf: "1m" },
      { enabled: false, pair: "", tf: "1m" }
    ]
  };

  const $ = (id) => document.getElementById(id);
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const safeParse = (key, fallback) => {
    try {
      const value = JSON.parse(localStorage.getItem(key) || "null");
      return value && typeof value === "object" ? value : fallback;
    } catch (_) { return fallback; }
  };

  let cfg = Object.assign({}, DEFAULTS, safeParse(CFG_KEY, {}));
  let state = Object.assign({
    processed: {}, fired: [], lastAlertAt: {},
    rsiClusters: {}, rsiClusterSuppressed: 0
  }, safeParse(STATE_KEY, {}));
  if (!state.processed || typeof state.processed !== "object") state.processed = {};
  if (!Array.isArray(state.fired)) state.fired = [];
  if (!state.lastAlertAt || typeof state.lastAlertAt !== "object") state.lastAlertAt = {};
  if (!state.rsiClusters || typeof state.rsiClusters !== "object") state.rsiClusters = {};
  state.rsiClusterSuppressed = Math.max(0, Number(state.rsiClusterSuppressed) || 0);
  let audioContext = null;
  let polling = false;
  let lastCheckAt = 0;
  let lastPollError = "";
  let lastPollSummary = "";
  let modal = null;
  let journalModal = null;
  let statusNode = null;
  let historyNode = null;
  let history = safeParse(STATE_KEY + "_history", []);
  if (!Array.isArray(history)) history = [];

  cfg.volumePeriod = clamp(Math.round(Number(cfg.volumePeriod) || 20), 2, 200);
  cfg.volumeMultiplier = clamp(Number(cfg.volumeMultiplier) || 2, 1, 20);
  cfg.rsiLength = clamp(Math.round(Number(cfg.rsiLength) || 14), 2, 100);
  cfg.rsiOversold = clamp(Math.round(Number(cfg.rsiOversold) || 30), 1, 49);
  cfg.rsiOverbought = clamp(Math.round(Number(cfg.rsiOverbought) || 70), 51, 99);
  cfg.swingLength = clamp(Math.round(Number(cfg.swingLength) || 3), 1, 20);
  cfg.cooldownSeconds = clamp(Math.round(Number(cfg.cooldownSeconds) || 60), 1, 86400);
  cfg.rsiClusterAtrMultiplier = clamp(Number(cfg.rsiClusterAtrMultiplier) || 1, 0.25, 3);
  cfg.hiddenDivergenceEnabled = cfg.hiddenDivergenceEnabled !== false;
  cfg.hiddenDivergenceMinRsiDelta = clamp(Number.isFinite(Number(cfg.hiddenDivergenceMinRsiDelta)) ? Number(cfg.hiddenDivergenceMinRsiDelta) : 2, 0, 25);
  if (!["chart", "alerts", "multi"].includes(cfg.scope)) cfg.scope = "chart";
  if (!Array.isArray(cfg.slots)) cfg.slots = DEFAULTS.slots.map(slot => Object.assign({}, slot));
  cfg.slots = Array.from({ length: 3 }, (_, index) => {
    const slot = cfg.slots[index] && typeof cfg.slots[index] === "object" ? cfg.slots[index] : {};
    return { enabled: index === 0 ? slot.enabled !== false : !!slot.enabled,
      pair: String(slot.pair || "").trim().toUpperCase(), tf: normalizeTf(slot.tf || "1m") };
  });

  function saveConfig() {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (_) {}
    updateStatus();
  }

  function saveState() {
    state.fired = (Array.isArray(state.fired) ? state.fired : []).slice(-500);
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(state));
      localStorage.setItem(STATE_KEY + "_history", JSON.stringify(history.slice(-500)));
    } catch (_) {}
  }

  function normalizeTf(tf) {
    return String(tf || "15m").toLowerCase();
  }

  function appState() {
    return window.OKXSignalApp && typeof window.OKXSignalApp.getState === "function"
      ? window.OKXSignalApp.getState() : null;
  }

  function normalizePair(value) {
    const pair = String(value || "").trim().toUpperCase();
    if (!pair) return "";
    if (pair.endsWith("-USDT-SWAP")) return pair;
    if (pair.endsWith("-USDT")) return pair + "-SWAP";
    if (pair.endsWith("USDT")) return pair.slice(0, -4) + "-USDT-SWAP";
    return pair.replace(/[^A-Z0-9-]/g, "") + "-USDT-SWAP";
  }

  function getTargets() {
    const app = appState();
    let targets = [], label = "";
    if (cfg.scope === "alerts") {
      const alertCfg = window.OKXAlerts && typeof window.OKXAlerts.getConfig === "function"
        ? window.OKXAlerts.getConfig() : null;
      const pairs = alertCfg && Array.isArray(alertCfg.selectedPairs) ? alertCfg.selectedPairs.slice(0, 20) : [];
      const tf = normalizeTf(alertCfg && alertCfg.alertTf || "15m");
      targets = pairs.map(pair => ({ pair: normalizePair(pair), tf })).filter(item => item.pair);
      label = "Пары и таймфрейм из раздела «Алерты»";
    } else if (cfg.scope === "multi") {
      targets = cfg.slots.filter(slot => slot.enabled && slot.pair)
        .map(slot => ({ pair: normalizePair(slot.pair), tf: normalizeTf(slot.tf) }))
        .filter(item => item.pair);
      label = "Три независимые позиции скальпинга";
    } else {
      const pair = app && app.currentPair ? String(app.currentPair) : "";
      const tf = normalizeTf(app && app.tf || "15m");
      targets = pair ? [{ pair: normalizePair(pair), tf }] : [];
      label = "Текущая пара и таймфрейм графика";
    }
    const unique = [];
    targets.forEach(item => { if (!unique.some(x => x.pair === item.pair && x.tf === item.tf)) unique.push(item); });
    return { targets: unique, pairs: unique.map(item => item.pair), tf: unique.length ? unique.map(item => item.tf).join(", ") : "", label };
  }

  function favoritePairs() {
    const lists = safeParse("okx_v2_watchlists", {});
    const activeName = String(localStorage.getItem("okx_v2_active_watchlist") || "");
    const orderedNames = Object.keys(lists || {});
    const raw = [];
    if (activeName && Array.isArray(lists[activeName])) raw.push(...lists[activeName]);
    orderedNames.forEach(name => {
      if (name !== activeName && Array.isArray(lists[name])) raw.push(...lists[name]);
    });
    if (!raw.length) {
      const custom = safeParse("okx_v2_custom_coins", []);
      if (Array.isArray(custom)) raw.push(...custom);
    }
    const result = [];
    raw.forEach(value => {
      const pair = normalizePair(value);
      const symbol = pair.replace(/-USDT-SWAP$/, "");
      if (symbol && !result.includes(symbol)) result.push(symbol);
    });
    return result;
  }

  function populatePairSelect(select, chosen) {
    if (!select) return;
    const favorites = favoritePairs();
    const selected = String(chosen || "").trim().toUpperCase();
    select.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = favorites.length ? "Выбрать из избранного…" : "Избранное не найдено";
    select.appendChild(placeholder);
    favorites.forEach(symbol => {
      const option = document.createElement("option");
      option.value = symbol;
      option.textContent = symbol;
      select.appendChild(option);
    });
    if (selected && !favorites.includes(selected)) {
      const option = document.createElement("option");
      option.value = selected;
      option.textContent = selected + " · сохранённая позиция";
      select.appendChild(option);
    }
    select.value = selected;
  }

  function rsiSeries(bars, period) {
    const out = new Array(bars.length).fill(null);
    if (bars.length <= period) return out;
    let gains = 0, losses = 0;
    for (let i = 1; i <= period; i++) {
      const change = Number(bars[i].c) - Number(bars[i - 1].c);
      if (!Number.isFinite(change)) return out;
      if (change > 0) gains += change;
      else losses -= change;
    }
    let avgGain = gains / period;
    let avgLoss = losses / period;
    const value = () => avgLoss === 0 ? 100 : avgGain === 0 ? 0 : 100 - 100 / (1 + avgGain / avgLoss);
    out[period] = value();
    for (let i = period + 1; i < bars.length; i++) {
      const change = Number(bars[i].c) - Number(bars[i - 1].c);
      if (!Number.isFinite(change)) return out;
      const gain = Math.max(change, 0), loss = Math.max(-change, 0);
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out[i] = value();
    }
    return out;
  }

  function averageVolume(bars, period) {
    // Compare the signal candle with the preceding completed candles only.
    if (!Array.isArray(bars) || !Number.isInteger(period) || period < 1 || bars.length <= period) return null;
    let sum = 0;
    const end = bars.length - 1;
    for (let i = end - period; i < end; i++) {
      const value = Number(bars[i] && bars[i].v);
      if (!Number.isFinite(value) || value < 0) return null;
      sum += value;
    }
    return sum / period;
  }

  function latestConfirmedPivot(bars, length, type) {
    const field = type === "high" ? "h" : "l";
    for (let i = bars.length - 1 - length; i >= length; i--) {
      const candidate = Number(bars[i][field]);
      if (!Number.isFinite(candidate)) continue;
      let pivot = true;
      for (let j = i - length; j <= i + length; j++) {
        if (j === i) continue;
        const other = Number(bars[j][field]);
        if (!Number.isFinite(other) || (type === "high" ? other >= candidate : other <= candidate)) {
          pivot = false;
          break;
        }
      }
      if (pivot) return { price: candidate, ts: Number(bars[i].ts), index: i };
    }
    return null;
  }

  function confirmedPivots(bars, length, type) {
    const field = type === "high" ? "h" : "l";
    const pivots = [];
    const lastCandidate = bars.length - 1 - length;
    for (let i = length; i <= lastCandidate; i++) {
      const price = Number(bars[i] && bars[i][field]);
      if (!Number.isFinite(price)) continue;
      let isPivot = true;
      for (let j = i - length; j <= i + length; j++) {
        if (j === i) continue;
        const other = Number(bars[j] && bars[j][field]);
        if (!Number.isFinite(other) || (type === "high" ? other >= price : other <= price)) {
          isPivot = false; break;
        }
      }
      if (isPivot) pivots.push({ price, ts: Number(bars[i].ts), index: i });
    }
    return pivots;
  }

  // Hidden divergence is confirmed only when all right-side swing candles close.
  function detectHiddenDivergence(bars, rsiValues, length, minRsiDelta) {
    const swing = clamp(Math.round(Number(length) || 3), 1, 20);
    const minimumDelta = clamp(Number.isFinite(Number(minRsiDelta)) ? Number(minRsiDelta) : 2, 0, 25);
    if (!Array.isArray(bars) || !Array.isArray(rsiValues) || bars.length < swing * 2 + 3) return null;
    const latestCandidateIndex = bars.length - 1 - swing;
    const lows = confirmedPivots(bars, swing, "low");
    const highs = confirmedPivots(bars, swing, "high");
    let bullish = null, bearish = null;
    if (lows.length >= 2) {
      const previous = lows[lows.length - 2], current = lows[lows.length - 1];
      const previousRsi = rsiValues[previous.index], currentRsi = rsiValues[current.index];
      const rsiDelta = Number(previousRsi) - Number(currentRsi);
      if (current.index === latestCandidateIndex && current.price > previous.price &&
          Number.isFinite(previousRsi) && Number.isFinite(currentRsi) && rsiDelta > 0 && rsiDelta >= minimumDelta) {
        bullish = { type: "HIDDEN_BULLISH", direction: "LONG", previousPivot: previous, currentPivot: current, previousRsi, currentRsi, rsiDelta };
      }
    }
    if (highs.length >= 2) {
      const previous = highs[highs.length - 2], current = highs[highs.length - 1];
      const previousRsi = rsiValues[previous.index], currentRsi = rsiValues[current.index];
      const rsiDelta = Number(currentRsi) - Number(previousRsi);
      if (current.index === latestCandidateIndex && current.price < previous.price &&
          Number.isFinite(previousRsi) && Number.isFinite(currentRsi) && rsiDelta > 0 && rsiDelta >= minimumDelta) {
        bearish = { type: "HIDDEN_BEARISH", direction: "SHORT", previousPivot: previous, currentPivot: current, previousRsi, currentRsi, rsiDelta };
      }
    }
    if (bullish && bearish) return null;
    return bullish || bearish;
  }

  function detectBos(bars) {
    const length = cfg.swingLength;
    if (bars.length < length * 2 + 3) return null;
    const previousClose = Number(bars[bars.length - 2].c);
    const close = Number(bars[bars.length - 1].c);
    if (![previousClose, close].every(Number.isFinite)) return null;

    const highPivot = latestConfirmedPivot(bars, length, "high");
    const lowPivot = latestConfirmedPivot(bars, length, "low");

    if (cfg.bosEnabled && highPivot && previousClose <= highPivot.price && close > highPivot.price) {
      return { direction: "LONG", level: highPivot.price, pivotTs: highPivot.ts, label: "BOS ↑" };
    }
    if (cfg.bosEnabled && lowPivot && previousClose >= lowPivot.price && close < lowPivot.price) {
      return { direction: "SHORT", level: lowPivot.price, pivotTs: lowPivot.ts, label: "BOS ↓" };
    }
    return null;
  }

  function ensureAudio() {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) throw new Error("Web Audio API недоступен");
      if (!audioContext || audioContext.state === "closed") audioContext = new AudioContextClass();
      if (audioContext.state !== "running") return audioContext.resume();
      return Promise.resolve();
    } catch (error) { return Promise.reject(error); }
  }

  // Браузер разрешает запуск Web Audio после явного действия пользователя.
  function unlockAudioFromGesture() {
    if (!cfg.soundEnabled || (audioContext && audioContext.state === "running")) return;
    ensureAudio().catch(error => console.warn("Scalping audio unlock failed:", error));
  }

  function tone(direction, force = false) {
    if (!cfg.soundEnabled && !force) return Promise.resolve(false);
    return ensureAudio().then(() => {
      if (!audioContext || audioContext.state !== "running") {
        throw new Error("Аудиоконтекст не запущен");
      }
      const now = audioContext.currentTime;
      const oscillator = audioContext.createOscillator();
      const gain = audioContext.createGain();
      oscillator.type = "triangle";
      oscillator.frequency.value = direction === "LONG" ? 880 : 420;
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.14, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
      oscillator.connect(gain);
      gain.connect(audioContext.destination);
      oscillator.start(now);
      oscillator.stop(now + 0.38);
      return true;
    }).catch(error => {
      console.warn("Scalping sound playback failed:", error);
      return false;
    });
  }

  function addChartMarker(meta) {
    if (window.OKXSignalMarkers && typeof window.OKXSignalMarkers.add === "function") {
      return window.OKXSignalMarkers.add(meta);
    }
    if (!meta || !meta.pair || !meta.tf || !["LONG", "SHORT"].includes(meta.direction)) return null;
    const price=Number(meta.price),ts=Number(meta.ts),entryPrice=Number(meta.entryPrice)>0?Number(meta.entryPrice):price;
    if(!Number.isFinite(price)||price<=0||!Number.isFinite(ts))return null;
    let marks=safeParse(MARKER_KEY,[]);
    if(!Array.isArray(marks))marks=[];
    const id=["scalping-trigger",meta.pair,normalizeTf(meta.tf),meta.kind,ts,meta.direction,meta.label].join("|");
    if(marks.some(item=>item&&item.id===id))return {duplicate:true,merged:true};
    const atrRadius=Math.abs(Number(meta.zoneRadius)||0);
    const tolerance=Math.max(atrRadius,Math.abs(entryPrice)*.00025,1e-8);
    const marker={id,pair:meta.pair,tf:normalizeTf(meta.tf),kind:meta.kind,direction:meta.direction,price,entryPrice,ts,touches:1,eventCount:1,label:meta.label,tolerance};
    marks.push(marker);
    try{localStorage.setItem(MARKER_KEY,JSON.stringify(marks.slice(-500)))}catch(_){}
    window.dispatchEvent(new CustomEvent("okx-alert-marker",{detail:marker}));
    return {marker,merged:false};
  }

  function addHistory(kind, pair, tf, direction, message, ts, price, situationResult, label, details) {
    const situationMarker=situationResult&&situationResult.marker;
    const item = {
      kind, pair, tf, direction, message,
      ...(label ? { label } : {}),
      ...(details ? { details } : {}),
      price: Number.isFinite(Number(price)) && Number(price) > 0 ? Number(price) : null,
      ts: Number(ts) || Date.now(),
      signalTs: Date.now(),
      situationId:situationMarker&&situationMarker.id||null,
      situationLabel:situationMarker&&situationMarker.label||"",
      mergedIntoSituation:!!(situationResult&&situationResult.merged),
      situationEventCount:Number(situationMarker&&situationMarker.eventCount)||1
    };
    history.push(item);
    history = history.slice(-500);
    try { localStorage.setItem(STATE_KEY + "_history", JSON.stringify(history)); } catch (_) {}
    renderHistory();
    const trigger = $("scalpTriggerButton");
    if (trigger) trigger.classList.add("has-signal");
    return item;
  }

  function shouldEmit(key) {
    const now = Date.now();
    const previous = Number(state.lastAlertAt[key]) || 0;
    if (now - previous < cfg.cooldownSeconds * 1000) return false;
    state.lastAlertAt[key] = now;
    return true;
  }

  function emit(kind, pair, tf, candle, direction, price, label, message, uniqueId, zoneRadius, cooldownScope, details) {
    if ((direction === "LONG" && !cfg.longEnabled) || (direction === "SHORT" && !cfg.shortEnabled)) return null;
    if (state.fired.includes(uniqueId) || !shouldEmit([cooldownScope || kind, pair, tf, direction].join("|"))) return null;
    state.fired.push(uniqueId);
    const situationResult=addChartMarker({
      pair, tf, ts: Number(candle.ts), price,
      entryPrice: Number(candle.c), direction, label, kind, zoneRadius
    });
    const historyItem = addHistory(kind, pair, tf, direction, message, candle.ts, price, situationResult, label, details);
    if(!situationResult||!situationResult.merged)tone(direction);
    saveState();
    return historyItem || null;
  }

  function averageTrueRange(bars, period) {
    if (!Array.isArray(bars) || bars.length < 2) return null;
    const start = Math.max(1, bars.length - Math.max(1, Number(period) || 14));
    let total = 0, count = 0;
    for (let i = start; i < bars.length; i++) {
      const high = Number(bars[i].h);
      const low = Number(bars[i].l);
      const previousClose = Number(bars[i - 1].c);
      if (![high, low, previousClose].every(Number.isFinite)) continue;
      const range = Math.max(high - low, Math.abs(high - previousClose), Math.abs(low - previousClose));
      if (Number.isFinite(range) && range >= 0) { total += range; count++; }
    }
    return count ? total / count : null;
  }

  function rsiClusterKey(pair, tf) {
    return String(pair) + "|" + normalizeTf(tf);
  }

  function updateRsiCluster(pair, tf, candle, currentRsi) {
    const key = rsiClusterKey(pair, tf);
    const cluster = state.rsiClusters[key];
    if (!cluster) return;
    const close = Number(candle && candle.c);
    if (!Number.isFinite(close) || !Number.isFinite(Number(cluster.anchorPrice))) return;

    const rsi = Number(currentRsi);
    if (Number.isFinite(rsi)) {
      if (cluster.direction === "LONG" && rsi >= cluster.resetRsi) cluster.neutralSeen = true;
      if (cluster.direction === "SHORT" && rsi <= cluster.resetRsi) cluster.neutralSeen = true;
    }

    const movedOutsideZone = Math.abs(close - Number(cluster.anchorPrice)) >= Number(cluster.radius);
    if (cluster.neutralSeen && movedOutsideZone) {
      delete state.rsiClusters[key];
      saveState();
    }
  }

  function mergeRsiRepeat(pair, tf, candle, direction) {
    if (!cfg.groupSignals) return false;
    const key = rsiClusterKey(pair, tf);
    const cluster = state.rsiClusters[key];
    if (!cluster || cluster.direction !== direction) return false;

    const price = Number(candle && candle.c);
    const distance = Number.isFinite(price) ? Math.abs(price - Number(cluster.anchorPrice)) : 0;
    // A cluster stays active until RSI has reset AND price has left its original ATR zone.
    if (distance >= Number(cluster.radius) && cluster.neutralSeen) {
      delete state.rsiClusters[key];
      return false;
    }

    cluster.suppressedCount = (Number(cluster.suppressedCount) || 0) + 1;
    cluster.lastSuppressedTs = Number(candle && candle.ts) || Date.now();
    cluster.lastSuppressedPrice = Number.isFinite(price) ? price : null;
    cluster.lastSuppressedDirection = direction;
    state.rsiClusterSuppressed = (Number(state.rsiClusterSuppressed) || 0) + 1;

    // Keep every repeated RSI trigger as a journal event even though its chart marker is merged.
    addHistory("rsi-repeat", pair, tf, direction,
      "Повтор RSI в текущей торговой ситуации · маркер объединён · повтор №" + cluster.suppressedCount,
      candle && candle.ts, price, null);

    const entry = history.find((item) =>
      item && item.kind === "scalping" &&
      item.pair === pair && normalizeTf(item.tf) === normalizeTf(tf) &&
      Number(item.signalTs) === Number(cluster.historySignalTs));
    if (entry) {
      entry.mergedCount = (Number(entry.mergedCount) || 0) + 1;
      entry.lastMergedTs = Date.now();
      entry.lastMergedPrice = Number.isFinite(price) ? price : null;
      entry.lastMergedDirection = direction;
    }
    renderHistory();
    saveState();
    updateStatus();
    return true;
  }

  function startRsiCluster(pair, tf, candle, direction, price, bars, historyItem) {
    if (!cfg.groupSignals) return;
    const atr = averageTrueRange(bars, 14);
    const fallbackFloor = Math.max(Math.abs(Number(price)) * 0.00025, 0.01);
    const radius = Math.max((Number(atr) || 0) * cfg.rsiClusterAtrMultiplier, fallbackFloor);
    const resetRsi = direction === "LONG"
      ? Math.min(60, Math.max(cfg.rsiOversold + 10, 40))
      : Math.max(40, Math.min(cfg.rsiOverbought - 10, 60));
    state.rsiClusters[rsiClusterKey(pair, tf)] = {
      direction,
      anchorPrice: Number(price),
      anchorTs: Number(candle && candle.ts) || Date.now(),
      radius,
      atr: Number(atr) || null,
      resetRsi,
      neutralSeen: false,
      historySignalTs: Number(historyItem && historyItem.signalTs) || Date.now(),
      suppressedCount: 0
    };
    saveState();
  }

  function evaluateBars(bars, pair, tf) {
    if (!cfg.enabled || !Array.isArray(bars) || bars.length < 3) return;
    const candle = bars[bars.length - 1];
    const candleTs = Number(candle && candle.ts);
    if (!Number.isFinite(candleTs)) return;
    const scopeKey = pair + "|" + normalizeTf(tf);
    if (Number(state.processed[scopeKey]) === candleTs) return;

    const required = Math.max(cfg.volumePeriod + 1, cfg.rsiLength + 1, cfg.swingLength * 2 + 3);
    if (bars.length < required) {
      // Do not mark this candle processed: a later poll may provide enough history.
      return;
    }

    const volumes = averageVolume(bars, cfg.volumePeriod);
    const volume = Number(candle.v);
    const volumeSpike = volumes != null && volumes > 0 &&
      volume > volumes * cfg.volumeMultiplier;

    const values = rsiSeries(bars, cfg.rsiLength);
    const currentRsi = values[values.length - 1];
    const previousRsi = values[values.length - 2];
    updateRsiCluster(pair, tf, candle, currentRsi);
    const rsiLong = currentRsi != null &&
      (currentRsi <= cfg.rsiOversold || (previousRsi != null &&
        previousRsi <= cfg.rsiOversold && currentRsi > cfg.rsiOversold));
    const rsiShort = currentRsi != null &&
      (currentRsi >= cfg.rsiOverbought || (previousRsi != null &&
        previousRsi >= cfg.rsiOverbought && currentRsi < cfg.rsiOverbought));

    const hiddenDivergence = cfg.hiddenDivergenceEnabled
      ? detectHiddenDivergence(bars, values, cfg.swingLength, cfg.hiddenDivergenceMinRsiDelta)
      : null;
    if (hiddenDivergence) {
      const isLong = hiddenDivergence.direction === "LONG";
      const label = isLong ? "HIDDEN-BULLISH-DIVERGENCE" : "HIDDEN-BEARISH-DIVERGENCE";
      const details = {
        previousPivotTs: hiddenDivergence.previousPivot.ts,
        currentPivotTs: hiddenDivergence.currentPivot.ts,
        previousPivotPrice: hiddenDivergence.previousPivot.price,
        currentPivotPrice: hiddenDivergence.currentPivot.price,
        previousRsi: Number(hiddenDivergence.previousRsi.toFixed(2)),
        currentRsi: Number(hiddenDivergence.currentRsi.toFixed(2)),
        rsiDelta: Number(hiddenDivergence.rsiDelta.toFixed(2))
      };
      const id = [
        "hidden-divergence", pair, normalizeTf(tf), hiddenDivergence.direction,
        hiddenDivergence.previousPivot.ts, hiddenDivergence.currentPivot.ts
      ].join("|");
      const zoneRadius = Math.max(
        (averageTrueRange(bars, 14) || 0) * 1.25,
        Math.abs(Number(candle.c) || 0) * 0.00025
      );
      const message = (isLong
        ? "🟢 LONG • скрытая бычья дивергенция"
        : "🔴 SHORT • скрытая медвежья дивергенция") +
        (isLong
          ? " • цена: более высокий минимум, RSI: более низкий минимум"
          : " • цена: более низкий максимум, RSI: более высокий максимум") +
        " • RSI " + details.previousRsi.toFixed(2) + " → " + details.currentRsi.toFixed(2) +
        " • " + pair + " • " + tf;
      emit("scalping", pair, tf, candle, hiddenDivergence.direction, Number(candle.c),
        label, message, id, zoneRadius, "hidden-divergence", details);
    }

    const bos = detectBos(bars);
    if (bos && cfg.bosEnabled && cfg.bosAlerts) {
      const pivotId = ["bos", pair, normalizeTf(tf), bos.direction, bos.pivotTs].join("|");
      const bosZoneRadius=Math.max((averageTrueRange(bars,14)||0)*1.25,Math.abs(Number(candle.c)||0)*.00025);
      emit("bos", pair, tf, candle, bos.direction, bos.level, bos.label,
        (bos.direction === "LONG" ? "🟢 " : "🔴 ") + bos.label + " • пробой " +
        bos.level.toFixed(6) + " • " + pair + " • " + tf, pivotId, bosZoneRadius);
    }

    if (cfg.volumeRsiEnabled && volumeSpike) {
      const candidates = [];
      if (rsiLong) candidates.push("LONG");
      if (rsiShort) candidates.push("SHORT");
      candidates.forEach((direction) => {
        if (cfg.requireBos && (!bos || bos.direction !== direction)) return;
        if (mergeRsiRepeat(pair, tf, candle, direction)) return;
        const id = ["volume-rsi", pair, normalizeTf(tf), candleTs, direction].join("|");
        const text = (direction === "LONG" ? "⚡ LONG" : "⚡ SHORT") +
          " • Volume ×" + (volume / volumes).toFixed(2) +
          " + RSI " + Number(currentRsi).toFixed(1) +
          (cfg.requireBos ? " + BOS" : "") + " • " + pair + " • " + tf;
        const emitted = emit("scalping", pair, tf, candle, direction, Number(candle.c),
          cfg.requireBos ? "VOL+RSI+BOS" : "VOL+RSI", text, id);
        if (emitted) startRsiCluster(pair, tf, candle, direction, Number(candle.c), bars, emitted);
      });
    }

    state.processed[scopeKey] = candleTs;
    saveState();
    updateStatus();
  }

  async function poll() {
    if (polling || !cfg.enabled) return;
    const target = getTargets();
    if (!target.pairs.length || !window.OKXSignalApp ||
        typeof window.OKXSignalApp.fetchCandles !== "function") {
      lastPollError = !target.pairs.length ? "Не выбраны пары для проверки" : "Функция загрузки свечей недоступна";
      lastPollSummary = "";
      updateStatus();
      return;
    }
    polling = true;
    try {
      const limit = Math.max(100, cfg.volumePeriod + 1, cfg.rsiLength + 1, cfg.swingLength * 2 + 3);
      const results = await Promise.allSettled(target.targets.map(async (item) => {
        const pair = item.pair, tf = item.tf;
        try {
          const bars = await window.OKXSignalApp.fetchCandles(pair, tf, limit);
          if (!Array.isArray(bars) || !bars.length) throw new Error("OKX вернула пустой список свечей");
          evaluateBars(bars, pair, tf);
          return pair + " " + tf;
        } catch (error) {
          const message = error && error.message ? error.message : String(error || "ошибка загрузки");
          throw new Error(pair + " " + tf + ": " + message);
        }
      }));
      const succeeded = results.filter((item) => item.status === "fulfilled").length;
      const failed = results.filter((item) => item.status === "rejected");
      lastPollSummary = results.map((item, index) => {
        const targetItem = target.targets[index];
        const symbol = targetItem.pair.replace("-USDT-SWAP", "");
        return symbol + " " + targetItem.tf + " " + (item.status === "fulfilled" ? "✓" : "✕");
      }).join(" · ") + " (" + succeeded + "/" + target.targets.length + ")";
      if (succeeded > 0) lastCheckAt = Date.now();
      lastPollError = failed.length
        ? failed.map((item, index) => {
            const reason = item.reason && item.reason.message ? item.reason.message : String(item.reason || "ошибка");
            return reason;
          }).slice(0, 3).join("; ")
        : "";
      updateStatus();
    } finally {
      polling = false;
    }
  }

  function renderHistory() {
    const countNode = $("stHistoryCount");
    if (countNode) countNode.textContent = "Журнал скальпинга · " + history.length + " / 500";
    if (!historyNode) return;
    historyNode.replaceChildren();

    const entries = history.slice().reverse();
    if (!entries.length) {
      const empty = document.createElement("div");
      empty.className = "st-empty";
      empty.textContent = "Сигналов пока нет. Журнал заполнится после закрытия первой подходящей свечи.";
      historyNode.appendChild(empty);
      return;
    }

    const formatDateTime = (value) => Number(value) > 0
      ? new Date(Number(value)).toLocaleString("ru-RU", {
          day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
        })
      : "—";

    entries.forEach((entry) => {
      const row = document.createElement("div");
      row.className = "st-history-row " + (entry.direction === "LONG" ? "is-long" : "is-short");

      const timeCell = document.createElement("div");
      timeCell.className = "st-history-cell st-time";
      const candleTime = document.createElement("time");
      candleTime.textContent = formatDateTime(entry.ts);
      candleTime.title = "Время закрытия сигнальной свечи";
      const capturedTime = document.createElement("small");
      capturedTime.textContent = "Зафиксирован: " + formatDateTime(entry.signalTs);
      capturedTime.title = "Фактическое время обнаружения сигнала приложением";
      timeCell.append(candleTime, capturedTime);

      const pairCell = document.createElement("div");
      pairCell.className = "st-history-cell st-history-pair";
      pairCell.textContent = (entry.pair || "—") + " · " + (entry.tf || "—");

      const sourceCell = document.createElement("div");
      sourceCell.className = "st-history-cell st-history-source";
      sourceCell.textContent = entry.kind === "bos" ? "BOS" :
        String(entry.label || "").startsWith("HIDDEN-") ? "Скрытая дивергенция" :
        entry.kind === "scalping" ? "Volume + RSI" :
        entry.kind === "rsi-repeat" ? "RSI · повтор" : String(entry.kind || "—");

      const directionCell = document.createElement("div");
      directionCell.className = "st-history-cell st-history-direction " +
        (entry.direction === "LONG" ? "is-long" : "is-short");
      directionCell.textContent = entry.direction || "—";

      const priceCell = document.createElement("div");
      priceCell.className = "st-history-cell st-history-price";
      priceCell.textContent = Number(entry.price) > 0
        ? Number(entry.price).toLocaleString("ru-RU", { maximumFractionDigits: 8 })
        : "—";

      const detail = document.createElement("div");
      detail.className = "st-history-detail";
      const mergedCount = Number(entry.mergedCount) || 0;
      const situationText=entry.situationId
        ? " · Торговая ситуация: "+(entry.situationLabel||"VP POC / BOS")+
          (entry.mergedIntoSituation?" · добавлено к группе":"")+" · событий: "+(Number(entry.situationEventCount)||1)
        : "";
      const divergenceDetails = entry.details
        ? " · Pivot: " + Number(entry.details.previousPivotPrice).toLocaleString("ru-RU", { maximumFractionDigits: 8 }) +
          " → " + Number(entry.details.currentPivotPrice).toLocaleString("ru-RU", { maximumFractionDigits: 8 }) +
          " · RSI: " + Number(entry.details.previousRsi).toFixed(2) +
          " → " + Number(entry.details.currentRsi).toFixed(2)
        : "";
      detail.textContent = (entry.message || "") + divergenceDetails + situationText +
        (mergedCount ? " · Объединено повторов в этой ситуации: " + mergedCount : "");

      row.append(timeCell, pairCell, sourceCell, directionCell, priceCell, detail);
      historyNode.appendChild(row);
    });
  }

  function updateStatus() {
    const target = getTargets();
    const baseStatus = !cfg.enabled ? "Выключено" :
      !target.targets.length ? (cfg.scope === "alerts" ? "Выбери пары в разделе «Алерты»" : cfg.scope === "multi" ? "Заполни и включи позиции" : "Нет выбранной пары") :
      "Активно • " + target.targets.length + " позиций • " + target.targets.map(item => item.pair.replace("-USDT-SWAP", "") + " " + item.tf).join(" · ");
    const formatTime = (value) => Number(value) > 0
      ? new Date(Number(value)).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
      : "—";
    const lastSignal = history.length
      ? new Date(Number(history[history.length - 1].signalTs || history[history.length - 1].ts)).toLocaleString("ru-RU", {
          day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
        })
      : "—";
    const status = baseStatus +
      "\nУспешная проверка: " + formatTime(lastCheckAt) +
      (lastPollSummary ? "\nРезультат опроса: " + lastPollSummary : "") +
      (lastPollError ? "\nОшибка проверки: " + lastPollError : "") +
      " • Сигналов в журнале: " + history.length + " / 500" +
      "\nОбъединено RSI-повторов: " + (Number(state.rsiClusterSuppressed) || 0) +
      "\nПоследний сигнал: " + lastSignal;
    if (statusNode) statusNode.textContent = status;
    const button = $("scalpTriggerButton");
    if (button) {
      button.title = baseStatus + " • Сигналов в журнале: " + history.length + " / 500";
      button.classList.toggle("is-active", !!cfg.enabled);
    }
    const journalButton = $("scalpJournalButton");
    if (journalButton) {
      journalButton.title = "Журнал скальпинга • " + history.length + " / 500 событий";
      journalButton.classList.toggle("has-signal", history.length > 0);
    }
    const scopeLabel = $("stScopeDescription");
    if (scopeLabel) scopeLabel.textContent = target.label + " · " + (target.targets.length ? target.targets.map(item => item.pair.replace("-USDT-SWAP", "") + " " + item.tf).join(" · ") : "позиции не выбраны");
  }

  function syncControls() {
    const fields = {
      stEnabled: "enabled", stScope: "scope", stVolumeRsiEnabled: "volumeRsiEnabled",
      stVolumePeriod: "volumePeriod", stVolumeMultiplier: "volumeMultiplier",
      stRsiLength: "rsiLength", stRsiOversold: "rsiOversold", stRsiOverbought: "rsiOverbought",
      stRsiClusterAtr: "rsiClusterAtrMultiplier", stGroupSignals: "groupSignals",
      stHiddenDivergenceEnabled: "hiddenDivergenceEnabled",
      stHiddenDivergenceMinRsiDelta: "hiddenDivergenceMinRsiDelta",
      stBosEnabled: "bosEnabled", stBosAlerts: "bosAlerts", stSwingLength: "swingLength",
      stRequireBos: "requireBos", stLongEnabled: "longEnabled", stShortEnabled: "shortEnabled",
      stSoundEnabled: "soundEnabled", stCooldown: "cooldownSeconds"
    };
    Object.entries(fields).forEach(([id, key]) => {
      const el = $(id);
      if (!el) return;
      if (el.type === "checkbox") el.checked = !!cfg[key];
      else el.value = String(cfg[key]);
    });
    cfg.slots.forEach((slot, index) => {
      const pair = $("stSlotPair" + (index + 1)), tf = $("stSlotTf" + (index + 1)), enabled = $("stSlotEnabled" + (index + 1));
      if (pair) populatePairSelect(pair, slot.pair);
      if (tf) tf.value = slot.tf;
      if (enabled) enabled.checked = !!slot.enabled;
    });
    const slotsWrap = $("stSlots");
    if (slotsWrap) slotsWrap.hidden = cfg.scope !== "multi";
    updateStatus();
  }

  function buildModal() {
    if ($("scalpingTriggerModal")) return;
    modal = document.createElement("div");
    modal.id = "scalpingTriggerModal";
    modal.className = "st-backdrop";
    modal.hidden = true;
    modal.innerHTML =
      '<section class="st-window" role="dialog" aria-modal="true" aria-labelledby="stTitle">' +
        '<header class="st-header"><div><h2 id="stTitle">⚡ Scalping Trigger · Volume + RSI + BOS</h2>' +
          '<p>Отдельный модуль. Сигналы рассчитываются только по закрытым свечам.</p></div>' +
          '<button type="button" id="stClose" aria-label="Закрыть окно">✕</button></header>' +
        '<div class="st-body">' +
          '<label class="st-main-toggle"><input id="stEnabled" type="checkbox"> Включить мониторинг и алерты</label>' +
          '<div class="st-scope"><label>Откуда брать пары и таймфрейм<select id="stScope"><option value="chart">Текущая пара и ТФ графика</option><option value="alerts">Список пар и ТФ из раздела «Алерты»</option><option value="multi">До 3 независимых позиций</option></select></label>' +
          '<div id="stScopeDescription" class="st-hint"></div><div id="stSlots" class="st-slots" hidden>' +
          '<div class="st-slot"><label><input id="stSlotEnabled1" type="checkbox"> Позиция 1</label><select id="stSlotPair1"><option value="">Выбрать из избранного…</option></select><select id="stSlotTf1"><option>1m</option><option>5m</option><option>15m</option><option>30m</option><option>1h</option><option>4h</option><option>1d</option></select></div>' +
          '<div class="st-slot"><label><input id="stSlotEnabled2" type="checkbox"> Позиция 2</label><select id="stSlotPair2"><option value="">Выбрать из избранного…</option></select><select id="stSlotTf2"><option>1m</option><option>5m</option><option>15m</option><option>30m</option><option>1h</option><option>4h</option><option>1d</option></select></div>' +
          '<div class="st-slot"><label><input id="stSlotEnabled3" type="checkbox"> Позиция 3</label><select id="stSlotPair3"><option value="">Выбрать из избранного…</option></select><select id="stSlotTf3"><option>1m</option><option>5m</option><option>15m</option><option>30m</option><option>1h</option><option>4h</option><option>1d</option></select></div>' +
          '<p class="st-hint st-wide">Пары выбираются из сохранённых списков избранного. При первом включении режима до трёх позиций автоматически заполняются избранными парами; для каждой можно настроить свой таймфрейм.</p></div></div>' +
          '<div class="st-grid">' +
            '<section class="st-card"><label class="st-check"><input id="stVolumeRsiEnabled" type="checkbox"> <b>Volume + RSI</b></label>' +
              '<div class="st-fields"><label>Период объёма<input id="stVolumePeriod" type="number" min="2" max="200"></label>' +
              '<label>Всплеск, множитель ×<input id="stVolumeMultiplier" type="number" min="1" max="20" step=".1"></label>' +
              '<label>RSI период<input id="stRsiLength" type="number" min="2" max="100"></label>' +
              '<label>Уровни RSI<input id="stRsiOversold" type="number" min="1" max="49"> / <input id="stRsiOverbought" type="number" min="51" max="99"></label>' +
              '<label>Зона объединения повторов, ATR ×<input id="stRsiClusterAtr" type="number" min="0.25" max="3" step="0.25"></label></div>' +
              '<label class="st-check st-wide"><input id="stGroupSignals" type="checkbox"> <b>Объединять повторные сигналы</b></label>' +
              '<p class="st-hint">Включено: повторные Volume + RSI в одной ценовой области объединяются до возврата RSI в нейтральную зону и выхода цены за границу области. Выключено: каждый сигнал фиксируется отдельно. BOS не группируется этой настройкой.</p>' +
              '<p class="st-hint">LONG: всплеск объёма + RSI ≤ нижней зоны или выход вверх через неё. SHORT: всплеск объёма + RSI ≥ верхней зоны или выход вниз через неё.</p></section>' +
            '<section class="st-card"><label class="st-check"><input id="stBosEnabled" type="checkbox"> <b>BOS · слом микроструктуры</b></label>' +
              '<div class="st-fields"><label>Размер swing (свечей слева/справа)<input id="stSwingLength" type="number" min="1" max="20"></label>' +
              '<label class="st-check"><input id="stBosAlerts" type="checkbox"> Отдельные алерты BOS</label>' +
              '<label class="st-check st-wide"><input id="stRequireBos" type="checkbox"> Требовать BOS в ту же сторону для сигнала Volume + RSI</label></div>' +
              '<p class="st-hint">BOS LONG — закрытие выше последнего подтверждённого swing high. BOS SHORT — закрытие ниже swing low. Pivot подтверждается после указанного числа свечей справа, без перерисовки.</p></section>' +
            '<section class="st-card"><label class="st-check"><input id="stHiddenDivergenceEnabled" type="checkbox"> <b>Скрытая дивергенция</b></label>' +
              '<div class="st-fields"><label>Минимальная разница RSI<input id="stHiddenDivergenceMinRsiDelta" type="number" min="0" max="25" step="0.5"></label></div>' +
              '<p class="st-hint">LONG: цена формирует более высокий минимум, RSI — более низкий. SHORT: цена формирует более низкий максимум, RSI — более высокий. Алерт появится после закрытия свечей, подтверждающих второй swing. Модель работает отдельно от Volume + RSI и BOS.</p></section>' +
          '</div>' +
          '<section class="st-card st-direction"><b>Направления и уведомления</b><div class="st-inline">' +
            '<label class="st-check"><input id="stLongEnabled" type="checkbox"> LONG</label>' +
            '<label class="st-check"><input id="stShortEnabled" type="checkbox"> SHORT</label>' +
            '<label class="st-check"><input id="stSoundEnabled" type="checkbox"> Звук</label>' +
            '<label>Антиспам, сек<input id="stCooldown" type="number" min="1" max="86400"></label>' +
          '</div><button id="stTestSound" class="st-test-sound" type="button">Проверить звук LONG / SHORT</button></section>' +
          '<div id="stStatus" class="st-status">Подготовка…</div>' +
          '<p class="st-footnote">Маркеры появятся на основном графике выбранной пары и таймфрейма. Двойной щелчок по маркеру удаляет его, как и другие маркеры алертов. Этот модуль не меняет Telegram-правила, основной COMBO, Live или тестер.</p>' +
        '</div></section>';
    document.body.appendChild(modal);
    statusNode = $("stStatus");
    syncControls();

    $("stClose").onclick = closeModal;
    const testSoundButton = $("stTestSound");
    if (testSoundButton) testSoundButton.addEventListener("click", async () => {
      const defaultLabel = "Проверить звук LONG / SHORT";
      testSoundButton.disabled = true;
      try {
        await ensureAudio();
        const longPlayed = await tone("LONG", true);
        await new Promise(resolve => window.setTimeout(resolve, 520));
        const shortPlayed = await tone("SHORT", true);
        if (!longPlayed || !shortPlayed) throw new Error("Не удалось воспроизвести оба тестовых сигнала");
        testSoundButton.textContent = "✓ LONG / SHORT воспроизведены";
      } catch (error) {
        console.warn("Scalping sound test failed:", error);
        testSoundButton.textContent = "⚠️ Проверь звук браузера";
      }
      window.setTimeout(() => {
        if (testSoundButton.isConnected) testSoundButton.textContent = defaultLabel;
        testSoundButton.disabled = false;
      }, 2500);
    });
    modal.addEventListener("click", (event) => { if (event.target === modal) closeModal(); });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        if (journalModal && !journalModal.hidden) closeJournalModal();
        if (modal && !modal.hidden) closeModal();
      }
    });

    const fieldMap = {
      stEnabled: ["enabled", (v) => v],
      stScope: ["scope", (v) => ["alerts", "multi"].includes(v) ? v : "chart"],
      stVolumeRsiEnabled: ["volumeRsiEnabled", (v) => v],
      stVolumePeriod: ["volumePeriod", (v) => clamp(Math.round(Number(v) || 20), 2, 200)],
      stVolumeMultiplier: ["volumeMultiplier", (v) => clamp(Number(v) || 2, 1, 20)],
      stRsiLength: ["rsiLength", (v) => clamp(Math.round(Number(v) || 14), 2, 100)],
      stRsiOversold: ["rsiOversold", (v) => clamp(Math.round(Number(v) || 30), 1, 49)],
      stRsiOverbought: ["rsiOverbought", (v) => clamp(Math.round(Number(v) || 70), 51, 99)],
      stRsiClusterAtr: ["rsiClusterAtrMultiplier", (v) => clamp(Number(v) || 1, 0.25, 3)],
      stHiddenDivergenceEnabled: ["hiddenDivergenceEnabled", (v) => v],
      stHiddenDivergenceMinRsiDelta: ["hiddenDivergenceMinRsiDelta", (v) => clamp(Number.isFinite(Number(v)) ? Number(v) : 2, 0, 25)],
      stGroupSignals: ["groupSignals", (v) => v],
      stBosEnabled: ["bosEnabled", (v) => v],
      stBosAlerts: ["bosAlerts", (v) => v],
      stSwingLength: ["swingLength", (v) => clamp(Math.round(Number(v) || 3), 1, 20)],
      stRequireBos: ["requireBos", (v) => v],
      stLongEnabled: ["longEnabled", (v) => v],
      stShortEnabled: ["shortEnabled", (v) => v],
      stSoundEnabled: ["soundEnabled", (v) => v],
      stCooldown: ["cooldownSeconds", (v) => clamp(Math.round(Number(v) || 60), 1, 86400)]
    };
    Object.entries(fieldMap).forEach(([id, tuple]) => {
      const el = $(id);
      el.addEventListener("change", () => {
        const value = el.type === "checkbox" ? el.checked : el.value;
        cfg[tuple[0]] = tuple[1](value);
        if (id === "stGroupSignals") { state.rsiClusters = {}; saveState(); }
        if (id === "stScope" && cfg.scope === "multi" && !cfg.slots[0].pair) {
          const app = appState(); cfg.slots[0].pair = app && app.currentPair ? String(app.currentPair).replace("-USDT-SWAP", "") : "";
        }
        saveConfig();
        syncControls();
        if (id === "stSoundEnabled" && cfg.soundEnabled) unlockAudioFromGesture();
        if (id === "stEnabled" && cfg.enabled) poll();
        if (id === "stScope") poll();
      });
    });
    cfg.slots.forEach((slot, index) => {
      const pairInput = $("stSlotPair" + (index + 1)), tfInput = $("stSlotTf" + (index + 1)), enabledInput = $("stSlotEnabled" + (index + 1));
      [pairInput, tfInput, enabledInput].forEach(el => { if (!el) return; el.addEventListener("change", () => {
        slot.pair = pairInput.value.trim().toUpperCase(); slot.tf = normalizeTf(tfInput.value); slot.enabled = !!enabledInput.checked;
        saveConfig(); syncControls(); poll();
      }); });
    });
  }

  function buildJournalModal() {
    if ($("scalpingJournalModal")) {
      journalModal = $("scalpingJournalModal");
      historyNode = $("stHistoryList");
      renderHistory();
      return;
    }

    journalModal = document.createElement("div");
    journalModal.id = "scalpingJournalModal";
    journalModal.className = "st-backdrop st-journal-backdrop";
    journalModal.hidden = true;
    journalModal.innerHTML =
      '<section class="st-window st-journal-window" role="dialog" aria-modal="true" aria-labelledby="stJournalTitle">' +
        '<header class="st-header"><div><h2 id="stJournalTitle">📒 Журнал скальпинга</h2>' +
          '<p>Каждое событие записывается отдельно. Повторы RSI сохраняются, даже если маркер объединён с текущей торговой ситуацией.</p></div>' +
          '<button type="button" id="stJournalClose" aria-label="Закрыть журнал">✕</button></header>' +
        '<div class="st-body st-journal-body">' +
          '<section class="st-history st-journal-history" aria-label="История сигналов скальпинга">' +
            '<div class="st-history-head"><b id="stHistoryCount">Журнал скальпинга · 0 / 500</b><button type="button" id="stClearHistory">Очистить журнал</button></div>' +
            '<div class="st-history-columns" aria-hidden="true"><span>Свеча / фиксация</span><span>Пара / ТФ</span><span>Источник</span><span>Сигнал</span><span>Цена</span></div>' +
            '<div id="stHistoryList" class="st-history-list" role="log" aria-live="polite"></div>' +
          '</section>' +
          '<p class="st-footnote">Хранятся последние 500 событий. Время свечи и время фиксации показываются отдельно.</p>' +
        '</div></section>';
    document.body.appendChild(journalModal);
    historyNode = $("stHistoryList");
    renderHistory();

    $("stJournalClose").onclick = closeJournalModal;
    journalModal.addEventListener("click", (event) => {
      if (event.target === journalModal) closeJournalModal();
    });
    $("stClearHistory").onclick = () => {
      history = [];
      try { localStorage.setItem(STATE_KEY + "_history", "[]"); } catch (_) {}
      renderHistory();
      updateStatus();
    };
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && journalModal && !journalModal.hidden) closeJournalModal();
    });
  }

  function openJournalModal() {
    if (!journalModal) buildJournalModal();
    if (!journalModal) return;
    journalModal.hidden = false;
    document.body.classList.add("st-modal-open");
    renderHistory();
  }

  function closeJournalModal() {
    if (!journalModal) return;
    journalModal.hidden = true;
    if (!modal || modal.hidden) document.body.classList.remove("st-modal-open");
  }

  function addOpenButton() {
    const nav = $("quickAccessBar");
    if (!nav || $("scalpTriggerButton")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.id = "scalpTriggerButton";
    button.innerHTML = "⚡ <span>Скальпинг</span>";
    button.title = "Открыть Volume + RSI + BOS";
    button.onclick = openModal;
    const alertsButton = nav.querySelector('[data-quick-target="alertsPanel"]');
    if (alertsButton) alertsButton.insertAdjacentElement("afterend", button);
    else nav.appendChild(button);

    if (!$("scalpJournalButton")) {
      const journalButton = document.createElement("button");
      journalButton.type = "button";
      journalButton.id = "scalpJournalButton";
      journalButton.className = "scalp-journal-button";
      journalButton.innerHTML = "▤ <span>Журнал</span>";
      journalButton.title = "Открыть журнал сигналов скальпинга";
      journalButton.onclick = openJournalModal;
      button.insertAdjacentElement("afterend", journalButton);
    }
  }

  function openModal() {
    if (!modal) buildModal();
    if (!modal) return;
    modal.hidden = false;
    document.body.classList.add("st-modal-open");
    syncControls();
    renderHistory();
    poll();
  }

  function closeModal() {
    if (!modal) return;
    modal.hidden = true;
    if (!journalModal || journalModal.hidden) document.body.classList.remove("st-modal-open");
  }

  function injectCss() {
    if ($("scalpingTriggerCss")) return;
    const style = document.createElement("style");
    style.id = "scalpingTriggerCss";
    style.textContent =
      ".st-backdrop{position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.72);display:flex;align-items:center;justify-content:center;padding:16px}.st-backdrop[hidden]{display:none!important}.st-window{width:min(850px,100%);max-height:min(92vh,900px);overflow:hidden;background:#0b1118;border:1px solid #304154;border-radius:14px;box-shadow:0 24px 80px rgba(0,0,0,.55);color:#eaf0f6;display:flex;flex-direction:column}.st-header{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:16px 18px;border-bottom:1px solid #233142}.st-header h2{font-size:17px;margin:0 0 5px}.st-header p,.st-hint,.st-footnote{font-size:11px;color:#91a0b1;line-height:1.5;margin:0}.st-header button,.st-history-head button{padding:6px 10px}.st-body{overflow:auto;padding:14px 18px 18px;display:grid;gap:12px}.st-main-toggle{font-weight:800;display:flex;align-items:center;gap:8px}.st-scope{display:grid;gap:5px;padding:9px 11px;background:#101925;border:1px solid #243244;border-radius:9px}.st-scope label,.st-fields>label{display:grid;gap:4px;color:#9caabd;font-size:11px}.st-scope select,.st-fields input,.st-inline input[type=number],.st-slot select{width:100%;min-width:0;padding:7px;border:1px solid #304154;border-radius:6px;background:#080e15;color:#eaf0f6}.st-slots{display:grid;gap:8px;margin-top:8px}.st-slot{display:grid;grid-template-columns:minmax(95px,.7fr) minmax(130px,1.5fr) minmax(75px,.6fr);gap:7px;align-items:center}.st-slot label{display:flex;align-items:center;gap:5px;color:#b7c5d4;font-size:11px}.st-slot input[type=checkbox]{width:auto;margin:0}.st-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}.st-card{padding:11px;border:1px solid #263547;border-radius:10px;background:#0e151e;min-width:0}.st-check{display:flex;gap:7px;align-items:center;font-size:12px}.st-check input,.st-main-toggle input{width:auto;margin:0}.st-fields{display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-top:10px}.st-fields .st-wide{grid-column:1/-1}.st-card .st-hint{margin-top:9px}.st-inline{display:flex;gap:14px;align-items:center;flex-wrap:wrap;margin-top:9px}.st-inline>label:last-child{display:flex;align-items:center;gap:8px;color:#9caabd;font-size:11px}.st-inline input[type=number]{width:110px}.st-test-sound{margin-top:10px;padding:7px 10px;border:1px solid #304154;border-radius:7px;background:#142333;color:#dce9f5;font-size:11px;cursor:pointer}.st-test-sound:disabled{opacity:.65;cursor:wait}.st-status{padding:9px 11px;border-radius:8px;background:#111d2a;border:1px solid #2c4560;color:#9acbff;font-size:11px;line-height:1.55;white-space:pre-line}.st-history{display:block!important;min-height:72px;border:1px solid #263547;border-radius:10px;overflow:hidden;background:#0b1118}.st-history-head{display:flex;align-items:center;justify-content:space-between;padding:9px 11px;background:#101925;font-size:12px}.st-history-head button{font-size:10px}.st-history-columns,.st-history-row{display:grid;grid-template-columns:minmax(120px,1.35fr) minmax(120px,1.2fr) minmax(105px,1fr) minmax(76px,.65fr) minmax(90px,.8fr);gap:8px;align-items:center}.st-history-columns{padding:7px 10px;background:#0c141e;color:#8998a9;font-size:10px}.st-history-list{display:block;max-height:260px;overflow:auto}.st-history-row{padding:8px 10px;border-top:1px solid #202d3b;font-size:10px;line-height:1.35}.st-history-cell{min-width:0;overflow-wrap:anywhere}.st-history-row .st-time{display:grid;gap:2px}.st-history-row time{color:#d0dbe6;font-variant-numeric:tabular-nums}.st-history-row small{color:#718296;font-size:9px}.st-history-direction{font-weight:800}.st-history-row .st-history-direction.is-long{color:#48d99a}.st-history-row .st-history-direction.is-short{color:#ff7b84}.st-history-price{font-variant-numeric:tabular-nums;font-weight:700}.st-history-detail{grid-column:1/-1;color:#8998a9;font-size:9px;overflow-wrap:anywhere}.st-empty{padding:12px;color:#8998a9;font-size:11px}.st-footnote{padding:0 2px}.st-modal-open{overflow:hidden}#scalpTriggerButton.is-active{border-color:#6e5522;color:#ffd166}#scalpTriggerButton.has-signal{box-shadow:inset 0 -2px #ffd166}@media(max-width:650px){.st-backdrop{padding:0;align-items:stretch}.st-window{width:100%;max-height:100vh;height:100%;border-radius:0}.st-header{padding:13px}.st-header h2{font-size:14px}.st-body{padding:12px}.st-grid{grid-template-columns:1fr}.st-fields{grid-template-columns:1fr 1fr}.st-inline{gap:10px}.st-history-columns{display:none}.st-history-list{max-height:220px}.st-history-row{grid-template-columns:1fr 1fr;gap:6px 10px}.st-history-row .st-time{grid-column:1/-1}.st-slot{grid-template-columns:1fr 1fr}.st-slot label{grid-column:1/-1}}";
    document.head.appendChild(style);

    const journalStyle = document.createElement("style");
    journalStyle.id = "scalpingJournalCss";
    journalStyle.textContent =
      ".st-journal-backdrop{z-index:10060}.st-journal-window{width:min(1080px,100%)}.st-journal-body{gap:10px}.st-journal-history{min-height:160px}.st-journal-history .st-history-list{max-height:min(58vh,560px)}.st-journal-history .st-history-head{gap:10px}.st-journal-history .st-history-head button{white-space:nowrap}#scalpJournalButton.has-signal{border-color:#6e5522;color:#ffd166}@media(max-width:520px){.quick-access{grid-template-columns:repeat(6,minmax(0,1fr))}.quick-access button{font-size:10px;padding:7px 1px}.st-journal-window{width:100%}.st-journal-history .st-history-list{max-height:calc(100vh - 230px)}}";
    document.head.appendChild(journalStyle);
  }

  if (window.__OKX_SCALPING_TEST__) {
    const testMarkers = [];
    window.OKXSignalMarkers = {
      add(meta) {
        const marker = Object.assign({ id: "test-marker-" + testMarkers.length }, meta);
        testMarkers.push(marker);
        return { marker, merged: false };
      }
    };
    window.__OKXScalpingTest = {
      addHistory,
      mergeRsiRepeat,
      getHistory: () => history.slice(),
      getPersistedHistory: () => JSON.parse(localStorage.getItem(STATE_KEY + "_history") || "[]"),
      setHistory: (items) => { history = Array.isArray(items) ? items.slice() : []; },
      setState: (value) => { state = Object.assign({}, state, value || {}); },
      getState: () => JSON.parse(JSON.stringify(state)),
      setConfig: (value) => { cfg = Object.assign({}, cfg, value || {}); },
      setLocalStorage: (key, value) => localStorage.setItem(key, value),
      getTargets,
      normalizePair,
      favoritePairs,
      evaluateBars,
      averageVolume,
      rsiSeries,
      detectHiddenDivergence,
      poll,
      getMarkers: () => testMarkers.slice(),
      getLastCheckAt: () => lastCheckAt,
      getLastPollError: () => lastPollError,
      getLastPollSummary: () => lastPollSummary,
      setApp: (app) => { window.OKXSignalApp = app; }
    };
    return;
  }

  function start() {
    injectCss();
    addOpenButton();
    buildModal();
    buildJournalModal();
    updateStatus();
    poll();
    window.setInterval(poll, 15000);
    window.addEventListener("okx-markets-loaded", updateStatus);
    window.addEventListener("okx-alert-marker", () => {});
    document.addEventListener("pointerdown", unlockAudioFromGesture, true);
    document.addEventListener("keydown", unlockAudioFromGesture, true);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
