/**
 * 宿主与浏览器半边共用的协议常量。
 *
 * 单独一个模块是为了让两端引用同一份字面量：频道名拼错在运行时表现为
 * 「面板一直空白」，而不是报错，排查成本高。
 */

/**
 * RPC 频道：复用宿主共享的 `/api`，本插件的端点在该频道上以 `tokenhub/` 前缀命名。
 *
 * 不用自建频道（如 `/tokenhub`）是有原因的：`connection.rpc.handle` 注册的
 * webServer 路由会被 `host-frontend-static` 的 fallback 抢先匹配，POST 一律
 * 405。`/api` 通道的信任栅栏与会话鉴权由宿主统一负责。
 */
export const CHANNEL = '/api';

/** 端点名。 */
export const RPC = Object.freeze({
  /** 面板全量状态：额度 + 今日/会话用量 + 倍率表。 */
  status: 'status',
  /** 只取倍率标签，供模型选择器使用。 */
  ratios: 'ratios',
  /** 强制重读额度。 */
  refresh: 'refresh',
  /**
   * 掩码读取三把凭据的配置状态。
   *
   * 单独一个端点而不是并进 `status`：`status` 会顺带触发云 API 额度查询，
   * 而设置页每敲一个字都要刷新配置状态，把它拖进一次云 API 调用既慢又会
   * 撞上 20 次/秒的频率限制。这个端点只读凭据库，是纯本地操作。
   */
  credentialsInspect: 'credentials-inspect',
  /** 写入或删除一条凭据；空值等价于删除。 */
  credentialsSet: 'credentials-set',
});
