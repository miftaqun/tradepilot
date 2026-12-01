#!/usr/bin/env node
// One-off live proof on HSK testnet (chainId 133 ONLY):
//   wrap a small amount of HSK → WHSK, swap WHSK → USDT, swap a little back.
// Every broadcast is preceded by an eth_call simulation of the exact tx.
// Amounts are deliberately tiny. Usage:
//   TRADEPILOT_KEY_FILE=<path> node scripts/live-proof.js
import { ethers } from 'ethers';
import { CONFIG } from '../src/config.js';
import { logEvent } from '../src/logger.js';
import { makeProvider, assertChain } from '../src/contracts.js';
import { MarketWatcher } from '../src/market.js';
import { PortfolioTracker } from '../src/portfolio.js';
import { Executor } from '../src/executor.js';
import { loadWallet } from '../src/wallet.js';
import { loadState } from '../src/config.js';

const WRAP_HSK = 0.05; // HSK to wrap
const SWAP_WHSK = 0.02; // WHSK to swap into USDT
const SWAP_BACK_USDT_FRACTION = 0.5; // share of received USDT swapped back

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
  const before = await tracker.refresh(sample.price);
  logEvent(null, { kind: 'proof_start', account, price: sample.price, before });

  if (before.hskAmount < WRAP_HSK) {
    throw new Error(
      `Insufficient test HSK: have ${before.hskAmount}, need ${WRAP_HSK} for the wrap step.`,
    );
  }

  // 1) Wrap HSK → WHSK (simulate the deposit call first).
  const wrapSim = await executor.simulate({
    to: CONFIG.addresses.whsk,
    data: executor.whsk.interface.encodeFunctionData('deposit', []),
    value: ethers.parseEther(String(WRAP_HSK)),
  }).catch((e) => {
    throw new Error(`wrap simulation failed: ${e?.shortMessage || e?.message}`);
  });
  void wrapSim;
  const wrapped = await executor.wrap(WRAP_HSK);
  logEvent(null, { kind: 'proof_wrap', ...wrapped });

  // 2) Swap WHSK → USDT (exact approval → quote + eth_call sim → broadcast).
  await executor.ensureApproval('SELL', SWAP_WHSK);
  const dry1 = await executor.dryRun('SELL', SWAP_WHSK);
  logEvent(null, { kind: 'proof_swap1_dry', ...dry1 });
  if (!dry1.simulated) throw new Error('swap 1 simulation failed — not broadcasting');
  const swap1 = await executor.swapOnly('SELL', SWAP_WHSK);
  logEvent(null, { kind: 'proof_swap1', ...swap1 });

  // 3) Swap part of the USDT back → WHSK, if the received amount allows.
  const received = swap1.quotedOut;
  const backAmount = received * SWAP_BACK_USDT_FRACTION;
  let swap2 = null;
  if (backAmount > 0.01) {
    await executor.ensureApproval('BUY', backAmount);
    const dry2 = await executor.dryRun('BUY', backAmount);
    logEvent(null, { kind: 'proof_swap2_dry', ...dry2 });
    if (!dry2.simulated) throw new Error('swap 2 simulation failed — not broadcasting');
    swap2 = await executor.swapOnly('BUY', backAmount);
    logEvent(null, { kind: 'proof_swap2', ...swap2 });
  }

  const after = await tracker.refresh(sample.price);
  logEvent(null, { kind: 'proof_done', after });
  console.log(
    JSON.stringify({ account, price: sample.price, wrapped, swap1, swap2, before, after }, null, 2),
  );
}

main().catch((err) => {
  console.error('fatal:', err?.message || err);
  process.exit(1);
});
