/**
 * 腾讯云云 API 的 TC3-HMAC-SHA256 签名与 TokenHub 个人版额度查询。
 *
 * 为什么需要这一层：TokenHub 的对话接口（`/plan/v3`）只认 `sk-tp-` 的
 * 套餐 Key，而**额度只有管控面 API 才知道** —— 那是标准云 API，走
 * TC3-HMAC-SHA256 签名，要访问管理的 SecretId / SecretKey（`AKID...`）。
 * 两套凭据完全独立：对话 Key 换不出额度，SecretId 也发不了对话请求。
 *
 * 只依赖 node:crypto 与全局 fetch，不引入 SDK —— 整条链路上只有这一个
 * 签名算法和三个 Action，拉 tencentcloud-sdk-nodejs 是几十倍体积换来
 * 同样的结果。
 *
 * 相关文档：
 * - 签名方法 v3：https://cloud.tencent.com/document/api/1823/132284
 * - 查询个人版套餐详情：https://cloud.tencent.com/document/product/1823/140967
 */

import { createHash, createHmac } from 'node:crypto';

/** 云 API 端点与固定版本号。 */
export const API_HOST = 'tokenhub.tencentcloudapi.com';
export const API_VERSION = '2026-03-22';
/** 个人版套餐只在国内站广州与新加坡提供，本插件面向国内站。 */
export const API_REGION = 'ap-guangzhou';
/** 云 API 的服务名，取自域名前缀。 */
const SERVICE = 'tokenhub';

/**
 * 计算一次请求的 Authorization 头。
 *
 * 按官方 v3 规范：规范请求串 = HTTP 方法 + 规范 URI + 规范查询串 + 规范头部
 * + 签名头部列表 + 哈希后的请求体，逐层 HMAC 派生签名密钥。
 *
 * @param {object} input 签名输入
 * @param {string} input.secretId 云 API SecretId
 * @param {string} input.secretKey 云 API SecretKey
 * @param {string} input.action 接口名，如 DescribeTokenPlanPersonalPackage
 * @param {object} input.body 请求体
 * @param {number} input.timestamp UNIX 秒
 * @returns {string} Authorization 头的值
 */
export function authorization({ secretId, secretKey, action, body, timestamp }) {
  const payload = JSON.stringify(body ?? {});
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalHeaders = 'content-type:application/json; charset=utf-8\n'
    + `host:${API_HOST}\n`
    + `x-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const hashedPayload = createHash('sha256').update(payload).digest('hex');
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, hashedPayload].join('\n');
  const scope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(timestamp),
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');
  const kDate = createHmac('sha256', 'TC3' + secretKey).update(date).digest();
  const kService = createHmac('sha256', kDate).update(SERVICE).digest();
  const kSigning = createHmac('sha256', kService).update('tc3_request').digest();
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/**
 * 调一个 TokenHub 云 API。
 *
 * 云 API 的错误也走 HTTP 200，业务错误在 `Response.Error` 里 —— 只看状态码
 * 会把「密钥无效」当成成功。
 *
 * @param {object} credentials `{ secretId, secretKey }`
 * @param {string} action 接口名
 * @param {object} body 请求体
 * @param {AbortSignal} [signal] 取消信号
 * @returns {Promise<object>} 响应里的 `Response` 对象
 * @throws {Error} 网络失败或云 API 返回 Error 时抛错，消息取自云 API
 */
export async function callApi(credentials, action, body, signal) {
  const timestamp = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify(body ?? {});
  const response = await fetch(`https://${API_HOST}/`, {
    method: 'POST',
    headers: {
      Authorization: authorization({ ...credentials, action, body, timestamp }),
      'Content-Type': 'application/json; charset=utf-8',
      'X-TC-Action': action,
      'X-TC-Version': API_VERSION,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Region': API_REGION,
    },
    body: payload,
    signal,
  });
  if (!response.ok) {
    throw new Error(`TokenHub 云 API ${action} 返回 HTTP ${response.status}`);
  }
  const envelope = await response.json();
  const result = envelope?.Response;
  if (result === undefined) {
    throw new Error(`TokenHub 云 API ${action} 响应缺少 Response 字段`);
  }
  if (result.Error !== undefined) {
    const code = result.Error.Code ?? 'unknown';
    const message = result.Error.Message ?? '';
    throw new Error(`TokenHub 云 API ${action} 失败（${code}）：${message}`);
  }
  return result;
}

