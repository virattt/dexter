import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { getToolRegistry, getTools, getToolConcurrencyMap, buildCompactToolDescriptions } from '../registry.js';
import { buildSystemPrompt } from '../../agent/prompts.js';
import { AgentToolExecutor } from '../../agent/tool-executor.js';
import type { AgentEvent } from '../../agent/types.js';
import { createRunContext } from '../../agent/run-context.js';
import { exceedsSizeCap, persistLargeResult, buildPersistedContent } from '../../utils/tool-result-storage.js';

const originalFetch = globalThis.fetch;
const originalKey = process.env.ADANOS_API_KEY;
const originalCwd = process.cwd();
afterEach(() => {
  process.chdir(originalCwd);
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.ADANOS_API_KEY;
  else process.env.ADANOS_API_KEY = originalKey;
});

test('exposes the optional tool through native binding, concurrency, and prompt consumers only with a key', () => {
  delete process.env.ADANOS_API_KEY;
  const baseline = getTools('gpt-5.5').map((tool) => tool.name);
  expect(baseline).not.toContain('social_sentiment');
  expect(buildSystemPrompt('gpt-5.5')).not.toContain('social_sentiment');
  process.env.ADANOS_API_KEY = ' ';
  expect(getTools('gpt-5.5').map((tool) => tool.name)).toEqual(baseline);
  process.env.ADANOS_API_KEY = 'synthetic-adanos-key';
  expect(getTools('gpt-5.5').map((tool) => tool.name).filter((name) => name !== 'social_sentiment')).toEqual(baseline);
  expect(getTools('gpt-5.5').map((tool) => tool.name)).toContain('social_sentiment');
  const registered = getTools('gpt-5.5').find((tool) => tool.name === 'social_sentiment')!;
  const schema = convertToOpenAITool(registered).function.parameters;
  expect(schema).toHaveProperty('properties.from');
  expect(schema).toHaveProperty('properties.to');
  expect(schema).not.toHaveProperty('properties.days');
  expect(getToolConcurrencyMap('gpt-5.5').get('social_sentiment')).toBe(true);
  expect(buildCompactToolDescriptions('gpt-5.5')).toContain('**social_sentiment**: Compare source-specific stock attention');
  expect(buildSystemPrompt('gpt-5.5')).toContain('**social_sentiment**: Compare source-specific stock attention');
});

test('native executor returns and stores source identity, nulls, and provenance without a model call', async () => {
  const temporary = mkdtempSync(join(tmpdir(), 'dexter-sentiment-'));
  process.chdir(temporary);
  try {
    const companyName = 'Tesla, Inc.' + ' synthetic'.repeat(6_000);
    process.env.ADANOS_API_KEY = 'synthetic-adanos-key';
    globalThis.fetch = mock(async () => Response.json({
      period_days: 1, stocks: [
        { ticker: 'TSLA', company_name: companyName, mentions: 3, bullish_pct: null, bearish_pct: null },
        { ticker: 'NVDA', company_name: 'NVIDIA Corporation', mentions: 5, bullish_pct: 20, bearish_pct: 30 },
      ],
    })) as unknown as typeof fetch;
    const registry = getToolRegistry('gpt-5.5');
    const executor = new AgentToolExecutor(new Map(registry.map((entry) => [entry.name, entry.tool])), getToolConcurrencyMap('gpt-5.5'));
    const context = createRunContext('synthetic social research');
    const events: AgentEvent[] = [];
    for await (const event of executor.executeAll(new AIMessage({
      content: '', tool_calls: [{ id: 'synthetic-call', name: 'social_sentiment', args: {
        tickers: ['TSLA', 'NVDA'], from: '2026-11-01', to: '2026-11-01', sources: ['reddit'],
      } }],
    }), context)) events.push(event);
    const end = events.find((event) => event.type === 'tool_end');
    expect(end?.type).toBe('tool_end');
    if (!end || end.type !== 'tool_end') throw new Error('Native executor did not return a result');
    const result = JSON.parse(end.result);
    expect(result.data.stocks[0].sources.reddit).toMatchObject({
      ticker: 'TSLA', company_name: companyName, status: 'ok', mentions: 3, bullish_pct: null, bearish_pct: null,
    });
    expect(result.data.stocks[1].sources.reddit).toMatchObject({ ticker: 'NVDA', bullish_pct: 20, bearish_pct: 30 });
    expect(result.sourceUrls).toEqual(['https://api.adanos.com/reddit/stocks/v1/compare?tickers=TSLA%2CNVDA&from=2026-11-01&to=2026-11-01']);
    expect(context.scratchpad.getToolCallRecords()).toEqual([{
      tool: 'social_sentiment', args: { tickers: ['TSLA', 'NVDA'], from: '2026-11-01', to: '2026-11-01', sources: ['reddit'] }, result: end.result,
    }]);
    expect(context.scratchpad.getToolResults()).toContain('"bullish_pct":null');
    expect(context.scratchpad.getToolResults()).toContain('Tesla, Inc.');
    const persisted = persistLargeResult('social_sentiment', 'synthetic-call', end.result);
    expect(readFileSync(persisted.filePath, 'utf8')).toBe(end.result);
    expect(buildPersistedContent(persisted.filePath, persisted.preview, end.result.length)).toContain('Use read_file');
    expect(exceedsSizeCap(end.result)).toBe(true);
    const reader = registry.find((entry) => entry.name === 'read_file')!.tool;
    let restored = '';
    let byteOffset = 0;
    do {
      const read = JSON.parse(await reader.invoke({ path: persisted.filePath, byteOffset }) as string);
      restored += read.data.content;
      byteOffset = read.data.nextByteOffset;
    } while (byteOffset !== undefined);
    expect(restored).toBe(end.result);
  } finally {
    process.chdir(originalCwd);
    rmSync(temporary, { recursive: true, force: true });
  }
});

