import { ethers } from 'ethers';
import { CONFIG } from './config.js';
import { ERC20_ABI, WHSK_ABI, QUOTER_ABI, ROUTER_ABI } from './contracts.js';

// Executor: builds, simulates and (in live mode) broadcasts HSKSwap V3 swaps.
//
// - DRY-RUN is the default: quote via QuoterV2 + eth_call simulation of the
//   exact swap transaction; nothing is signed or sent.
// - LIVE requires a signer wallet and is only enabled by the agent's --live
//   flag. Approvals are always for the exact swap amount, never unlimited.
export class Executor {
  // account: address used as `from` for simulations and as swap recipient.
  // signer: ethers.Wallet (optional; required for live execution).
  constructor(provider, account, signer = null) {
    this.provider = provider;
    this.account = account;
    this.signer = signer;
    this.quoter = new ethers.Contract(CONFIG.addresses.quoter, QUOTER_ABI, provider);
    this.router = new ethers.Contract(
      CONFIG.addresses.router,
      ROUTER_ABI,
      signer || provider,
    );
    this.whsk = new ethers.Contract(
      CONFIG.addresses.whsk,
      WHSK_ABI,
      signer || provider,
    );
    this.usdt = new ethers.Contract(
      CONFIG.addresses.usdt,
      ERC20_ABI,
      signer || provider,
    );
    this.decimals = null;
  }

  async init() {
    const [w, u] = await Promise.all([
      this.whsk.decimals(),
      this.usdt.decimals(),
    ]);
    this.decimals = { whsk: Number(w), usdt: Number(u) };
  }

  tokensFor(side) {
    // BUY: spend USDT, receive WHSK. SELL: spend WHSK, receive USDT.
    return side === 'BUY'
      ? { tokenIn: CONFIG.addresses.usdt, tokenOut: CONFIG.addresses.whsk, inKey: 'usdt', outKey: 'whsk' }
      : { tokenIn: CONFIG.addresses.whsk, tokenOut: CONFIG.addresses.usdt, inKey: 'whsk', outKey: 'usdt' };
  }

  async quote(side, amountInRaw) {
    const { tokenIn, tokenOut } = this.tokensFor(side);
    const [amountOut] = await this.quoter.quoteExactInputSingle.staticCall({
      tokenIn,
      tokenOut,
      amountIn: amountInRaw,
      fee: CONFIG.addresses.poolFee,
      sqrtPriceLimitX96: 0,
    });
    return amountOut;
  }

  applySlippage(amountOutRaw) {
    const bps = BigInt(Math.round(CONFIG.risk.slippagePct * 100));
    return (amountOutRaw * (10_000n - bps)) / 10_000n;
  }

  buildSwapTx(side, amountInRaw, amountOutMinRaw) {
    const { tokenIn, tokenOut } = this.tokensFor(side);
    const data = this.router.interface.encodeFunctionData('exactInputSingle', [
      {
        tokenIn,
        tokenOut,
        fee: CONFIG.addresses.poolFee,
        recipient: this.account,
        amountIn: amountInRaw,
        amountOutMinimum: amountOutMinRaw,
        sqrtPriceLimitX96: 0,
      },
    ]);
    return { to: CONFIG.addresses.router, data, value: 0n };
  }

  // eth_call simulation from the account address. A transport/node error is
  // NOT a revert — the raw error is preserved on the thrown object.
  async simulate(tx) {
    return this.provider.call({ ...tx, from: this.account });
  }

  // Full dry-run: quote + build + simulate. Returns a summary of the
  // would-be trade. Amounts in human units of the input token.
  async dryRun(side, amountInHuman) {
    if (!this.decimals) await this.init();
    const { inKey, outKey } = this.tokensFor(side);
    const amountInRaw = ethers.parseUnits(
      String(amountInHuman),
      this.decimals[inKey],
    );
    const quotedOutRaw = await this.quote(side, amountInRaw);
    const minOutRaw = this.applySlippage(quotedOutRaw);
    const tx = this.buildSwapTx(side, amountInRaw, minOutRaw);
    let simResult;
    try {
      simResult = await this.simulate(tx);
    } catch (err) {
      return {
        side,
        amountIn: amountInHuman,
        quotedOut: Number(ethers.formatUnits(quotedOutRaw, this.decimals[outKey])),
        simulated: false,
        simError: err?.shortMessage || err?.message || String(err),
        rawError: err?.info?.error?.message || err?.error?.message || null,
      };
    }
    const decoded = this.router.interface.decodeFunctionResult(
      'exactInputSingle',
      simResult,
    );
    return {
      side,
      amountIn: amountInHuman,
      quotedOut: Number(ethers.formatUnits(quotedOutRaw, this.decimals[outKey])),
      simulatedAmountOut: Number(
        ethers.formatUnits(decoded[0], this.decimals[outKey]),
      ),
      minOut: Number(ethers.formatUnits(minOutRaw, this.decimals[outKey])),
      simulated: true,
    };
  }

