/**
 * 凭据写入/掩码逻辑的单元测试。
 *
 * 用内存里的假凭据服务，不用真宿主：这里的规则（白名单、空值=删除、掩码
 * 绝不泄漏明文）全是纯函数，起一个真实例只会让失败原因变得模糊。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CREDENTIAL_SPECS,
  inspectCredentials,
  isAllowedRef,
  maskSecret,
  setCredential,
  summarizeConfigured,
} from '../lib/credentials.js';
import { RPC } from '../lib/protocol.js';

/**
 * 假凭据服务。
 *
 * 刻意复刻宿主 `credentials-local` 的两条硬语义：
 * - `set` 拒绝空值（抛错），删除只能走 `unset`；
 * - `unset` 幂等。
 * 复刻是为了让被测代码不能靠「宿主其实能存空串」蒙混过关。
 */
function fakeCredentials(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    async resolve(ref) {
      const value = values.get(ref);
      return value === undefined ? undefined : { value, source: 'file' };
    },
    async set(ref, value) {
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error(`credentials-local: an empty value cannot be stored for "${ref}"; use unset`);
      }
      values.set(ref, value);
    },
    async unset(ref) {
      values.delete(ref);
    },
  };
}

/** 单测里引用名不做品牌包装。 */
const wrapRef = ref => ref;
/** 单测里 `resolve` 直接读假服务。 */
const readRef = (credentials, ref) => credentials.resolve(ref);

test('掩码：长值保留头尾各 4 位，中间打码', () => {
  assert.equal(maskSecret('EXAMPLE-id-1111'), 'EXAM****1111');
});

test('掩码：长度不超过 8 位时整串打码', () => {
  // 8 位时「前 4 + 后 4」相当于全额公开，必须退化成全打码。
  assert.equal(maskSecret('12345678'), '****');
  assert.equal(maskSecret('123456789'), '1234****6789');
  assert.equal(maskSecret('abc'), '****');
});

test('掩码：空值与非字符串都压成空串，不返回原文', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret(undefined), '');
  assert.equal(maskSecret(null), '');
  assert.equal(maskSecret(123456789), '');
});

test('白名单：只放行三个已声明的 ref', () => {
  for (const spec of CREDENTIAL_SPECS) assert.equal(isAllowedRef(spec.ref), true);
  assert.equal(isAllowedRef('DEEPSEEK_API_KEY'), false);
  assert.equal(isAllowedRef('client-connection/browser-session'), false);
  assert.equal(isAllowedRef(''), false);
  assert.equal(isAllowedRef(undefined), false);
  assert.equal(isAllowedRef(42), false);
});

test('inspect：未配置时 masked 为空串且 configured 为 false', async () => {
  const credentials = fakeCredentials();
  const { items } = await inspectCredentials(credentials, readRef);
  assert.equal(items.length, 3);
  for (const item of items) {
    assert.equal(item.configured, false);
    assert.equal(item.masked, '');
  }
  assert.deepEqual(items.map(item => item.ref), [
    'TENCENTCLOUD_SECRET_ID',
    'TENCENTCLOUD_SECRET_KEY',
    'TENCENT_TOKENHUB_API_KEY',
  ]);
});

test('inspect：返回掩码而不是明文', async () => {
  const credentials = fakeCredentials({ TENCENTCLOUD_SECRET_KEY: 'EXAMPLE-key-2222' });
  const { items } = await inspectCredentials(credentials, readRef);
  const item = items.find(entry => entry.ref === 'TENCENTCLOUD_SECRET_KEY');
  assert.equal(item.configured, true);
  assert.equal(item.masked, 'EXAM****2222');
  // 硬约束：响应里任何位置都不能出现明文。
  assert.equal(JSON.stringify(items).includes('EXAMPLE-key-2222'), false);
});

test('inspect：读凭据抛错时按未配置呈现，不把错误抛给面板', async () => {
  const credentials = {
    async resolve() { throw new Error('store exploded'); },
    async set() {},
    async unset() {},
  };
  const { items } = await inspectCredentials(credentials, readRef);
  for (const item of items) assert.equal(item.configured, false);
});

test('set：写入后立刻能在同一响应里读到新状态', async () => {
  const credentials = fakeCredentials();
  const result = await setCredential(credentials, { readRef, wrapRef }, 'TENCENTCLOUD_SECRET_ID', 'EXAMPLE-id-0000');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'set');
  assert.equal(credentials.values.get('TENCENTCLOUD_SECRET_ID'), 'EXAMPLE-id-0000');
  const item = result.items.find(entry => entry.ref === 'TENCENTCLOUD_SECRET_ID');
  assert.equal(item.configured, true);
  assert.equal(item.masked, 'EXAM****0000');
});

