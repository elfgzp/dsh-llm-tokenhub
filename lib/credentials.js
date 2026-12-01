/**
 * 凭据写入/删除/掩码读取的纯逻辑。
 *
 * 单独成模块而不是塞进 `index.js`，是因为这一层**不碰 Cordis 上下文**：
 * 传进来的只是一个 `{ resolve, set, unset }` 形状的对象。宿主上那个真正的
 * 服务是 `ctx.get('credentials')`，但它要求插件先声明注入、且只能同步取到；
 * 把这层收窄成一个普通对象后，单测可以用假实现把「空值 = 删除」「白名单」
 * 「掩码」这些规则逐条钉住，不需要起 DSH 实例。
 */

/**
 * 允许面板写入的凭据白名单。
 *
 * 为什么必须白名单而不是「只要是合法的 ref 名就写」：这个端点能被浏览器
 * 半边调用，等价于把「往凭据库里写任意键」的权限开放给了页面。DSH 的凭据
 * 库里还有 `client-connection/browser-session` 这类会话密钥，写坏了整个
 * Web 通道会立刻断。所以只放行本插件真正需要的那三个名字。
 *
 * `key` 是凭据库里的引用名；`kind` 只用于前端分组显示，服务端不解释它。
 */
export const CREDENTIAL_SPECS = Object.freeze([
  Object.freeze({
    ref: 'TENCENTCLOUD_SECRET_ID',
    kind: 'cloud-api',
    label: '云 API SecretId',
  }),
  Object.freeze({
    ref: 'TENCENTCLOUD_SECRET_KEY',
    kind: 'cloud-api',
    label: '云 API SecretKey',
  }),
  Object.freeze({
    ref: 'TENCENT_TOKENHUB_API_KEY',
    kind: 'tokenhub',
    label: 'TokenHub API Key',
  }),
]);

/** 白名单 ref 集合，供 O(1) 判定。 */
const ALLOWED_REFS = new Set(CREDENTIAL_SPECS.map(spec => spec.ref));

/**
 * 判断一个 ref 是否在白名单内。
 * @param {unknown} ref 候选引用名
 * @returns {boolean} 是否可写
 */
export function isAllowedRef(ref) {
  return typeof ref === 'string' && ALLOWED_REFS.has(ref);
}

/**
 * 把明文压成可显示的掩码。
 *
 * 规则刻意保守：长度不超过 8 时整串打码，因为「前 4 + 后 4」在 8 位上就等于
 * 全额公开。长度足够时留头尾各 4 位，够用户分辨「我填的是哪一把钥匙」，
 * 又不足以还原。**任何情况下都不返回明文**，这条是本模块的唯一硬约束。
 * @param {unknown} value 明文
 * @returns {string} 掩码
 */
export function maskSecret(value) {
  const text = typeof value === 'string' ? value : '';
  if (text.length === 0) return '';
  if (text.length <= 8) return '****';
  return `${text.slice(0, 4)}****${text.slice(-4)}`;
}

/**
 * 读一个 ref 的现状。
 *
 * `resolve` 而不是只信 `describe().configured`：`configured` 在环境变量、
 * `.env` 兜底层也会为真，而用户想知道的是「我在界面里填的那把钥匙在不在」。
 * 拿到值之后立刻压成掩码，明文不离开这个函数。
 *
 * @param {{resolve: Function}} credentials 凭据服务（或等价实现）
 * @param {string} ref 引用名
 * @returns {Promise<{ref:string,kind:string,label:string,configured:boolean,masked:string,source:string|undefined}>} 状态项
 */
async function inspectOne(credentials, spec, readRef) {
  let value;
  let source;
  try {
    // readRef 是调用方给的解析器：宿主侧它走 credentialRef() 包装，
    // 单测里它可以直接是恒等函数。这样本模块不必依赖品牌类型。
    const resolved = await readRef(credentials, spec.ref);
    if (resolved !== undefined) {
      value = resolved.value;
      source = resolved.source;
    }
  } catch {
    // 凭据服务读失败按「未配置」呈现：面板宁可让用户重填一次，也不要
    // 在界面上抛一个他无法处理的错误。
    value = undefined;
    source = undefined;
  }
  const configured = typeof value === 'string' && value.length > 0;
  return {
    ref: spec.ref,
    kind: spec.kind,
    label: spec.label,
    configured,
    masked: configured ? maskSecret(value) : '',
    ...(source === undefined ? {} : { source }),
  };
}

/**
 * 读全部白名单 ref 的掩码状态。
 * @param {object} credentials 凭据服务
 * @param {Function} readRef 解析器
 * @returns {Promise<{items:Array<object>}>} 状态数组
 */
export async function inspectCredentials(credentials, readRef) {
  const items = await Promise.all(
    CREDENTIAL_SPECS.map(spec => inspectOne(credentials, spec, readRef)),
  );
  return { items };
}

/**
 * 写入或删除一条凭据。
 *
 * 空值语义选择「删除」而不是「拒绝」：
 * 1. 用户清空输入框表达的就是「取消这一项」，前端再多一次确认只会多一次
 *    往返；
 * 2. `credentials.set` 本身就拒绝空值并提示改用 `unset`，宿主已经把这条
 *    语义定死了，这里顺着它走，不引入第二套约定；
 * 3. 删除是幂等的，重复提交空值不会产生额外状态。
 *
 * @param {object} credentials 凭据服务
 * @param {Function} readRef 解析器
 * @param {Function} wrapRef 把裸名包成品牌引用（宿主侧必需，单测恒等）
 * @param {unknown} refInput 候选 ref
 * @param {unknown} valueInput 候选明文
 * @returns {Promise<{ok:true,action:'set'|'unset',items:Array<object>}>} 写后状态
 */
export async function setCredential(credentials, { readRef, wrapRef }, refInput, valueInput) {
  if (!isAllowedRef(refInput)) {
    const error = new Error(`凭据 ${String(refInput)} 不在白名单内，只允许写入 ${[...ALLOWED_REFS].join(' / ')}`);
    error.code = 'credential-ref-not-allowed';
    throw error;
  }
  if (valueInput !== undefined && valueInput !== null && typeof valueInput !== 'string') {
    const error = new Error('凭据值必须是字符串');
    error.code = 'credential-value-invalid';
    throw error;
  }
  const ref = wrapRef(refInput);
  const value = typeof valueInput === 'string' ? valueInput.trim() : '';
  const action = value.length === 0 ? 'unset' : 'set';
  if (action === 'unset') {
    await credentials.unset(ref);
  } else {
    await credentials.set(ref, value);
  }
  const { items } = await inspectCredentials(credentials, readRef);
  return { ok: true, action, items };
}

/**
 * 从若干条状态项里挑出「三把钥匙是否齐」。
 *
 * 云 API 需要 SecretId + SecretKey 两把同时存在才能签名；TokenHub 对话
 * 只需要 `sk-tp-` Key。三者互相独立，所以分别给结论，不要合成一个布尔。
 * @param {Array<{ref:string,configured:boolean}>} items 状态项
 * @returns {{cloudApi:boolean,tokenhub:boolean}} 分组结论
 */
export function summarizeConfigured(items) {
  const byRef = new Map(items.map(item => [item.ref, item.configured === true]));
  return {
    cloudApi: byRef.get('TENCENTCLOUD_SECRET_ID') === true
      && byRef.get('TENCENTCLOUD_SECRET_KEY') === true,
    tokenhub: byRef.get('TENCENT_TOKENHUB_API_KEY') === true,
  };
}
