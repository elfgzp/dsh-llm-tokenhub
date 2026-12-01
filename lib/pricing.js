/**
 * Token Plan 个人版积分计价。
 *
 * 数据来源是官方「积分抵扣价」表格的离线快照（data/pricing.json），因为
 * TokenHub 的对话接口**完全不返回倍率或积分** —— `/v1/models` 只有
 * id/name/context_length/max_output_tokens，chat 响应的 usage 也只有
 * prompt/completion/total 与 cached/reasoning 明细。所以倍率只能自带。
 *
 * 计价按「每百万 tokens 的积分价」线性折算：
 *
 *   积分 = 未命中缓存输入 × 输入价
 *        + 输出 × 输出价
 *        + 缓存命中输入 × 命中价
 *        + 缓存写入 × 写入价
 *       （各项均已 ÷ 1,000,000）
 *
 * 三个容易算错的地方，这里逐一处理：
 *
 * 1. **峰谷计费** —— deepseek-v4-pro-0813、deepseek/deepseek-flash、
 *    deepseek-v4.1-flash-1017 三个模型高峰价是空闲价的 2 倍。高峰是北京时间
 *    周一至周五 09:00–12:00、14:00–18:00，按**平台接收请求的时间**判定，
 *    不是响应返回时间。本模块以本地时间近似请求时间（同机同时区，误差仅在
 *    跨时段边界的秒级）。
 *
 * 2. **限时优惠** —— 部分模型有「刊例价 / 限时优惠」两套价。默认用刊例价：
 *    优惠随时结束，按优惠价显示会让人误以为额度更耐用，相反方向（显示偏高）
 *    只是保守，不会让人超支。配置项 `usePromotionalPricing` 可切。
 *
 * 3. **缓存写入** —— Kimi K3 / K3.1 Pro 的缓存写入按 5m / 1h 两档计价，
 *    两者单价不同。DSH 的 usage 只给一个 `cacheWriteTokens` 总数，无法分辨
 *    档位，因此按 5m 档计（更便宜那档）会让显示偏低。这里取 1h 档（更贵），
 *    与「宁可显示偏高」的保守方向一致。
 */

/** 每百万 tokens 的计价分母。 */
const PER_MILLION = 1_000_000;

/** 人民币/积分：官方「购买价格为每 20 积分人民币 1 元」。 */
export const CNY_PER_CREDIT = 1 / 20;

/** 一个价格档位（每百万 tokens 的积分价）。 */
const EMPTY = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/**
 * 把价格表里某模型某时段的价格摊平成统一形状。
 *
 * 表里 `cacheWrite` 可能是 `{ '5m': n, '1h': m }`，也可能是缺省。缺省表示该
 * 模型不计缓存写入费（官方表里就是 `-`），按 0 处理。
 *
 * @param {object|undefined} tier 价格表里的 `{ list, promo }`
 * @param {boolean} usePromo 是否采用限时优惠价
 * @returns {{input:number,output:number,cacheRead:number,cacheWrite:number}|undefined}
 */
function flatten(tier, usePromo) {
  if (tier === undefined) return undefined;
  const price = (usePromo ? tier.promo : undefined) ?? tier.list;
  if (price === undefined) return undefined;
  const cacheWrite = price.cacheWrite === undefined
    ? 0
    : (price.cacheWrite['1h'] ?? price.cacheWrite['5m'] ?? 0);
  return {
    input: price.input ?? 0,
    output: price.output ?? 0,
    cacheRead: price.cacheRead ?? 0,
    cacheWrite,
  };
}

/**
 * 判断某个时刻是否落在高峰时段。
 *
 * 高峰：北京时间周一至周五 09:00–12:00、14:00–18:00；周末全天空闲。
 * 用 `Intl.DateTimeFormat` 取北京时间，这样无论宿主在哪个时区都判对 ——
 * 直接读本地 `getHours()` 在时区不是 +08:00 的机器上会算错时段。
 *
 * @param {Date} at 判定时刻
 * @returns {boolean} 是否高峰
 */
export function isPeak(at) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  }).formatToParts(at);
  const get = type => parts.find(part => part.type === type)?.value;
  const weekday = get('weekday');
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  // hour12:false 在部分 ICU 版本上把午夜格式化成 "24"，归一到 0。
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const minutes = hour * 60 + minute;
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60);
}

/**
 * 解析一条 Token 用量记录应记多少积分。
 *
 * @param {object} usage DSH 的 TokenUsage：issue inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens
 * @param {object|undefined} entry 价格表里该模型的条目
 * @param {boolean} peak 该请求是否按高峰价计
 * @param {boolean} usePromo 是否采用限时优惠价
 * @returns {number|undefined} 积分；模型无价格数据时返回 undefined
 */
export function creditsFor(usage, entry, peak, usePromo) {
  if (entry === undefined) return undefined;
  const tier = entry.flat ?? (peak ? entry.peak : entry.offPeak);
  const price = flatten(tier, usePromo);
  if (price === undefined) return undefined;
  // 缓存命中与缓存写入都**已经包含在** prompt_tokens 里，必须从输入里扣掉再按
  // 各自单价计，否则同一批 token 会被算两遍。
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const freshInput = Math.max(0, (usage.inputTokens ?? 0) - cacheRead - cacheWrite);
  const output = usage.outputTokens ?? 0;
  const credits = freshInput * price.input
    + output * price.output
    + cacheRead * price.cacheRead
    + cacheWrite * price.cacheWrite;
  return credits / PER_MILLION;
}

/**
 * 把价格表整理成「模型 id → 便于展示与计价的行」。
 *
 * 展示用的是**输出价折算成"倍率"**：官方没有倍率概念，但用户真正在意的是
 * "这个模型贵几倍"。以 Hy4 flash 的输出价（40 积分/百万）为基准 1x，
 * 其余模型相对它换算 —— 这样选择器里一行 `x34` 就能直接横比贵贱。
 *
 * @param {object} data data/pricing.json 的内容
 * @returns {{entry:object,label:string,ratio:number}[]} 按输出价升序
 */
export function summarize(data) {
  const models = data?.models ?? {};
  const baseline = models['hy4-flash'];
  const baseOutput = flatten(baseline?.flat, false)?.output ?? 40;
  const rows = [];
  for (const [id, entry] of Object.entries(models)) {
    // 同一个模型可能登记了多个 id（官方别名），只保留与 id 同名的那条作为主行，
    // 其余由调用方按需查表，不在选择器里重复出现。
    if (entry.exactModelId !== id) continue;
    const price = flatten(entry.flat ?? entry.offPeak ?? entry.peak, false);
    if (price === undefined) continue;
    const ratio = price.output / baseOutput;
    rows.push({
      entry,
      id,
      price,
      ratio,
      label: formatRatio(ratio),
      peakSensitive: entry.peak !== undefined,
    });
  }
  return rows.sort((a, b) => a.ratio - b.ratio);
}

/**
 * 把倍率格式化成选择器里那一小段文字。
 *
 * 只保留一位小数：`x34`、`x9.5`；整数不带小数位。倍率本身是近似值，
 * 多给一位只会让人以为精度是真的。
 *
 * @param {number} ratio 相对基准的倍数
 * @returns {string} 形如 `x34` / `x9.5`
 */
export function formatRatio(ratio) {
  if (!Number.isFinite(ratio) || ratio <= 0) return '';
  const rounded = Math.round(ratio * 10) / 10;
  return 'x' + (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1));
}

/** 积分折算成人民币，保留两位。 */
export function creditsToCny(credits) {
  return credits * CNY_PER_CREDIT;
}

export { flatten as flattenTier, EMPTY as EMPTY_TIER };
