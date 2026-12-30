import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent as AgentType } from '../agent/agent.js';
import type { CronJob, CronStore } from './types.js';

type RunAgentFn = typeof import('../gateway/agent-runner.js').runAgentForMessage;
type ExecuteJobFn = typeof import('./executor.js').executeCronJob;

type Sent = { to: string; text: string };

const PHONE_A = '+15551110001';
const PHONE_B = '+15551110002';
const PHONE_GROUP_ONLY = '+15559999999';
const JID_A = '15551110001@s.whatsapp.net';
const JID_B = '15551110002@s.whatsapp.net';
const GROUP_JID = '120363111111@g.us';

let tmpRoot = '';
let originalCwd = '';
let originalGwEnv: string | undefined;
let originalSessEnv: string | undefined;

let runAgentForMessage: RunAgentFn;
let executeCronJob: ExecuteJobFn;
let cronTool: typeof import('../tools/cron/cron-tool.js').cronTool;
let loadCronStore: typeof import('./store.js').loadCronStore;
let saveCronStore: typeof import('./store.js').saveCronStore;
let upsertSessionMeta: typeof import('../gateway/sessions/store.js').upsertSessionMeta;
let loadSessionStore: typeof import('../gateway/sessions/store.js').loadSessionStore;
let saveSessionStore: typeof import('../gateway/sessions/store.js').saveSessionStore;
let resolveSessionStorePath: typeof import('../gateway/sessions/store.js').resolveSessionStorePath;
let resolveRoute: typeof import('../gateway/routing/resolve-route.js').resolveRoute;
let setActiveWebListener: typeof import('../gateway/channels/whatsapp/outbound.js').setActiveWebListener;

const sent: Sent[] = [];
const pendingByQuery = new Map<string, Record<string, unknown>>();
const outputsByQuery = new Map<string, string>();
let callSeq = 0;
let cronAnswer = 'Alert: your target condition has been reached today';
let spyTarget: { mockRestore(): void } | null = null;

function makeRoute(kind: 'direct' | 'group', id: string) {
  const cfg = { bindings: [] } as unknown as Parameters<typeof import('../gateway/routing/resolve-route.js').resolveRoute>[0]['cfg'];
  return resolveRoute({ cfg, channel: 'whatsapp', accountId: 'default', peer: { kind, id } });
}

function touchSession(sessionKey: string, lastTo: string, updatedAt: number) {
  const storePath = resolveSessionStorePath('default');
  upsertSessionMeta({ storePath, sessionKey, channel: 'whatsapp', to: lastTo, accountId: 'default', agentId: 'default' });
  const store = loadSessionStore(storePath);
  store[sessionKey].updatedAt = updatedAt;
  saveSessionStore(storePath, store);
}

async function runInboundTool(opts: {
  fromPhone: string;
  targetTo: string;
  chatId: string;
  kind: 'direct' | 'group';
  ts: number;
  toolInput: Record<string, unknown>;
}): Promise<string> {
  const sessionKey = opts.kind === 'group' ? makeRoute('group', opts.chatId).sessionKey : makeRoute('direct', opts.fromPhone).sessionKey;
  touchSession(sessionKey, opts.fromPhone, opts.ts);
  const query = `schedule reminder turn ${++callSeq}`;
  pendingByQuery.set(query, opts.toolInput);
  try {
    await runAgentForMessage({
      sessionKey,
      query,
      model: 'gpt-5.5',
      modelProvider: 'openai',
      channel: 'whatsapp',
      deliveryTarget: { channel: 'whatsapp', to: opts.targetTo, accountId: 'default' },
    });
    return outputsByQuery.get(query) ?? '';
  } finally {
    pendingByQuery.delete(query);
    outputsByQuery.delete(query);
  }
}

async function fireFromDisk(jobId: string): Promise<Sent[]> {
  const before = sent.length;
  const store = loadCronStore();
  const job = store.jobs.find((j) => j.id === jobId);
  if (!job) throw new Error(`Job ${jobId} missing`);
  await executeCronJob(job, store, {});
  return sent.slice(before);
}

