#!/usr/bin/env node
// TradePilot demo trade — a small live round-trip on HSK Chain testnet
// (chainId 133 ONLY) through the same Executor the agent loop uses:
//
//   1. read balances
//   2. exact-amount approval for the sell
//   3. quote via QuoterV2 + eth_call simulation of the exact swap tx
//   4. broadcast the sell (WHSK → USDT) only if the simulation passed
//   5. same staged flow to buy part of the USDT back (USDT → WHSK)
//   6. read balances again and print a verifiable summary
//
// Amounts are deliberately tiny testnet amounts. Usage:
//   TRADEPILOT_KEY_FILE=<path> node scripts/demo-trade.js
import { CONFIG, loadState } from '../src/config.js';
import { logEvent } from '../src/logger.js';
import { makeProvider, assertChain } from '../src/contracts.js';
import { MarketWatcher } from '../src/market.js';
import { PortfolioTracker } from '../src/portfolio.js';
import { Executor } from '../src/executor.js';
import { loadWallet } from '../src/wallet.js';

const SELL_WHSK = 0.01; // WHSK sold into USDT
const BUY_BACK_FRACTION = 0.5; // share of the received USDT bought back

function showBalances(label, pf) {
  console.log(
    `${label}: HSK ${pf.hskAmount.toFixed(6)} · WHSK ${pf.whskAmount.toFixed(6)}` +
      ` · USDT ${pf.usdtAmount.toFixed(6)} · equity ≈ ${pf.equityUsdt.toFixed(4)} USDT`,
  );
}

async function stagedSwap(executor, side, amountIn) {
  const inSym = side === 'BUY' ? 'USDT' : 'WHSK';
  const outSym = side === 'BUY' ? 'WHSK' : 'USDT';
  console.log(`\n--- ${side}: ${amountIn} ${inSym} → ${outSym} ---`);
  const approval = await executor.ensureApproval(side, amountIn);
  console.log(
    approval.approvalTx
      ? `exact-amount approval broadcast: ${approval.approvalTx}`
      : 'allowance already sufficient — no approval needed',
  );
  const dry = await executor.dryRun(side, amountIn);
  console.log(
    `quote (QuoterV2): ${dry.amountIn} ${inSym} → ${dry.quotedOut} ${outSym}` +
      ` · min out after slippage guard: ${dry.minOut} ${outSym}`,
  );
  if (!dry.simulated) {
    throw new Error(`simulation failed — NOT broadcasting (${dry.simError})`);
  }
  console.log(
    `eth_call simulation of the exact swap tx: OK (simulated out ${dry.simulatedAmountOut} ${outSym}) — broadcasting`,
  );
  const result = await executor.swapOnly(side, amountIn);
  console.log(`swap broadcast: ${result.swapTx}`);
  console.log(`explorer: ${result.explorer} · block ${result.blockNumber}`);
  return result;
}

async function main() {
  const provider = makeProvider();
  await assertChain(provider); // hard gate: refuses anything but chain 133

  const wallet = loadWallet(provider);
  const account = wallet.address;
  const watcher = new MarketWatcher(provider);
  await watcher.init();
  const state = loadState();
  const tracker = new PortfolioTracker(provider, account, state.position);
  const executor = new Executor(provider, account, wallet);
  await executor.init();

  const sample = await watcher.sample(false);
  console.log(`TradePilot demo trade — account ${account}`);
  console.log(`pool price: ${sample.price.toFixed(4)} USDT per WHSK (HSKSwap V3, fee 500)`);
  const before = await tracker.refresh(sample.price);
  showBalances('balances before', before);
  if (before.whskAmount < SELL_WHSK) {
    throw new Error(`Insufficient WHSK: have ${before.whskAmount}, need ${SELL_WHSK}.`);
  }

  const sell = await stagedSwap(executor, 'SELL', SELL_WHSK);
  logEvent(null, { kind: 'demo_sell', ...sell });

  const buyAmount = Number((sell.quotedOut * BUY_BACK_FRACTION).toFixed(6));
  const buy = await stagedSwap(executor, 'BUY', buyAmount);
  logEvent(null, { kind: 'demo_buy', ...buy });

  const after = await tracker.refresh(sample.price);
  showBalances('balances after ', after);
  console.log('\nDemo round-trip complete — every broadcast was simulated first,');
  console.log('approvals were exact-amount only, and both swaps are verifiable');
  console.log('on the explorer links above.');
}

main().catch((err) => {
  console.error('fatal:', err?.message || err);
  process.exit(1);
});
