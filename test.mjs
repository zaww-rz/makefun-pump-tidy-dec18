// Protocol test: drive main.ts over stdin/stdout with a synthetic hello + batches.
// Checks: exactly one reply per batch, seq echoed, order cap respected, buy size
// cap respected, and byte-identical replies across two identical runs.
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const MINT_A = '11111111111111111111111111111111';
const MINT_B = '22222222222222222222222222222222';

function hello() {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '42',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 1, residue: 0 },
    },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

function trade(mint, user, isBuy, solLamports, slot, ts, realQuote) {
  return {
    event: 'TradeEvent', mint, user, is_buy: isBuy, slot, timestamp: String(ts),
    signature: `sig${slot}${user}`, block_time: ts, chain_seq: slot,
    sol_amount: String(solLamports), quote_amount: String(solLamports),
    token_amount: '1000000',
    virtual_sol_reserves: String(realQuote + 30_000_000_000),
    virtual_quote_reserves: String(realQuote + 30_000_000_000),
    virtual_token_reserves: '1000000000000000',
    real_sol_reserves: String(realQuote), real_quote_reserves: String(realQuote),
    real_token_reserves: '800000000000000',
  };
}

function batches() {
  const out = [];
  const t0 = 1_800_000_000;
  // Batch 0: broad inflow into mint A (10 unique buyers), reserve 10 SOL.
  const events0 = [];
  for (let i = 0; i < 10; i += 1) {
    events0.push(trade(MINT_A, `buyer${i}xxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 32), true, 120_000_000, 100, t0 + i, 10_000_000_000));
  }
  // A small dip trade so price sits below the recent peak.
  events0.push(trade(MINT_A, 'sellerxxxxxxxxxxxxxxxxxxxxxxxxx'.slice(0, 32), false, 50_000_000, 100, t0 + 11, 7_000_000_000));
  out.push({ type: 'batch', seq: 0, slot: 100, events: events0, marks: [], fills: [], account: { cash_lamports: '10000000000', positions: [] } });
  // Batch 1: quiet slot, no events.
  out.push({ type: 'batch', seq: 1, slot: 101, events: [], marks: [], fills: [], account: { cash_lamports: '10000000000', positions: [] } });
  // Batch 2: liquid mint B trades (qualification lane material).
  const events2 = [];
  for (let i = 0; i < 5; i += 1) {
    events2.push(trade(MINT_B, `qb${i}xxxxxxxxxxxxxxxxxxxxxxxxxxx`.slice(0, 32), true, 80_000_000, 102, t0 + 30 + i, 8_000_000_000));
  }
  out.push({ type: 'batch', seq: 2, slot: 102, events: events2, marks: [], fills: [], account: { cash_lamports: '10000000000', positions: [] } });
  return out;
}

async function runOnce() {
  const child = spawn(process.execPath, ['main.ts'], { cwd: new URL('.', import.meta.url).pathname });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const input = [hello(), ...batches(), { type: 'done', seq: 3, reason: 'end_of_data', account: { cash_lamports: '10000000000', positions: [] } }];
  child.stdin.end(input.map((m) => JSON.stringify(m)).join('\n') + '\n');
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, `bot exited ${code}: ${stderr}`);
  return stdout;
}

const first = await runOnce();
const second = await runOnce();
assert.equal(first, second, 'two identical runs must reply byte-identically (deterministic)');

const replies = first.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
assert.equal(replies.length, 3, 'exactly one reply per batch');
assert.equal(replies[0].orders.length, 1, 'broad-inflow dip triggers one entry');
assert.equal(replies[0].orders[0].quote_lamports, '10500000', 'qualification entry sized at 0.0105 SOL');
replies.forEach((reply, i) => {
  assert.equal(reply.type, 'reply');
  assert.equal(reply.seq, i, 'reply echoes the batch seq');
  assert.ok(Array.isArray(reply.orders));
  assert.ok(reply.orders.length <= 16, 'orders per batch cap respected');
  const buyByMint = new Map();
  for (const order of reply.orders) {
    assert.ok(order.side === 'buy' || order.side === 'sell');
    assert.ok(!order.client_id.startsWith('_'), 'client_id must not start with _');
    if (order.side === 'buy') buyByMint.set(order.mint, (buyByMint.get(order.mint) ?? 0n) + BigInt(order.quote_lamports));
  }
  // Size cap: 1% of real reserve (mint A 7 SOL -> 70M, mint B 8 SOL -> 80M).
  for (const [mint, total] of buyByMint) {
    const cap = mint === MINT_A ? 70_000_000n : 80_000_000n;
    assert.ok(total <= cap, `buy total ${total} for ${mint} exceeds cap ${cap}`);
  }
});
console.log('test.mjs: protocol, caps and determinism OK');
console.log('replies:', JSON.stringify(replies));
