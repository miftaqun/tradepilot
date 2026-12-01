import { ethers } from 'ethers';
import { CONFIG } from './config.js';

export const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
];

export const WHSK_ABI = [
  ...ERC20_ABI,
  'function deposit() payable',
  'function withdraw(uint256)',
];

export const POOL_ABI = [
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function liquidity() view returns (uint128)',
];

export const QUOTER_ABI = [
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
];

export const ROUTER_ABI = [
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
];

export function makeProvider() {
  return new ethers.JsonRpcProvider(CONFIG.rpcUrl, CONFIG.chainId);
}

// Hard safety gate: refuse to do anything unless the RPC is really chain 133.
export async function assertChain(provider) {
  const net = await provider.getNetwork();
  if (Number(net.chainId) !== CONFIG.chainId) {
    throw new Error(
      `Chain mismatch: RPC reports chainId ${net.chainId}, expected ${CONFIG.chainId} (HSK testnet). Aborting.`,
    );
  }
  return net;
}
