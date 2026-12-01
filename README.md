# TradePilot

An autonomous AI trading agent for **HSK Chain** (testnet), built for the
HSK Chain Horizon Hackathon — AI Agent Trading track.

TradePilot watches the WHSK/USDT pool on HSKSwap V3, analyses the price
series with an EMA crossover signal engine, and executes swaps autonomously
— but only through a strict risk layer: position caps, stop-loss, hourly
trade limits, a volatility guard and a max-drawdown halt. Every decision
(signal, risk verdict, simulated or executed trade) is written to
structured JSONL logs, and a conversational interface can sit on top of
the same state the agent loop exposes (positions, PnL, risk parameters).

## Architecture

| Module | Role |
| --- | --- |
| `src/market.js` | Market watcher: polls pool `slot0` + QuoterV2, keeps a price ring buffer, persists snapshots to `logs/prices.jsonl` |
| `src/signals.js` | Pure signal engine: EMA fast/slow crossover + realised-volatility guard → BUY / SELL / HOLD with reasons |
| `src/risk.js` | Pure risk manager: max position %, stop-loss %, max trades/hour, min trade interval, max-drawdown halt |
| `src/portfolio.js` | On-chain balances valued in USDT, position entry price, realised + unrealised PnL |
| `src/executor.js` | SwapRouter02 `exactInputSingle` (WHSK ⇄ USDT), WHSK wrap/unwrap, exact-amount approvals; dry-run = QuoterV2 quote + `eth_call` simulation |
| `src/agent.js` | The agent loop CLI (one-shot or continuous) |
| `src/chat.js` | Conversational interface: ask position / PnL / price / signal in plain words (Indonesian or English) and adjust risk parameters or presets — read-only on-chain, never signs or trades. See below. |

## Conversational interface

```bash
TRADEPILOT_ADDRESS=0xYourAddress node src/chat.js --ask "posisi"
TRADEPILOT_ADDRESS=0xYourAddress node src/chat.js --ask "ubah trade size 5"
TRADEPILOT_ADDRESS=0xYourAddress node src/chat.js   # interactive REPL
```

Commands: `posisi` (balances, equity, PnL), `harga` / `sinyal` (pool price + EMA signal), `risiko` (active limits), `ubah <parameter> <angka>` (trade size, stop-loss, max position, max trades/hour, max drawdown, min interval — each bounded so a typo cannot disable the risk layer), `preset konservatif / seimbang / agresif`, `aset` (only WHSK/USDT is supported), `status`, `help`, `exit`.

Chat never loads a signing key and never broadcasts: it only reads the pool and balances via RPC and writes validated risk overrides into `state/agent-state.json`, which the agent loop picks up through `effectiveRisk()`. Every override is logged to `logs/agent.jsonl` as `chat-risk-change`. One honest limit: if the state's entry price is unset, chat reports on-chain balances and says PnL-vs-entry cannot be computed instead of inventing a 0% PnL.

## Demo

**Video: [`demo/tradepilot-demo.mp4`](demo/tradepilot-demo.mp4)** — a live
end-to-end session recorded on HSK Chain testnet (1 Dec 2026), with the
full text transcript at
[`demo/session-transcript.txt`](demo/session-transcript.txt). It shows, in
order:

1. a plain-language status query answered from live chain state
   (balances, equity, EMA signal, active risk limits);
2. a natural-language instruction — `set trade size 5` — retuning the
   agent's risk layer (validated, bounded, logged);
3. one autonomous agent cycle in dry-run mode (signal → risk verdict →
   preview), which correctly does nothing: no EMA crossover, and the
   drawdown halt is active after the pool price fell from the previous
   session's samples;
4. a tiny live executor round-trip through the same `Executor` the agent
   loop uses — exact-amount approval → QuoterV2 quote → `eth_call`
   simulation of the exact swap → broadcast, in both directions;
5. post-trade verification in plain words.

Reproduce it with:

```bash
TRADEPILOT_ADDRESS=0xYourAddress TRADEPILOT_KEY_FILE=/path/to/key.json \
  bash demo/run-session.sh
```

