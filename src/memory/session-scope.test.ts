import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent as AgentType } from '../agent/agent.js';
import type { GroupContext } from '../agent/prompts.js';
import { resolveRoute } from '../gateway/routing/resolve-route.js';
import { runMemoryFlush } from './flush.js';
import { MemoryManager } from './index.js';
import { MemoryStore } from './store.js';

type ToolRunner = { invoke: (input: Record<string, unknown>) => Promise<unknown> };
type SearchOut = { data: { results: Array<{ snippet: string }> } };
type UpdateOut = { data: { success: boolean } };
type GetOut = { data: { text: string } };

let RealAgent: typeof AgentType;
let tmpRoot = '';
let originalCwd = '';
const usedSessionKeys = new Set<string>();

function routeKey(kind: 'direct' | 'group', id: string): string {
  const cfg = { bindings: [] } as unknown as Parameters<typeof resolveRoute>[0]['cfg'];
  return resolveRoute({ cfg, channel: 'whatsapp', accountId: 'default', peer: { kind, id } }).sessionKey;
}

async function scopedAgent(sessionKey: string, groupContext?: GroupContext): Promise<AgentType> {
  usedSessionKeys.add(sessionKey);
  return RealAgent.create({
    model: 'gpt-5.5',
    modelProvider: 'openai',
    channel: 'whatsapp',
    memoryEnabled: true,
    memorySessionKey: sessionKey,
    groupContext,
  });
}

async function invokeTool<T>(agent: AgentType, name: string, input: Record<string, unknown>): Promise<T> {
  const map = (agent as unknown as { toolMap: Map<string, ToolRunner> }).toolMap;
  const tool = map.get(name);
  if (!tool) throw new Error(`Missing bound tool ${name}`);
  const raw = await tool.invoke(input);
  return JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw)) as T;
}

function promptOf(agent: AgentType): string {
  return (agent as unknown as { systemPrompt: string }).systemPrompt;
}

async function searchSnippets(agent: AgentType, query: string): Promise<string[]> {
  const res = await invokeTool<SearchOut>(agent, 'memory_search', { query });
  return (res.data.results ?? []).map((r) => r.snippet);
}

