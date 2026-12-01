import { DynamicStructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { formatToolResult } from '../types.js';

const ADANOS_API_BASE = 'https://api.adanos.com';
const SOURCE_KEYS = ['reddit', 'x', 'polymarket'] as const;
type SourceKey = (typeof SOURCE_KEYS)[number];

export const SOCIAL_SENTIMENT_DESCRIPTION = `
Compare source-specific stock attention and sentiment from Reddit, X/Twitter, and Polymarket over explicit inclusive UTC dates.
Use for social research, not prices, fundamentals, trading signals, or raw posts.
Ticker keys and company names belong to each source. Polymarket uses Instrument Graph keys; identical ticker text does not prove shared issuer identity.
Buzz and trend measure activity, not price direction. Polymarket sentiment reflects prediction markets, not social posts; liquidity is windowed, not a live snapshot.
Missing metrics remain null. Source failures and missing rows are not zero activity. Do not average scores across sources.
Requires ADANOS_API_KEY. Account history limits are enforced by the API.
`.trim();

const SocialSentimentInputSchema = z.object({
  tickers: z.array(z.string().trim().transform((value) => value.replace(/^\$/, '').toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9._:-]{0,49}$/))).min(1).max(10)
    .describe('Stock ticker keys, max 10. For Polymarket, supply Instrument Graph keys. No issuer remapping is performed.'),
  from: z.iso.date().describe('Inclusive start date, YYYY-MM-DD, UTC.'),
  to: z.iso.date().describe('Inclusive end date, YYYY-MM-DD, UTC.'),
  sources: z.array(z.enum(SOURCE_KEYS)).min(1).max(3).default([...SOURCE_KEYS]),
}).refine((input) => input.from <= input.to, 'from must not be after to')
  .refine((input) => input.to <= new Date().toISOString().slice(0, 10), 'to must not be in the future')
  .refine((input) => (Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 < 90, 'Maximum period is 90 UTC days');

const nullableInteger = z.number().int().nullable().optional().default(null);
const nullableCount = z.number().int().nonnegative().nullable().optional().default(null);
const commonRow = z.object({
  ticker: z.string().min(1),
  company_name: z.string().nullable().optional().default(null),
  buzz_score: z.number().min(0).max(100).nullable().optional().default(null),
  bullish_pct: z.number().min(0).max(100).nullable().optional().default(null),
  bearish_pct: z.number().min(0).max(100).nullable().optional().default(null),
  sentiment_score: z.number().min(-1).max(1).nullable().optional().default(null),
  trend: z.enum(['rising', 'falling', 'stable']).nullable().optional().default(null),
});
const SOURCE_ROW_SCHEMAS = {
  reddit: commonRow.extend({
    mentions: nullableCount, unique_posts: nullableCount,
    subreddit_count: nullableCount, total_upvotes: nullableInteger,
  }),
  x: commonRow.extend({
    mentions: nullableCount, unique_tweets: nullableCount, total_upvotes: nullableCount,
  }),
  polymarket: commonRow.extend({
    trade_count: nullableCount, market_count: nullableCount, current_market_count: nullableCount,
    total_liquidity: z.number().nonnegative().nullable().optional().default(null),
  }),
};
type SourceRow = z.output<(typeof SOURCE_ROW_SCHEMAS)[SourceKey]>;
type SourceResult = {
  source: SourceKey;
  url: string;
} & ({ rows: SourceRow[] } | { error: string });

async function callAdanosCompare(
  source: SourceKey,
  input: z.output<typeof SocialSentimentInputSchema>,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SourceResult> {
  const url = new URL(`${ADANOS_API_BASE}/${source}/stocks/v1/compare`);
  url.searchParams.set('tickers', input.tickers.join(','));
  url.searchParams.set('from', input.from);
  url.searchParams.set('to', input.to);
  const requestSignal = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
  try {
    let response: Response;
    try {
      response = await fetch(url.toString(), {
        headers: { 'X-API-Key': apiKey },
        signal: requestSignal,
        redirect: 'error',
      });
    } catch {
      throw new Error(requestSignal.aborted ? 'Request cancelled or timed out' : 'Request failed');
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = z.object({ period_days: z.number().int(), stocks: z.array(z.unknown()) })
      .safeParse(await response.json().catch(() => null));
    const expectedDays = (Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 + 1;
    if (!payload.success || payload.data.period_days !== expectedDays) {
      throw new Error('Invalid compare response or period');
    }
    const seen = new Set<string>();
    const rows = payload.data.stocks.map((raw) => {
      const row = SOURCE_ROW_SCHEMAS[source].safeParse(raw);
      if (!row.success || !input.tickers.includes(row.data.ticker) || seen.has(row.data.ticker)) {
        throw new Error('Invalid or ambiguous response ticker');
      }
      seen.add(row.data.ticker);
      return row.data;
    });
    return { source, url: url.toString(), rows };
  } catch (error) {
    return { source, url: url.toString(), error: (error as Error).message };
  }
}

export const socialSentimentTool = new DynamicStructuredTool({
  name: 'social_sentiment',
  description: SOCIAL_SENTIMENT_DESCRIPTION,
  schema: SocialSentimentInputSchema,
  func: async (input, _runManager, config) => {
    const apiKey = process.env.ADANOS_API_KEY?.trim();
    if (!apiKey) throw new Error('[social_sentiment] ADANOS_API_KEY is not set');
    input.tickers = [...new Set(input.tickers)];
    const sources = [...new Set(input.sources)];
    const results = await Promise.all(sources.map((source) => callAdanosCompare(source, input, apiKey, config?.signal)));
    if (config?.signal?.aborted) throw new DOMException('[social_sentiment] Request cancelled', 'AbortError');
    const successful = results.filter((result) => 'rows' in result);
    if (!successful.length) {
      throw new Error(`[social_sentiment] All requested sentiment sources failed (${results.map((result) =>
        `${result.source}: ${'error' in result ? result.error : ''}`).join('; ')})`);
    }
    const stocks = input.tickers.map((ticker) => ({
      ticker,
      sources: Object.fromEntries(results.map((result) => {
        if ('error' in result) return [result.source, { status: 'error', error: result.error }];
        const row = result.rows.find((row) => row.ticker === ticker);
        if (!row) return [result.source, { status: 'missing' }];
        return [result.source, { status: 'ok', ...row }];
      })),
    }));
    return formatToolResult({
      from: input.from,
      to: input.to,
      period_days: (Date.parse(input.to) - Date.parse(input.from)) / 86_400_000 + 1,
      requested_sources: sources,
      stocks,
      source_errors: results.filter((result) => 'error' in result),
    }, successful.map((result) => result.url));
  },
});
