#!/usr/bin/env node
// TradePilot conversational interface.
//
//   node src/chat.js --ask "posisi"        one question, then exit
//   node src/chat.js                        interactive REPL (type "help", "exit")
//
// The chat is READ-ONLY on-chain: it samples the pool price and the tracked
// wallet's balances, recomputes the signal, and reports position / PnL /
// risk. It never loads a signing key and never broadcasts a trade. The only
// thing it writes is risk-parameter overrides into state/agent-state.json
// (validated, bounded, and logged), which the agent loop picks up via
// effectiveRisk(). The only supported pair is WHSK/USDT on HSKSwap V3.
import fs from 'node:fs';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { CONFIG, loadState, saveState, effectiveRisk } from './config.js';
import { logEvent } from './logger.js';
import { makeProvider, assertChain } from './contracts.js';
import { MarketWatcher } from './market.js';
import { computeSignal } from './signals.js';
import { PortfolioTracker } from './portfolio.js';

// Adjustable risk parameters: key -> { label, min, max, unit }.
// Bounds keep a chat typo from disabling the risk layer entirely.
export const CHAT_PARAMS = {
  tradeSizePct: { label: 'trade size', min: 1, max: 25, unit: '% of equity' },
  stopLossPct: { label: 'stop-loss', min: 1, max: 20, unit: '%' },
  maxPositionPct: { label: 'max position', min: 5, max: 50, unit: '% of equity' },
  maxTradesPerHour: { label: 'max trades/hour', min: 1, max: 12, unit: 'trades' },
  maxDrawdownPct: { label: 'max drawdown halt', min: 5, max: 30, unit: '%' },
  minTradeIntervalSec: { label: 'min trade interval', min: 30, max: 600, unit: 'seconds' },
};

// Aliases the user may type, in Indonesian or English.
const PARAM_ALIASES = {
  'trade size': 'tradeSizePct', 'tradesize': 'tradeSizePct', 'ukuran': 'tradeSizePct',
  'ukuran posisi': 'tradeSizePct', 'ukuran trade': 'tradeSizePct',
  'stop-loss': 'stopLossPct', 'stoploss': 'stopLossPct', 'stop loss': 'stopLossPct',
  'max position': 'maxPositionPct', 'maxposition': 'maxPositionPct', 'posisi maks': 'maxPositionPct',
  'posisi maksimal': 'maxPositionPct',
  'max trades': 'maxTradesPerHour', 'maxtrades': 'maxTradesPerHour',
  'frekuensi': 'maxTradesPerHour', 'frequency': 'maxTradesPerHour',
  'max drawdown': 'maxDrawdownPct', 'drawdown': 'maxDrawdownPct',
  'interval': 'minTradeIntervalSec', 'jeda': 'minTradeIntervalSec',
};

export const PRESETS = {
  conservative: {
    tradeSizePct: 5, stopLossPct: 3, maxPositionPct: 15,
    maxTradesPerHour: 3, maxDrawdownPct: 5, minTradeIntervalSec: 120,
  },
  balanced: {
    tradeSizePct: 10, stopLossPct: 5, maxPositionPct: 25,
    maxTradesPerHour: 6, maxDrawdownPct: 10, minTradeIntervalSec: 60,
  },
  aggressive: {
    tradeSizePct: 20, stopLossPct: 8, maxPositionPct: 40,
    maxTradesPerHour: 10, maxDrawdownPct: 15, minTradeIntervalSec: 30,
  },
};

const PRESET_ALIASES = {
  konservatif: 'conservative', conservative: 'conservative', aman: 'conservative',
  seimbang: 'balanced', balanced: 'balanced', normal: 'balanced',
  agresif: 'aggressive', aggressive: 'aggressive', berani: 'aggressive',
};

function num(x, digits = 4) {
  return Number.isFinite(x) ? x.toFixed(digits) : 'n/a';
}

