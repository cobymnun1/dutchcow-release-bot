import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  getAddress,
  http,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_AUCTIONEER = '0xE105d00b8E13Cb7f33Ea22cA2c2320f40A0E2c63';
const DEFAULT_START_BLOCK = 55364300n;

const orderPlacedEvent = {
  type: 'event',
  name: 'OrderPlaced',
  inputs: [
    { name: 'orderId', type: 'bytes32', indexed: true },
    { name: 'owner', type: 'address', indexed: true },
    {
      name: 'params',
      type: 'tuple',
      indexed: false,
      components: [
        { name: 'sellToken', type: 'address' },
        { name: 'buyToken', type: 'address' },
        { name: 'sellAmount', type: 'uint256' },
        { name: 'maxAmount', type: 'uint256' },
        { name: 'receiver', type: 'address' },
        { name: 'startBlock', type: 'uint256' },
        { name: 'validFor', type: 'uint32' },
        { name: 'slippageBps', type: 'uint32' },
      ],
    },
    { name: 'escrowAddress', type: 'address', indexed: true },
  ],
};

const erc20Abi = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
];

const escrowAbi = [
  {
    type: 'function',
    name: 'releaseFunds',
    stateMutability: 'nonpayable',
    inputs: [],
    outputs: [],
  },
];

