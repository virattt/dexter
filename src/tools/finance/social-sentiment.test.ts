import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { socialSentimentTool } from './social-sentiment.js';

const originalFetch = globalThis.fetch;
const originalKey = process.env.ADANOS_API_KEY;
type ToolInput = Parameters<typeof socialSentimentTool.invoke>[0];
const input = { tickers: ['TSLA'], from: '2026-11-01', to: '2026-11-07', sources: ['reddit' as const] };
const redditRow = {
  ticker: 'TSLA', company_name: 'Tesla, Inc.', mentions: 2, unique_posts: 1,
  subreddit_count: 1, total_upvotes: -1, buzz_score: 40.2, bullish_pct: 0,
  sentiment_score: null, bearish_pct: null, trend: 'stable',
};
function response(stocks: unknown[], period_days = 7) {
  return Response.json({ period_days, stocks });
}
async function invoke(args: Record<string, unknown> = input) {
  return JSON.parse(await socialSentimentTool.invoke(args as ToolInput) as string);
}
beforeEach(() => {
  process.env.ADANOS_API_KEY = 'synthetic-adanos-key';
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.ADANOS_API_KEY;
  else process.env.ADANOS_API_KEY = originalKey;
});

describe('social_sentiment source contract', () => {
  test('preserves bearish percentages independently of bullish and neutral mentions', async () => {
    globalThis.fetch = mock(async () => response([{ ...redditRow, bullish_pct: 20, bearish_pct: 30 }])) as unknown as typeof fetch;
    const result = await invoke();
    expect(result.data.stocks[0].sources.reddit).toMatchObject({ bullish_pct: 20, bearish_pct: 30 });
  });

  test('sends explicit dates, deduplicates normalized tickers, and retains source provenance', async () => {
    const requests: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return response([redditRow]);
    }) as unknown as typeof fetch;
    const result = await invoke({ ...input, tickers: [' tsla ', '$TSLA'], sources: ['reddit', 'reddit'] });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://api.adanos.com/reddit/stocks/v1/compare?tickers=TSLA&from=2026-11-01&to=2026-11-07');
    expect(requests[0].init?.headers).toEqual({ 'X-API-Key': 'synthetic-adanos-key' });
    expect(requests[0].init?.redirect).toBe('error');
    expect(requests[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(result.sourceUrls).toEqual([requests[0].url]);
    expect(result.data).toEqual({
      from: '2026-11-01', to: '2026-11-07', period_days: 7, requested_sources: ['reddit'],
      stocks: [{ ticker: 'TSLA', sources: { reddit: { status: 'ok', ...redditRow } } }],
      source_errors: [],
    });
  });

  test('keeps X and Polymarket identities and meanings separate without averages', async () => {
    globalThis.fetch = mock(async (url: string | URL | Request) => response([String(url).includes('/x/')
      ? { ticker: 'BNY', company_name: 'Legacy source issuer', mentions: 4, unique_tweets: 2, total_upvotes: 0, sentiment_score: 0 }
      : { ticker: 'BNY', company_name: 'Graph source issuer', trade_count: 0, market_count: 5, current_market_count: 2, total_liquidity: 10, bullish_pct: null },
    ])) as unknown as typeof fetch;
    const result = await invoke({ ...input, tickers: ['BNY'], sources: ['x', 'polymarket'] });
    expect(result.data.stocks[0]).toEqual({
      ticker: 'BNY', sources: {
        x: { status: 'ok', ticker: 'BNY', company_name: 'Legacy source issuer', mentions: 4, unique_tweets: 2, total_upvotes: 0, sentiment_score: 0, buzz_score: null, bullish_pct: null, bearish_pct: null, trend: null },
        polymarket: { status: 'ok', ticker: 'BNY', company_name: 'Graph source issuer', trade_count: 0, market_count: 5, current_market_count: 2, total_liquidity: 10, sentiment_score: null, buzz_score: null, bullish_pct: null, bearish_pct: null, trend: null },
      },
    });
  });

  test('distinguishes missing rows, zero activity, null metrics, and failed sources', async () => {
    globalThis.fetch = mock(async (url: string | URL | Request) => {
      const href = String(url);
      if (href.includes('/x/')) return new Response('private response body', { status: 403 });
      if (href.includes('/polymarket/')) return response([]);
      return response([{ ticker: 'TSLA', mentions: 0, buzz_score: 0 }]);
    }) as unknown as typeof fetch;
    const result = await invoke({ ...input, sources: undefined });
    expect(result.data.stocks[0].sources).toEqual({
      reddit: { status: 'ok', ticker: 'TSLA', company_name: null, mentions: 0, buzz_score: 0, unique_posts: null, subreddit_count: null, total_upvotes: null, bullish_pct: null, bearish_pct: null, sentiment_score: null, trend: null },
      x: { status: 'error', error: 'HTTP 403' },
      polymarket: { status: 'missing' },
    });
    expect(result.data.source_errors).toEqual([{
      source: 'x', url: 'https://api.adanos.com/x/stocks/v1/compare?tickers=TSLA&from=2026-11-01&to=2026-11-07', error: 'HTTP 403',
    }]);
    expect(JSON.stringify(result)).not.toContain('private response body');
    expect(result.sourceUrls).toHaveLength(2);
  });

  test.each([
    null,
    { stocks: [] },
    { period_days: 6, stocks: [] },
    { period_days: 7, stocks: [null] },
    { period_days: 7, stocks: [{ ticker: 'NVDA', mentions: 3 }] },
    { period_days: 7, stocks: [redditRow, redditRow] },
    { period_days: 7, stocks: [{ ...redditRow, buzz_score: '' }] },
    { period_days: 7, stocks: [{ ...redditRow, mentions: -1 }] },
  ])('does not turn a malformed, mismatched, or ambiguous response into zero activity %#', async (payload) => {
    globalThis.fetch = mock(async () => Response.json(payload)) as unknown as typeof fetch;
    await expect(invoke()).rejects.toThrow('All requested sentiment sources failed');
  });

  test('treats invalid JSON as a source error', async () => {
    globalThis.fetch = mock(async () => new Response('{')) as unknown as typeof fetch;
    await expect(invoke()).rejects.toThrow('Invalid compare response or period');
  });

  test('does not expose credentials or transport error text when every source fails', async () => {
    globalThis.fetch = mock(async () => { throw new Error('synthetic-adanos-key private transport details'); }) as unknown as typeof fetch;
    await expect(invoke({ ...input, sources: undefined })).rejects.toThrow(
      '[social_sentiment] All requested sentiment sources failed (reddit: Request failed; x: Request failed; polymarket: Request failed)',
    );
  });

  test('propagates cancellation to the HTTP request', async () => {
    const controller = new AbortController();
    controller.abort();
    let receivedSignal: AbortSignal | undefined;
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      receivedSignal?.throwIfAborted();
      return response([redditRow]);
    }) as unknown as typeof fetch;
    await expect(socialSentimentTool.invoke(input, { signal: controller.signal })).rejects.toThrow();
    expect(receivedSignal?.aborted).toBe(true);
  });

  test('rejects direct invocation without a key before any request', async () => {
    process.env.ADANOS_API_KEY = ' ';
    const fetchMock = mock(async () => response([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(invoke()).rejects.toThrow('ADANOS_API_KEY is not set');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    { from: '2026-02-30' }, { from: '2026-11-08' }, { to: '9999-12-31' },
    { from: '2026-01-01' }, { tickers: [' '] }, { tickers: ['TSLA,NVDA'] },
    { tickers: Array(11).fill('TSLA') }, { sources: [] }, { sources: ['news'] },
    { from: undefined, to: undefined, days: 7 },
  ])('rejects invalid input without network activity %#', async (overrides) => {
    const fetchMock = mock(async () => response([]));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(invoke({ ...input, ...overrides })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('supports a 90-day inclusive period over a leap day', async () => {
    const urls: string[] = [];
    globalThis.fetch = mock(async (url: unknown) => {
      urls.push(String(url));
      return response([redditRow], 90);
    }) as unknown as typeof fetch;
    const result = await invoke({ ...input, from: '2024-01-01', to: '2024-03-30' });
    expect(result.data.period_days).toBe(90);
    expect(urls).toEqual(['https://api.adanos.com/reddit/stocks/v1/compare?tickers=TSLA&from=2024-01-01&to=2024-03-30']);
  });
});