// Pure intent parser — no I/O, unit-tested.
export function parseChatInput(raw) {
  const text = (raw || '').trim();
  const lower = text.toLowerCase();
  if (!text) return { intent: 'empty' };
  if (/^(exit|quit|keluar|stop|berhenti)$/.test(lower)) return { intent: 'exit' };
  if (/^(help|bantuan|menu|perintah)$/.test(lower)) return { intent: 'help' };
  if (/(posisi|position|portfolio|portofolio|pnl|p&l|saldo|balance)/.test(lower)) {
    return { intent: 'position' };
  }
  if (/(harga|price|sinyal|signal)/.test(lower)) return { intent: 'signal' };
  if (/(risiko|risk|batas|limit)/.test(lower) && !/(ubah|set|atur|ganti|preset|mode)/.test(lower)) {
    return { intent: 'risk' };
  }
  if (/(aset|asset|pair|pasangan|target)/.test(lower)) return { intent: 'asset' };
  if (/^(status|ringkasan|summary|info)$/.test(lower)) return { intent: 'status' };

  const presetMatch = lower.match(/(?:preset|mode|gaya|profil)\s+([a-z]+)/)
    || lower.match(/^(konservatif|conservative|aman|seimbang|balanced|normal|agresif|aggressive|berani)$/);
  if (presetMatch) {
    const name = PRESET_ALIASES[presetMatch[1]];
    if (name) return { intent: 'preset', preset: name };
    return { intent: 'unknown', reason: `preset "${presetMatch[1]}" tidak dikenal (konservatif / seimbang / agresif)` };
  }

  const setMatch = lower.match(/(?:ubah|set|atur|ganti|change)\s+(.+?)\s+(?:jadi|ke|to|=)?\s*(-?[\d.]+)\s*%?$/);
  if (setMatch) {
    const key = PARAM_ALIASES[setMatch[1].trim()];
    if (!key) return { intent: 'unknown', reason: `parameter "${setMatch[1].trim()}" tidak dikenal` };
    return { intent: 'set', param: key, value: Number(setMatch[2]) };
  }

  return { intent: 'unknown', reason: 'tidak mengerti — ketik "help" untuk daftar perintah' };
}

export function validateParam(param, value) {
  const spec = CHAT_PARAMS[param];
  if (!spec) return { ok: false, reason: `parameter ${param} tidak dikenal` };
  if (!Number.isFinite(value)) return { ok: false, reason: 'nilainya harus angka' };
  if (value < spec.min || value > spec.max) {
    return { ok: false, reason: `${spec.label} harus ${spec.min}–${spec.max} ${spec.unit} (diminta ${value})` };
  }
  return { ok: true };
}

function fmtRisk(riskCfg) {
  return [
    `trade size ${riskCfg.tradeSizePct}% ekuitas`,
    `stop-loss ${riskCfg.stopLossPct}%`,
    `posisi maks ${riskCfg.maxPositionPct}% ekuitas`,
    `maks ${riskCfg.maxTradesPerHour} trade/jam`,
    `halt saat drawdown ${riskCfg.maxDrawdownPct}%`,
    `jeda min ${riskCfg.minTradeIntervalSec} detik`,
  ].join(' · ');
}

function seedHistory(watcher) {
  try {
    const lines = fs.readFileSync(CONFIG.files.priceLog, 'utf8').trim().split('\n');
    for (const line of lines.slice(-CONFIG.strategy.historySize)) {
      try {
        const row = JSON.parse(line);
        if (row.kind === 'price' && row.price > 0) watcher.history.push({ ts: row.ts, price: row.price });
      } catch { /* skip malformed lines */ }
    }
  } catch { /* no log yet */ }
}

async function buildContext() {
  const provider = makeProvider();
  await assertChain(provider); // hard gate: chainId must be 133
  const address = process.env.TRADEPILOT_ADDRESS;
  if (!address) {
    throw new Error('No address to track. Set TRADEPILOT_ADDRESS (chat is read-only; no key file is used).');
  }
  const state = loadState();
  const riskCfg = effectiveRisk(state);
  const watcher = new MarketWatcher(provider);
  await watcher.init();
  seedHistory(watcher);
  const sample = await watcher.sample();
  const tracker = new PortfolioTracker(provider, address, state.position);
  const portfolio = await tracker.refresh(sample.price);
  const signal = computeSignal(watcher.prices(), CONFIG.strategy);
  return { state, riskCfg, sample, portfolio, signal, watcher };
}