test('set：空字符串等价于删除，不调用 set', async () => {
  const credentials = fakeCredentials({ TENCENTCLOUD_SECRET_KEY: 'EXAMPLE-key-2222' });
  let setCalls = 0;
  const originalSet = credentials.set;
  credentials.set = async (...args) => { setCalls += 1; return originalSet.apply(credentials, args); };

  const result = await setCredential(credentials, { readRef, wrapRef }, 'TENCENTCLOUD_SECRET_KEY', '');
  assert.equal(result.action, 'unset');
  assert.equal(setCalls, 0);
  assert.equal(credentials.values.has('TENCENTCLOUD_SECRET_KEY'), false);
  const item = result.items.find(entry => entry.ref === 'TENCENTCLOUD_SECRET_KEY');
  assert.equal(item.configured, false);
});

test('set：空白字符串也当删除，避免把空格当成有效密钥存进去', async () => {
  const credentials = fakeCredentials({ TENCENT_TOKENHUB_API_KEY: 'sk-tp-fake' });
  const result = await setCredential(credentials, { readRef, wrapRef }, 'TENCENT_TOKENHUB_API_KEY', '   ');
  assert.equal(result.action, 'unset');
  assert.equal(credentials.values.has('TENCENT_TOKENHUB_API_KEY'), false);
});

test('set：删除不存在的凭据是幂等的', async () => {
  const credentials = fakeCredentials();
  const first = await setCredential(credentials, { readRef, wrapRef }, 'TENCENT_TOKENHUB_API_KEY', '');
  const second = await setCredential(credentials, { readRef, wrapRef }, 'TENCENT_TOKENHUB_API_KEY', '');
  assert.equal(first.action, 'unset');
  assert.equal(second.action, 'unset');
});

test('set：写入前 trim，落库值不带首尾空白', async () => {
  const credentials = fakeCredentials();
  await setCredential(credentials, { readRef, wrapRef }, 'TENCENT_TOKENHUB_API_KEY', '  sk-tp-fake  ');
  assert.equal(credentials.values.get('TENCENT_TOKENHUB_API_KEY'), 'sk-tp-fake');
});

test('set：白名单外的 ref 被拒绝，且没碰凭据库', async () => {
  const credentials = fakeCredentials();
  await assert.rejects(
    () => setCredential(credentials, { readRef, wrapRef }, 'DEEPSEEK_API_KEY', 'sk-should-not-be-written'),
    error => {
      assert.equal(error.code, 'credential-ref-not-allowed');
      assert.match(error.message, /不在白名单内/);
      return true;
    },
  );
  assert.equal(credentials.values.size, 0);
});

test('set：非字符串值被拒绝，错误码可区分', async () => {
  const credentials = fakeCredentials();
  await assert.rejects(
    () => setCredential(credentials, { readRef, wrapRef }, 'TENCENTCLOUD_SECRET_ID', { evil: true }),
    error => {
      assert.equal(error.code, 'credential-value-invalid');
      return true;
    },
  );
});

test('summarizeConfigured：云 API 要两把钥匙齐，TokenHub 只看自己的 Key', async () => {
  const onlyId = fakeCredentials({ TENCENTCLOUD_SECRET_ID: 'EXAMPLE-id-0000' });
  const partial = summarizeConfigured((await inspectCredentials(onlyId, readRef)).items);
  assert.equal(partial.cloudApi, false);
  assert.equal(partial.tokenhub, false);

  const both = fakeCredentials({
    TENCENTCLOUD_SECRET_ID: 'EXAMPLE-id-0000',
    TENCENTCLOUD_SECRET_KEY: 'FAKESECRETKEY0000000000000000',
    TENCENT_TOKENHUB_API_KEY: 'sk-tp-fake',
  });
  const full = summarizeConfigured((await inspectCredentials(both, readRef)).items);
  assert.equal(full.cloudApi, true);
  assert.equal(full.tokenhub, true);
});

test('协议：新增两个端点名已固定，且不与既有端点重名', () => {
  assert.equal(RPC.credentialsInspect, 'credentials-inspect');
  assert.equal(RPC.credentialsSet, 'credentials-set');
  const names = Object.values(RPC);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual(names.sort(), ['credentials-inspect', 'credentials-set', 'ratios', 'refresh', 'status']);
});
