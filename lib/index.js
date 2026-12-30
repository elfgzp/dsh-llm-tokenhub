/**
 * @dsh-llm-tokenhub —— 腾讯云 TokenHub（Token Plan 个人版）的倍率、用量与额度。
 *
 * 这个插件**不注册 LLM adapter**。适配器已经由内置的 `llm-pi-ai` 以
 * `tencent-tokenhub` 路由存在；在同一个 provider 上再 `registerAdapter`
 * 会抛 `DUPLICATE_ADAPTER`，把用户的模型列表整个弄挂。所以这里只做三件
 * 附加观测的事，全部走公开的扩展点：
 *
 * 1. **用量拦截** —— 挂 `llm/stream` 这个 waterfall，把返回的异步迭代器包
 *    一层，边转发边挑出 `usage` chunk。只读不改：chunk 原样透传。
 * 2. **计价** —— 内置官方积分价快照，按 token 数算积分，带峰谷与缓存档位。
 * 3. **额度** —— 用云 API 的 SecretId/SecretKey 读套餐剩余额度。
 *
 * 三者都通过 `/tokenhub` RPC 频道交给客户端半边渲染。
 *
 * @module dsh-llm-tokenhub
 */

import z from '@deepseek-ai/schemastery';
import { credentialRef } from '@deepseek-ai/dsh-credentials';

import { UsageLedger } from './ledger.js';
import { creditsFor, summarize, isPeak, creditsToCny } from './pricing.js';
import { fetchQuota } from './quota.js';
import { createQuotaView, QUOTA_REFRESH_MS } from './quota-view.js';
import {
  CREDENTIAL_SPECS,
  inspectCredentials,
  isAllowedRef,
  setCredential,
  summarizeConfigured,
} from './credentials.js';
import { CHANNEL, RPC } from './protocol.js';
import pricingData from '../data/pricing.json' with { type: 'json' };

export const name = 'dsh-llm-tokenhub';

export const inject = ['credentials'];
export const provide = 'companyQuotaTokenHub';

/**
 * 静态依赖声明。
 *
 * Cordis 用这个数组在**挂载前**判定插件能否激活；缺了它，插件在服务尚未
 * 就绪时会停在「只校验了 schema、apply 从不执行」的状态。`llm` 用于挂
 * `llm/stream`，`connection` 用于注册精确 Fetch 路由，`credentials` 用于读
 * 两套凭据。全部标为可选（`ctx.inject`），所以任一缺失只让对应功能退化，
 * 不会阻塞整个插件。
 */
/**
 * 静态依赖：`credentials` 必须在 apply 之前就绪。
 *
 * 这里必须**硬依赖**而不是靠 `ctx.get('credentials')` 探测：Cordis 的服务
 * 代理要先在 `inject` 里登记，`ctx.get` 才能取到实例；只靠探测会在服务已
 * 挂载的情况下也返回 undefined，表现为「凭据文件明明有值却报未配置」。
 *
 * 早期版本还有第二个坑：用了 `ctx.setTimeout` 却没声明 `timer` 依赖，服务
 * 代理直接抛 `cannot get property "timer" without inject`，整个 apply 失败，
 * 而 Loader 只在启动日志打一行 warning —— 表现为「插件装了但完全不工作」。
 * 现在改为裸 `setTimeout`，不再额外依赖 timer。
 */

/** 只观测这一个 provider 的调用；其它路由原样透传。 */
export const PROVIDER = 'tencent-tokenhub';

/**
 * 插件配置。
 *
 * 两个凭据都走凭据引用（环境变量名风格），值存进 DSH 的凭据库而不是配置文件 ——
 * SecretKey 落到明文 YAML 里，跟直接贴聊天记录没区别。
 */