function answer(intent, ctx, deps = {
  save: saveState,
  log: (file, event) => logEvent(file, event),
}) {
  const { state, riskCfg, sample, portfolio, signal } = ctx;
  switch (intent.intent) {
    case 'help':
      return [
        'Perintah TradePilot chat:',
        '- posisi — saldo WHSK/USDT/HSK, ekuitas & PnL',
        '- harga / sinyal — harga pool + sinyal EMA terakhir',
        '- risiko — batas risiko yang aktif sekarang',
        '- ubah <parameter> <angka> — mis. "ubah trade size 5", "ubah stop-loss 3"',
        '- preset konservatif / seimbang / agresif — ganti selera risiko sekaligus',
        '- aset — pasangan yang didukung (hanya WHSK/USDT)',
        '- status — ringkasan semuanya · exit — keluar',
        'Chat ini hanya membaca chain & mengubah batas risiko. Tidak pernah trading.',
      ].join('\n');
    case 'position': {
      const entry = state.position.entryPriceUsdt || 0;
      const pnlNote = entry > 0
        ? `PnL belum terealisasi ${num(portfolio.unrealizedPnlPct, 2)}% (${num(portfolio.unrealizedPnlUsdt, 4)} USDT dari entry ${num(entry, 2)} USDT)`
        : 'harga entry tidak tercatat di state, jadi PnL vs entry tidak bisa dihitung (saldo on-chain di atas yang benar)';
      return [
        `Posisi ${portfolio.address}:`,
        `- WHSK ${num(portfolio.whskAmount, 6)} (≈ ${num(portfolio.positionValueUsdt, 4)} USDT)`,
        `- USDT ${num(portfolio.usdtAmount, 4)} · HSK ${num(portfolio.hskAmount, 4)} (gas)`,
        `- Ekuitas ${num(portfolio.equityUsdt, 4)} USDT @ harga ${num(sample.price, 2)} USDT/WHSK`,
        `- ${pnlNote}`,
        `- PnL terealisasi tercatat ${num(portfolio.realizedPnlUsdt, 4)} USDT`,
      ].join('\n');
    }
    case 'signal':
      return [
        `Harga WHSK/USDT ${num(sample.price, 2)} USDT (quote ${num(sample.quotePrice, 2)}), ${ctx.watcher.history.length} sampel harga tersimpan.`,
        `Sinyal: ${signal.action} — ${signal.reason}.`,
        `EMA cepat ${signal.emaFast === null ? 'n/a' : num(signal.emaFast, 4)} · EMA lambat ${signal.emaSlow === null ? 'n/a' : num(signal.emaSlow, 4)} · volatilitas ${num(signal.volatilityPct, 2)}%.`,
      ].join('\n');
    case 'risk':
      return `Batas risiko aktif: ${fmtRisk(riskCfg)}.${state.riskOverrides ? ' (sebagian diubah lewat chat)' : ' (default)'}`;
    case 'asset':
      return 'Pasangan yang didukung: WHSK/USDT di HSKSwap V3 (pool fee 500, testnet HSK chain 133). Tidak ada aset target lain — agen hanya trading pasangan ini.';
    case 'status': {
      const pos = answer({ intent: 'position' }, ctx);
      const sig = answer({ intent: 'signal' }, ctx);
      return `${pos}\n${sig}\nBatas risiko: ${fmtRisk(riskCfg)}.`;
    }
    case 'set': {
      const check = validateParam(intent.param, intent.value);
      if (!check.ok) return `Ditolak: ${check.reason}.`;
      const spec = CHAT_PARAMS[intent.param];
      const before = riskCfg[intent.param];
      state.riskOverrides = { ...(state.riskOverrides || {}), [intent.param]: intent.value };
      deps.save(state);
      deps.log(CONFIG.files.agentLog, {
        kind: 'chat-risk-change', param: intent.param,
        from: before, to: intent.value, via: 'chat',
      });
      return `OK: ${spec.label} diubah ${before} → ${intent.value} ${spec.unit}. Berlaku mulai siklus agen berikutnya.`;
    }
    case 'preset': {
      const values = PRESETS[intent.preset];
      state.riskOverrides = { ...(state.riskOverrides || {}), ...values };
      deps.save(state);
      deps.log(CONFIG.files.agentLog, {
        kind: 'chat-risk-change', preset: intent.preset, values, via: 'chat',
      });
      return `OK: preset ${intent.preset} aktif — ${fmtRisk(effectiveRisk(state))}.`;
    }
    case 'empty':
      return '';
    case 'exit':
      return null;
    default:
      return intent.reason || 'tidak mengerti — ketik "help" untuk daftar perintah';
  }
}

async function main() {
  const askIdx = process.argv.indexOf('--ask');
  const oneShot = askIdx >= 0 ? process.argv.slice(askIdx + 1).join(' ') : null;

  const ctx = await buildContext();

  if (oneShot) {
    const parsed = parseChatInput(oneShot);
    const out = answer(parsed, ctx);
    if (out) console.log(out);
    return;
  }

  console.log('TradePilot chat — ketik "help" untuk perintah, "exit" untuk keluar. (Read-only: tidak pernah trading.)');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'tradepilot> ' });
  rl.prompt();
  rl.on('line', async (line) => {
    const parsed = parseChatInput(line);
    if (parsed.intent === 'exit') { rl.close(); return; }
    try {
      // Re-read state each turn so risk changes made here are reflected.
      ctx.state = loadState();
      ctx.riskCfg = effectiveRisk(ctx.state);
      const out = answer(parsed, ctx);
      if (out) console.log(out);
    } catch (err) {
      console.log(`Error: ${err?.message || err}`);
    }
    rl.prompt();
  });
}

// Exported for tests: answer() is pure except for the injected deps.
export { answer };

// Only run the CLI when this file is executed directly, so tests can import
// the pure parser/validator functions without touching the network.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('fatal:', err?.message || err);
    process.exit(1);
  });
}
