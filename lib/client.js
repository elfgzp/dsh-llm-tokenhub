window.__ModuleLoader__.load({
  id: 'dsh-llm-tokenhub',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
/**
 * @dsh-llm-tokenhub 浏览器半边：模型选择器里的倍率标签 + 输入框旁的额度圆环。
 *
 * 两处都**只装饰，不接管**：
 *
 * - 倍率标签注册到官方的 `conversation.input.model.label`（kind `single` /
 *   `inline`）—— 那是宿主留给第三方装饰模型名的位置，官方座位自己也在用它
 *   渲染徽标。接管整个 `conversation.input.model` 座位是不可行的：宿主
 *   `SlotCore.register` 对 children 的键做全局互斥，官方已声明 label /
 *   options / pane 三条，影子座位声明任何一条都会抛错、整座被摘掉。
 * - 额度圆环注册到 `conversation.input.right`，与参考实现同一位置。
 *
 * 数据一律经宿主 RPC（`/tokenhub`）取，浏览器不直接访问腾讯云 —— 云 API 的
 * SecretKey 只存在于宿主凭据库里。
 *
 * @module dsh-llm-tokenhub/client
 */

var CHANNEL = '/api';
var RPC = Object.freeze({status:'status',ratios:'ratios',refresh:'refresh',credentialsInspect:'credentials-inspect',credentialsSet:'credentials-set'});

/**
 * 倍率标签的插槽优先级。
 *
 * 取「现有最低 − 1」：官方座位与其它插件都可能注册同一槽位，抢在前面会顶掉
 * 别人的装饰。排在最后至少保证自己的标签能显示，且不改变他人顺序。
 */
const LABEL_PRIORITY = -1000;

/** 额度轮询间隔；宿主侧 5 分钟校准一次，这里同节奏取结果。 */
const STATUS_POLL_MS = 60 * 1000;

var name = 'dsh-llm-tokenhub-client';

/** 插件在设置/插件页显示的名字。 */
const NS = 'dsh-llm-tokenhub';

/**
 * 浏览器半边入口。
 * @param {object} ctx 客户端上下文
 */
function apply(ctx) {
  const React = ctx.get('react') ?? globalThis.__DSH_REACT__;
  const h = React?.createElement;
  if (h === undefined) return;

  /** 面板状态缓存；由轮询与手动刷新共同维护。 */
  let state;
  /** 模型 id → 倍率标签，供 label 槽同步读取。 */
  let ratios = {};
  const listeners = new Set();

  const notify = () => { for (const listener of listeners) listener(); };

  /**
   * 调宿主 RPC。
   * @param {string} endpoint 端点名
   * @param {object} [payload] 参数
   * @returns {Promise<any>} 结果值；失败时为 undefined
   */
  async function callHost(endpoint, payload) {
    const rpc = ctx.connection?.rpc;
    if (rpc === undefined || typeof rpc.call !== 'function') return undefined;
    try {
      // 端点在本插件内用短名，发到 /api 频道时统一加 tokenhub/ 前缀。
      const result = await rpc.call(CHANNEL, 'tokenhub/' + endpoint, payload ?? {});
      return result !== null && result !== undefined && result.ok ? result.value : undefined;
    } catch {
      return undefined;
    }
  }

  /** 拉一次全量状态。 */
  async function refreshStatus(options) {
    const sessionId = ctx.session?.id;
    const value = await callHost(RPC.status, { sessionId, forceQuota: options?.forceQuota === true });
    if (value === undefined) return;
    state = value;
    ratios = Object.fromEntries((value.ratios ?? []).map(row => [row.model, row]));
    notify();
  }

  /** 订阅状态变化，供组件用。 */
  function useSnapshot() {
    const [snapshot, setSnapshot] = React.useState(state);
    React.useEffect(() => {
      const listener = () => setSnapshot(state);
      listeners.add(listener);
      listener();
      return () => { listeners.delete(listener); };
    }, []);
    return snapshot;
  }

  // ---------- 倍率标签 ----------

  /**
   * 模型名后面追加倍率。
   *
   * 只在本插件关注的 provider 上生效，其余 provider 的模型保持原样 —— 拿
   * 别的 provider 的模型名去我们这张价目表里查，只会查到 undefined 或错配。
   *
   * @param {object} props 插槽提供的 `{ provider, model, placement, selected }`
   * @returns {any} React 节点
   */
  function ModelLabelDecoration(props) {
    const providerId = props?.provider?.id;
    const modelId = props?.model?.id;
    if (providerId !== 'tencent-tokenhub' || modelId === undefined) return undefined;
    const row = ratios[modelId];
    if (row === undefined) return undefined;
    // 高峰期价格翻倍的模型加个标记：用户看到 x2 时不该以为那是最坏情况。
    const title = row.peakSensitive
      ? `${row.label} · 输出 ${row.outputCredits} 积分/百万 tokens（高峰时段 2 倍）`
      : `${row.label} · 输出 ${row.outputCredits} 积分/百万 tokens`;
    return h('span', {
      title,
      style: {
        marginLeft: '6px',
        fontSize: '11px',
        color: row.peakSensitive ? 'var(--dsh-color-warning, #d97706)' : 'var(--dsh-color-text-tertiary, #8a8a8e)',
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
      },
    }, row.label);
  }

  // ---------- 额度圆环 ----------

  /** 剩余百分比 → 颜色：>50% 绿，20~50% 黄，<20% 红。 */
  function ringColor(remainingPercent) {
    if (remainingPercent === undefined) return '#8a8a8e';
    if (remainingPercent > 50) return '#22c55e';
    if (remainingPercent >= 20) return '#eab308';
    return '#ef4444';
  }

  /** 积分 → 人民币字符串。 */
  function money(credits) {
    if (typeof credits !== 'number' || !Number.isFinite(credits)) return '—';
    return '¥' + (credits * (state?.pricing?.cnyPerCredit ?? 0.05)).toFixed(2);
  }

  /** 数字截断到指定小数位，避免面板里出现 116.01916455 这种尾巴。 */
  function round(value, digits = 1) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
    return value.toFixed(digits);
  }

  /**
   * 输入框右侧的额度按钮：圆环 + 悬停详情。
   * @returns {any} React 节点
   */
  function QuotaOrb() {
    const snapshot = useSnapshot();
    const [open, setOpen] = React.useState(false);
    const quota = snapshot?.quota;
    const primary = quota?.available === true ? quota.primary : undefined;
    const remainingPercent = primary === undefined ? undefined : 100 - primary.usedPercent;
    const color = ringColor(remainingPercent);
    const radius = 9;
    const circumference = 2 * Math.PI * radius;
    const dash = remainingPercent === undefined ? 0 : (remainingPercent / 100) * circumference;

    const caption = quota === undefined
      ? '额度加载中'
      : primary !== undefined
        ? `剩余 ${money(primary.remaining)} · ${round(remainingPercent)}%`
        : (quota.missingCredentials === true ? '未配置云 API 密钥' : (quota.error ?? '额度不可用'));

    return h('div', { style: { position: 'relative', display: 'inline-flex' } },
      h('button', {
        type: 'button',
        onClick: () => setOpen(value => !value),
        title: caption,
        'aria-label': caption,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: '6px',
          padding: '4px 8px', borderRadius: '999px',
          border: '1px solid var(--dsh-color-border, #3a3a3c)',
          background: 'transparent', color: 'inherit', cursor: 'pointer',
          fontSize: '12px',
        },
      },
      h('svg', { width: 22, height: 22, viewBox: '0 0 22 22' },
        h('circle', { cx: 11, cy: 11, r: radius, fill: 'none', stroke: 'var(--dsh-color-border, #3a3a3c)', strokeWidth: 2 }),
        h('circle', {
          cx: 11, cy: 11, r: radius, fill: 'none', stroke: color, strokeWidth: 2,
          strokeDasharray: `${dash} ${circumference}`, strokeLinecap: 'round',
          transform: 'rotate(-90 11 11)',
        }),
      ),
      h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, caption),
      ),
      open ? h(QuotaPopover, { snapshot, onClose: () => setOpen(false) }) : null,
    );
  }

  /**
   * 悬停/点击展开的额度详情。
   * @param {object} props `{ snapshot, onClose }`
   * @returns {any} React 节点
   */
  function QuotaPopover({ snapshot, onClose }) {
    const quota = snapshot?.quota;
    const primary = quota?.available === true ? quota.primary : undefined;
    const today = snapshot?.usage?.today;
    const session = snapshot?.usage?.session;

    const row = (label, value, hint) => h('div', {
      style: { display: 'flex', justifyContent: 'space-between', gap: '16px', padding: '3px 0', fontSize: '12px' },
    },
    h('span', { style: { color: 'var(--dsh-color-text-tertiary, #8a8a8e)' } }, label),
    h('span', { style: { fontVariantNumeric: 'tabular-nums' }, title: hint ?? '' }, value),
    );

    return h('div', {
      style: {
        position: 'absolute', bottom: 'calc(100% + 8px)', right: 0, zIndex: 40,
        minWidth: '280px', padding: '12px 14px', borderRadius: '10px',
        border: '1px solid var(--dsh-color-border, #3a3a3c)',
        background: 'var(--dsh-color-surface-raised, #1f1f22)',
        boxShadow: '0 8px 24px rgba(0,0,0,.35)',
      },
    },
    h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' } },
      h('strong', { style: { fontSize: '13px' } }, '腾讯云 TokenHub'),
      h('button', {
        type: 'button', onClick: onClose,
        style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '14px' },
      }, '×'),
    ),

    primary === undefined
      ? h('div', { style: { fontSize: '12px', lineHeight: 1.6, color: 'var(--dsh-color-text-secondary, #b0b0b4)' } },
        quota?.missingCredentials === true
          ? h('span', null,
            '未配置云 API 密钥。额度查询需要访问管理的 SecretId / SecretKey（与对话用的 sk-tp- 是两套凭据）。',
            h('br'),
            h('a', {
              href: 'https://console.cloud.tencent.com/capi',
              target: '_blank', rel: 'noreferrer',
              style: { color: 'var(--dsh-color-brand, #4b9eff)' },
            }, '前往创建'),
            ' 后在凭据库中设置 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY。',
            )
          : (quota?.error ?? '额度暂不可用'))
      : h(React.Fragment, null,
        row('套餐', `${primary.label} · ${primary.status}`),
        row('剩余', `${round(primary.remaining, 1)} 积分 · ${money(primary.remaining)}`),
        row('已用', `${round(primary.used, 1)} 积分 · ${round(primary.usedPercent, 1)}%`),
        row('周期', `${primary.startTime?.slice(0, 10)} ~ ${primary.expireTime?.slice(0, 10)}`),
        row('周期额度', `${primary.cycleCredits} 积分`),
        primary.autoRenew ? row('续费', '自动续费已开') : null,
        h('div', { style: { height: '1px', background: 'var(--dsh-color-border, #3a3a3c)', margin: '8px 0' } }),
        row('今日消耗（本地估算）', `${round(today?.total, 2)} 积分 · ${money(today?.total)}`),
        row('本会话（本地估算）', `${round(session?.total, 2)} 积分 · ${session?.calls ?? 0} 次调用`),
        h('div', { style: { fontSize: '11px', opacity: 0.62, marginTop: '6px', lineHeight: 1.5 } },
          '本地估算按官方积分价快照折算，与官方「已用」会有偏差：',
          '峰谷时段按本地时钟判定，缓存写入档位 usage 不提供。',
          h('br'),
          `价目表抓取于 ${snapshot?.pricing?.fetchedAt ?? '—'}。`,
        ),
      ),
    );
  }

  // ---------- 注册槽位 ----------

  ctx.slots?.inject?.('conversation.input.model.label', () => {
    try {
      return ctx.slots.register(
        { name: 'conversation.input.model.label', priority: LABEL_PRIORITY, locale: NS },
        props => h(ModelLabelDecoration, props),
      );
    } catch (error) {
      // 标签注册失败不能连累额度面板：两者是完全独立的功能。
      ctx.logger?.warn?.('dsh-llm-tokenhub: 倍率标签注册失败', error);
      return () => {};
    }
  });

  ctx.slots?.inject?.('conversation.input.right', () => ctx.slots.register(
    { name: 'conversation.input.right', priority: LABEL_PRIORITY, locale: NS },
    () => h(QuotaOrb, null),
  ));

  // ---------- 初始拉取与轮询 ----------

  void refreshStatus({ forceQuota: true });
  const timer = setInterval(() => { void refreshStatus(); }, STATUS_POLL_MS);
  ctx.effect(() => () => clearInterval(timer), 'dsh-llm-tokenhub: 状态轮询');
  ctx.effect(() => ctx.remote?.$on?.('credentials/reference-updated', () => { void refreshStatus({ forceQuota: true }); }), 'dsh-llm-tokenhub: 凭据变更');
}

    exports.apply = apply;
    exports.name = name;
    return module.exports;
  }
});
