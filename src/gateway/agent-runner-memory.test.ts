import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Agent as AgentType } from '../agent/agent.js';
import type { AgentConfig, AgentEvent } from '../agent/types.js';

type RunAgentFn = typeof import('./agent-runner.js').runAgentForMessage;
type EnqueueFn = typeof import('./agent-runner.js').enqueueForSession;

let runAgentForMessage: RunAgentFn;
let enqueueForSession: EnqueueFn;
let createCalls: AgentConfig[] = [];
let onFirstRun: (() => void) | null = null;
let createSpy: { mockRestore(): void } | null = null;

describe('gateway agent-runner memory scoping', () => {
  beforeAll(async () => {
    const spec = './agent-runner.ts?runner-memory-scope';
    const mod = (await import(spec)) as {
      runAgentForMessage: RunAgentFn;
      enqueueForSession: EnqueueFn;
    };
    runAgentForMessage = mod.runAgentForMessage;
    enqueueForSession = mod.enqueueForSession;
  });

  beforeEach(async () => {
    createCalls = [];
    onFirstRun = null;
    // Spy on the exact Agent class object the runner module resolves at call time.
    const agentMod = await import('../agent/agent.js');
    const TargetAgent = agentMod.Agent as unknown as typeof AgentType;
    createSpy = spyOn(TargetAgent, 'create').mockImplementation(async (config: AgentConfig = {}) => {
      createCalls.push(config);
      return {
        async *run(): AsyncGenerator<AgentEvent> {
          const hook = onFirstRun;
          onFirstRun = null;
          hook?.();
          yield { type: 'done', answer: 'ok', toolCalls: [], iterations: 1, totalTime: 1 };
        },
      } as unknown as AgentType;
    });
  });

  afterEach(() => {
    onFirstRun = null;
    createSpy?.mockRestore();
    createSpy = null;
  });

  test('passes sessionKey as memorySessionKey for gateway runs', async () => {
    const sessionKey = 'agent:default:whatsapp:default:direct:+15553330001';
    await runAgentForMessage({
      sessionKey,
      query: 'hello',
      model: 'gpt-5.5',
      modelProvider: 'openai',
      channel: 'whatsapp',
    });
    expect(createCalls.length).toBeGreaterThanOrEqual(1);
    for (const config of createCalls) {
      expect(config.memorySessionKey).toBe(sessionKey);
      expect(config.memoryEnabled).toBe(true);
    }
  });

  test('passes the same memorySessionKey to queued follow-up runs', async () => {
    const sessionKey = 'agent:default:whatsapp:default:direct:+15553330002';
    onFirstRun = () => {
      enqueueForSession(sessionKey, 'gpt-5.5', 'queued follow-up');
    };
    await runAgentForMessage({
      sessionKey,
      query: 'first',
      model: 'gpt-5.5',
      modelProvider: 'openai',
      channel: 'whatsapp',
    });
    expect(createCalls.length).toBe(2);
    for (const config of createCalls) {
      expect(config.memorySessionKey).toBe(sessionKey);
      expect(config.memoryEnabled).toBe(true);
    }
  });

  test('keeps isolatedSession memory disabled', async () => {
    await runAgentForMessage({
      sessionKey: 'agent:default:whatsapp:default:direct:+15553330003',
      query: 'heartbeat',
      model: 'gpt-5.5',
      modelProvider: 'openai',
      channel: 'whatsapp',
      isolatedSession: true,
    });
    expect(createCalls.length).toBe(1);
    expect(createCalls[0]!.memoryEnabled).toBe(false);
  });
});
