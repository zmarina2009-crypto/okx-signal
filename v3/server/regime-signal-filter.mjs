export function filterScalpingSignalsByMarketRegime(events, regime) {
  const signals = Array.isArray(events) ? events : [];
  const isHiddenDivergence = signal =>
    signal?.alertType === "hidden-divergence" || String(signal?.label || "").startsWith("HIDDEN-");

  // Hidden divergence is an independent continuation model. It must still be
  // delivered when the general regime classifier reports WAIT/FLAT, and it
  // must not be vetoed by the classifier's direction.
  if (regime?.blockSignals === true) return signals.filter(isHiddenDivergence);
  if (regime?.actionable === true && regime.direction) {
    return signals.filter(signal => isHiddenDivergence(signal) || signal.direction === regime.direction);
  }
  return signals;
}
