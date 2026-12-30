import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchQuota } from '../lib/quota.js';

const active = { PackageStatus: 'ACTIVE', CycleCredits: '10', TotalUsed: '0', ResourceId: 'not-public' };
function mockCloud(t, ...responses) {
  return t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({ Response: responses.shift() ?? { PackageStatus: 'DESTROYED' } }),
  }));
}

test('marks only explicit measured balances, without changing legacy fallback values', async t => {
  const partial = [
    { TotalUsed: undefined }, { TotalUsed: '' }, { TotalUsed: -1 }, { TotalUsed: '0xF' },
    { CycleCredits: undefined }, { CycleCredits: null }, { CycleCredits: 'bad' },
    { CycleCredits: undefined, TotalCredits: '50', TotalCycles: 5 },
  ];
  const cases = [...partial, {}, { TotalUsed: '10' }, { CycleCredits: undefined, TotalCredits: '10', TotalCycles: 1 }];
  mockCloud(t, ...cases.flatMap(patch => [{ ...active, ...patch }, { PackageStatus: 'STOPPED' }]));
  for (const [index] of cases.entries()) {
    const { primary } = await fetchQuota({});
    if (index === 0) assert.equal(primary.remaining, 10);
    assert.equal(primary.balanceVerified, index >= partial.length);
  }
});

test('exports detached, allowlisted, short-lived windows without fetching credentials', async t => {
  const { createQuotaView } = await import('../lib/quota-view.js');
  const fetch = mockCloud(t, { ...active, TotalUsed: '2.5' }, { ...active, TotalUsed: '10' });
  let cache;
  const view = createQuotaView(() => cache);
  const { service } = view;
  t.after(() => view.dispose());
  assert.deepEqual(Object.keys(service).sort(), ['health', 'onUpdate', 'snapshot']);
  assert.deepEqual(service.snapshot(), { pools: [] });
  assert.equal(fetch.mock.callCount(), 0);
  cache = await fetchQuota({});
  view.notify();
  const common = { id: 'tokenhub', label: '腾讯云 TokenHub', unit: '积分', reserved: null,
    sampledAt: cache.readAt, validUntil: cache.readAt + 300000 };
  const sample = service.snapshot();
  assert.deepEqual(sample.pools, [
    { ...common, window: '通用套餐 · 计费周期', remaining: 7.5 },
    { ...common, window: '混元套餐 · 计费周期', remaining: 0 },
  ]);
  sample.pools[0].remaining = 0;
  assert.equal(service.snapshot().pools[0].remaining, 7.5);
  cache.primary.balanceVerified = false;
  assert.equal(service.snapshot().pools[0].remaining, null);
  cache.readAt = Date.now() + 1000;
  assert.deepEqual(service.snapshot(), { pools: [] });
  cache.available = false;
  cache.readAt = Date.now();
  assert.deepEqual(service.snapshot(), { pools: [] });
  assert.equal(fetch.mock.callCount(), 2);
});

test('signals updates and expiry without passing raw data or retaining listeners', async t => {
  const { createQuotaView } = await import('../lib/quota-view.js');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 });
  mockCloud(t, active);
  let cache = await fetchQuota({});
  const view = createQuotaView(() => cache);
  const calls = [];
  view.service.onUpdate(() => { throw Error('observer failed'); });
  const stop = view.service.onUpdate((...args) => calls.push(args));
  view.notify();
  assert.deepEqual(calls, [[]]);
  t.mock.timers.tick(299999);
  assert.equal(view.service.snapshot().pools.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [[], []]);
  assert.deepEqual(view.service.snapshot(), { pools: [] });
  cache = undefined;
  view.notify();
  assert.equal(calls.length, 3);
  stop();
  view.notify();
  assert.equal(calls.length, 3);
  view.dispose();
});

