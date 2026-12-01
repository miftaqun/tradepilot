// Signal engine — pure functions, no I/O. Unit-testable.
//
// Strategy: EMA fast/slow crossover on the WHSK/USDT price series, with a
// realised-volatility guard that forces HOLD when the market is too wild.

export function emaSeries(values, period) {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function ema(values, period) {
  const s = emaSeries(values, period);
  return s.length ? s[s.length - 1] : null;
}

// Realised volatility: stdev of log returns over the window, in percent.
export function realizedVolatilityPct(prices, window) {
  if (prices.length < 3) return 0;
  const slice = prices.slice(-(window + 1));
  const returns = [];
  for (let i = 1; i < slice.length; i++) {
    if (slice[i - 1] > 0 && slice[i] > 0) {
      returns.push(Math.log(slice[i] / slice[i - 1]));
    }
  }
  if (returns.length < 2) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance =
    returns.reduce((a, b) => a + (b - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance) * 100;
}

// Decide BUY / SELL / HOLD from a price series.
// Returns { action, reason, emaFast, emaSlow, volatilityPct }.
export function computeSignal(prices, cfg) {
  const { emaFastPeriod, emaSlowPeriod, volatilityWindow, maxVolatilityPct } =
    cfg;
  const volatilityPct = realizedVolatilityPct(prices, volatilityWindow);

  if (prices.length < emaSlowPeriod + 2) {
    return {
      action: 'HOLD',
      reason: `insufficient data (${prices.length}/${emaSlowPeriod + 2} samples)`,
      emaFast: null,
      emaSlow: null,
      volatilityPct,
    };
  }

  const fast = emaSeries(prices, emaFastPeriod);
  const slow = emaSeries(prices, emaSlowPeriod);
  const n = prices.length;
  const fastNow = fast[n - 1];
  const slowNow = slow[n - 1];
  const fastPrev = fast[n - 2];
  const slowPrev = slow[n - 2];

  if (volatilityPct > maxVolatilityPct) {
    return {
      action: 'HOLD',
      reason: `volatility guard: ${volatilityPct.toFixed(2)}% > ${maxVolatilityPct}%`,
      emaFast: fastNow,
      emaSlow: slowNow,
      volatilityPct,
    };
  }

  if (fastPrev <= slowPrev && fastNow > slowNow) {
    return {
      action: 'BUY',
      reason: `bullish EMA crossover (fast ${fastNow.toFixed(6)} > slow ${slowNow.toFixed(6)})`,
      emaFast: fastNow,
      emaSlow: slowNow,
      volatilityPct,
    };
  }
  if (fastPrev >= slowPrev && fastNow < slowNow) {
    return {
      action: 'SELL',
      reason: `bearish EMA crossover (fast ${fastNow.toFixed(6)} < slow ${slowNow.toFixed(6)})`,
      emaFast: fastNow,
      emaSlow: slowNow,
      volatilityPct,
    };
  }

  const trend = fastNow > slowNow ? 'uptrend' : fastNow < slowNow ? 'downtrend' : 'flat';
  return {
    action: 'HOLD',
    reason: `no crossover (${trend}: fast ${fastNow.toFixed(6)} vs slow ${slowNow.toFixed(6)})`,
    emaFast: fastNow,
    emaSlow: slowNow,
    volatilityPct,
  };
}
