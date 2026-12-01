/**
 * 本地用量账本：按模型、按会话累计 token 与积分。
 *
 * 为什么必须自己做：TokenHub 的 `DescribeUsageRankList` 对个人版套餐返回空
 * 结果（已实测 total=0），管控面只给「整包累计已用」，不按模型拆分。所以
 * 「这个模型花了多少」只能由我们自己从每次调用的 usage 里累加。
 *
 * 账本只做加法，且按 `(date, model)` 与 `sessionId` 两个维度保留 ——
 * 前者回答「今天用了多少」，后者回答「这次会话用了多少」。
 *
 * 口径上与官方 `TotalUsed` 一定会有偏差，原因是官方的抵扣按请求接收时刻的
 * 峰谷价结算，而本地只能按本地时钟近似；另外缓存写入档位官方按 5m/1h 分别
 * 计价，而 usage 只给一个总数。因此这里**默认把本地数字标注为估算**，
 * 面板同时显示官方 `TotalUsed` 作为对账基准。
 */

/** 账本保留的最大天数；超过的按天记录整体丢弃，避免文件无限增长。 */
const MAX_DAYS = 60;

/** 账本里保留的最大会话数；只留最近的，老会话退出后没人再查。 */
const MAX_SESSIONS = 50;

/**
 * 会话累计与按天累计的容器。
 *
 * 不做持久化的原子写与并发控制 —— 它只是一个观测账本，丢一条记录的代价是
 * 面板数字略有偏差，不值得为它引入文件锁与崩溃恢复。
 */
export class UsageLedger {
  /** 按天：`YYYY-MM-DD` → `{ [model]: { input, output, cacheRead, cacheWrite, credits } }` */
  #days = new Map();
  /** 按会话：sessionId → `{ [model]: { credits, calls, updatedAt } }` */
  #sessions = new Map();

  /**
   * 记一条调用。
   *
   * @param {object} record 一次调用的观测结果
   * @param {string} record.model 模型 id
   * @param {object} record.usage DSH TokenUsage
   * @param {number|undefined} record.credits 本次消耗积分；模型无价格数据时缺省
   * @param {string|undefined} record.sessionId 所属会话
   * @param {Date} [record.at] 记入的时间，缺省为现在
   */
  record({ model, usage, credits, sessionId, at = new Date() }) {
    const day = dayKey(at);
    const dayBucket = this.#days.get(day) ?? {};
    const dayEntry = dayBucket[model] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, credits: 0, calls: 0 };
    dayEntry.input += usage.inputTokens ?? 0;
    dayEntry.output += usage.outputTokens ?? 0;
    dayEntry.cacheRead += usage.cacheReadTokens ?? 0;
    dayEntry.cacheWrite += usage.cacheWriteTokens ?? 0;
    dayEntry.credits += credits ?? 0;
    dayEntry.calls += 1;
    dayBucket[model] = dayEntry;
    this.#days.set(day, dayBucket);

    if (sessionId !== undefined) {
      const sessionBucket = this.#sessions.get(sessionId) ?? {};
      const sessionEntry = sessionBucket[model]
        ?? { credits: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, updatedAt: 0 };
      sessionEntry.credits += credits ?? 0;
      sessionEntry.calls += 1;
      sessionEntry.input += usage.inputTokens ?? 0;
      sessionEntry.output += usage.outputTokens ?? 0;
      sessionEntry.cacheRead += usage.cacheReadTokens ?? 0;
      sessionEntry.cacheWrite += usage.cacheWriteTokens ?? 0;
      sessionEntry.updatedAt = at.getTime();
      sessionBucket[model] = sessionEntry;
      this.#sessions.set(sessionId, sessionBucket);
    }

    this.#trim();
  }

  /** 丢掉超期天数与超量会话。 */
  #trim() {
    if (this.#days.size > MAX_DAYS) {
      const keep = [...this.#days.keys()].sort().slice(-MAX_DAYS);
      const kept = new Map();
      for (const key of keep) kept.set(key, this.#days.get(key));
      this.#days = kept;
    }
    if (this.#sessions.size > MAX_SESSIONS) {
      const ordered = [...this.#sessions.entries()]
        .map(([id, bucket]) => [id, Math.max(0, ...Object.values(bucket).map(entry => entry.updatedAt))])
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_SESSIONS);
      const kept = new Map();
      for (const [id] of ordered) kept.set(id, this.#sessions.get(id));
      this.#sessions = kept;
    }
  }

  /**
   * 汇总今天的用量。
   * @param {Date} [now] 判定「今天」的时刻
   * @returns {object} 今日按模型明细与合计
   */
  today(now = new Date()) {
    return this.#summarize(this.#days.get(dayKey(now)) ?? {});
  }

  /**
   * 汇总某会话的用量。
   * @param {string|undefined} sessionId 会话 id
   * @returns {object} 该会话按模型明细与合计
   */
  session(sessionId) {
    if (sessionId === undefined) return this.#summarize({});
    return this.#summarize(this.#sessions.get(sessionId) ?? {});
  }

  /** 最近若干天的按天合计（用于画趋势）。 */
  recentDays(count = 7, now = new Date()) {
    const out = [];
    for (let offset = count - 1; offset >= 0; offset -= 1) {
      const at = new Date(now.getTime() - offset * 86_400_000);
      const bucket = this.#days.get(dayKey(at)) ?? {};
      const credits = Object.values(bucket).reduce((sum, entry) => sum + entry.credits, 0);
      out.push({ date: dayKey(at), credits });
    }
    return out;
  }

  /**
   * 把一个 `{[model]: stats}` 桶汇总成对外形状。
   * @param {object} bucket 桶
   * @returns {object} 明细 + 合计
   */
  #summarize(bucket) {
    const models = Object.entries(bucket)
      .map(([model, entry]) => ({
        model,
        credits: entry.credits,
        calls: entry.calls,
        tokens: {
          input: entry.input ?? 0,
          output: entry.output ?? 0,
          cacheRead: entry.cacheRead ?? 0,
          cacheWrite: entry.cacheWrite ?? 0,
        },
      }))
      .sort((a, b) => b.credits - a.credits);
    const total = models.reduce((sum, entry) => sum + entry.credits, 0);
    const calls = models.reduce((sum, entry) => sum + entry.calls, 0);
    return { models, total, calls };
  }
}

/**
 * 某时刻所属的自然日（本地时区）。
 *
 * 用本地时区而不是 UTC：账本回答的是「我今天花了多少」，跨时区时以用户的
 * 作息为准才有意义。
 *
 * @param {Date} at 时刻
 * @returns {string} `YYYY-MM-DD`
 */
export function dayKey(at) {
  const year = at.getFullYear();
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
