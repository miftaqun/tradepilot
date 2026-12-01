import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RiskManager } from '../src/risk.js';

const CFG = {
  maxPositionPct: 25,
  tradeSizePct: 10,
  stopLossPct: 5,
  maxTradesPerHour: 6,
  maxDrawdownPct: 10,
  minTradeIntervalSec: 60,
  slippagePct: 1,
};

function freshState() {
  return { tradeTimestamps: [], peakEquityUsdt: 0, halted: false };
}

function portfolio(overrides = {}) {
  return {
    equityUsdt: 1000,
    positionValueUsdt: 0,
    whskAmount: 0,
    usdtAmount: 1000,
    entryPriceUsdt: 0,
    unrealizedPnlPct: 0,
    ...overrides,
  };
}

test('a modest buy within all limits is approved', () => {
  const rm = new RiskManager(CFG, freshState());
  const v = rm.evaluate({ side: 'BUY', amountUsdt: 100 }, portfolio(), 1_000_000);
  assert.equal(v.approved, true, JSON.stringify(v));
});

test('buy that breaches the position cap is rejected', () => {
  const rm = new RiskManager(CFG, freshState());
  const v = rm.evaluate(
    { side: 'BUY', amountUsdt: 300 },
    portfolio({ positionValueUsdt: 100, whskAmount: 10 }),
    1_000_000,
  );
  assert.equal(v.approved, false);
  assert.ok(v.reasons.some((r) => r.includes('position limit')));
});

test('buy larger than the USDT balance is rejected', () => {
  const rm = new RiskManager(CFG, freshState());
  const v = rm.evaluate(
    { side: 'BUY', amountUsdt: 200 },
    portfolio({ usdtAmount: 150 }),
    1_000_000,
  );
  assert.equal(v.approved, false);
  assert.ok(v.reasons.some((r) => r.includes('insufficient USDT')));
});

test('sell with no position is rejected', () => {
  const rm = new RiskManager(CFG, freshState());
  const v = rm.evaluate({ side: 'SELL', amountUsdt: 10 }, portfolio(), 1_000_000);
  assert.equal(v.approved, false);
  assert.ok(v.reasons.some((r) => r.includes('no WHSK position')));
});

test('min trade interval is enforced', () => {
  const state = freshState();
  const rm = new RiskManager(CFG, state);
  const now = 10_000_000;
  rm.recordTrade(now);
  const v = rm.evaluate({ side: 'BUY', amountUsdt: 10 }, portfolio(), now + 30_000);
  assert.equal(v.approved, false);
  assert.ok(v.reasons.some((r) => r.includes('min trade interval')));
});

test('hourly trade cap is enforced', () => {
  const state = freshState();
  const rm = new RiskManager(CFG, state);
  const now = 10_000_000;
  for (let i = 0; i < CFG.maxTradesPerHour; i++) {
    state.tradeTimestamps.push(now - (i + 1) * 120_000);
  }
  const v = rm.evaluate({ side: 'BUY', amountUsdt: 10 }, portfolio(), now);
  assert.equal(v.approved, false);
  assert.ok(v.reasons.some((r) => r.includes('hourly trade cap')));
});

test('drawdown beyond the cap halts trading but stop-loss exits still pass the halt gate', () => {
  const state = freshState();
  const rm = new RiskManager(CFG, state);
  rm.updateEquity(1000);
  const info = rm.updateEquity(890); // -11% drawdown
  assert.equal(info.halted, true);

  const normal = rm.evaluate({ side: 'BUY', amountUsdt: 10 }, portfolio(), 20_000_000);
  assert.equal(normal.approved, false);
  assert.ok(normal.reasons.some((r) => r.includes('halted')));

  const stopLoss = rm.evaluate(
    { side: 'SELL', amountUsdt: 100, isStopLoss: true },
    portfolio({ positionValueUsdt: 100, whskAmount: 5, usdtAmount: 900 }),
    20_000_000,
  );
  assert.ok(!stopLoss.reasons.some((r) => r.includes('halted')));
});

test('stop-loss triggers only on an open losing position beyond the cap', () => {
  const rm = new RiskManager(CFG, freshState());
  assert.equal(
    rm.stopLossTriggered(portfolio({ whskAmount: 5, entryPriceUsdt: 10, unrealizedPnlPct: -6 })),
    true,
  );
  assert.equal(
    rm.stopLossTriggered(portfolio({ whskAmount: 5, entryPriceUsdt: 10, unrealizedPnlPct: -3 })),
    false,
  );
  assert.equal(
    rm.stopLossTriggered(portfolio({ whskAmount: 0, unrealizedPnlPct: -50 })),
    false,
  );
});
