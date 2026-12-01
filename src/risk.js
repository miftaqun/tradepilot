// Risk module — pure decision logic, no I/O. Unit-testable.
//
// Every executor decision passes through evaluate(). Rejections always carry
// human-readable reasons and are logged by the caller.

export class RiskManager {
  // state: { tradeTimestamps: number[] (ms), peakEquityUsdt: number, halted: boolean }
  constructor(cfg, state) {
    this.cfg = cfg;
    this.state = state;
  }

  // Update the equity peak and the drawdown halt flag. Returns halt info.
  updateEquity(equityUsdt) {
    if (equityUsdt > this.state.peakEquityUsdt) {
      this.state.peakEquityUsdt = equityUsdt;
    }
    const peak = this.state.peakEquityUsdt;
    const drawdownPct =
      peak > 0 ? ((peak - equityUsdt) / peak) * 100 : 0;
    if (drawdownPct >= this.cfg.maxDrawdownPct && peak > 0) {
      this.state.halted = true;
    }
    return { peakEquityUsdt: peak, drawdownPct, halted: this.state.halted };
  }

  // Stop-loss: true when an open position's unrealised loss breaches the cap.
  stopLossTriggered(portfolio) {
    if (!portfolio || portfolio.whskAmount <= 0 || !portfolio.entryPriceUsdt) {
      return false;
    }
    return portfolio.unrealizedPnlPct <= -this.cfg.stopLossPct;
  }

  tradesInLastHour(now) {
    const cutoff = now - 3_600_000;
    this.state.tradeTimestamps = this.state.tradeTimestamps.filter(
      (t) => t > cutoff,
    );
    return this.state.tradeTimestamps.length;
  }

  // Evaluate a proposed trade.
  // proposal: { side: 'BUY'|'SELL', amountUsdt: number, isStopLoss?: boolean }
  // portfolio: { equityUsdt, positionValueUsdt, whskAmount }
  // Returns { approved: boolean, reasons: string[] }.
  evaluate(proposal, portfolio, now = Date.now()) {
    const reasons = [];
    const { side, amountUsdt } = proposal;

    if (this.state.halted && !proposal.isStopLoss) {
      reasons.push('trading halted: max drawdown reached');
    }
    if (!(amountUsdt > 0)) {
      reasons.push('trade amount must be positive');
    }
    if (!portfolio || !(portfolio.equityUsdt > 0)) {
      reasons.push('portfolio equity is zero — nothing to trade with');
    }
    if (reasons.length) return { approved: false, reasons };

    const lastTrade = this.state.tradeTimestamps.length
      ? Math.max(...this.state.tradeTimestamps)
      : 0;
    if (now - lastTrade < this.cfg.minTradeIntervalSec * 1000) {
      reasons.push(
        `min trade interval not met (${Math.round((now - lastTrade) / 1000)}s < ${this.cfg.minTradeIntervalSec}s)`,
      );
    }
    if (this.tradesInLastHour(now) >= this.cfg.maxTradesPerHour) {
      reasons.push(
        `hourly trade cap reached (${this.cfg.maxTradesPerHour}/hour)`,
      );
    }

    if (side === 'BUY') {
      const newPositionValue = portfolio.positionValueUsdt + amountUsdt;
      const pct = (newPositionValue / portfolio.equityUsdt) * 100;
      if (pct > this.cfg.maxPositionPct) {
        reasons.push(
          `position limit: would hold ${pct.toFixed(1)}% of equity in WHSK > ${this.cfg.maxPositionPct}% cap`,
        );
      }
      if (amountUsdt > portfolio.usdtAmount + 1e-9) {
        reasons.push('insufficient USDT balance for buy');
      }
    } else if (side === 'SELL') {
      if (portfolio.whskAmount <= 0) {
        reasons.push('no WHSK position to sell');
      }
      if (amountUsdt > portfolio.positionValueUsdt + 1e-9) {
        reasons.push('sell amount exceeds position value');
      }
    } else {
      reasons.push(`unknown side ${side}`);
    }

    return { approved: reasons.length === 0, reasons };
  }

  recordTrade(now = Date.now()) {
    this.state.tradeTimestamps.push(now);
  }
}