describe('session-scoped persistent memory', () => {
  beforeAll(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'dexter-session-scope-test-'));
    originalCwd = process.cwd();
    mkdirSync(join(tmpRoot, '.dexter', 'memory'), { recursive: true });
    mkdirSync(join(tmpRoot, '.dexter', 'messages'), { recursive: true });
    writeFileSync(
      join(tmpRoot, '.dexter', 'settings.json'),
      JSON.stringify({ memory: { enabled: true, embeddingProvider: 'none', indexSessions: true } }),
      'utf8',
    );
    writeFileSync(
      join(tmpRoot, '.dexter', 'memory', 'MEMORY.md'),
      '- CLI private preference CLIOnlyGlobalTokenSix\n',
      'utf8',
    );
    writeFileSync(
      join(tmpRoot, '.dexter', 'messages', 'chat_history.json'),
      JSON.stringify({
        messages: [{
          id: 'm1',
          timestamp: '2026-12-30T10:00:00.000Z',
          userMessage: 'CLITranscriptTokenSix question',
          agentResponse: 'CLITranscriptTokenSix answer',
        }],
      }),
      'utf8',
    );
    process.chdir(tmpRoot);

    // Isolate from other test files that leave mock.module('../agent/agent.js') in place.
    const agentSpec = '../agent/agent.ts?session-scope-real';
    const mod = (await import(agentSpec)) as { Agent: typeof AgentType };
    RealAgent = mod.Agent;
  });

  afterEach(() => {
    mock.restore();
  });

  afterAll(async () => {
    const getForSession = (MemoryManager as unknown as {
      getForSession?: (key: string) => Promise<{ close(): void }>;
    }).getForSession;
    if (getForSession) {
      for (const key of usedSessionKeys) {
        const manager = await getForSession.call(MemoryManager, key);
        manager.close();
      }
    }
    mock.restore();
    process.chdir(originalCwd);
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Temp cleanup is best-effort on platforms holding file handles briefly.
    }
  });

  test('isolates long-term memory and injected prompt between two direct peers', async () => {
    const keyA = routeKey('direct', '+15552220001');
    const keyB = routeKey('direct', '+15552220002');
    expect(keyA).not.toBe(keyB);

    const agentA = await scopedAgent(keyA);
    const saved = await invokeTool<UpdateOut>(agentA, 'memory_update', {
      content: '- Private plan AlphaPeerOneToken for retirement',
    });
    expect(saved.data.success).toBe(true);

    const freshA = await scopedAgent(keyA);
    expect(promptOf(freshA)).toContain('AlphaPeerOneToken');
    expect((await searchSnippets(freshA, 'AlphaPeerOneToken')).join('\n')).toContain('AlphaPeerOneToken');

    const agentB = await scopedAgent(keyB);
    expect(promptOf(agentB)).not.toContain('AlphaPeerOneToken');
    expect(await searchSnippets(agentB, 'AlphaPeerOneToken')).toEqual([]);
    const got = await invokeTool<GetOut>(agentB, 'memory_get', { path: 'MEMORY.md' });
    expect(got.data.text).not.toContain('AlphaPeerOneToken');
  });

  test('scopes daily memory files across sessions', async () => {
    const keyA = routeKey('direct', '+15552220011');
    const keyB = routeKey('direct', '+15552220012');
    const agentA = await scopedAgent(keyA);
    await invokeTool<UpdateOut>(agentA, 'memory_update', {
      file: 'daily',
      content: 'DailyPeerTokenSeven note',
    });

    const freshA = await scopedAgent(keyA);
    expect(promptOf(freshA)).toContain('DailyPeerTokenSeven');

    const agentB = await scopedAgent(keyB);
    expect(promptOf(agentB)).not.toContain('DailyPeerTokenSeven');
    expect(await searchSnippets(agentB, 'DailyPeerTokenSeven')).toEqual([]);
  });

  test('keeps group memory and direct messages separate in both directions', async () => {
    const dmKey = routeKey('direct', '+15552220021');
    const groupKey = routeKey('group', '120363999999@g.us');
    const groupCtx: GroupContext = { groupName: 'Research Group', activationMode: 'mention' };

    const dmAgent = await scopedAgent(dmKey);
    await invokeTool<UpdateOut>(dmAgent, 'memory_update', { content: '- DM only DmHiddenGroupTestToken' });

    const groupAgent = await scopedAgent(groupKey, groupCtx);
    await invokeTool<UpdateOut>(groupAgent, 'memory_update', { content: '- Group rule GroupSharedTokenNine' });

    const freshGroup = await scopedAgent(groupKey, groupCtx);
    expect(promptOf(freshGroup)).toContain('GroupSharedTokenNine');
    expect(promptOf(freshGroup)).not.toContain('DmHiddenGroupTestToken');
    expect(await searchSnippets(freshGroup, 'DmHiddenGroupTestToken')).toEqual([]);

    const freshDm = await scopedAgent(dmKey);
    expect(promptOf(freshDm)).not.toContain('GroupSharedTokenNine');
    expect(await searchSnippets(freshDm, 'GroupSharedTokenNine')).toEqual([]);
  });

  test('blocks cross-peer edit and delete of memory entries', async () => {
    const keyA = routeKey('direct', '+15552220031');
    const keyB = routeKey('direct', '+15552220032');
    const agentA = await scopedAgent(keyA);
    await invokeTool<UpdateOut>(agentA, 'memory_update', { content: '- Fact TamperProofTokenTen' });

    const agentB = await scopedAgent(keyB);
    const edited = await invokeTool<UpdateOut>(agentB, 'memory_update', {
      action: 'edit', file: 'MEMORY.md', old_text: 'TamperProofTokenTen', new_text: 'TamperedTokenTen',
    });
    const deleted = await invokeTool<UpdateOut>(agentB, 'memory_update', {
      action: 'delete', file: 'MEMORY.md', old_text: 'TamperProofTokenTen',
    });
    expect(edited.data.success).toBe(false);
    expect(deleted.data.success).toBe(false);

    const freshA = await scopedAgent(keyA);
    const got = await invokeTool<GetOut>(freshA, 'memory_get', { path: 'MEMORY.md' });
    expect(got.data.text).toContain('TamperProofTokenTen');
    expect(got.data.text).not.toContain('TamperedTokenTen');
  });

  test('keeps gateway search out of CLI global memory and CLI transcripts', async () => {
    expect(new MemoryStore().getMemoryDir()).toBe(join('.dexter', 'memory'));
    const key = routeKey('direct', '+15552220041');
    const agent = await scopedAgent(key);
    expect(await searchSnippets(agent, 'CLIOnlyGlobalTokenSix')).toEqual([]);
    expect(await searchSnippets(agent, 'CLITranscriptTokenSix')).toEqual([]);
  });

  test('routes pre-compaction flush writes to the provided session manager', async () => {
    const llm = await import('../model/llm.js');
    const llmSpy = spyOn(llm, 'callLlm').mockResolvedValue({ response: '- FlushedSessionTokenEleven' } as never);
    const scopedAppend = mock(async (_text: string) => {});
    const globalAppend = mock(async (_text: string) => {});
    const getSpy = spyOn(MemoryManager, 'get').mockResolvedValue({
      appendDailyMemory: globalAppend,
    } as unknown as MemoryManager);

    try {
      const res = await runMemoryFlush({
        model: 'gpt-5.5',
        systemPrompt: 'system',
        query: 'q',
        toolResults: '',
        manager: { appendDailyMemory: scopedAppend } as unknown as MemoryManager,
      });
      expect(res.written).toBe(true);
      expect(scopedAppend).toHaveBeenCalledTimes(1);
      expect(globalAppend).not.toHaveBeenCalled();
      expect(getSpy).not.toHaveBeenCalled();
    } finally {
      llmSpy.mockRestore();
      getSpy.mockRestore();
    }
  });
});
