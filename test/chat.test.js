import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChatInput, validateParam, PRESETS, CHAT_PARAMS, answer } from '../src/chat.js';
import { effectiveRisk, CONFIG } from '../src/config.js';

// Fake context + injected deps: answer() never touches disk or network here.
function fakeCtx(overrides = {}) {
  const state = {
    position: { whskAmount: '0.04', entryPriceUsdt: 78, realizedPnlUsdt: 0 },
    risk: { tradeTimestamps: [], peakEquityUsdt: 7.78, halted: false },
    riskOverrides: {},
  };
  return {
    state,
    riskCfg: effectiveRisk(state),
    sample: { price: 78.08, quotePrice: 77.89 },
    portfolio: {
      address: '0xC4905aDB36c2EcBa11b589ff8Ce178D75D595A6b',
      hskAmount: 0.05, whskAmount: 0.04, usdtAmount: 4.65,
      positionValueUsdt: 3.12, equityUsdt: 7.78,
      entryPriceUsdt: 78, unrealizedPnlPct: 0.1, unrealizedPnlUsdt: 0.003,
      realizedPnlUsdt: 0,
    },
    signal: { action: 'HOLD', reason: 'no crossover', emaFast: 78.08, emaSlow: 78.08, volatilityPct: 0 },
    watcher: { history: [{ ts: 1, price: 78 }] },
    ...overrides,
  };
}

function fakeDeps() {
  const saved = [];
  const logged = [];
  return {
    deps: { save: (s) => saved.push(JSON.parse(JSON.stringify(s))), log: (_f, e) => logged.push(e) },
    saved, logged,
  };
}

test('answer() reports the on-chain position and PnL', () => {
  const ctx = fakeCtx();
  const out = answer({ intent: 'position' }, ctx, fakeDeps().deps);
  assert.match(out, /WHSK 0\.040000/);
  assert.match(out, /Ekuitas 7\.7800 USDT/);
  assert.match(out, /PnL belum terealisasi/);
});

test('answer() says entry PnL is unknown when the state has no entry price', () => {
  const ctx = fakeCtx();
  ctx.state.position.entryPriceUsdt = 0;
  ctx.portfolio.entryPriceUsdt = 0;
  const out = answer({ intent: 'position' }, ctx, fakeDeps().deps);
  assert.match(out, /tidak bisa dihitung/);
  assert.doesNotMatch(out, /PnL belum terealisasi 0\.00%/);
});

test('answer() applies a valid set and persists the override', () => {
  const ctx = fakeCtx();
  const { deps, saved, logged } = fakeDeps();
  const out = answer({ intent: 'set', param: 'tradeSizePct', value: 5 }, ctx, deps);
  assert.match(out, /OK: trade size diubah 10 → 5/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].riskOverrides.tradeSizePct, 5);
  assert.equal(logged[0].kind, 'chat-risk-change');
  assert.equal(effectiveRisk(saved[0]).tradeSizePct, 5);
});

test('answer() rejects an out-of-bounds set without persisting anything', () => {
  const ctx = fakeCtx();
  const { deps, saved, logged } = fakeDeps();
  const out = answer({ intent: 'set', param: 'tradeSizePct', value: 99 }, ctx, deps);
  assert.match(out, /Ditolak/);
  assert.equal(saved.length, 0);
  assert.equal(logged.length, 0);
});

test('answer() applies a preset and the agent would pick it up', () => {
  const ctx = fakeCtx();
  const { deps, saved } = fakeDeps();
  const out = answer({ intent: 'preset', preset: 'conservative' }, ctx, deps);
  assert.match(out, /OK: preset conservative aktif/);
  assert.equal(saved[0].riskOverrides.tradeSizePct, 5);
  assert.equal(effectiveRisk(saved[0]).maxPositionPct, 15);
});

test('position intent understands Indonesian and English', () => {
  assert.equal(parseChatInput('posisi').intent, 'position');
  assert.equal(parseChatInput('berapa PnL saya?').intent, 'position');
  assert.equal(parseChatInput('show my position').intent, 'position');
});

test('signal intent understands harga and signal', () => {
  assert.equal(parseChatInput('harga').intent, 'signal');
  assert.equal(parseChatInput('apa sinyalnya?').intent, 'signal');
});

test('risk and asset intents', () => {
  assert.equal(parseChatInput('risiko').intent, 'risk');
  assert.equal(parseChatInput('aset apa saja?').intent, 'asset');
  assert.equal(parseChatInput('help').intent, 'help');
  assert.equal(parseChatInput('exit').intent, 'exit');
});

test('set intent parses parameter aliases and numbers', () => {
  const parsed = parseChatInput('ubah trade size 5');
  assert.equal(parsed.intent, 'set');
  assert.equal(parsed.param, 'tradeSizePct');
  assert.equal(parsed.value, 5);
  const sl = parseChatInput('set stop-loss 3');
  assert.equal(sl.param, 'stopLossPct');
  assert.equal(sl.value, 3);
});

test('unknown parameter is reported, not silently applied', () => {
  const parsed = parseChatInput('ubah leverage 10');
  assert.equal(parsed.intent, 'unknown');
});

test('bounds reject values that would disable the risk layer', () => {
  assert.equal(validateParam('tradeSizePct', 0).ok, false);
  assert.equal(validateParam('tradeSizePct', 26).ok, false);
  assert.equal(validateParam('tradeSizePct', 10).ok, true);
  assert.equal(validateParam('stopLossPct', 0.5).ok, false);
  assert.equal(validateParam('maxTradesPerHour', 13).ok, false);
});

test('presets are ordered conservative < balanced < aggressive', () => {
  assert.ok(PRESETS.conservative.tradeSizePct < PRESETS.balanced.tradeSizePct);
  assert.ok(PRESETS.balanced.tradeSizePct < PRESETS.aggressive.tradeSizePct);
  assert.ok(PRESETS.conservative.maxPositionPct < PRESETS.aggressive.maxPositionPct);
  for (const preset of Object.values(PRESETS)) {
    for (const [key, value] of Object.entries(preset)) {
      assert.equal(validateParam(key, value).ok, true, `${key}=${value}`);
    }
  }
});

test('effectiveRisk merges chat overrides over defaults and drops unknown keys', () => {
  const merged = effectiveRisk({ riskOverrides: { tradeSizePct: 5, bogusKey: 99 } });
  assert.equal(merged.tradeSizePct, 5);
  assert.equal(merged.stopLossPct, CONFIG.risk.stopLossPct);
  assert.equal('bogusKey' in merged, false);
  const plain = effectiveRisk({});
  assert.deepEqual(plain, CONFIG.risk);
});

test('every chat param exists in the risk config', () => {
  for (const key of Object.keys(CHAT_PARAMS)) {
    assert.ok(key in CONFIG.risk, key);
  }
});
