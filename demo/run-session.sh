#!/usr/bin/env bash
# TradePilot end-to-end demo session — HSK Chain testnet (chainId 133).
#
#   TRADEPILOT_ADDRESS=0xYourAddress TRADEPILOT_KEY_FILE=<path-to-key.json> \
#     bash demo/run-session.sh
#
# TRADEPILOT_ADDRESS is the public account the read-only chat reports on;
# TRADEPILOT_KEY_FILE is only used by the live executor proof in Part 4.
#
# The session walks the whole product surface in order:
#   1. conversational status query (chat, read-only on-chain)
#   2. a natural-language instruction that retunes the risk layer
#   3. one autonomous agent cycle in dry-run mode (quote + eth_call
#      simulation — the preview path; nothing is broadcast)
#   4. a tiny live executor round-trip (exact approval → simulation →
#      broadcast, twice), through the same Executor the agent loop uses
#   5. post-trade verification in plain words
set -u
cd "$(dirname "$0")/.."

if [ -z "${TRADEPILOT_ADDRESS:-}" ]; then
  echo "Set TRADEPILOT_ADDRESS to the account the chat should report on." >&2
  exit 1
fi
if [ -z "${TRADEPILOT_KEY_FILE:-}" ]; then
  echo "Set TRADEPILOT_KEY_FILE for the live executor proof (Part 4)." >&2
  exit 1
fi

step() { printf '\n$ %s\n' "$*"; "$@"; }
banner() {
  printf '\n================================================================\n%s\n================================================================\n' "$1"
}

banner "TradePilot — a conversational AI trading agent on HSK Chain testnet"
echo "Part 1 — ask the agent in plain words (chat only reads the chain)"
step node src/chat.js --ask "status"

banner "Part 2 — natural-language instruction: shrink the trade size"
step node src/chat.js --ask "set trade size 5"
step node src/chat.js --ask "risk"

banner "Part 3 — one autonomous agent cycle (dry-run preview: signal → risk → quote + simulation)"
step node src/agent.js --once

banner "Part 4 — executor live proof: tiny round-trip, simulated before every broadcast"
step node scripts/demo-trade.js

banner "Part 5 — post-trade verification in plain words"
step node src/chat.js --ask "position"

printf '\nDone. Verify any transaction at https://testnet-explorer.hskchain.net\n'