async function plugin() {
  // Load the real entry point without installing or starting a host.
  const { registerHooks } = await import('node:module');
  const stubs = new Map([
    ['@deepseek-ai/dsh-credentials', 'export const credentialRef = value => value;'],
    ['@deepseek-ai/schemastery', 'const z = { object: x => x, string: () => z, boolean: () => z, role: () => z, default: x => x }; export default z;'],
  ]);
  const hook = registerHooks({ resolve(name, context, next) {
    if (!stubs.has(name)) return next(name, context);
    return { url: 'data:text/javascript,' + encodeURIComponent(stubs.get(name)), shortCircuit: true };
  } });
  try { return await import('../lib/index.js'); } finally { hook.deregister(); }
}

function host(t, apply) {
  const cleanups = [];
  const routes = new Map();
  const state = { reads: 0 };
  const services = {
    credentials: { resolve() { state.reads++; return { value: 'synthetic' }; } },
    connection: { fetch: { register(route) { routes.set(route.path, route.fetch); } } },
  };
  const ctx = {
    reflect: { provide(name, value) { state[name] = value; return () => { delete state[name]; }; } },
    inject([name], register) { if (services[name]) register(ctx); },
    effect(fn) { cleanups.push(fn()); },
    get(name) { return services[name]; },
    on(event, callback) { state[event] = callback; },
  };
  apply(ctx, { secretIdEnv: 'id', secretKeyEnv: 'key', autoRefreshQuota: false });
  state.refresh = () => routes.get('/api/tokenhub/refresh')({ json: async () => ({}) });
  state.invalidate = () => state['credentials/reference-updated']('id');
  state.dispose = () => { while (cleanups.length) cleanups.pop()?.(); };
  t.after(state.dispose);
  return state;
}

test('the host service observes refresh and invalidation without causing any read', async t => {
  const fetch = mockCloud(t, active);
  const { apply, provide } = await plugin();
  assert.equal(provide, 'companyQuotaTokenHub');
  const state = host(t, apply);
  const service = state[provide];
  const updates = [];
  service.onUpdate(() => updates.push(service.snapshot().pools.length));
  assert.deepEqual(service.snapshot(), { pools: [] });
  assert.equal(state.reads, 0);
  await state.refresh();
  assert.equal(service.snapshot().pools[0].remaining, 10);
  state.invalidate();
  assert.deepEqual(updates, [1, 0]);
  assert.deepEqual(service.snapshot(), { pools: [] });
  assert.equal(state.reads, 2);
  assert.equal(fetch.mock.callCount(), 2);
  state.dispose();
  assert.equal(state[provide], undefined);
  assert.deepEqual(service.snapshot(), { pools: [] });
});

test('an invalidated in-flight read cannot publish a former subscription', async t => {
  mockCloud(t, active);
  const { apply, provide } = await plugin();
  const state = host(t, apply);
  const service = state[provide];
  const old = state.refresh();
  await Promise.resolve();
  assert.equal(state.reads, 2);
  state.invalidate();
  await old;
  assert.deepEqual(service.snapshot(), { pools: [] });
});

test('reports a closed list of unavailable reasons without exposing the API response',async()=>{
  const {createQuotaView}=await import('../lib/quota-view.js')
  let state
  const view=createQuotaView(()=>state)
  assert.equal(view.service.health(),'pending')
  state={missingCredentials:true,error:'private'}
  assert.equal(view.service.health(),'unconfigured')
  state={available:false,packages:[{error:'private'}]}
  assert.equal(view.service.health(),'failed')
  state={available:false,packages:[{PackageStatus:'STOPPED'}]}
  assert.equal(view.service.health(),'inactive')
  state={available:true,readAt:Date.now()-300010,packages:[]}
  assert.equal(view.service.health(),'expired')
  state={available:true,readAt:Date.now(),source:'cloud-api',packages:[{productType:'personal',balanceVerified:true,remaining:3}]}
  assert.equal(view.service.health(),'ready')
  view.dispose()
  assert.equal(view.service.health(),'detached')
})
