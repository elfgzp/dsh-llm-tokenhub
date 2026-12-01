/**
 * 账本测试：按天、按会话累加，裁剪，以及跨日边界。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageLedger, dayKey } from '../lib/ledger.js';

const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({
  inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite,
});

test('按模型累加今日用量', () => {
  const ledger = new UsageLedger();
  const at = new Date('2026-12-01T10:00:00+08:00');
  ledger.record({ model: 'a', usage: usage(100, 50), credits: 1.5, sessionId: 's1', at });
  ledger.record({ model: 'a', usage: usage(200, 60), credits: 2.0, sessionId: 's1', at });
  ledger.record({ model: 'b', usage: usage(10, 5), credits: 0.1, sessionId: 's1', at });

  const today = ledger.today(at);
  assert.equal(today.calls, 3);
  assert.ok(Math.abs(today.total - 3.6) < 1e-9);
  const a = today.models.find(row => row.model === 'a');
  assert.equal(a.tokens.input, 300);
  assert.equal(a.tokens.output, 110);
  assert.equal(a.calls, 2);
  // 按积分降序
  assert.equal(today.models[0].model, 'a');
});

test('按会话累加，且不串会话', () => {
  const ledger = new UsageLedger();
  const at = new Date('2026-12-01T10:00:00+08:00');
  ledger.record({ model: 'a', usage: usage(100, 50), credits: 1, sessionId: 's1', at });
  ledger.record({ model: 'a', usage: usage(100, 50), credits: 2, sessionId: 's2', at });

  assert.ok(Math.abs(ledger.session('s1').total - 1) < 1e-9);
  assert.ok(Math.abs(ledger.session('s2').total - 2) < 1e-9);
  assert.equal(ledger.session(undefined).total, 0);
  assert.equal(ledger.session('nope').total, 0);
});

test('跨日不计入今日', () => {
  const ledger = new UsageLedger();
  ledger.record({
    model: 'a', usage: usage(100, 50), credits: 1,
    sessionId: 's1', at: new Date('2026-11-30T23:59:00+08:00'),
  });
  const today = ledger.today(new Date('2026-12-01T00:01:00+08:00'));
  assert.equal(today.total, 0);
  // 但会话维度跨日累计，因为它问的是「这次会话花了多少」
  assert.ok(Math.abs(ledger.session('s1').total - 1) < 1e-9);
});

test('credits 缺失时按 0 计但不丢 token', () => {
  const ledger = new UsageLedger();
  const at = new Date('2026-12-01T10:00:00+08:00');
  ledger.record({ model: 'unknown', usage: usage(500, 100), credits: undefined, sessionId: 's1', at });
  const today = ledger.today(at);
  assert.equal(today.total, 0);
  assert.equal(today.models[0].tokens.input, 500);
});

test('最近 7 天序列长度与顺序', () => {
  const ledger = new UsageLedger();
  const now = new Date('2026-12-01T10:00:00+08:00');
  ledger.record({ model: 'a', usage: usage(1, 1), credits: 5, sessionId: 's', at: now });
  const recent = ledger.recentDays(7, now);
  assert.equal(recent.length, 7);
  assert.equal(recent[6].date, '2026-12-01');
  assert.ok(Math.abs(recent[6].credits - 5) < 1e-9);
  assert.equal(recent[5].credits, 0);
});

test('超量天数被裁剪，保留最近的', () => {
  const ledger = new UsageLedger();
  const base = new Date('2026-09-01T10:00:00+08:00');
  for (let i = 0; i < 70; i += 1) {
    ledger.record({
      model: 'a', usage: usage(1, 1), credits: 1, sessionId: 's',
      at: new Date(base.getTime() + i * 86_400_000),
    });
  }
  // 裁剪在写入时发生，账本里只留最近 60 天（第 10~69 天）。
  const last = new Date(base.getTime() + 69 * 86_400_000);
  // 覆盖全部 70 天：头 10 天已被裁掉，读出来是 0。
  const all = ledger.recentDays(70, last);
  assert.equal(all.length, 70);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(all[i].credits, 0, `第 ${i + 1} 天应已被裁掉`);
  }
  for (let i = 10; i < 70; i += 1) {
    assert.ok(all[i].credits > 0, `第 ${i + 1} 天应仍在账本里`);
  }
  // 只读最近 60 天时，全部都有数据。
  assert.ok(ledger.recentDays(60, last).every(day => day.credits > 0));
});

test('dayKey 用本地时区', () => {
  assert.equal(dayKey(new Date(2026, 11, 1, 0, 0, 0)), '2026-12-01');
  assert.equal(dayKey(new Date(2026, 0, 5, 23, 59, 0)), '2026-01-05');
});
