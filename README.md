# dsh-llm-tokenhub

在 [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/)（DSH）里使用**腾讯云 TokenHub — Token Plan 个人版**时的三件事：倍率、用量、额度。

它**不注册模型提供方** —— 提供方由内置的 `llm-pi-ai` 以 `tencent-tokenhub` 路由给出（见下方「前置」）。本插件只在其之上补三块 TokenHub 自己没有的信息：

- **倍率标签** —— 模型选择器里每个模型名后跟一个 `xN`，以 Hy4 flash 的输出价为基准 1x，直接横比贵贱。峰谷计价的模型用黄色标注。
- **本地用量账本** —— 按模型 / 按天 / 按会话累计 token 与积分。TokenHub 的个人版用量接口不按模型拆分（实测 `DescribeUsageRankList` 返回空），这块只能自己算。
- **套餐额度圆环** —— 输入框右侧的小圆环显示本周期剩余比例，绿 / 黄 / 红三档，点开看已用、剩余、折算人民币、今日与本次会话消耗。

## 为什么倍率要"自己带"

TokenHub 的接口**不返回任何倍率或积分信息**，这不是配置问题：

| 探测点 | 实际返回 |
| --- | --- |
| `GET /v1/models` | 只有 `id` / `name` / `created` / `status` / `context_length` / `max_output_tokens` |
| chat completions 的 `usage` | 只有 `prompt_tokens` / `completion_tokens` / `total_tokens` + `cached_tokens` / `reasoning_tokens` |
| 响应头 | 无 quota / credit 字段 |
| `/plan/v3` 下的 pricing / usage / quota / credits / ratio | 全部 404 |

所以插件内置了一份官方 [积分抵扣价](https://cloud.tencent.com/document/product/1823/133811) 的离线快照（`data/pricing.json`，抓取日期见文件里的 `fetchedAt`）。官方调价后需要更新这个文件。

作为对照：倍率标签之所以能"原生"显示，是因为 DSH 的模型选择器本来就支持 `description` 行内渲染，且 `conversation.input.model.label` 是宿主留给第三方的装饰插槽 —— 不需要接管座位。

## 前置：配置 TokenHub 提供方

本插件**不提供**模型接入，需要先在 `cordis.patch.yml` 里让 `llm-pi-ai` 拥有 `tencent-tokenhub` 路由：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      tencent-tokenhub:
        displayName: 腾讯云 TokenHub
        api: openai-completions
        baseURL: https://tokenhub.tencentmaas.com/plan/v3
        apiKeyEnv: TENCENT_TOKENHUB_API_KEY
        compat:
          thinkingFormat: openai
          supportsDeveloperRole: false   # 该网关不认 developer 角色，kimi 系列会 400
          supportsStore: false
          maxTokensField: max_tokens
        models:
          - id: deepseek-v4-pro-0813
            contextWindow: 1024000
            maxTokens: 384000
          # …其余模型按套餐实际可用填写
```

套餐 Key（`sk-tp-` 开头）存进凭据库的 `TENCENT_TOKENHUB_API_KEY`。

## 前置：配置云 API 凭据（查额度才需要）

额度只有**管控面云 API** 才知道，那是标准云 API，走 TC3-HMAC-SHA256 签名，需要访问管理的 **SecretId / SecretKey**（`AKID...`）—— 和对话用的 `sk-tp-` 是**两套完全独立**的凭据：对话 Key 换不出额度，SecretId 也发不了对话请求。

1. 前往 [访问管理 → API 密钥](https://console.cloud.tencent.com/capi) 创建。
2. 把两个值存进 DSH 凭据库的 `TENCENTCLOUD_SECRET_ID` 与 `TENCENTCLOUD_SECRET_KEY`。

建议建**子账号**密钥并只授予 TokenHub 只读权限，不要用主账号密钥。

未配置时插件照常工作：倍率标签与本地用量统计不受影响，只有额度圆环显示「未配置云 API 密钥」并给出指引。

## 安装

```sh
git clone https://github.com/elfgzp/dsh-llm-tokenhub
cd dsh-llm-tokenhub
npm install                        # link: 安装时依赖从仓库真实路径解析，必须先装
dsh plugin --profile desktop add .
```

安装后**需要重启 DSH**：插件在宿主侧注册 RPC 路由与 `llm/stream` 监听，
HMR 只热更新客户端半边，宿主侧的 `apply` 不会重新执行。

> 若插件状态一直是 `inactive`，说明 `apply` 抛了异常。Loader 只在启动日志里
> 打一行 `warning: N entry did not activate`，用
> `dsh --profile <name> --port <port>` 前台启动即可看到具体原因 —— 这条路比
> 反复重启猜要快得多。

## 配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `provider` | `tencent-tokenhub` | 观测哪个 provider 的调用 |
| `secretIdEnv` | `TENCENTCLOUD_SECRET_ID` | 云 API SecretId 的凭据引用名 |
| `secretKeyEnv` | `TENCENTCLOUD_SECRET_KEY` | 云 API SecretKey 的凭据引用名 |
| `usePromotionalPricing` | `false` | 是否用限时优惠价而非刊例价 |
| `showRatioInPicker` | `true` | 是否在模型选择器显示倍率 |
| `autoRefreshQuota` | `true` | 是否每 5 分钟自动刷新额度 |

`usePromotionalPricing` 默认关闭是有意的：优惠随时结束，按优惠价显示会让人以为额度更耐用；按刊例价显示只偏保守，不会导致超支。

## 计价的三个坑（都已处理）

1. **峰谷计费** —— `deepseek-v4-pro-0813`、`deepseek/deepseek-flash`、`deepseek-v4.1-flash-1017` 三个模型高峰价是空闲价的 **2 倍**。高峰为北京时间周一至周五 09:00–12:00、14:00–18:00，按请求接收时间判定。插件用 `Intl.DateTimeFormat` 取北京时间判定，**不依赖宿主机时区**。
2. **限时优惠** —— 部分模型有刊例价 / 限时优惠两套价，见上面的配置项。
3. **缓存写入档位** —— Kimi K3 / K3.1 Pro 的缓存写入按 5m / 1h 两档计价，而 `usage` 只给一个总数。插件取 **1h 档（更贵）**，与「宁可显示偏高」的保守方向一致。

另外，缓存命中与缓存写入的 token **本来就包含在** `inputTokens` 里，计价时必须先扣掉再按各自单价算，否则同一批 token 会被计两遍。

## 本地估算 vs 官方已用

面板同时显示官方 `TotalUsed`（权威）与本地估算（按模型拆分）。两者**必然有偏差**：

- 峰谷时段按本地时钟近似请求接收时刻，跨时段边界会有秒级误差。
- 缓存写入档位 usage 不提供，本地一律按 1h 计。
- 本地只统计**这个 DSH 进程**观察到的调用；你在其它工具里用同一把 Key 的消耗不在其中。

所以本地数字用于「哪个模型在吃额度」，官方数字用于「还剩多少」。

## 数据来源

- 积分价：[Token Plan 个人版积分用量抵扣规则](https://cloud.tencent.com/document/product/1823/133811)
- 额度接口：[查询 TokenPlan 个人版套餐详情](https://cloud.tencent.com/document/product/1823/140967)
- 签名方法：[签名方法 v3](https://cloud.tencent.com/document/api/1823/132284)

## 测试

```sh
node --test test/
```

## License

MIT
