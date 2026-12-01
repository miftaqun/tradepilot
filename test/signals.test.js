import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ema, realizedVolatilityPct, computeSignal } from '../src/signals.js';

const CFG = {
  emaFastPeriod: 5,
  emaSlowPeriod: 20,
  volatilityWindow: 20,
  maxVolatilityPct: 8,
};

test('ema of a constant series equals the constant', () => {
  assert.equal(ema([2, 2, 2, 2, 2], 3), 2);
});

test('ema tracks a rising series below the latest value', () => {
  const v = ema([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 5);
  assert.ok(v < 10 && v > 5, `ema=${v}`);
});

test('volatility of a flat series is zero', () => {
  assert.equal(realizedVolatilityPct(Array(30).fill(1.5), 20), 0);
});

test('volatility rises with wild swings', () => {
  const wild = Array.from({ length: 30 }, (_, i) => (i % 2 ? 2 : 0.5));
  assert.ok(realizedVolatilityPct(wild, 20) > 50);
});

test('insufficient data produces HOLD', () => {
  const s = computeSignal([1, 1.01, 1.02], CFG);
  assert.equal(s.action, 'HOLD');
  assert.match(s.reason, /insufficient data/);
});

test('sharp reversal down after a long rise produces a SELL crossover', () => {
  // Long gentle rise (fast EMA above slow), then a hard drop. Append drop
  // samples until the fast EMA crosses below the slow one — the signal on
  // that exact sample must be SELL.
  const prices = [];
  for (let i = 0; i < 60; i++) prices.push(100 + i * 0.5);
  let s = null;
  for (let i = 1; i <= 30; i++) {
    prices.push(130 - i * 2.2);
    s = computeSignal(prices, CFG);
    if (s.action === 'SELL') break;
  }
  assert.equal(s.action, 'SELL', JSON.stringify(s));
  assert.ok(s.emaFast < s.emaSlow);
});

test('volatility guard forces HOLD in a wild market', () => {
  const prices = [];
  let p = 100;
  for (let i = 0; i < 40; i++) {
    p *= i % 2 ? 1.35 : 0.72;
    prices.push(p);
  }
  const s = computeSignal(prices, CFG);
  assert.equal(s.action, 'HOLD');
  assert.match(s.reason, /volatility guard/);
});

test('steady uptrend without a fresh crossover is HOLD with trend reason', () => {
  const prices = Array.from({ length: 40 }, (_, i) => 100 + i);
  const s = computeSignal(prices, CFG);
  assert.equal(s.action, 'HOLD');
  assert.match(s.reason, /uptrend/);
});