function loadDotenv() {
  try {
    const text = readFileSync(join(ROOT, '.env'), 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
      const index = trimmed.indexOf('=');
      const key = trimmed.slice(0, index).trim();
      const value = trimmed.slice(index + 1).trim().replace(/^["']|["']$/g, '');
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    // A missing .env is fine when the host injects the variables.
  }
}

function privateKey() {
  const raw = process.env.PRIVATE_KEY?.trim();
  if (!raw) throw new Error('PRIVATE_KEY is required');
  const key = raw.startsWith('0x') ? raw : `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error('PRIVATE_KEY must be a 32-byte hex string');
  return key;
}

function auctioneers() {
  const raw = (process.env.AUCTIONEERS || DEFAULT_AUCTIONEER)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => getAddress(part));
  if (raw.length === 0) throw new Error('AUCTIONEERS is empty');
  return raw;
}

function positiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

loadDotenv();

const statePath = join(ROOT, 'state.json');
const rpcUrl = process.env.RPC_URL || 'https://base.publicnode.com';
let startBlock = DEFAULT_START_BLOCK;
let pollMs = 15_000;
let chunkBlocks = 2000n;
let stuckBackoffMs = 60 * 60 * 1000;
let releaseGas = 1_500_000n;
let account;
let watched = [];

const publicClient = createPublicClient({ chain: base, transport: http(rpcUrl) });
let walletClient;

function log(message) {
  console.log(`${new Date().toISOString()} ${message}`);
}

function loadState() {
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    return { cursors: raw.cursors ?? {}, orders: raw.orders ?? {} };
  } catch {
    return { cursors: {}, orders: {} };
  }
}

const state = loadState();

function save() {
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, statePath);
}

function remember(logEntry, auctioneer) {
  const escrow = getAddress(logEntry.args.escrowAddress);
  const key = escrow.toLowerCase();
  if (state.orders[key]) return;
  const params = logEntry.args.params;
  const releaseAfter = BigInt(params.startBlock) + BigInt(params.validFor);
  state.orders[key] = {
    escrow,
    sellToken: getAddress(params.sellToken),
    releaseAfter: releaseAfter.toString(),
    owner: getAddress(logEntry.args.owner),
    auctioneer,
  };
  log(`watching ${escrow} for ${state.orders[key].owner} until block ${releaseAfter}`);
}

async function scanOne(auctioneer, head) {
  const cursorKey = auctioneer.toLowerCase();
  let cursor = state.cursors[cursorKey] !== undefined ? BigInt(state.cursors[cursorKey]) : startBlock - 1n;
  while (cursor < head) {
    const from = cursor + 1n;
    const to = from + chunkBlocks - 1n > head ? head : from + chunkBlocks - 1n;
    const logs = await publicClient.getLogs({
      address: auctioneer,
      event: orderPlacedEvent,
      fromBlock: from,
      toBlock: to,
    });
    for (const entry of logs) {
      if (!entry.args?.escrowAddress || !entry.args.params) {
        log(`skipped an undecodable OrderPlaced at ${auctioneer} ${entry.transactionHash}`);
        continue;
      }
      remember(entry, auctioneer);
    }
    cursor = to;
    state.cursors[cursorKey] = cursor.toString();
    save();
  }
}

async function scan(head) {
  for (const auctioneer of watched) {
    await scanOne(auctioneer, head);
  }
}

async function sellBalance(order) {
  return publicClient.readContract({
    address: order.sellToken,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [order.escrow],
  });
}

async function releaseOne(order) {
  const balance = await sellBalance(order);
  if (balance === 0n) return 'empty';

  // pay() is inside try/catch, so an estimate succeeds at the limit where the
  // payout runs out of gas and the tokens stay put. Pin a limit that can pay.
  await publicClient.simulateContract({
    address: order.escrow,
    abi: escrowAbi,
    functionName: 'releaseFunds',
    account,
    gas: releaseGas,
  });

  const hash = await walletClient.writeContract({
    address: order.escrow,
    abi: escrowAbi,
    functionName: 'releaseFunds',
    gas: releaseGas,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`releaseFunds reverted in ${hash}`);
  }

  const left = await sellBalance(order);
  log(`released ${order.escrow} balance ${balance} left ${left} tx ${hash}`);
  return left === 0n ? 'done' : 'stuck';
}

async function releaseDue(head) {
  const now = Date.now();
  for (const key of Object.keys(state.orders)) {
    const order = state.orders[key];
    if (head <= BigInt(order.releaseAfter)) continue;
    if (order.stuckUntil && order.stuckUntil > now) continue;

    try {
      const result = await releaseOne(order);
      if (result === 'empty' || result === 'done') {
        delete state.orders[key];
        save();
        if (result === 'empty') log(`cleared ${order.escrow}: nothing left to return`);
      } else {
        order.stuckUntil = Date.now() + stuckBackoffMs;
        save();
        log(`payout still in ${order.escrow}; retrying after ${new Date(order.stuckUntil).toISOString()}`);
      }
    } catch (err) {
      log(`release ${order.escrow} failed: ${err.shortMessage || err.message}`);
    }
  }
}

async function main() {
  startBlock = process.env.START_BLOCK ? BigInt(process.env.START_BLOCK) : DEFAULT_START_BLOCK;
  if (startBlock < 0n) throw new Error('START_BLOCK must be zero or greater');
  pollMs = positiveInt('POLL_MS', 15_000);
  chunkBlocks = BigInt(positiveInt('CHUNK_BLOCKS', 2000));
  stuckBackoffMs = positiveInt('STUCK_BACKOFF_MS', 60 * 60 * 1000);
  releaseGas = BigInt(positiveInt('GAS_LIMIT', 1_500_000));
  account = privateKeyToAccount(privateKey());
  watched = auctioneers();
  walletClient = createWalletClient({ account, chain: base, transport: http(rpcUrl) });

  const eth = await publicClient.getBalance({ address: account.address });
  log(`keeper ${account.address} holds ${formatEther(eth)} ETH`);
  if (eth === 0n) log('fund this address with Base ETH; tips arrive as sell tokens and do not pay gas');
  log(`watching ${watched.join(', ')} from block ${startBlock}`);

  for (;;) {
    try {
      const head = await publicClient.getBlockNumber();
      await scan(head);
      await releaseDue(head);
    } catch (err) {
      log(`poll failed: ${err.shortMessage || err.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

main().catch((err) => {
  console.error(err.shortMessage || err.message || err);
  process.exit(1);
});