  // Live execution, staged so the swap can be simulated with its approval
  // already in place: ensureApproval() → dryRun() → swapOnly().
  // Approvals are always for the exact swap amount, never unlimited.
  async ensureApproval(side, amountInHuman) {
    if (!this.signer) throw new Error('Approvals require a signer wallet.');
    if (!this.decimals) await this.init();
    const { inKey } = this.tokensFor(side);
    const amountInRaw = ethers.parseUnits(
      String(amountInHuman),
      this.decimals[inKey],
    );
    const tokenInContract = side === 'BUY' ? this.usdt : this.whsk;
    const allowance = await tokenInContract.allowance(
      this.account,
      CONFIG.addresses.router,
    );
    if (allowance >= amountInRaw) return { approvalTx: null };
    const tx = await tokenInContract.approve(
      CONFIG.addresses.router,
      amountInRaw, // exact amount only — never unlimited
    );
    await tx.wait();
    return { approvalTx: tx.hash };
  }

  // Broadcast the swap itself. Call dryRun() immediately before this.
  async swapOnly(side, amountInHuman) {
    if (!this.signer) throw new Error('Live execution requires a signer wallet.');
    if (!this.decimals) await this.init();
    const { tokenIn, tokenOut, inKey, outKey } = this.tokensFor(side);
    const amountInRaw = ethers.parseUnits(
      String(amountInHuman),
      this.decimals[inKey],
    );
    const quotedOutRaw = await this.quote(side, amountInRaw);
    const minOutRaw = this.applySlippage(quotedOutRaw);
    const swapTx = await this.router.exactInputSingle({
      tokenIn,
      tokenOut,
      fee: CONFIG.addresses.poolFee,
      recipient: this.account,
      amountIn: amountInRaw,
      amountOutMinimum: minOutRaw,
      sqrtPriceLimitX96: 0,
    });
    const receipt = await swapTx.wait();
    return {
      side,
      amountIn: amountInHuman,
      quotedOut: Number(ethers.formatUnits(quotedOutRaw, this.decimals[outKey])),
      swapTx: swapTx.hash,
      blockNumber: receipt.blockNumber,
      explorer: `${CONFIG.explorerBase}/tx/${swapTx.hash}`,
    };
  }

  // Convenience: approval (if needed) + swap in one call.
  async execute(side, amountInHuman) {
    const { approvalTx } = await this.ensureApproval(side, amountInHuman);
    const result = await this.swapOnly(side, amountInHuman);
    return { ...result, approvalTx };
  }

  // Wrap native HSK into WHSK (live only).
  async wrap(amountHskHuman) {
    if (!this.signer) throw new Error('wrap requires a signer wallet.');
    const value = ethers.parseEther(String(amountHskHuman));
    const tx = await this.whsk.deposit({ value });
    const receipt = await tx.wait();
    return {
      action: 'wrap',
      amount: amountHskHuman,
      tx: tx.hash,
      blockNumber: receipt.blockNumber,
      explorer: `${CONFIG.explorerBase}/tx/${tx.hash}`,
    };
  }

  // Unwrap WHSK back to native HSK (live only).
  async unwrap(amountWhskHuman) {
    if (!this.signer) throw new Error('unwrap requires a signer wallet.');
    if (!this.decimals) await this.init();
    const amount = ethers.parseUnits(
      String(amountWhskHuman),
      this.decimals.whsk,
    );
    const tx = await this.whsk.withdraw(amount);
    const receipt = await tx.wait();
    return {
      action: 'unwrap',
      amount: amountWhskHuman,
      tx: tx.hash,
      blockNumber: receipt.blockNumber,
      explorer: `${CONFIG.explorerBase}/tx/${tx.hash}`,
    };
  }
}
