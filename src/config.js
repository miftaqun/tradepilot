import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

// Normalize to canonical EIP-55 form (some published addresses carry a
// stale checksum casing; the 40 hex chars are what identify the contract).
const A = (addr) => ethers.getAddress(addr.toLowerCase());

const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';

// TradePilot configuration — HSK Chain testnet (chainId 133).
// All contract addresses below are the public HSKSwap V3 deployment on testnet.
export const CONFIG = {
  chainId: 133,
  rpcUrl: process.env.HSK_TESTNET_RPC || 'https://testnet.hsk.xyz',
  explorerBase: 'https://testnet-explorer.hskchain.net',

  addresses: {
    factory: A('0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0'),
    router: A('0xa6914E66690c6794244B5f66a09eAEbf66254237'), // SwapRouter02
    quoter: A('0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC'), // QuoterV2
    whsk: A('0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6'),
    usdt: A('0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F'),
    pool: A('0xFF2B7E501c870980bF5641b4a70d0f9FB0F6f6Ab'),
    poolFee: 500,
  },

  // Path to a JSON key file: { "address": "0x...", "private_key": "<hex>" }.
  // Only needed for --live mode. Never commit this file.
  keyFile: process.env.TRADEPILOT_KEY_FILE || '',

  strategy: {
    emaFastPeriod: 5,
    emaSlowPeriod: 20,
    volatilityWindow: 20,
    maxVolatilityPct: 8, // signal engine stands aside above this realised volatility
    historySize: 500, // ring buffer capacity (price samples)
    pollIntervalMs: 15_000,
  },

  risk: {
    maxPositionPct: 25, // max % of equity held as WHSK position
    tradeSizePct: 10, // target trade size, % of equity
    stopLossPct: 5, // exit position when unrealised loss reaches this %
    maxTradesPerHour: 6,
    maxDrawdownPct: 10, // halt trading when equity falls this % below its peak
    minTradeIntervalSec: 60,
    slippagePct: 1, // max slippage accepted on swaps
  },

  files: {
    priceLog: path.join(root, 'logs', 'prices.jsonl'),
    agentLog: path.join(root, 'logs', 'agent.jsonl'),
    stateFile: path.join(root, 'state', 'agent-state.json'),
  },
};

export function loadState() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG.files.stateFile, 'utf8'));
  } catch {
    return {
      position: { whskAmount: '0', entryPriceUsdt: 0, realizedPnlUsdt: 0 },
      risk: { tradeTimestamps: [], peakEquityUsdt: 0, halted: false },
      riskOverrides: {},
    };
  }
}

// Risk limits the agent loop actually uses: code defaults overlaid with any
// overrides the user set through the chat interface (state.riskOverrides).
// Unknown keys are dropped so a stray state entry cannot inject new fields.
export function effectiveRisk(state) {
  const overrides = (state && state.riskOverrides) || {};
  const out = { ...CONFIG.risk };
  for (const key of Object.keys(CONFIG.risk)) {
    if (typeof overrides[key] === 'number' && Number.isFinite(overrides[key])) {
      out[key] = overrides[key];
    }
  }
  return out;
}

export function saveState(state) {
  fs.mkdirSync(path.dirname(CONFIG.files.stateFile), { recursive: true });
  fs.writeFileSync(CONFIG.files.stateFile, JSON.stringify(state, null, 2));
}