test.each(['caller_abort', 'provider_timeout'] as const)('native execution distinguishes %s after one source has settled', async (mode) => {
  const temporary = mkdtempSync(join(tmpdir(), 'dexter-cancel-'));
  process.chdir(temporary);
  const caller = new AbortController();
  const providerTimers: AbortController[] = [];
  const timer = spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController();
    providerTimers.push(controller);
    return controller.signal;
  });
  let markBodyRead!: () => void;
  const bodyRead = new Promise<void>((resolve) => { markBodyRead = resolve; });
  let markPending!: () => void;
  const pendingSource = new Promise<void>((resolve) => { markPending = resolve; });
  try {
    process.env.ADANOS_API_KEY = 'synthetic-adanos-key';
    globalThis.fetch = mock(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/reddit/')) {
        const response = Response.json({ period_days: 1, stocks: [{ ticker: 'TSLA', mentions: 2 }] });
        const json = response.json.bind(response);
        response.json = async () => {
          const payload = await json();
          markBodyRead();
          return payload;
        };
        return response;
      }
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) throw new Error('Missing native request signal');
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        markPending();
      });
    }) as unknown as typeof fetch;
    const registry = getToolRegistry('gpt-5.5');
    const executor = new AgentToolExecutor(new Map(registry.map((entry) => [entry.name, entry.tool])), getToolConcurrencyMap('gpt-5.5'), caller.signal);
    const context = createRunContext('synthetic cancellation research');
    const events: AgentEvent[] = [];
    const execution = (async () => {
      for await (const event of executor.executeAll(new AIMessage({
        content: '', tool_calls: [{ id: 'cancel-call', name: 'social_sentiment', args: {
          tickers: ['TSLA'], from: '2026-11-01', to: '2026-11-01', sources: ['reddit', 'x'],
        } }],
      }), context)) events.push(event);
    })();
    await Promise.all([bodyRead, pendingSource]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (mode === 'caller_abort') caller.abort(new Error('synthetic private caller reason'));
    else providerTimers[1].abort(new DOMException('synthetic private provider reason', 'TimeoutError'));
    await execution;
    const stored = context.scratchpad.getToolCallRecords();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('synthetic private');
    expect(stored[0].result).not.toContain('synthetic private');
    if (mode === 'caller_abort') {
      expect(events.some((event) => event.type === 'tool_end')).toBe(false);
      expect(events.find((event) => event.type === 'tool_error')).toMatchObject({ error: '[social_sentiment] Request cancelled' });
      expect(stored[0].result).toBe('Error: [social_sentiment] Request cancelled');
    } else {
      expect(caller.signal.aborted).toBe(false);
      expect(events.some((event) => event.type === 'tool_error')).toBe(false);
      const result = JSON.parse(stored[0].result);
      expect(result.data.stocks[0].sources.reddit).toMatchObject({ status: 'ok', mentions: 2 });
      expect(result.data.stocks[0].sources.x).toEqual({ status: 'error', error: 'Request cancelled or timed out' });
    }
  } finally {
    timer.mockRestore();
    process.chdir(originalCwd);
    rmSync(temporary, { recursive: true, force: true });
  }
});
