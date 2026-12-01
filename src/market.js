import fs from 'node:fs';
import { ethers } from 'ethers';
import { CONFIG, loadState } from './config.js';
import { logEvent } from './logger.js';
import { QUOTER_ABI, POOL_ABI, ERC20_ABI } from './contracts.js';

// Market watcher: polls the WHSK/USDT pool (slot0 + QuoterV2), keeps an
// in-memory ring buffer of prices and persists snapshots to a JSONL log.
export class MarketWatcher {
  constructor(provider) {
    this.provider = provider;
    this.pool = new ethers.Contract(CONFIG.addresses.pool, POOL_ABI, provider);
    this.quoter = new ethers.Contract(CONFIG.addresses.quoter, QUOTER_ABI, provider);
    this.whsk = new ethers.Contract(CONFIG.addresses.whsk, ERC20_ABI, provider);
    this.usdt = new ethers.Contract(CONFIG.addresses.usdt, ERC20_ABI, provider);
    this.history = []; // [{ ts, price }] price = USDT per WHSK (human units)
    this.meta = null; // token ordering + decimals, loaded once
  }

  async init() {
    const [token0, token1, whskDec, usdtDec] = await Promise.all([
      this.pool.token0(),
      this.pool.token1(),
      this.whsk.decimals(),
      this.usdt.decimals(),
    ]);
    const whskIsToken0 =
      token0.toLowerCase() === CONFIG.addresses.whsk.toLowerCase();
    this.meta = {
      token0,
      token1,
      whskIsToken0,
      whskDecimals: Number(whskDec),
      usdtDecimals: Number(usdtDec),
      token0Decimals: whskIsToken0 ? Number(whskDec) : Number(usdtDec),
      token1Decimals: whskIsToken0 ? Number(usdtDec) : Number(whskDec),
    };
    return this.meta;
  }

  // Price of WHSK in USDT (human units) derived from pool slot0.
  priceFromSlot0(sqrtPriceX96) {
    const { whskIsToken0, token0Decimals, token1Decimals } = this.meta;
    const sqrt = Number(sqrtPriceX96) / 2 ** 96;
    const rawPrice = sqrt * sqrt; // token1 per token0, raw units
    const humanPrice = rawPrice * 10 ** (token0Decimals - token1Decimals);
    // humanPrice is token1 per token0; convert to USDT per WHSK.
    return whskIsToken0 ? humanPrice : 1 / humanPrice;
  }

  async quote(amountInRaw, tokenIn, tokenOut) {
    const [amountOut] = await this.quoter.quoteExactInputSingle.staticCall({
      tokenIn,
      tokenOut,
      amountIn: amountInRaw,
      fee: CONFIG.addresses.poolFee,
      sqrtPriceLimitX96: 0,
    });
    return amountOut;
  }

  // One sample: slot0 price cross-checked with a 1 WHSK quoter quote.
  async sample(persist = true) {
    if (!this.meta) await this.init();
    const [slot0, liquidity] = await Promise.all([
      this.pool.slot0(),
      this.pool.liquidity(),
    ]);
    const price = this.priceFromSlot0(slot0.sqrtPriceX96);

    let quotePrice = null;
    try {
      const oneWhsk = 10n ** BigInt(this.meta.whskDecimals);
      const out = await this.quote(
        oneWhsk,
        CONFIG.addresses.whsk,
        CONFIG.addresses.usdt,
      );
      quotePrice = Number(out) / 10 ** this.meta.usdtDecimals;
    } catch {
      quotePrice = null; // quoter is a nice-to-have cross-check, slot0 is canonical
    }

    const row = {
      ts: new Date().toISOString(),
      price,
      quotePrice,
      tick: Number(slot0.tick),
      liquidity: liquidity.toString(),
    };
    this.history.push(row);
    if (this.history.length > CONFIG.strategy.historySize) this.history.shift();
    if (persist) {
      logEvent(CONFIG.files.priceLog, { kind: 'price', ...row });
    }
    return row;
  }

  prices() {
    return this.history.map((h) => h.price);
  }
}

// Load the persisted agent state helper for other modules.
export { loadState };
