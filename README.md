# Dutch CoW release bot

Watches every `OrderPlaced` on the configured auctioneers. Once `block.number` is past `startBlock + validFor`, and the escrow still holds sell token, the bot calls `releaseFunds`.

The order owner receives the balance minus 0.1%. The keeper address receives that 0.1%, paid in the sell token. Gas is paid in Base ETH from the same key. A filled escrow with a zero balance is skipped. A leftover after a fee-on-transfer fill is released too.

`releaseFunds` removes the CoW order before it pays. If the token rejects the transfer, the order stays removed and the tokens stay in the escrow. The bot tries that payout again after `STUCK_BACKOFF_MS` instead of sending a transaction every poll. Any other failure is logged and retried on the next poll. The log cursor advances only after a successful `getLogs` read.

This process calls `releaseFunds` on the escrow. It does not call `DutchCowTrader.releaseEscrow`, which would send the tip back to that vault.

## Setup

```bash
cd release-bot
npm install
cp .env.example .env
```

Put a 32-byte hex key in `PRIVATE_KEY`. Start the process and fund the address it prints with Base ETH.

```bash
npm start
```

## Configuration

| Variable | Default | Role |
| --- | --- | --- |
| `RPC_URL` | `https://base.publicnode.com` | Base JSON-RPC |
| `PRIVATE_KEY` | required | Signs `releaseFunds` and receives the tip |
| `AUCTIONEERS` | `0xE105d00b8E13Cb7f33Ea22cA2c2320f40A0E2c63` | Comma-separated auctioneers |
| `START_BLOCK` | `55364300` | First block to scan. This is the Base auctioneer deployment. Lower it if you add an older auctioneer. |
| `POLL_MS` | `15000` | Pause between polls |
| `CHUNK_BLOCKS` | `2000` | `getLogs` range |
| `STUCK_BACKOFF_MS` | `3600000` | Wait after a release that left tokens behind |
| `GAS_LIMIT` | `1500000` | Gas limit for `releaseFunds`. The payout is caught inside the call, so a normal estimate stops short of the gas the transfer needs. |

`state.json` stores the last scanned block per auctioneer and the escrows that are not cleared yet. It is not committed. The first run walks from `START_BLOCK` to the chain head in `CHUNK_BLOCKS` steps and saves after each step, so a restart continues there. Changing `START_BLOCK` does not rewind a cursor that is already saved. Delete `state.json` to scan from `START_BLOCK` again.

## Move it

The folder is its own git repo and is ignored by the Dutch CoW repo. Copy the folder, `.env`, and `state.json`. Without `state.json` the bot scans again from `START_BLOCK`, which is safe and finds the same orders.
