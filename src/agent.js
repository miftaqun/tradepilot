#!/usr/bin/env node
// TradePilot agent loop.
//
//   node src/agent.js --once           one watch → signal → risk → dry-run cycle
//   node src/agent.js --once --live    one cycle, live execution enabled
//   node src/agent.js [--live]         continuous mode (poll interval from config)
//
// DRY-RUN is the default: trades are quoted and simulated, never broadcast.
import fs from 'node:fs';
import { CONFIG, loadState, saveState, effectiveRisk } from './config.js';
import { logEvent } from './logger.js';
import { makeProvider, assertChain } from './contracts.js';
import { MarketWatcher } from './market.js';
import { computeSignal } from './signals.js';
import { RiskManager } from './risk.js';
import { PortfolioTracker } from './portfolio.js';
import { Executor } from './executor.js';
import { loadWallet, trackingAddress } from './wallet.js';

const args = new Set(process.argv.slice(2));
const LIVE = args.has('--live');
const ONCE = args.has('--once');

// Seed the watcher's ring buffer from the persisted price log so signals
// have history across restarts.
function seedHistory(watcher) {
  try {
    const lines = fs.readFileSync(CONFIG.files.priceLog, 'utf8').trim().split('\n');
    for (const line of lines.slice(-CONFIG.strategy.historySize)) {
      try {
        const row = JSON.parse(line);
        if (row.kind === 'price' && row.price > 0) {
          watcher.history.push({ ts: row.ts, price: row.price });
        }
      } catch { /* skip malformed lines */ }
    }
  } catch { /* no log yet */ }
}

async function cycle(ctx) {
  const { watcher, tracker, risk, executor, state, riskCfg } = ctx;

  const sample = await watcher.sample();
  const portfolio = await tracker.refresh(sample.price);
  const dd = risk.updateEquity(portfolio.equityUsdt);
  logEvent(CONFIG.files.agentLog, {
    kind: 'cycle',
    price: sample.price,
    quotePrice: sample.quotePrice,
    equityUsdt: portfolio.equityUsdt,
    positionValueUsdt: portfolio.positionValueUsdt,
    unrealizedPnlPct: portfolio.unrealizedPnlPct,
    drawdownPct: dd.drawdownPct,
    halted: dd.halted,
  });

  const signal = computeSignal(watcher.prices(), CONFIG.strategy);
  logEvent(CONFIG.files.agentLog, { kind: 'signal', ...signal });

  // Build a proposal: stop-loss first, then signal-driven trades.
  let proposal = null;
  if (risk.stopLossTriggered(portfolio)) {
    proposal = {
      side: 'SELL',
      amountUsdt: portfolio.positionValueUsdt,
      isStopLoss: true,
      why: `stop-loss: unrealised ${portfolio.unrealizedPnlPct.toFixed(2)}% <= -${riskCfg.stopLossPct}%`,
    };
  } else if (signal.action === 'BUY') {
    const target = (riskCfg.tradeSizePct / 100) * portfolio.equityUsdt;
    const amount = Math.min(target, portfolio.usdtAmount);
    if (amount > 0) {
      proposal = { side: 'BUY', amountUsdt: amount, why: signal.reason };
    }
  } else if (signal.action === 'SELL' && portfolio.whskAmount > 0) {
    proposal = {
      side: 'SELL',
      amountUsdt: portfolio.positionValueUsdt,
      why: signal.reason,
    };
  }

  if (!proposal) {
    logEvent(CONFIG.files.agentLog, {
      kind: 'decision',
      action: 'HOLD',
      reason: signal.reason,
    });
    saveState(state);
    return { action: 'HOLD', signal };
  }

  const verdict = risk.evaluate(proposal, portfolio);
  if (!verdict.approved) {
    logEvent(CONFIG.files.agentLog, {
      kind: 'decision',
      action: 'REJECTED',
      side: proposal.side,
      amountUsdt: proposal.amountUsdt,
      reasons: verdict.reasons,
    });
    saveState(state);
    return { action: 'REJECTED', reasons: verdict.reasons };
  }

  // Convert the USDT-denominated proposal into input-token units.
  const amountIn =
    proposal.side === 'BUY'
      ? proposal.amountUsdt
      : portfolio.whskAmount; // sell the whole position

  if (!LIVE) {
    const dry = await executor.dryRun(proposal.side, amountIn);
    logEvent(CONFIG.files.agentLog, {
      kind: 'decision',
      action: 'DRY_RUN',
      why: proposal.why,
      ...dry,
    });
    saveState(state);
    return { action: 'DRY_RUN', dry };
  }

  // Live: grant the exact-amount approval first so the pre-broadcast
  // simulation runs against the true on-chain state, then simulate the
  // exact swap, then broadcast it.
  await executor.ensureApproval(proposal.side, amountIn);
  const dry = await executor.dryRun(proposal.side, amountIn);
  if (!dry.simulated) {
    logEvent(CONFIG.files.agentLog, {
      kind: 'decision',
      action: 'ABORTED',
      side: proposal.side,
      reason: `pre-broadcast simulation failed: ${dry.simError}`,
    });
    saveState(state);
    return { action: 'ABORTED', dry };
  }
  const result = await executor.swapOnly(proposal.side, amountIn);
  const fillPrice =
    proposal.side === 'BUY'
      ? amountIn / (result.quotedOut || amountIn)
      : sample.price;
  tracker.applyFill({
    side: proposal.side,
    whskAmount: proposal.side === 'BUY' ? result.quotedOut : amountIn,
    priceUsdtPerWhsk: proposal.side === 'BUY' ? fillPrice : sample.price,
  });
  risk.recordTrade();
  logEvent(CONFIG.files.agentLog, {
    kind: 'decision',
    action: 'EXECUTED',
    why: proposal.why,
    ...result,
  });
  saveState(state);
  return { action: 'EXECUTED', result };
}

async function main() {
  const provider = makeProvider();
  await assertChain(provider); // hard gate: chainId must be 133

  const state = loadState();
  const watcher = new MarketWatcher(provider);
  await watcher.init();
  seedHistory(watcher);

  let signer = null;
  let account = trackingAddress();
  if (LIVE) {
    signer = loadWallet(provider);
    account = signer.address;
  }
  if (!account) {
    throw new Error(
      'No account to track. Set TRADEPILOT_ADDRESS (dry-run) or TRADEPILOT_KEY_FILE.',
    );
  }

  const tracker = new PortfolioTracker(provider, account, state.position);
  const riskCfg = effectiveRisk(state);
  const risk = new RiskManager(riskCfg, state.risk);
  const executor = new Executor(provider, account, signer);

  logEvent(CONFIG.files.agentLog, {
    kind: 'startup',
    mode: LIVE ? 'live' : 'dry-run',
    account,
    chainId: CONFIG.chainId,
    seededSamples: watcher.history.length,
  });

  const ctx = { watcher, tracker, risk, executor, state, riskCfg };
  if (ONCE) {
    const out = await cycle(ctx);
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  for (;;) {
    try {
      await cycle(ctx);
    } catch (err) {
      logEvent(CONFIG.files.agentLog, {
        kind: 'error',
        message: err?.shortMessage || err?.message || String(err),
      });
    }
    await new Promise((r) => setTimeout(r, CONFIG.strategy.pollIntervalMs));
  }
}

main().catch((err) => {
  console.error('fatal:', err?.message || err);
  process.exit(1);
});