export const Config = z.object({
  /** 观测哪个 provider 的调用。默认就是本插件的目标路由。 */
  provider: z.string().default(PROVIDER),
  /** 云 API SecretId 的凭据引用名。 */
  secretIdEnv: z.string().role('credential-ref').default('TENCENTCLOUD_SECRET_ID'),
  /** 云 API SecretKey 的凭据引用名。 */
  secretKeyEnv: z.string().role('credential-ref').default('TENCENTCLOUD_SECRET_KEY'),
  /**
   * 是否采用限时优惠价而非刊例价。
   *
   * 默认 `false`：优惠随时结束，按优惠价显示会让人以为额度更耐用；按刊例价
   * 显示只会偏保守，不会导致超支。
   */
  usePromotionalPricing: z.boolean().default(false),
  /** 是否在模型选择器里显示倍率标签。 */
  showRatioInPicker: z.boolean().default(true),
  /** 额度轮询开关；关掉后只保留手动刷新。 */
  autoRefreshQuota: z.boolean().default(true),
});

/** 价格表快照的构建期信息，面板用来标注「这份价目表什么时候抓的」。 */
const PRICE_META = Object.freeze({
  source: pricingData.source,
  sourceTitle: pricingData.sourceTitle,
  fetchedAt: pricingData.fetchedAt,
  unit: pricingData.unit,
  cnyPerCredit: creditsToCny(1),
});

/**
 * 注册插件。
 * @param {import('@deepseek-ai/cordis').Context} ctx Cordis 上下文
 * @param {object} config 已校验的配置
 */
