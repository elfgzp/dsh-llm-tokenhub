/**
 * 签名与额度模块测试。
 *
 * 签名部分用固定输入验算，保证改动不会悄悄打破 TC3 规范；额度部分用 stub
 * fetch，不联网。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { authorization, fetchQuota, API_HOST } from '../lib/quota.js';

test('签名串包含 TC3 头与正确的服务名', () => {
  const header = authorization({
    secretId: 'AKIDexample',
    secretKey: 'secret',
    action: 'DescribeTokenPlanPersonalPackage',
    body: { ProductType: 'personal' },
    timestamp: 1_800_000_000,
  });
  assert.ok(header.startsWith('TC3-HMAC-SHA256 '));
  assert.ok(header.includes('Credential=AKIDexample/'));
  assert.ok(header.includes('/tokenhub/tc3_request'));
  assert.ok(header.includes('SignedHeaders=content-type;host;x-tc-action'));
  assert.match(header, /Signature=[0-9a-f]{64}$/);
});

test('签名对请求体敏感：不同 body 得到不同签名', () => {
  const sign = body => authorization({
    secretId: 'AKIDexample', secretKey: 'secret',
    action: 'DescribeTokenPlanPersonalPackage', body, timestamp: 1_800_000_000,
  });
  assert.notEqual(sign({ ProductType: 'personal' }), sign({ ProductType: 'personal-hunyuan' }));
});

test('签名对时间敏感：不同 timestamp 得到不同签名', () => {
  const sign = timestamp => authorization({
    secretId: 'AKIDexample', secretKey: 'secret',
    action: 'DescribeTokenPlanPersonalPackage', body: {}, timestamp,
  });
  assert.notEqual(sign(1_800_000_000), sign(1_800_000_001));
});

test('签名对密钥敏感', () => {
  const sign = secretKey => authorization({
    secretId: 'AKIDexample', secretKey, action: 'X', body: {}, timestamp: 1_800_000_000,
  });
  assert.notEqual(sign('a'), sign('b'));
});

/**
 * 造一个只实现 `fetch` 的假环境，把 callApi 的请求拦下来。
 * @param {object[]} responses 依次返回的响应体
 */
function stubFetch(responses) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    const body = responses[min(calls.length - 1, responses.length - 1)];
    return {
      ok: true,
      status: 200,
      json: async () => body ?? { Response: {} },
    };
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

const min = (a, b) => (a < b ? a : b);

test('额度：生效中的通用套餐被选为 primary', async () => {
  const stub = stubFetch([
    { Response: { PackageStatus: 'ACTIVE', TotalCredits: '5980', CycleCredits: '5980', TotalUsed: '116.01916455', TotalCycles: 1, CurrentCycle: 1, StartTime: '2026-12-01 11:01:32', ExpireTime: '2027-01-01 11:01:31', AutoRenewFlag: 0, InputToken: 1463541, OutputToken: 178349, CacheToken: 45180861, CacheWrite5mToken: 11264, ResourceId: 'pre-tp-gz-personal-1' } },
    { Response: { PackageStatus: 'DESTROYED', TotalCredits: '4760', CycleCredits: '4760', TotalUsed: '0' } },
  ]);
  try {
    const quota = await fetchQuota({ secretId: 'AK', secretKey: 'SK' });
    assert.equal(quota.available, true);
    assert.equal(quota.primary.label, '通用套餐');
    assert.equal(quota.primary.status, '生效中');
    assert.equal(quota.primary.cycleCredits, 5980);
    assert.ok(Math.abs(quota.primary.used - 116.01916455) < 1e-9);
    assert.ok(Math.abs(quota.primary.remaining - (5980 - 116.01916455)) < 1e-9);
    assert.equal(quota.primary.tokens.input, 1463541);
    assert.equal(quota.primary.tokens.cacheWrite, 11264);
    // 已销毁的混元套餐不进入 packages
    assert.equal(quota.packages.length, 1);
    // 两次调用都打到同一个域名
    assert.equal(stub.calls.length, 2);
    assert.ok(stub.calls.every(call => call.url === `https://${API_HOST}/`));
  } finally {
    stub.restore();
  }
});

test('额度：没有生效套餐时 available=false 并给出原因', async () => {
  const stub = stubFetch([
    { Response: { PackageStatus: 'DESTROYED', TotalCredits: '5980' } },
    { Response: { PackageStatus: 'DESTROYED', TotalCredits: '4760' } },
  ]);
  try {
    const quota = await fetchQuota({ secretId: 'AK', secretKey: 'SK' });
    assert.equal(quota.available, false);
    assert.match(quota.error, /没有生效中/);
  } finally {
    stub.restore();
  }
});

test('额度：云 API 报错时把错误信息带进 error', async () => {
  const stub = stubFetch([
    { Response: { Error: { Code: 'AuthFailure.SecretIdNotFound', Message: 'bad id' } } },
    { Response: { Error: { Code: 'AuthFailure.SecretIdNotFound', Message: 'bad id' } } },
  ]);
  try {
    const quota = await fetchQuota({ secretId: 'AK', secretKey: 'SK' });
    assert.equal(quota.available, false);
    assert.match(quota.error, /AuthFailure\.SecretIdNotFound/);
  } finally {
    stub.restore();
  }
});

test('额度：剩余不为负', async () => {
  const stub = stubFetch([
    { Response: { PackageStatus: 'ACTIVE', CycleCredits: '100', TotalUsed: '250' } },
    { Response: { PackageStatus: 'DESTROYED' } },
  ]);
  try {
    const quota = await fetchQuota({ secretId: 'AK', secretKey: 'SK' });
    assert.equal(quota.primary.remaining, 0);
    assert.equal(quota.primary.usedPercent, 100);
  } finally {
    stub.restore();
  }
});
