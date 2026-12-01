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
});