export function apply(ctx, config) {
  const ledger = new UsageLedger();
  /** 模型 id → 价格表条目。 */
  const priceByModel = new Map(Object.entries(pricingData.models));
  /** 倍率展示行，构建一次复用。 */
  const ratioRows = summarize(pricingData);

  /** 最近一次额度读数；`undefined` 表示还没读过。 */
  let quotaSnapshot;
  /** 进行中的额度读取，用于并发去重。 */
  let quotaPending;
  let generation = 0;
  const quotaView = createQuotaView(() => quotaSnapshot);
  if (typeof ctx.reflect?.provide === 'function') {
    ctx.effect(() => {
      const remove = ctx.reflect.provide(provide, quotaView.service);
      return () => {
        quotaView.dispose();
        return remove?.();
      };
    }, 'dsh-llm-tokenhub: passive quota view');
  }

  /**
   * 解析云 API 凭据。
   *
   * 两个引用必须都存在才算配置完整：光有 SecretId 发不出签名请求，缺任何
   * 一个都只能展示「未配置」，提示用户去补。
   *
   * @returns {Promise<{secretId:string,secretKey:string}|undefined>} 凭据或 undefined
   */
  async function resolveCredentials() {
    const credentials = ctx.get('credentials');
    if (credentials === undefined) return undefined;
    const read = async ref => {
      try {
        const value = await credentials.resolve(credentialRef(ref));
        return typeof value?.value === 'string' && value.value.length > 0 ? value.value : undefined;
      } catch {
        return undefined;
      }
    };
    const [secretId, secretKey] = await Promise.all([
      read(config.secretIdEnv),
      read(config.secretKeyEnv),
    ]);
    return secretId === undefined || secretKey === undefined ? undefined : { secretId, secretKey };
  }

  /**
   * 丢掉额度缓存，逼下一次 `status` 重新解析凭据。
   *
   * 这一条是「写入后状态必须立刻反映」的关键。`readQuota` 的缓存里存的是
   * **带着 `missingCredentials` 的失败快照**，凭据补上之后如果不清掉，面板
   * 会一直显示「未配置云 API 密钥」，直到 5 分钟轮询自然过期 —— 用户刚填完
   * 就看到「还是没配」，只会以为没保存成功。
   */
  function invalidateQuota() {
    generation++;
    quotaPending = undefined;
    quotaSnapshot = undefined;
    quotaView.notify();
  }

  /** 把裸引用名包成品牌引用；宿主侧的 `resolve/set/unset` 都要求品牌类型。 */
  const wrapRef = ref => credentialRef(ref);
  /** 解析一条凭据；返回 `{ value, source }` 或 undefined。 */
  const readRef = async (credentials, ref) => credentials.resolve(wrapRef(ref));

  /**
   * 读三把钥匙的掩码状态。
   * @returns {Promise<Array<object>>} 状态项
   */
  async function credentialItems() {
    const credentials = ctx.get('credentials');
    if (credentials === undefined) {
      // 服务缺失时仍然返回结构完整的「全部未配置」，而不是抛错：设置页
      // 至少能渲染出三个空输入框，而不是一片空白。
      return CREDENTIAL_SPECS.map(spec => ({
        ref: spec.ref, kind: spec.kind, label: spec.label, configured: false, masked: '',
      }));
    }
    const { items } = await inspectCredentials(credentials, readRef);
    return items;
  }

  /**
   * 读一次额度，复用进行中的读取。
   * @param {boolean} [force] 忽略缓存强制重读
   * @returns {Promise<object>} 额度快照
   */
  async function readQuota(force = false) {
    if (!force && quotaSnapshot !== undefined) return quotaSnapshot;
    if (quotaPending !== undefined) return quotaPending;
    const current = generation;
    const invalidated = () => ({ available: false, readAt: Date.now(), error: '额度已失效' });
    quotaPending = (async () => {
      const credentials = await resolveCredentials();
      if (generation !== current) return invalidated();
      if (credentials === undefined) {
        return {
          available: false,
          missingCredentials: true,
          readAt: Date.now(),
          error: `未配置云 API 密钥（${config.secretIdEnv} / ${config.secretKeyEnv}）`,
        };
      }
      try {
        return await fetchQuota(credentials);
      } catch (error) {
        return {
          available: false,
          readAt: Date.now(),
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })().then(snapshot => {
      if (generation !== current) return invalidated();
      quotaSnapshot = snapshot;
      quotaView.notify();
      return snapshot;
    }).finally(() => { if (generation === current) quotaPending = undefined; });
    return quotaPending;
  }

  /**
   * 把一条 usage 换算成积分并记账。
   *
   * @param {string} model 模型 id
   * @param {object} usage DSH TokenUsage
   * @param {string|undefined} sessionId 会话 id
   * @returns {number|undefined} 本次积分；模型无价格数据时为 undefined
   */
  function recordUsage(model, usage, sessionId) {
    const entry = priceByModel.get(model);
    const peak = isPeak(new Date());
    const credits = creditsFor(usage, entry, peak, config.usePromotionalPricing);
    ledger.record({ model, usage, credits, sessionId });
    return credits;
  }

  // ---------- 用量拦截 ----------

  //
  // `llm/stream` 是 waterfall：拿到 `next()` 的结果后再包一层异步迭代器返回，
  // chunk 原样 yield 给调用方，只在遇到 `usage` 时记账。之所以不在这里自己
  // 造流，是因为任何改写都会破坏会话日志的可重建性。
  //
  ctx.inject(['llm'], (scope) => {
    scope.effect(() => scope.llm.on?.('llm/stream', (options, next) => {
      if (options?.provider !== config.provider) return next();
      const inner = next();
      return (async function* observe() {
        let observed;
        for await (const chunk of inner) {
          if (chunk?.type === 'usage') observed = chunk.usage;
          yield chunk;
        }
        if (observed !== undefined) {
          try {
            recordUsage(options.model, observed, options.sessionId);
          } catch (error) {
            // 记账失败绝不能影响对话本身。
            ctx.logger?.warn?.('dsh-llm-tokenhub: 记录用量失败 %o', error);
          }
        }
      })();
    }), 'dsh-llm-tokenhub: 用量拦截');
  });

  // ---------- 额度轮询 ----------

  if (config.autoRefreshQuota) {
    ctx.effect(() => {
      // 首次读取放到下一个 tick：此时凭据服务与 connection 都已就绪，
      // 在 apply 里同步读会读到尚未挂载的服务。
      // 用裸 setTimeout 而不是 ctx.setTimeout：后者要声明 timer 依赖，
      // 为一次启动延迟不值得把整个插件挂在另一个服务上。
      const timer = setTimeout(() => { void readQuota(true); }, 0);
      return () => clearTimeout(timer);
    }, 'dsh-llm-tokenhub: 首次额度读取');

    ctx.effect(() => {
      const interval = setInterval(() => { void readQuota(true); }, QUOTA_REFRESH_MS);
      return () => clearInterval(interval);
    }, 'dsh-llm-tokenhub: 额度轮询');
  }

  // ---------- RPC ----------

  /**
   * 组装面板需要的全部状态。
   * @param {object} args RPC 参数
   * @returns {Promise<object>} 面板状态
   */
  async function status(args) {
    const quota = await readQuota(args?.forceQuota === true);
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : undefined;
    // 凭据三态在设置页要显示出来，但 `status` 的既有字段语义保持不变 ——
    // `configured` 仍只表示「云 API 密钥齐不齐」，三把钥匙的细节放在新增的
    // `credentials` 字段里，老版本客户端不认识它会直接忽略。
    const credentials = await credentialItems();
    return {
      provider: config.provider,
      configured: quota.missingCredentials !== true,
      credentials: {
        items: credentials,
        ...summarizeConfigured(credentials),
      },
      pricing: PRICE_META,
      usePromotionalPricing: config.usePromotionalPricing,
      showRatioInPicker: config.showRatioInPicker,
      quota,
      usage: {
        today: ledger.today(),
        session: ledger.session(sessionId),
        recent: ledger.recentDays(7),
      },
      ratios: ratioRows.map(row => ({
        model: row.id,
        name: row.entry.model,
        ratio: row.ratio,
        label: row.label,
        outputCredits: row.price.output,
        inputCredits: row.price.input,
        peakSensitive: row.peakSensitive,
      })),
    };
  }

  /**
   * 模型选择器需要的倍率标签。
   *
   * 单独一个轻量接口：选择器每次展开都会调，跟着 `status` 一起返回会把额度
   * 查询也拖进去。
   * @returns {Promise<object>} 模型 id → 标签
   */
  async function ratioLabels() {
    const labels = {};
    for (const row of ratioRows) {
      labels[row.id] = {
        label: row.label,
        ratio: row.ratio,
        outputCredits: row.price.output,
        peakSensitive: row.peakSensitive,
      };
    }
    return labels;
  }

  /** 丢弃额度缓存，强制下一次重读。 */
  async function refresh() {
    return readQuota(true);
  }

  // 凭据被别处改动（另一个面板、手改 .credentials.yaml 触发的 watcher 事件）
  // 时，同样要丢掉额度缓存，否则「文件里改了、界面没变」。
  //
  // 包 try/catch 是防御性的：Cordis 对未在 Events 接口里声明的事件名可能直接
  // 抛错。真抛了就退化成「只有本插件的写入会失效缓存」，不影响其它功能。
  ctx.inject(['credentials'], (scope) => {
    try {
      scope.effect(() => scope.on('credentials/reference-updated', ref => {
        if (ref === config.secretIdEnv || ref === config.secretKeyEnv) invalidateQuota();
      }), 'dsh-llm-tokenhub: 凭据变更失效额度缓存');
    } catch (error) {
      ctx.logger?.warn?.('dsh-llm-tokenhub: 订阅凭据变更失败，只在写入时失效缓存：%s', error?.message ?? error);
    }
  });

  /**
   * 写入或删除一条凭据。
   *
   * 白名单校验放在 `setCredential` 里（纯逻辑，单测覆盖），这里只负责把
   * 宿主服务与品牌引用包装传进去，并在写成功后失效额度缓存。
   * @param {object} args RPC 参数
   * @returns {Promise<object>} 写后状态
   */
  async function credentialsSet(args) {
    const credentials = ctx.get('credentials');
    if (credentials === undefined) {
      const error = new Error('凭据服务未就绪，无法写入');
      error.code = 'credentials-unavailable';
      throw error;
    }
    if (!isAllowedRef(args?.ref)) {
      // 提前拦一次，好给前端一个稳定的错误码；`setCredential` 里还有一层
      // 同规则校验，那是为了保证纯函数被单独调用时也安全。
      const error = new Error(`凭据 ${String(args?.ref)} 不在白名单内`);
      error.code = 'credential-ref-not-allowed';
      throw error;
    }
    const result = await setCredential(credentials, { readRef, wrapRef }, args.ref, args.value);
    // 凭据变了，缓存里的额度快照必然过期；立即丢弃，让调用方紧接着的
    // `status` 重新解析而不是命中旧的「未配置」。
    invalidateQuota();
    return {
      ok: true,
      action: result.action,
      items: result.items,
      ...summarizeConfigured(result.items),
    };
  }

  const dispatch = async (endpoint, payload) => {
    const args = payload !== null && typeof payload === 'object' ? payload : {};
    try {
      switch (endpoint) {
        case RPC.status: return { ok: true, value: await status(args) };
        case RPC.ratios: return { ok: true, value: await ratioLabels() };
        case RPC.refresh: return { ok: true, value: await refresh() };
        case RPC.credentialsInspect: return { ok: true, value: { items: await credentialItems() } };
        case RPC.credentialsSet: return { ok: true, value: await credentialsSet(args) };
        default: return { ok: false, error: { code: 'unknown-endpoint', message: '未知端点：' + endpoint } };
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          // 纯逻辑层抛的错自带业务码（如 `credential-ref-not-allowed`），
          // 原样透出，前端才能按码分支；没有码的走兜底。
          code: error?.code ?? 'tokenhub-failed',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  };

  // RPC 传输：在 `/api` 下注册精确 Fetch 路由。
  //
  // 三条候选路，前两条在本 DSH 版本上都走不通，这里记录下来免得重犯：
  //
  // 1. `connection.rpc.handle('/tokenhub', ...)` —— 自建频道前缀。它内部经
  //    webServer 注册路由，但静态资源 fallback 先匹配，实测 POST 一律 405
  //    且 `allow: GET, HEAD`（静态资源的方法集）。
  // 2. `connection.rpc.intercept('/api', ...)` —— 共享通道拦截。它按 channel
  //    在 Map 里只存**一个** interceptor，而 `/api` 上已由宿主 typertGateway
  //    占用，再注册会抛「already has an interceptor」。
  // 3. `connection.fetch.register({ path: '/api/tokenhub/...' })` —— 精确路由。
  //    精确路由在共享通道 fallback 之前匹配，且信任栅栏与 owner 鉴权仍由
  //    carrier 负责。唯一约束是每个 path 一条，所以这里每个端点注册一条。
  //
  // 客户端因此用 `connection.rpc.call('/api', 'tokenhub/status', ...)` 调用，
  // 信封形状与其它 Remote 端点一致。
  ctx.inject(['connection'], (scope) => {
    const connection = scope.get('connection');
    if (connection?.fetch?.register === undefined) {
      ctx.logger?.warn?.('dsh-llm-tokenhub: connection.fetch.register 不可用，面板将无法取数');
      return;
    }
    const endpoints = [RPC.status, RPC.ratios, RPC.refresh, RPC.credentialsInspect, RPC.credentialsSet];
    for (const endpoint of endpoints) {
      const path = `/api/tokenhub/${endpoint}`;
      try {
      scope.effect(() => connection.fetch.register({
        path,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async request => {
          let envelope = {};
          try { envelope = await request.json(); } catch { envelope = {}; }
          const rpcId = typeof envelope.rpcId === 'string' ? envelope.rpcId : 'unknown';
          const payload = envelope.payload !== null && typeof envelope.payload === 'object' ? envelope.payload : {};
          const result = await dispatch(endpoint, payload);
          return new Response(JSON.stringify({ type: 'server-response', rpcId, result }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
      }), `dsh-llm-tokenhub: ${path}`);
      } catch (error) {
        ctx.logger?.error?.('dsh-llm-tokenhub: 注册 %s 失败：%s', path, error?.message ?? error);
      }
    }
    ctx.logger?.info?.('dsh-llm-tokenhub: 已注册 /api/tokenhub/* 精确路由（%d 条）', endpoints.length);
  });

  ctx.logger?.info?.('dsh-llm-tokenhub: apply 已执行（provider=%s）', config.provider);
  ctx.logger?.info?.(
    'dsh-llm-tokenhub: 已启用，观测 %s，价目表 %s（%d 个模型）',
    config.provider, PRICE_META.fetchedAt, ratioRows.length,
  );
}