## Live proof on testnet

Account `0xC4905aDB36c2EcBa11b589ff8Ce178D75D595A6b` (testnet only).
Every swap below was simulated with `eth_call` immediately before
broadcast, and every approval is for the exact swap amount.

First live proof — 28 Nov 2026 (`scripts/live-proof.js`):

| Step | Transaction | Detail |
| --- | --- | --- |
| Faucet drip | `0xf6db0bb749ab24bed860bf353a23157c162577d2698003b2eb4fb7b24703ab85` | +0.1 test HSK |
| Wrap (deposit) | `0x945fc19cf8a55705cce02414e5fd80bac901da3a869dfef1e6b8de889824c43f` | 0.05 HSK → WHSK |
| Approve WHSK | `0x4d72869b5af690aaeec8f1a8f2c4e35ae68c9df038be5c290acd1d81c7fe006d` | exact 0.02 WHSK |
| Sell | `0x37bb8d1a2c97dd739dd6c581cf59c065c94b244c14265792893684ff84848b90` | 0.02 WHSK → 1.5609 USDT |
| Approve USDT | `0xa576ca0b899a25e9c86de49378be40cfe47fa2e6310ed8fe92f9a6f56a987579` | exact 0.7804 USDT |
| Buy back | `0xc5bf6fa53879fd2ebe701709e1aca3fe3e694f90b5c4f14f90718c9fb7d6f9b8` | 0.78 USDT → 0.00999 WHSK |

Demo round-trip — 1 Dec 2026 (`scripts/demo-trade.js`, the session in the
video):

| Step | Transaction | Detail |
| --- | --- | --- |
| Approve WHSK | `0x4338f2aa870b72f6da5ace8c7095dff3950e32c3dad691915672478dad67b790` | exact 0.01 WHSK |
| Sell | `0x35322588076d2b6397fbdd4f935058bd821fd55bcab097aa99279dd2003cca1d` | 0.01 WHSK → 0.16294 USDT (block 36450066) |
| Approve USDT | `0x4e7c7f3df8972002d09a3be69670fae50e887f84ca95d9747926eef5e35c8514` | exact 0.08147 USDT |
| Buy back | `0x9e5fffa39dd2ad27e2e1bb18df64de69e59b889f6633c142ed1008f958042143` | 0.08147 USDT → 0.008785 WHSK (block 36450072) |

Verify any of them at
https://testnet-explorer.hskchain.net/address/0xC4905aDB36c2EcBa11b589ff8Ce178D75D595A6b

## Safety defaults

- **Dry-run by default.** Without `--live`, trades are only quoted and
  simulated via `eth_call`; nothing is signed or broadcast.
- **Chain gate.** The agent hard-asserts `chainId == 133` (HSK testnet)
  before any interaction and aborts on any other network.
- **Exact approvals only.** ERC20 approvals are for the exact swap amount,
  never unlimited.
- **Every live broadcast is simulated immediately before it is sent.**

## Quick start

```bash
npm install
npm test

# Read-only / dry-run cycle (needs an address to track):
TRADEPILOT_ADDRESS=0xYourAddress node src/agent.js --once

# Live testnet cycle (key file: {"address": "0x...", "private_key": "<hex>"}):
TRADEPILOT_KEY_FILE=/path/to/key.json node src/agent.js --once --live

# Continuous mode:
TRADEPILOT_KEY_FILE=/path/to/key.json node src/agent.js
```

## Network (HSK Chain testnet)

- Chain ID: 133 — RPC: `https://testnet.hsk.xyz`
- Explorer: https://testnet-explorer.hskchain.net
- Faucet: https://faucet.hskchain.net/faucet (1 test HSK / address / 24 h)
- HSKSwap V3: Factory `0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0`,
  SwapRouter02 `0xa6914E66690c6794244B5f66a09eAEbf66254237`,
  QuoterV2 `0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC`
- WHSK `0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6`,
  test USDT `0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F`,
  pool (fee 500) `0xFF2B7E501c870980bF5641b4a70d0f9FB0F6f6Ab`

Token decimals are always read on-chain at runtime, never assumed.