const jobIdFrom = (s: string) => /\(id:\s*([0-9a-f]+)/.exec(s)?.[1] ?? '';

describe('cron delivery target binding', () => {
  beforeAll(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'dexter-cron-target-test-'));
    originalCwd = process.cwd();
    originalGwEnv = process.env.DEXTER_GATEWAY_CONFIG;
    originalSessEnv = process.env.DEXTER_SESSIONS_DIR;

    mkdirSync(join(tmpRoot, '.dexter'), { recursive: true });
    const configFile = join(tmpRoot, 'gateway.json');
    writeFileSync(configFile, JSON.stringify({
      gateway: { accountId: 'default', logLevel: 'silent' },
      channels: {
        whatsapp: {
          enabled: true,
          allowFrom: [PHONE_A, PHONE_B],
          accounts: {
            default: {
              allowFrom: [PHONE_A, PHONE_B],
              dmPolicy: 'allowlist',
              groupPolicy: 'allowlist',
              groupAllowFrom: ['*'],
            },
          },
        },
      },
      bindings: [],
    }), 'utf8');
    writeFileSync(join(tmpRoot, '.dexter', 'settings.json'), JSON.stringify({ modelId: 'gpt-5.5', provider: 'openai' }), 'utf8');

    process.env.DEXTER_GATEWAY_CONFIG = configFile;
    process.env.DEXTER_SESSIONS_DIR = join(tmpRoot, 'sessions');
    process.chdir(tmpRoot);

    const agentRunner = await import('../gateway/agent-runner.js');
    const agentMod = await import('../agent/agent.js');
    const execMod = await import('./executor.js');
    const storeMod = await import('./store.js');
    const cronMod = await import('../tools/cron/cron-tool.js');
    const sessMod = await import('../gateway/sessions/store.js');
    const routeMod = await import('../gateway/routing/resolve-route.js');
    const outMod = await import('../gateway/channels/whatsapp/outbound.js');

    runAgentForMessage = agentRunner.runAgentForMessage;
    executeCronJob = execMod.executeCronJob;
    cronTool = cronMod.cronTool;
    loadCronStore = storeMod.loadCronStore;
    saveCronStore = storeMod.saveCronStore;
    upsertSessionMeta = sessMod.upsertSessionMeta;
    loadSessionStore = sessMod.loadSessionStore;
    saveSessionStore = sessMod.saveSessionStore;
    resolveSessionStorePath = sessMod.resolveSessionStorePath;
    resolveRoute = routeMod.resolveRoute;
    setActiveWebListener = outMod.setActiveWebListener;

    setActiveWebListener('default', {
      sendMessage: async (to: unknown, content: unknown) => {
        const text = typeof content === 'object' && content !== null && 'text' in content
          ? String((content as { text: unknown }).text)
          : JSON.stringify(content);
        sent.push({ to: String(to), text });
        return { key: { id: `m-${sent.length}` } };
      },
    } as unknown as Parameters<typeof setActiveWebListener>[1]);

    spyTarget = spyOn(agentMod.Agent, 'create').mockImplementation(async () => {
      return {
        async *run(query: string) {
          await new Promise((r) => setTimeout(r, 10));
          const input = pendingByQuery.get(query);
          if (input) {
            const out = await cronTool.invoke(input as Parameters<typeof cronTool.invoke>[0]);
            outputsByQuery.set(query, String(out));
          }
          yield { type: 'done', answer: cronAnswer, toolCalls: [], iterations: 1, totalTime: 1 };
        },
      } as unknown as AgentType;
    });
  });

  afterEach(() => {
    pendingByQuery.clear();
    outputsByQuery.clear();
    cronAnswer = 'Alert: your target condition has been reached today';
  });

  afterAll(() => {
    spyTarget?.mockRestore();
    setActiveWebListener('default', null);
    if (originalGwEnv === undefined) delete process.env.DEXTER_GATEWAY_CONFIG;
    else process.env.DEXTER_GATEWAY_CONFIG = originalGwEnv;
    if (originalSessEnv === undefined) delete process.env.DEXTER_SESSIONS_DIR;
    else process.env.DEXTER_SESSIONS_DIR = originalSessEnv;
    process.chdir(originalCwd);
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  });

  test('delivers DM reminder to its creator after another contact messages later', async () => {
    const out = await runInboundTool({
      fromPhone: PHONE_A, targetTo: JID_A, chatId: JID_A, kind: 'direct', ts: 1000,
      toolInput: { action: 'add', name: `Alice test ${Date.now()}`, schedule: { kind: 'every', everyMs: 3600000 }, message: 'Remind Alice about Fed meeting' },
    });
    const id = jobIdFrom(out);
    expect(id.length).toBeGreaterThan(0);
    touchSession(makeRoute('direct', PHONE_B).sessionKey, PHONE_B, 2000);

    const delivered = await fireFromDisk(id);
    expect(delivered.map((s) => s.to)).toEqual([JID_A]);
    const stored = loadCronStore().jobs.find((j: CronJob) => j.id === id);
    expect(stored?.delivery?.to).toBe(JID_A);
  });

  test('delivers second DM job to its own creator when first contact is more active', async () => {
    const out = await runInboundTool({
      fromPhone: PHONE_B, targetTo: JID_B, chatId: JID_B, kind: 'direct', ts: 3000,
      toolInput: { action: 'add', name: 'Bob private price alert', schedule: { kind: 'every', everyMs: 3600000 }, message: 'Tell Bob his alert' },
    });
    const id = jobIdFrom(out);
    touchSession(makeRoute('direct', PHONE_A).sessionKey, PHONE_A, 4000);

    const delivered = await fireFromDisk(id);
    expect(delivered.map((s) => s.to)).toEqual([JID_B]);
  });

  test('delivers group job to group JID when group sender is not on DM allowlist', async () => {
    const out = await runInboundTool({
      fromPhone: PHONE_GROUP_ONLY, targetTo: GROUP_JID, chatId: GROUP_JID, kind: 'group', ts: 5000,
      toolInput: { action: 'add', name: 'Group open reminder', schedule: { kind: 'every', everyMs: 3600000 }, message: 'Group reminder for open' },
    });
    const id = jobIdFrom(out);
    touchSession(makeRoute('group', GROUP_JID).sessionKey, PHONE_GROUP_ONLY, 6000);

    const delivered = await fireFromDisk(id);
    expect(delivered.length).toBe(1);
    expect(delivered[0]!.to).toBe(GROUP_JID);
  });

  test('delivers group job to group JID instead of DMing an allowlisted member', async () => {
    const group2 = '120363222222@g.us';
    const out = await runInboundTool({
      fromPhone: PHONE_A, targetTo: group2, chatId: group2, kind: 'group', ts: 7000,
      toolInput: { action: 'add', name: 'Group2 brief', schedule: { kind: 'every', everyMs: 3600000 }, message: 'Group2 morning brief' },
    });
    const id = jobIdFrom(out);
    touchSession(makeRoute('group', group2).sessionKey, PHONE_A, 8000);

    const delivered = await fireFromDisk(id);
    expect(delivered.map((s) => s.to)).toEqual([group2]);
    expect(delivered.some((s) => s.to === JID_A)).toBe(false);
  });

  test('binds targets correctly under concurrent turns from two sessions', async () => {
    const base = Date.now() % 100000;
    const p1 = runInboundTool({
      fromPhone: PHONE_A, targetTo: JID_A, chatId: JID_A, kind: 'direct', ts: 10000 + base,
      toolInput: { action: 'add', name: `Concurrent A ${base}`, schedule: { kind: 'every', everyMs: 3600000 }, message: 'Concurrent A reminder' },
    });
    // Slight stagger so turns overlap on the runner's queue/timers.
    await new Promise((r) => setTimeout(r, 5));
    const p2 = runInboundTool({
      fromPhone: PHONE_B, targetTo: JID_B, chatId: JID_B, kind: 'direct', ts: 10001 + base,
      toolInput: { action: 'add', name: `Concurrent B ${base}`, schedule: { kind: 'every', everyMs: 3600000 }, message: 'Concurrent B reminder' },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    const store = loadCronStore();
    const j1 = store.jobs.find((j) => j.id === jobIdFrom(r1));
    const j2 = store.jobs.find((j) => j.id === jobIdFrom(r2));
    expect(j1?.delivery?.to).toBe(JID_A);
    expect(j2?.delivery?.to).toBe(JID_B);
  });

  test('routes manual cron run action to stored creator target', async () => {
    const out = await runInboundTool({
      fromPhone: PHONE_A, targetTo: JID_A, chatId: JID_A, kind: 'direct', ts: 11000,
      toolInput: { action: 'add', name: 'Manual run reminder', schedule: { kind: 'every', everyMs: 3600000 }, message: 'Manual run check' },
    });
    const id = jobIdFrom(out);
    touchSession(makeRoute('direct', PHONE_B).sessionKey, PHONE_B, 12000);

    const before = sent.length;
    await cronTool.invoke({ action: 'run', jobId: id });
    const delivered = sent.slice(before);
    expect(delivered.map((s) => s.to)).toEqual([JID_A]);
  });

  test('shows bound delivery target in add output and list summary', async () => {
    const out = await runInboundTool({
      fromPhone: PHONE_A, targetTo: JID_A, chatId: JID_A, kind: 'direct', ts: 13000,
      toolInput: { action: 'add', name: 'Summary target job', schedule: { kind: 'every', everyMs: 3600000 }, message: 'Summary check' },
    });
    expect(out).toContain(`Delivery: WhatsApp ${JID_A}`);
    const listOut = String(await cronTool.invoke({ action: 'list' }));
    expect(listOut).toContain(`Delivery: WhatsApp ${JID_A}`);
  });

  test('keeps most-recent-session fallback for jobs without explicit delivery', async () => {
    const legacyStore = loadCronStore();
    const id = 'legacyfallbacktest1';
    legacyStore.jobs.push({
      id, name: 'Legacy fallback job', enabled: true, createdAtMs: Date.now(), updatedAtMs: Date.now(),
      schedule: { kind: 'every', everyMs: 3600000 }, payload: { message: 'check' }, fulfillment: 'keep',
      state: { nextRunAtMs: Date.now(), consecutiveErrors: 0, scheduleErrorCount: 0 },
    } as CronJob);
    saveCronStore(legacyStore as CronStore);
    touchSession(makeRoute('direct', PHONE_B).sessionKey, PHONE_B, 14000);

    const delivered = await fireFromDisk(id);
    expect(delivered.map((s) => s.to)).toEqual([JID_B]);
  });
});
