/**
 * 计价模块测试：倍率、峰谷、缓存扣减、限时优惠。
 *
 * 这些断言直接对应几个容易算错的点，改价目表或改公式时会立刻红。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { creditsFor, isPeak, summarize, formatRatio, creditsToCny, flattenTier } from '../lib/pricing.js';

const here = dirname(fileURLToPath(import.meta.url));
const pricing = JSON.parse(readFileSync(join(here, '..', 'data', 'pricing.json'), 'utf8'));

test('峰谷判定按北京时间，周末全天空闲', () => {
  const peak = iso => isPeak(new Date(iso));
  // 工作日高峰
  assert.equal(peak('2026-12-01T09:00:00+08:00'), true);
  assert.equal(peak('2026-12-01T11:59:00+08:00'), true);
  assert.equal(peak('2026-12-01T14:00:00+08:00'), true);
  assert.equal(peak('2026-12-01T17:59:00+08:00'), true);
  // 工作日空闲：午休、晚间、清晨
  assert.equal(peak('2026-12-01T12:00:00+08:00'), false);
  assert.equal(peak('2026-12-01T13:59:00+08:00'), false);
  assert.equal(peak('2026-12-01T18:00:00+08:00'), false);
  assert.equal(peak('2026-12-01T08:59:00+08:00'), false);
  // 周末全天空闲
  assert.equal(peak('2026-12-05T10:00:00+08:00'), false);
  assert.equal(peak('2026-12-06T15:00:00+08:00'), false);
});

test('峰谷判定不依赖宿主时区', () => {
  // 同一时刻用带偏移的字符串表达，解析后是同一个 UTC 瞬间，
  // 判定必须一致 —— 否则时区不是 +08:00 的机器会算错时段。
  const instant = Date.parse('2026-12-01T10:00:00+08:00');
  assert.equal(isPeak(new Date(instant)), true);
  assert.equal(isPeak(new Date(instant)), isPeak(new Date(instant)));
  // UTC 02:00 == 北京 10:00
  assert.equal(isPeak(new Date('2026-12-01T02:00:00Z')), true);
});

test('缓存命中与写入从输入里扣掉，不重复计价', () => {
  const entry = pricing.models['deepseek-v4-pro-0813'];
  const usage = {
    inputTokens: 1_000_000,      // 其中 40 万缓存命中、10 万缓存写入
    outputTokens: 100_000,
    cacheReadTokens: 400_000,
    cacheWriteTokens: 100_000,
  };
  const credits = creditsFor(usage, entry, false, false);
  // 空闲档：未命中输入 50 万 × 90 + 输出 10 万 × 270 + 命中 40 万 × 3
  //        = 45 + 27 + 1.2 = 73.2
  const expected = (500_000 * 90 + 100_000 * 270 + 400_000 * 3) / 1_000_000;
  assert.ok(Math.abs(credits - expected) < 1e-9, `期望 ${expected}，实际 ${credits}`);
});

test('高峰价是空闲价的 2 倍', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const id of ['deepseek-v4-pro-0813', 'deepseek/deepseek-flash', 'deepseek-v4.1-flash-1017']) {
    const entry = pricing.models[id];
    const off = creditsFor(usage, entry, false, false);
    const on = creditsFor(usage, entry, true, false);
    assert.ok(Math.abs(on - off * 2) < 1e-9, `${id} 高峰价应为空闲价 2 倍：${off} vs ${on}`);
  }
});

test('无峰谷的模型在两个时段同价', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const entry = pricing.models['glm-5.4'];
  assert.equal(creditsFor(usage, entry, false, false), creditsFor(usage, entry, true, false));
});

test('限时优惠价低于刊例价，且可切换', () => {
  const entry = pricing.models['glm-5.3'];
  assert.ok(entry.flat.promo !== undefined, 'glm-5.3 应当有限时优惠档');
  const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const list = creditsFor(usage, entry, false, false);
  const promo = creditsFor(usage, entry, false, true);
  assert.ok(promo < list, `优惠价 ${promo} 应低于刊例价 ${list}`);
});

test('模型无价格数据时返回 undefined 而不是 0', () => {
  const usage = { inputTokens: 100, outputTokens: 100 };
  assert.equal(creditsFor(usage, undefined, false, false), undefined);
});

test('倍率以 Hy4 flash 为基准，且按输出价排序', () => {
  const rows = summarize(pricing);
  assert.ok(rows.length > 0);
  const baseline = rows.find(row => row.id === 'hy4-flash');
  assert.equal(baseline.label, 'x1');
  // 升序
  for (let i = 1; i < rows.length; i += 1) {
    assert.ok(rows[i].ratio >= rows[i - 1].ratio, `第 ${i} 行不是升序`);
  }
  // 最贵的应当是 kimi-k3（x50）
  const top = rows[rows.length - 1];
  assert.equal(top.id, 'kimi-k3');
  assert.equal(top.label, 'x50');
});

test('倍率格式化只留一位小数', () => {
  assert.equal(formatRatio(1), 'x1');
  assert.equal(formatRatio(1.35), 'x1.4');
  assert.equal(formatRatio(6.75), 'x6.8');
  assert.equal(formatRatio(50), 'x50');
  assert.equal(formatRatio(0), '');
  assert.equal(formatRatio(Number.NaN), '');
});

test('积分折算人民币按 20 积分 1 元', () => {
  assert.equal(creditsToCny(5980), 299);
  assert.ok(Math.abs(creditsToCny(116.01916455) - 5.8009582275) < 1e-9);
});

test('缓存写入取 1h 档（更贵那档），方向保守', () => {
  const entry = pricing.models['kimi-k3'];
  const price = flattenTier(entry.flat, false);
  assert.equal(price.cacheWrite, 800, 'Kimi K3 的 1h 缓存写入价是 800');
});

test('价目表快照结构完整', () => {
  assert.ok(typeof pricing.source === 'string' && pricing.source.startsWith('https://'));
  assert.ok(typeof pricing.fetchedAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(pricing.fetchedAt));
  for (const [id, entry] of Object.entries(pricing.models)) {
    assert.equal(entry.exactModelId, id, `${id} 的 exactModelId 应与键一致`);
    const tier = entry.flat ?? entry.offPeak;
    assert.ok(tier !== undefined, `${id} 缺少价格档`);
    assert.ok(typeof tier.list.output === 'number' && tier.list.output > 0, `${id} 输出价应为正数`);
  }
});
