import fs from 'node:fs';
import { ethers } from 'ethers';
import { CONFIG } from './config.js';

// Load the signing wallet from the configured key file.
// File format: { "address": "0x...", "private_key": "<64 hex chars>" }.
// The key is only ever held in memory — never logged, printed or persisted.
export function loadWallet(provider) {
  if (!CONFIG.keyFile) {
    throw new Error(
      'TRADEPILOT_KEY_FILE is not set — no wallet available for live mode.',
    );
  }
  const raw = JSON.parse(fs.readFileSync(CONFIG.keyFile, 'utf8'));
  if (!raw.private_key) throw new Error('Key file has no private_key field.');
  const pk = raw.private_key.startsWith('0x')
    ? raw.private_key
    : '0x' + raw.private_key;
  const wallet = new ethers.Wallet(pk, provider);
  if (
    raw.address &&
    raw.address.toLowerCase() !== wallet.address.toLowerCase()
  ) {
    throw new Error('Key file address does not match the private key.');
  }
  return wallet;
}

// Address to track in read-only / dry-run mode: explicit env wins, otherwise
// derive it from the key file (the key itself is not used for signing here).
export function trackingAddress() {
  if (process.env.TRADEPILOT_ADDRESS) return process.env.TRADEPILOT_ADDRESS;
  if (CONFIG.keyFile) {
    const raw = JSON.parse(fs.readFileSync(CONFIG.keyFile, 'utf8'));
    if (raw.address) return raw.address;
  }
  return null;
}
