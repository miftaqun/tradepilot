import { ethers } from 'ethers';
import { CONFIG } from './config.js';
import { ERC20_ABI } from './contracts.js';

// Portfolio tracker: reads on-chain balances and values them in USDT terms
// using the current pool price. Tracks position entry price and PnL; the
// position bookkeeping lives in the persisted agent state.
export class PortfolioTracker {
  // position: state.position = { whskAmount: string, entryPriceUsdt, realizedPnlUsdt }
  constructor(provider, address, position) {
    this.provider = provider;
    this.address = address;
    this.position = position;
    this.whsk = new ethers.Contract(CONFIG.addresses.whsk, ERC20_ABI, provider);
    this.usdt = new ethers.Contract(CONFIG.addresses.usdt, ERC20_ABI, provider);
    this.decimals = null;
  }

  async init() {
    const [w, u] = await Promise.all([
      this.whsk.decimals(),
      this.usdt.decimals(),
    ]);
    this.decimals = { whsk: Number(w), usdt: Number(u) };
  }

  async refresh(priceUsdtPerWhsk) {
    if (!this.decimals) await this.init();
    const [hskRaw, whskRaw, usdtRaw] = await Promise.all([
      this.provider.getBalance(this.address),
      this.whsk.balanceOf(this.address),
      this.usdt.balanceOf(this.address),
    ]);
    const hskAmount = Number(ethers.formatEther(hskRaw));
    const whskAmount = Number(
      ethers.formatUnits(whskRaw, this.decimals.whsk),
    );
    const usdtAmount = Number(
      ethers.formatUnits(usdtRaw, this.decimals.usdt),
    );

    const positionValueUsdt = whskAmount * priceUsdtPerWhsk;
    const equityUsdt = usdtAmount + positionValueUsdt + hskAmount * priceUsdtPerWhsk;

    const entry = this.position.entryPriceUsdt || 0;
    const unrealizedPnlUsdt =
      entry > 0 ? (priceUsdtPerWhsk - entry) * whskAmount : 0;
    const unrealizedPnlPct =
      entry > 0 ? (priceUsdtPerWhsk / entry - 1) * 100 : 0;

    return {
      address: this.address,
      hskAmount,
      whskAmount,
      usdtAmount,
      priceUsdtPerWhsk,
      positionValueUsdt,
      equityUsdt,
      entryPriceUsdt: entry,
      unrealizedPnlUsdt,
      unrealizedPnlPct,
      realizedPnlUsdt: this.position.realizedPnlUsdt || 0,
    };
  }

  // Book a fill into the position state (average entry + realised PnL).
  applyFill({ side, whskAmount, priceUsdtPerWhsk }) {
    const pos = this.position;
    const held = Number(pos.whskAmount || 0);
    if (side === 'BUY') {
      const totalCost =
        held * (pos.entryPriceUsdt || 0) + whskAmount * priceUsdtPerWhsk;
      const newHeld = held + whskAmount;
      pos.entryPriceUsdt = newHeld > 0 ? totalCost / newHeld : 0;
      pos.whskAmount = String(newHeld);
    } else if (side === 'SELL') {
      const entry = pos.entryPriceUsdt || 0;
      pos.realizedPnlUsdt =
        (pos.realizedPnlUsdt || 0) + whskAmount * (priceUsdtPerWhsk - entry);
      const newHeld = Math.max(0, held - whskAmount);
      pos.whskAmount = String(newHeld);
      if (newHeld === 0) pos.entryPriceUsdt = 0;
    }
    return pos;
  }
}
