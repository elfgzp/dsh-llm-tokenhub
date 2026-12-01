# 设计说明

记录几个非显然的技术决定，以及被排除的方案 —— 后者同样重要，避免以后有人重新踩一遍。

## 为什么调价目表要离线快照

TokenHub 的对话接口不返回倍率或积分，这不是权限问题，是接口本身没有这个字段。已逐一实测：

| 探测点 | 结果 |
| --- | --- |
| `GET /v1/models` 的模型对象 | 仅 `id` / `name` / `created` / `status` / `context_length` / `max_output_tokens` |
| `POST /plan/v3/chat/completions` 的 `usage` | 仅 `prompt_tokens` / `completion_tokens` / `total_tokens` + `cached_tokens` / `reasoning_tokens` |
| 响应头 | 无 quota / credit / ratio |
| `/plan/v3/{pricing,usage,quota,credits,ratio,config,subscription,models/list}` | 全部 404 |
| `DescribeUsageRankList`（云 API） | 个人版返回 `Total=0`、`TopList=[]` |

所以价目表只能从官方文档的表格抓取，作为 `data/pricing.json` 内置。`fetchedAt` 字段记录抓取日期，调价后需要重新生成。

## 为什么不注册 LLM adapter

`tencent-tokenhub` 路由由内置的 `llm-pi-ai` 提供。对同一 provider 再调
`ctx.llm.registerAdapter([...], adapter)` 会抛 `DUPLICATE_ADAPTER`（该 API 是
all-or-nothing 的），把用户的整个模型列表弄挂。

所以本插件只做附加观测：挂 `llm/stream` waterfall，把上游迭代器包一层，边转发
边挑出 `usage` chunk。chunk 原样透传，不改任何内容 —— 改写会破坏会话日志的可
重建性（`llm/stream` 的 options 对 LOOP 构建的请求是深冻结的，强行改写会抛）。

## 为什么用 `/api` intercept 而不是自建频道

参考实现 `dsh-llm-tencent-intranet` 用 `connection.rpc.handle('/tencent-intranet', ...)`
自建频道。这条路在当前 DSH 版本上**不通**：`rpc.handle` 会把频道注册成
webServer 路由，但 `host-frontend-static` 的 fallback 先于它匹配，实测表现为
POST 一律 `405 Method Not Allowed`，且响应头是 `allow: GET, HEAD`（静态资源的
方法集）。

改用 `connection.rpc.intercept('/api', ...)`：在宿主共享的 `/api` 通道上拦截
属于本插件的端点。该通道的信任栅栏与会话鉴权已由宿主统一负责，客户端仍用
`connection.rpc.call('/api', 'tokenhub/status', ...)` 调用。

## 为什么倍率标签走 label 插槽而不是接管座位

`conversation.input.model.label` 是宿主留给第三方装饰模型名的位置（kind
`single` / `inline`），官方座位自己也用它渲染徽标。

接管整个 `conversation.input.model` 座位不可行：宿主 `SlotCore.register` 对
children 的每个键做**全局互斥**检查，官方 `ui-model-selection` 已声明
`label` / `options` / `pane` 三条，影子座位声明任何一条都会 throw、整座被摘掉；
不声明又拿不到 `renderSlot`。三条路互锁。

标签优先级取 `-1000`（现有最低 − 1），排在最后至少保证能显示，且不改变他人顺序。

## 计价的三个坑

### 峰谷

`deepseek-v4-pro-0813`、`deepseek/deepseek-flash`、`deepseek-v4.1-flash-1017`
高峰价是空闲价的 2 倍。高峰为北京时间周一至周五 09:00–12:00、14:00–18:00，
按**平台接收请求的时间**判定。

用 `Intl.DateTimeFormat` 取北京时间，不读本地 `getHours()` —— 后者在宿主时区
不是 +08:00 的机器上会判错时段。`hour12: false` 在部分 ICU 版本上把午夜格式
化成 `"24"`，需要 `% 24` 归一。

### 缓存扣减

缓存命中与缓存写入的 token **本来就在 `inputTokens` 里**。计价时必须
`freshInput = inputTokens - cacheRead - cacheWrite`，否则同一批 token 被算两遍。
这是最容易出错的一处，`test/pricing.test.js` 里有专门用例盯它。

### 缓存写入档位

Kimi K3 / K3.1 Pro 的缓存写入按 5m / 1h 两档分别计价，而 `usage` 只给一个
`cacheWriteTokens` 总数。本地取 **1h 档（更贵）**：无法分辨档位时，偏高的估计
只是让用户以为额度用得快，偏低的估计会让人超支。

## 本地估算 vs 官方已用

面板同时显示两者。它们**必然有偏差**，原因是：

- 峰谷按本地时钟近似请求接收时刻，跨边界有秒级误差
- 缓存写入档位无法分辨，一律按 1h 计
- 本地只统计本 DSH 进程观察到的调用；其它工具用同一把 Key 的消耗不在其中

所以定位是：本地数字回答「哪个模型在吃额度」，官方数字回答「还剩多少」。

## 凭据分离

两套凭据完全独立，互不通用：

- `TENCENT_TOKENHUB_API_KEY`（`sk-tp-` 开头）—— 对话/推理由 `llm-pi-ai` 使用
- `TENCENTCLOUD_SECRET_ID` / `TENCENTCLOUD_SECRET_KEY`（`AKID` 开头）—— 只有云
  API 能用，走 TC3-HMAC-SHA256 签名

对话 Key 换不出额度，SecretId 也发不了对话请求。都存进 DSH 凭据库
（`~/.dsh/.credentials.yaml`，0600），不写进配置文件。