/**
 * 把接口返回的字符串数值解析成数字；缺失或非法时返回 undefined。
 *
 * 云 API 把额度、用量都放在字符串里（`"5980"`、`"116.01916455"`），
 * 直接参与算术会得到 NaN 或字符串拼接。
 *
 * @param {unknown} value 原始值
 * @returns {number|undefined} 解析结果
 */
function numberOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// Display fallbacks must never be taken as measurements by other plugins.
function measured(value) {
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value.trim())) return false;
  const amount = numberOf(value);
  return amount !== undefined && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER;
}

/** 套餐状态码到中文的映射；未知状态原样返回，便于排查新增状态。 */
const PACKAGE_STATUS = {
  ACTIVE: '生效中',
  PROCESSING: '处理中',
  FAILED: '创建失败',
  ISOLATED: '隔离/欠费',
  DESTROYED: '已销毁',
  USED_UP: '额度用尽',
  STOPPED: '已停止',
  UNPURCHASED: '未购买',
};

/**
 * 读个人版套餐额度。
 *
 * 两种套餐（通用 `personal`、混元 `personal-hunyuan`）共用同一把 Key，但额度
 * 单独计。插件只展示**生效中**的那一个：混元套餐过期后接口仍返回 DESTROYED
 * 记录，把它并进面板只会让「剩余」看起来凭空多出一块。
 *
 * @param {object} credentials `{ secretId, secretKey }`
 * @param {AbortSignal} [signal] 取消信号
 * @returns {Promise<object>} 额度快照；无有效套餐时 `available: false`
 */
export async function fetchQuota(credentials, signal) {
  const readAt = Date.now();
  const packages = [];
  for (const productType of ['personal', 'personal-hunyuan']) {
    let result;
    try {
      result = await callApi(credentials, 'DescribeTokenPlanPersonalPackage', { ProductType: productType }, signal);
    } catch (error) {
      // 未购买某一种套餐时云 API 报错，这不算失败：只要另一种有数据就照常展示。
      packages.push({ productType, error: error.message });
      continue;
    }
    packages.push({ productType, result });
  }

  const active = packages
    .filter(item => item.result !== undefined)
    .filter(item => item.result.PackageStatus === 'ACTIVE')
    .map(item => {
      const result = item.result;
      const totalCredits = numberOf(result.TotalCredits) ?? numberOf(result.CycleCredits) ?? 0;
      const used = numberOf(result.TotalUsed) ?? 0;
      const cycleCredits = numberOf(result.CycleCredits) ?? totalCredits;
      const balanceVerified = measured(result.TotalUsed) && (measured(result.CycleCredits) ||
        (result.CycleCredits == null && numberOf(result.TotalCycles) === 1 && measured(result.TotalCredits)));
      // 周期额度是本周期可用的量；已用可能跨周期累计，所以剩余按
      // 周期额度 − 本周期已用 计算，且不允许为负。
      const remaining = Math.max(0, cycleCredits - used);
      return {
        productType: item.productType,
        label: item.productType === 'personal-hunyuan' ? '混元套餐' : '通用套餐',
        status: PACKAGE_STATUS[result.PackageStatus] ?? result.PackageStatus,
        resourceId: result.ResourceId,
        cycleCredits,
        totalCredits,
        used,
        remaining,
        balanceVerified,
        usedPercent: cycleCredits > 0 ? Math.min(100, (used / cycleCredits) * 100) : 0,
        currentCycle: result.CurrentCycle,
        totalCycles: result.TotalCycles,
        startTime: result.StartTime,
        expireTime: result.ExpireTime,
        autoRenew: result.AutoRenewFlag === 1,
        tokens: {
          input: numberOf(result.InputToken) ?? 0,
          output: numberOf(result.OutputToken) ?? 0,
          cacheRead: numberOf(result.CacheToken) ?? 0,
          cacheWrite: numberOf(result.CacheWrite5mToken) ?? 0,
        },
      };
    });

  if (active.length === 0) {
    const failure = packages.find(item => item.error !== undefined);
    return {
      available: false,
      readAt,
      error: failure === undefined
        ? '该账号没有生效中的 Token Plan 个人版套餐'
        : `额度查询失败：${failure.error}`,
      packages,
    };
  }

  return {
    available: true,
    readAt,
    source: 'cloud-api',
    primary: active[0],
    packages: active,
  };
}
