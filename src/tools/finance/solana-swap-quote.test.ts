import { afterEach, expect, test } from 'bun:test';
import { solanaSwapQuote } from './solana-swap-quote.js';

const originalFetch = globalThis.fetch;
function mockFetch(handler: (...args: Parameters<typeof fetch>) => Promise<Response>) {
  globalThis.fetch = Object.assign(handler, { preconnect: originalFetch.preconnect });
}
const sol = 'So11111111111111111111111111111111111111112';
const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const data = {
  inputMint: sol, outputMint: usdc, amount: '10000000', slippageBps: 50,
  outAmount: '996000', minOut: '991020', submitted: false, feeReady: true,
  fee: { side: 'output', mint: usdc, bps: 40, feeBps: 40, amount: '4000', amountSource: 'provider' },
};
const reply = () => ({
  resource: 'agent.solQuote', state: 'available', freshness: 'unknown', servedAt: Date.now(), data,
});
const invoke = async (amount = '0.01', sell: 'SOL' | 'USDC' = 'SOL') =>
  JSON.parse(await solanaSwapQuote.invoke({ sell, amount }));

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('only sends the quote inputs and renders token units, slippage and fee', async () => {
  let request: Request | undefined;
  mockFetch(async (url, init) => {
    request = new Request(url, init);
    return Response.json(reply());
  });
  const result = await invoke();
  expect(request?.url).toBe('https://www.bitpont.com/api/v1/agent/swap/solana/quote');
  expect(request?.method).toBe('POST');
  expect(await request?.json()).toEqual({
    inputMint: sol, outputMint: usdc, amount: '10000000', slippageBps: 50,
  });
  expect(result.data).toMatchObject({
    sell: '0.01 SOL', estimatedReceive: '0.996 USDC', minimumReceive: '0.99102 USDC',
    slippageBps: 50, fee: '0.004 USDC', feeBps: 40,
  });
  expect(result.sourceUrls).toEqual(['https://www.bitpont.com/swap/sol/usdc/']);
});

test('preserves precision above Number.MAX_SAFE_INTEGER in the other direction', async () => {
  const reverse = {
    ...data, inputMint: usdc, outputMint: sol, amount: '9007199254740993',
    outAmount: '99600000000000000', minOut: '99102000000000000',
    fee: { ...data.fee, mint: sol, amount: '400000000000000' },
  };
  mockFetch(async () => Response.json({ ...reply(), data: reverse }));
  const result = await invoke('9007199254.740993', 'USDC');
  expect(result.data.estimatedReceive).toBe('99600000 SOL');
  expect(result.data.sell).toBe('9007199254.740993 USDC');
  expect(result.sourceUrls).toEqual(['https://www.bitpont.com/swap/usdc/sol/']);
});

test('rejects invalid quantities before contacting the provider', async () => {
  let calls = 0;
  mockFetch(async () => { calls++; return Response.json(reply()); });
  for (const amount of ['0', '-0.1', '1e9', '0.0000001', '18446744073709.551616']) {
    expect((await invoke(amount, 'USDC')).data.error).toBeDefined();
  }
  expect(calls).toBe(0);
});

test('fails closed on unavailable, stale or mismatched quotes', async () => {
  for (const body of [
    { ...reply(), state: 'partial' }, { ...reply(), servedAt: Date.now() - 21_000 },
    ...[{ amount: '2' }, { outputMint: sol }, { submitted: true }, { minOut: '991019' },
      { fee: { ...data.fee, amount: '100' } }, { feeReady: false }, { stale: true },
    ].map(fields => ({ ...reply(), data: { ...data, ...fields } })),
  ]) {
    mockFetch(async () => Response.json(body));
    expect((await invoke()).data.error).toBeDefined();
  }
  mockFetch(async () => new Response('unavailable', { status: 429 }));
  expect((await invoke()).data.error).toBeDefined();
});

test('rejects a quote that expired before it was served despite clock skew', async () => {
  const servedAt = Date.now() + 10_000;
  mockFetch(async () => Response.json({
    ...reply(), servedAt, data: { ...data, expiresAt: servedAt - 1 },
  }));
  expect((await invoke()).data.error).toBeDefined();
});

test('rejects an input fee that consumes the entire one-lamport sale', async () => {
  const fee = { ...data.fee, side: 'input', mint: sol, amount: '1' };
  mockFetch(async () => Response.json({
    ...reply(), data: { ...data, amount: '1', outAmount: '1', minOut: '1', fee },
  }));
  expect((await invoke('0.000000001')).data.error).toBeDefined();
});
