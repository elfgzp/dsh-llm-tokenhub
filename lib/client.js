/**
 * @dsh-llm-tokenhub 浏览器半边：倍率标签 + 按 provider 分组的额度圆环 + 设置页。
 *
 * 三个设计点：
 *
 * 1. **本文件由 `window.__ModuleLoader__.load` 形态加载**，不是普通 ESM 模块。
 *    加载器只认 `{ id, factory: require => module.exports }` 这个信封 —— 早期版本
 *    写成顶层 `export function apply`，加载器不认识，客户端半边从未执行过，表现
 *    为「设置页和圆环都不出现」，而宿主侧一切正常。
 *
 * 2. **圆环跟随当前选中的模型分组**。用户切到「腾讯云 TokenHub」才显示 TokenHub
 *    的套餐额度；选了别的 provider（包括腾讯内网）就交给那个插件自己的圆环。
 *    两个插件各画各的，互不叠加，避免输入框旁挂两个环。
 *
 * 3. 额度经宿主 RPC 取，浏览器不碰云 API —— SecretKey 只存在于宿主凭据库。
 */

window.__ModuleLoader__.load({
  id: "dsh-llm-tokenhub",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");

    /** 只作用于本 provider；其它 provider 的模型/圆环一概不碰。 */
    var PROVIDER = "tencent-tokenhub";
    /** 与 protocol.js 的 CHANNEL 一致；端点加 `tokenhub/` 前缀。 */
    var CHANNEL = "/api";
    /** 面板状态轮询节奏；宿主侧 5 分钟校准一次额度。 */
    var STATUS_POLL_MS = 60 * 1000;
    /**
     * 倍率标签优先级。
     *
     * `conversation.input.model.label` 是 single 槽：每轮只有一个 occupant 渲染。
     * 选举规则是**数值越小越优先**（宿主的 registry 注释里叫 "shadow"：低优先级
     * 值盖掉高的，`entriesOfSlot` 按 priority 升序取第一个存活者）。早期这里写的
     * 「越大越优先」是反的 —— 一度按那个理解取 0，结果一直被腾讯内网的 -10 盖住。
     *
     * 取 -100：必须**低于**腾讯内网的 -10。它的 LABEL_PRIORITY 是固定常量 -10
     * （它虽然定义了 shadowPriority() 会去读现有占位者再下探，但那个函数没有
     * 任何调用点，所以不会跟我们竞价——这里不会变成优先级竞赛）。
     *
     * 赢了就必须自己把模型名画出来，并**同时**负责两个 provider 的装饰 ——
     * 见 ModelLabel 里对腾讯内网徽章的处理。
     */
    var LABEL_PRIORITY = -100;

    /**
     * 配色。
     *
     * 不用 `--dsw-*` 设计变量：本版宿主并未把它们挂到 `:root` 上（实测这些
     * 变量取值为空），`var()` 落空会让浮层背景变透明、文字看不清。这里用
     * `light-dark()` 跟随系统配色，并用 `color-scheme` 让浏览器解析它 —— 比
     * 猜变量名稳，也不依赖宿主主题实现。
     */
    var T = {
      primary: "light-dark(#1a1a1c, #f2f2f4)",
      secondary: "light-dark(#4a4a4e, #c2c2c6)",
      tertiary: "light-dark(#76767a, #9a9aa0)",
      border: "light-dark(rgba(0,0,0,.12), rgba(255,255,255,.14))",
      surface: "light-dark(#ffffff, #26262a)",
      surfaceHover: "light-dark(#f4f4f6, #2e2e33)",
      shadow: "0 8px 24px rgba(0,0,0,.28)",
      brand: "light-dark(#1f6feb, #5aa0ff)",
      warning: "light-dark(#b45309, #f0a44a)",
      success: "light-dark(#15803d, #4ade80)",
      danger: "light-dark(#b91c1c, #f87171)",
    };

    /** 让 `light-dark()` 生效；宿主若已设 color-scheme 则不覆盖。 */
    function ensureColorScheme() {
      var root = document.documentElement;
      if (!root.style.colorScheme) root.style.colorScheme = "light dark";
    }

    var S = {
      badge: {
        marginLeft: "6px",
        fontSize: "11px",
        color: T.secondary,
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        // 触发器很窄：不加 flex-shrink:0 时这个 span 会被压成 0 宽而看不见。
        flexShrink: 0,
      },
      badgePeak: {
        marginLeft: "6px",
        fontSize: "11px",
        color: T.warning,
        fontVariantNumeric: "tabular-nums",
        whiteSpace: "nowrap",
        flexShrink: 0,
      },
      orbButton: {
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        padding: "4px 8px",
        borderRadius: "999px",
        border: "1px solid " + T.border,
        background: "transparent",
        color: T.primary,
        cursor: "pointer",
        fontSize: "12px",
        fontVariantNumeric: "tabular-nums",
      },
      popover: {
        position: "absolute",
        bottom: "calc(100% + 8px)",
        right: 0,
        zIndex: 40,
        minWidth: "300px",
        padding: "12px 14px",
        borderRadius: "10px",
        border: "1px solid " + T.border,
        background: T.surface,
        boxShadow: "0 8px 24px rgba(0,0,0,.35)",
        color: T.primary,
      },
      row: {
        display: "flex",
        justifyContent: "space-between",
        gap: "16px",
        padding: "3px 0",
        fontSize: "12px",
      },
      rowLabel: { color: T.tertiary },
      rowValue: { fontVariantNumeric: "tabular-nums" },
      hint: { fontSize: "11px", color: T.tertiary, lineHeight: 1.6, marginTop: "8px" },
      link: { color: T.brand, textDecoration: "underline", cursor: "pointer" },
    };

    /** 小工具：调宿主 RPC，失败静默返回 undefined（面板只显示离线态，不抛错）。 */
    function callRpc(api, endpoint, payload) {
      var rpc = api && api.connection && api.connection.rpc;
      if (!rpc || typeof rpc.call !== "function") return Promise.resolve(undefined);
      return rpc.call(CHANNEL, "tokenhub/" + endpoint, payload === undefined ? {} : payload)
        .then(function (result) { return result && result.ok ? result.value : undefined; })
        .catch(function () { return undefined; });
    }

    /**
     * 常驻诊断埋点：把 label 槽的渲染现场写进宿主调试日志。
     *
     * 复用腾讯内网插件的 `/tencent-intranet` `report` RPC —— 它的宿主端会把
     * `{stage,detail}` 追加到 `~/.dsh/logs/tencent-intranet/requests-YYYY-MM-DD.log`
     * （devcloud 与本地都能看）。最新版腾讯内网插件装不装都无妨：拿不到通道时
     * 整段静默跳过，绝不成为新故障源。
     *
     * 频率控制：同一 `provider|model|placement|有无文字` 组合 60 秒内只记一条；
     * 但「无文字」的异常行**每次都记**，方便下次复现时直接定位是谁顶掉了名字。
     * detail 只放结构化摘要，不写整段 HTML、不放凭据。
     */
    var diagApi; // 由 apply() 注入（label occupant 拿不到 apply 闭包）
    var diagSeen = Object.create(null);

    /**
     * label 槽健康状态：抛错让位次数与手动修复次数。
     *
     * 设置页的「修复模型名称显示」按钮读这份状态，按钮点击后走公开的
     * slots.register / disposer 重新注册（不碰 SlotCore 私有字段）。
     */
    var labelHealth = { abdicates: 0, lastAbdicateAt: 0, repairs: 0, lastRepairAt: 0, lastRepairOk: undefined };
    function healthSnapshot() {
      return {
        abdicates: labelHealth.abdicates,
        lastAbdicateAt: labelHealth.lastAbdicateAt,
        repairs: labelHealth.repairs,
        lastRepairAt: labelHealth.lastRepairAt,
        lastRepairOk: labelHealth.lastRepairOk,
      };
    }
    var labelHealthStore; // 在 createStore 定义之后初始化

    /**
     * 常驻诊断埋点。stage 缺省 "popup-row-render"；抛错让位时传
     * "popup-row-render-abdicated"，异常行恒定记录（不过滤、不节流）。
     */
    function noteLabelRender(detail, stage) {
      var isAbdicate = stage === "popup-row-render-abdicated";
      if (isAbdicate) {
        labelHealth.abdicates += 1;
        labelHealth.lastAbdicateAt = Date.now();
        // 渲染期不能同步写 store（React 会警告「渲染中更新其它组件」）；
        // 丢到下一个 tick，设置页随后就能读到最新计数。
        if (labelHealthStore) {
          var snapshot = healthSnapshot();
          setTimeout(function () { labelHealthStore.set(snapshot); }, 0);
        }
      }
      try {
        if (!detail || typeof detail !== "object") return;
        var api = diagApi;
        var rpc = api && api.connection && api.connection.rpc;
        if (!rpc || typeof rpc.call !== "function") return;
        var key = [stage || "popup-row-render", detail.placement, detail.provider, detail.model, detail.hasName ? 1 : 0].join("|");
        var now = Date.now();
        // 异常行（无文字）恒定记录；正常行按 key 节流 60s。
        if (!isAbdicate && detail.hasName && diagSeen[key] !== undefined && now - diagSeen[key] < 60000) return;
        diagSeen[key] = now;
        void rpc.call("/tencent-intranet", "report", {
          stage: stage || "popup-row-render",
          detail: {
            winner: "dsh-llm-tokenhub",
            priority: LABEL_PRIORITY,
            placement: detail.placement || "",
            provider: detail.provider || "",
            model: detail.model || "",
            name: detail.name || "",
            fallbackType: detail.fallbackType || "undefined",
            hasModelName: detail.hasModelName === true,
            hasName: detail.hasName === true,
            ours: detail.ours === true,
            at: now,
          },
        }).catch(function () {});
      } catch (error) {
        // 诊断通道本身不能成为故障源。
      }
    }

    function money(credits, perCredit) {
      if (typeof credits !== "number" || !isFinite(credits)) return "—";
      var rate = typeof perCredit === "number" ? perCredit : 0.05;
      return "¥" + (credits * rate).toFixed(2);
    }

    function round(value, digits) {
      if (typeof value !== "number" || !isFinite(value)) return "—";
      return value.toFixed(typeof digits === "number" ? digits : 1);
    }

    /** 剩余百分比 → 颜色：>50% 绿、20~50% 黄、<20% 红。 */
    function ringColor(remainingPercent) {
      if (typeof remainingPercent !== "number") return T.tertiary;
      if (remainingPercent > 50) return T.success;
      if (remainingPercent >= 20) return T.warning;
      return T.danger;
    }

    /** 极简 store：一个订阅点 + 手动触发，够面板用，不引入状态库。 */
    function createStore(initial) {
      var value = initial;
      var listeners = [];
      return {
        get: function () { return value; },
        set: function (next) { value = next; for (var i = 0; i < listeners.length; i += 1) listeners[i](); },
        subscribe: function (fn) {
          listeners.push(fn);
          return function () {
            var at = listeners.indexOf(fn);
            if (at >= 0) listeners.splice(at, 1);
          };
        },
      };
    }

    labelHealthStore = createStore(healthSnapshot());

    /**
     * 手动恢复：重新注册 label 槽 occupant。
     *
     * 原理：官方 SlotCore 用私有 WeakSet 标记 abdicated entry，且**只标记那一个
     * entry 对象**；dispose 掉旧 entry（从 ledger 移除）再 register 一个新 entry
     * （全新对象，不在 abdicated 集合里）即可让它重新参与选举。全程只用公开的
     * slots.register 与其返回的 disposer，不碰 SlotCore 私有字段。
     *
     * 为什么不做「自动重注册」：官方在 abdicate 时会触发 slots/changed；若监听它
     * 再重注册会造成「重注册 → slots/changed → 再重注册」死循环。所以自动恢复交给
     * 「抛错让位 + 官方 fallback」（见 ModelLabel），手动重注册只由用户点击触发。
     *
     * labelRegisterFn / labelDisposeFn 由 inject 回调填入；apply(ctx) 内注册，
     * 按钮点击时 fiber 仍活跃，ctx.effect 会把新 entry 的生命周期挂到本插件 fiber。
     */
    var labelRegisterFn;
    var labelDisposeFn;
    function repairLabel() {
      var result;
      try {
        if (typeof labelRegisterFn !== "function") {
          result = { ok: false, message: "label 槽尚未注册，请刷新会话后重试" };
        } else {
          if (typeof labelDisposeFn === "function") {
            try { labelDisposeFn(); } catch (error) { /* 旧 entry 可能已被卸载，忽略 */ }
          }
          labelDisposeFn = labelRegisterFn();
          result = { ok: true, message: "模型名称槽已重新注册" };
        }
      } catch (error) {
        result = { ok: false, message: String((error && error.message) || error) };
      }
      labelHealth.repairs += 1;
      labelHealth.lastRepairAt = Date.now();
      labelHealth.lastRepairOk = result.ok;
      labelHealthStore.set(healthSnapshot());
      try {
        var api = diagApi;
        var rpc = api && api.connection && api.connection.rpc;
        if (rpc && typeof rpc.call === "function") {
          void rpc.call("/tencent-intranet", "report", {
            stage: "popup-row-repair",
            detail: { winner: "dsh-llm-tokenhub", ok: result.ok, message: result.message, at: Date.now() },
          }).catch(function () {});
        }
      } catch (error) { /* 诊断通道不成为故障源 */ }
      return result;
    }

    function apply(ctx) {
      var api = ctx;
      diagApi = api; // 供 label occupant 的常驻诊断埋点使用
      ensureColorScheme();
      var statusStore = createStore(undefined);
      /**
       * 倍率标签的数据源：`{ ratios, siblings }`，**必须是 store 而不是普通变量**。
       *
       * 这里踩过一个很隐蔽的坑：数据由 `refresh()` / `refreshSiblingMeta()` 异步
       * 写入，而 `ModelLabel` 是在宿主渲染那一刻**同步**读的。用普通变量时，异步
       * 写完成没有任何东西会通知 React，于是触发器永远停在首帧那一次读的结果上
       * （那时 ratioMap 还是空的）—— 表现就是「菜单里看得到 x14，输入框上的
       * 触发器没有」，而 DOM 里连节点都不存在。用 store 写入即通知订阅者，
       * 触发器才会在数据到达后补上倍率。
       *
       * `ratios`：模型 id → 倍率行（本 provider）。
       * `siblings`：`tencent-intranet/<模型 id>` → `{ badges, rate }`。本插件赢了
       *   single 槽，就**必须**替腾讯内网把它自己的彩色徽章画出来，否则那个
       *   provider 的模型会退化成裸名字 —— 这正是「Tencent Intranet 的模型徽章
       *   和倍率没了」的成因。数据从它自己的 RPC 取（`/tencent-intranet` +
       *   `models`），和它自己读的是同一份；取不到就静默跳过，只影响那一个
       *   provider 的丰富度。
       */
      var labelStore = createStore({ ratios: {}, siblings: {} });

      function refresh(options) {
        var force = options && options.force;
        return callRpc(api, "status", force ? { forceQuota: true } : {}).then(function (value) {
          if (value === undefined) return;
          var ratios = {};
          (value.ratios || []).forEach(function (row) { ratios[row.model] = row; });
          labelStore.set({ ratios: ratios, siblings: labelStore.get().siblings });
          statusStore.set(value);
        });
      }

      /**
       * 腾讯内网的徽标标签是**字符串**，格式 `badge:<文案>:#<6 位十六进制>`。
       * 不是 `{label,color}` 对象 —— 早期版本按对象取 `tag.label`，取到
       * undefined 后被静默丢弃，于是「对方徽章不显示」看起来像优先级问题。
       * 这里按它自己的格式解析；格式不符的标签直接忽略。
       */
      var SIBLING_TAG_RE = /^badge:(.+):#([0-9a-f]{6})$/i;

      /** 读腾讯内网插件的模型元信息，供同槽渲染它的徽章。 */
      function refreshSiblingMeta() {
        var rpc = api.connection && api.connection.rpc;
        if (!rpc || typeof rpc.call !== "function") return Promise.resolve();
        return rpc.call("/tencent-intranet", "models", {})
          .then(function (result) {
            var value = result && result.ok ? result.value : undefined;
            if (value === undefined || !Array.isArray(value.models)) return;
            var next = {};
            for (var i = 0; i < value.models.length; i += 1) {
              var model = value.models[i];
              if (model === null || typeof model !== "object") continue;
              var badges = [];
              if (Array.isArray(model.tags)) {
                for (var t = 0; t < model.tags.length; t += 1) {
                  var tag = model.tags[t];
                  var match = typeof tag === "string" ? SIBLING_TAG_RE.exec(tag) : null;
                  if (match !== null) {
                    badges.push({ label: match[1], color: "#" + match[2] });
                  }
                }
              }
              if (model.promotion !== null && typeof model.promotion === "object" && model.promotion.label) {
                badges.push({ label: model.promotion.label, color: model.promotion.color });
              }
              var rate = typeof model.credits === "string" && /^x[0-9.]+$/i.test(model.credits.trim())
                ? model.credits.trim()
                : (model.promotion && model.promotion.discountedRate ? String(model.promotion.discountedRate) : undefined);
              if (badges.length > 0 || rate !== undefined) {
                next["tencent-intranet/" + model.id] = { badges: badges, rate: rate };
              }
            }
            labelStore.set({ ratios: labelStore.get().ratios, siblings: next });
          })
          .catch(function () { /* 兄弟插件不在或未登录：静默跳过 */ });
      }

      function useStatus() {
        var pair = React.useState(statusStore.get());
        var snapshot = pair[0];
        var setSnapshot = pair[1];
        React.useEffect(function () {
          var unsubscribe = statusStore.subscribe(function () { setSnapshot(statusStore.get()); });
          setSnapshot(statusStore.get());
          return unsubscribe;
        }, []);
        return snapshot;
      }

      /**
       * 当前选中的模型属于哪个 provider。
       *
       * 圆环只在用户把模型切到「腾讯云 TokenHub」时出现；选别的分组（含腾讯
       * 内网）时本插件不渲染任何东西，把位置让给那个分组自己的圆环 ——
       * `conversation.input.right` 是 list 槽，两个插件都注册就会并排挂两个环。
       *
       * 为什么读 DOM 而不是查服务：宿主没有暴露「当前会话 id」的稳定入口
       * （`sessions` 服务只有 `scope()` / `subagentAddress()` 等按 id 取的方法，
       * 没有 current），而 `conversation.input.right` 是 list 槽、不带 owner props。
       * 模型触发器本身带 `data-provider-id` / `data-model-id`，这是官方座位自己
       * 渲染上去的稳定标记，读它比猜服务 API 可靠。
       *
       * 兜底：`data-provider-id` 缺席时，用触发器文本里是否出现本插件的模型 id
       * 来判断 —— 宁可多显示一次，也不要在选中本 provider 时环消失。
       */
      function selectedProvider() {
        var nodes = document.querySelectorAll("[data-provider-id][data-model-id]");
        for (var i = 0; i < nodes.length; i += 1) {
          var node = nodes[i];
          // 只认触发器（模型选择按钮），不认菜单里的行。
          if (node.closest("[role=dialog],[role=menu]") !== null) continue;
          var pid = node.getAttribute("data-provider-id");
          if (pid) return pid;
        }
        return undefined;
      }

      function useSelectedProvider() {
        var pair = React.useState(selectedProvider);
        var value = pair[0];
        var setValue = pair[1];
        React.useEffect(function () {
          var tick = function () {
            var next = selectedProvider();
            setValue(function (prev) { return prev === next ? prev : next; });
          };
          tick();
          var timer = setInterval(tick, 400);
          return function () { clearInterval(timer); };
        }, []);
        return value;
      }

      // ---------- 倍率标签 ----------

      /** 一个彩色徽章；颜色缺省时用次级文本色。 */
      function Badge(props) {
        var badge = props.badge;
        var color = badge.color || T.secondary;
        return React.createElement(
          "span",
          {
            title: badge.label,
            style: {
              marginLeft: "6px",
              padding: "0 5px",
              borderRadius: "4px",
              border: "1px solid " + color,
              color: color,
              fontSize: "10px",
              lineHeight: "16px",
              whiteSpace: "nowrap",
              flexShrink: 0,
            },
          },
          badge.label,
        );
      }

      /**
       * 模型名 + 装饰。
       *
       * `conversation.input.model.label` 是 **single** 槽（只有一个 occupant
       * 渲染），注册者会**替换**官方那段模型名渲染。本插件以优先级 0 赢下选举，
       * 因此这里要负责**所有** provider 的显示：
       *
       * - 本 provider：模型名 + 倍率（xN）。
       * - 腾讯内网：模型名 + 它自己的彩色徽章与倍率 —— 本插件赢了槽位，就有义务
       *   替它把这些画出来，否则那个 provider 会退化成裸名字（这曾是一个真实
       *   回归：装上新插件后「Tencent Intranet 的徽章和倍率全没了」）。
       * - 其它 provider：原样输出官方 fallback。
       */
      /**
       * 订阅倍率数据。
       *
       * 不订阅的话，`ModelLabel` 只会在宿主渲染它的那一刻读一次数据 —— 那时异步
       * 请求还没回来，于是永远显示裸模型名（「触发器看不到 x14」的真实成因）。
       * 用 effect 订阅 store，数据到达后组件重渲染，触发器才补上倍率。
       */
      function useLabelMeta() {
        var pair = React.useState(labelStore.get());
        var meta = pair[0];
        var setMeta = pair[1];
        React.useEffect(function () {
          var unsubscribe = labelStore.subscribe(function () { setMeta(labelStore.get()); });
          // 挂载与首帧之间数据可能已经到过（store 是同步的），补读一次。
          setMeta(labelStore.get());
          return unsubscribe;
        }, []);
        return meta;
      }

      /** 订阅 label 槽健康状态（让位次数 / 最近手动修复），供设置页展示。 */
      function useLabelHealth() {
        var pair = React.useState(labelHealthStore.get());
        var snap = pair[0];
        var setSnap = pair[1];
        React.useEffect(function () {
          var unsubscribe = labelHealthStore.subscribe(function () { setSnap(labelHealthStore.get()); });
          setSnap(labelHealthStore.get());
          return unsubscribe;
        }, []);
        return snap;
      }

      function ModelLabel(props) {
        var meta = useLabelMeta();
        var provider = props && props.provider ? props.provider : undefined;
        var model = props && props.model ? props.model : undefined;
        var fallback = props ? props.fallback : undefined;
        var providerId = provider ? String(provider.id || "") : "";
        var modelId = model ? String(model.id || "") : "";
        var modelName = model && typeof model.name === "string" ? model.name : "";
        var hasModelName = modelName.length > 0;
        var hasModelId = modelId.length > 0;
        // 名称兜底：有官方 fallback 用它，否则用 model.name/id —— **绝不返回 undefined**。
        // single 槽只渲染一个 occupant；一旦这里返回 undefined，整行模型名就空了。
        var nameNode = fallback !== undefined && fallback !== null
          ? fallback
          : React.createElement("span", null, model ? (model.name || model.id || "") : "");
        // 真正的名字可用性判定：fallback（官方 node/name）或 model.name/id 任一非空
        // 才算「画得出名字」。注意 props.fallback 在 renderEntry 里恒为 undefined
        // （官方把 fallback 放进 opts 而非 props），所以这里主要靠 model.name/id。
        // 只有**全部为空**时才是故障：此时抛受控 Error，触发官方 single 槽的
        // GuardedEntry abdicate 让位给下一个 occupant / 官方 fallback。
        // 正常渲染（含本 provider 的倍率行、兄弟 provider 的徽章行）绝不抛，
        // 否则会把自己的装饰一起 abdicate 掉。
        var canName = fallback !== undefined && fallback !== null || hasModelName || hasModelId;
        if (!canName) {
          // 受控抛错：宿主 SlotErrorBoundary 捕获后 abdicate 本 entry，
          // 槽位重新投影到下一个 occupant；全部让位则用官方 fallback。
          var err = new Error("DSH label occupant abdicate: no name available");
          err.code = "DSH_LABEL_ABDICATE_NO_NAME";
          noteLabelRender({
            placement: props && props.placement ? String(props.placement) : "",
            provider: providerId,
            model: modelId || modelName,
            name: "",
            fallbackType: fallback === undefined ? "undefined" : fallback === null ? "null" : typeof fallback,
            hasModelName: false,
            hasName: false,
            ours: false,
          }, "popup-row-render-abdicated");
          throw err;
        }
        var result;
        var ours = false;

        if (model !== undefined && providerId === PROVIDER) {
          var row = meta.ratios[modelId];
          if (row !== undefined) {
            ours = true;
            var title = row.peakSensitive
              ? row.label + " · 输出 " + row.outputCredits + " 积分/百万 tokens（高峰时段 2 倍）"
              : row.label + " · 输出 " + row.outputCredits + " 积分/百万 tokens";
            result = React.createElement(
              "span",
              { style: { display: "inline-flex", alignItems: "baseline", minWidth: 0 } },
              nameNode,
              React.createElement("span", { title: title, style: row.peakSensitive ? S.badgePeak : S.badge }, row.label),
            );
          }
        }

        if (result === undefined && model !== undefined && providerId === "tencent-intranet") {
          var sibling = meta.siblings["tencent-intranet/" + modelId];
          if (sibling !== undefined) {
            var children = [nameNode];
            for (var i = 0; i < sibling.badges.length; i += 1) {
              children.push(React.createElement(Badge, { key: "b" + i, badge: sibling.badges[i] }));
            }
            if (sibling.rate !== undefined) {
              children.push(React.createElement("span", { key: "rate", style: S.badge }, sibling.rate));
            }
            result = React.createElement(
              "span",
              { style: { display: "inline-flex", alignItems: "baseline", minWidth: 0 } },
              children,
            );
          }
        }

        if (result === undefined) result = nameNode;

        // 常驻埋点：字段摘要 + 结果有无文字，异常行不过滤。
        noteLabelRender({
          placement: props && props.placement ? String(props.placement) : "",
          provider: providerId,
          model: modelId || modelName,
          name: modelName.slice(0, 48),
          fallbackType: fallback === undefined ? "undefined" : fallback === null ? "null" : typeof fallback,
          hasModelName: hasModelName,
          hasName: hasModelName || nameNode !== undefined,
          ours: ours,
        });

        return result;
      }

      // ---------- 额度圆环 ----------

      function Stat(props) {
        return React.createElement(
          "div",
          { style: S.row },
          React.createElement("span", { style: S.rowLabel }, props.label),
          React.createElement("span", { style: S.rowValue, title: props.title || "" }, props.value),
        );
      }

      function QuotaDetail(props) {
        var snapshot = props.snapshot;
        var onClose = props.onClose;
        var quota = snapshot ? snapshot.quota : undefined;
        var primary = quota && quota.available === true ? quota.primary : undefined;
        var today = snapshot && snapshot.usage ? snapshot.usage.today : undefined;
        var session = snapshot && snapshot.usage ? snapshot.usage.session : undefined;
        var perCredit = snapshot && snapshot.pricing ? snapshot.pricing.cnyPerCredit : 0.05;

        var header = React.createElement(
          "div",
          { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" } },
          React.createElement("strong", { style: { fontSize: "13px" } }, "腾讯云 TokenHub"),
          React.createElement(
            "button",
            {
              type: "button",
              onClick: onClose,
              style: { border: "none", background: "transparent", color: T.secondary, cursor: "pointer", fontSize: "14px" },
            },
            "×",
          ),
        );

        if (primary === undefined) {
          var missing = quota && quota.missingCredentials === true;
          return React.createElement(
            "div",
            { style: S.popover },
            header,
            React.createElement(
              "div",
              { style: { fontSize: "12px", lineHeight: 1.7, color: T.secondary } },
              missing
                ? React.createElement(
                  "span",
                  null,
                  "未配置云 API 密钥。额度查询需要访问管理的 SecretId / SecretKey，",
                  "与对话用的 sk-tp- Key 是两套独立凭据。",
                  React.createElement("br"),
                  React.createElement(
                    "a",
                    { href: "https://console.cloud.tencent.com/capi", target: "_blank", rel: "noreferrer", style: S.link },
                    "前往创建",
                  ),
                  " 后在凭据库设置 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY。",
                )
                : (quota && quota.error ? quota.error : "额度暂不可用"),
            ),
          );
        }

        var remainingPercent = 100 - primary.usedPercent;

        return React.createElement(
          "div",
          { style: S.popover },
          header,
          React.createElement(Stat, { label: "套餐", value: primary.label + " · " + primary.status }),
          React.createElement(Stat, {
            label: "剩余",
            value: round(primary.remaining, 1) + " 积分 · " + money(primary.remaining, perCredit),
          }),
          React.createElement(Stat, {
            label: "已用",
            value: round(primary.used, 1) + " 积分 · " + round(primary.usedPercent, 1) + "%",
          }),
          React.createElement(Stat, {
            label: "周期",
            value: String(primary.startTime || "").slice(0, 10) + " ~ " + String(primary.expireTime || "").slice(0, 10),
          }),
          React.createElement(Stat, {
            label: "token 用量",
            value: "入 " + (primary.tokens.input / 10000).toFixed(0) + "万 / 出 "
              + (primary.tokens.output / 10000).toFixed(0) + "万 / 缓存 "
              + (primary.tokens.cacheRead / 10000).toFixed(0) + "万",
          }),
          React.createElement("div", { style: { height: "1px", background: T.border, margin: "8px 0" } }),
          React.createElement(Stat, {
            label: "今日消耗（本地估算）",
            value: round(today ? today.total : 0, 2) + " 积分 · " + money(today ? today.total : 0, perCredit),
          }),
          React.createElement(Stat, {
            label: "本会话（本地估算）",
            value: round(session ? session.total : 0, 2) + " 积分 · " + (session ? session.calls : 0) + " 次调用",
          }),
          React.createElement(
            "div",
            { style: S.hint },
            "本地估算按官方积分价快照折算，与官方「已用」会有偏差：峰谷按本地时钟判定，缓存写入档位 usage 不提供。",
            React.createElement("br"),
            "价目表抓取于 " + (snapshot && snapshot.pricing ? snapshot.pricing.fetchedAt : "—") + "。",
          ),
        );
      }

      function QuotaOrb() {
        var snapshot = useStatus();
        var provider = useSelectedProvider();
        var pair = React.useState(false);
        var open = pair[0];
        var setOpen = pair[1];

        // 只有当前分组是本插件时才出现；其它 provider 交给各自的插件。
        // provider 尚未解析时也不渲染，避免闪一下又消失。
        if (provider !== PROVIDER) return null;

        var quota = snapshot ? snapshot.quota : undefined;
        var primary = quota && quota.available === true ? quota.primary : undefined;
        var remainingPercent = primary === undefined ? undefined : 100 - primary.usedPercent;
        var color = ringColor(remainingPercent);
        var radius = 9;
        var circumference = 2 * Math.PI * radius;
        var dash = typeof remainingPercent === "number" ? (remainingPercent / 100) * circumference : 0;

        var caption;
        if (snapshot === undefined) caption = "额度加载中";
        else if (primary !== undefined) caption = "剩余 " + round(remainingPercent) + "%";
        else if (quota && quota.missingCredentials === true) caption = "未配置云 API 密钥";
        else caption = (quota && quota.error) || "额度不可用";

        var svgChildren = [
          React.createElement("circle", {
            key: "track",
            cx: 11, cy: 11, r: radius, fill: "none", stroke: T.border, strokeWidth: 2,
          }),
          React.createElement("circle", {
            key: "arc",
            cx: 11, cy: 11, r: radius, fill: "none", stroke: color, strokeWidth: 2,
            strokeDasharray: dash + " " + circumference,
            strokeLinecap: "round",
            transform: "rotate(-90 11 11)",
          }),
        ];

        return React.createElement(
          "div",
          { style: { position: "relative", display: "inline-flex" } },
          React.createElement(
            "button",
            {
              type: "button",
              onClick: function () { setOpen(!open); },
              title: caption,
              "aria-label": caption,
              style: S.orbButton,
            },
            React.createElement("svg", { width: 22, height: 22, viewBox: "0 0 22 22" }, svgChildren),
            React.createElement("span", null, caption),
          ),
          open
            ? React.createElement(QuotaDetail, { snapshot: snapshot, onClose: function () { setOpen(false); } })
            : null,
        );
      }

      // ---------- 设置页 ----------

      function PricingTable(props) {
        var snapshot = props.snapshot;
        var rows = snapshot && snapshot.ratios ? snapshot.ratios : [];
        var perCredit = snapshot && snapshot.pricing ? snapshot.pricing.cnyPerCredit : 0.05;
        if (rows.length === 0) {
          return React.createElement("div", { style: { fontSize: "12px", color: T.tertiary } }, "价目表未加载");
        }
        var header = React.createElement(
          "div",
          { style: { display: "grid", gridTemplateColumns: "1fr 60px 90px 90px 70px", gap: "8px", padding: "6px 0", fontSize: "11px", color: T.tertiary, borderBottom: "1px solid " + T.border } },
          React.createElement("span", null, "模型"),
          React.createElement("span", { style: { textAlign: "right" } }, "倍率"),
          React.createElement("span", { style: { textAlign: "right" } }, "输入价"),
          React.createElement("span", { style: { textAlign: "right" } }, "输出价"),
          React.createElement("span", { style: { textAlign: "right" } }, "时段"),
        );
        var body = rows.map(function (row) {
          return React.createElement(
            "div",
            {
              key: row.model,
              style: { display: "grid", gridTemplateColumns: "1fr 60px 90px 90px 70px", gap: "8px", padding: "5px 0", fontSize: "12px", borderBottom: "1px solid " + T.border },
            },
            React.createElement("span", { title: row.model }, row.name || row.model),
            React.createElement("span", { style: { textAlign: "right", fontVariantNumeric: "tabular-nums", color: row.peakSensitive ? T.warning : T.primary } }, row.label),
            React.createElement("span", { style: { textAlign: "right", fontVariantNumeric: "tabular-nums", color: T.secondary } }, row.inputCredits + " 积分"),
            React.createElement("span", { style: { textAlign: "right", fontVariantNumeric: "tabular-nums", color: T.secondary } }, row.outputCredits + " 积分"),
            React.createElement("span", { style: { textAlign: "right", fontSize: "11px", color: row.peakSensitive ? T.warning : T.tertiary } }, row.peakSensitive ? "峰谷" : "—"),
          );
        });
        return React.createElement(
          "div",
          null,
          React.createElement("div", { style: { fontSize: "11px", color: T.tertiary, marginBottom: "4px" } },
            "单位：积分 / 百万 tokens（1 积分 = " + money(1, perCredit) + "）"),
          header,
          body,
          React.createElement("div", { style: S.hint },
            "倍率以 Hy4 flash 的输出价为基准 1x。标注「峰谷」的模型在高峰时段（北京时间周一至周五 09:00–12:00、14:00–18:00）按 2 倍计价。",
            React.createElement("br"),
            "数据来源：",
            React.createElement(
              "a",
              { href: snapshot && snapshot.pricing ? snapshot.pricing.source : "#", target: "_blank", rel: "noreferrer", style: S.link },
              "Token Plan 个人版积分抵扣规则",
            ),
            "，抓取于 " + (snapshot && snapshot.pricing ? snapshot.pricing.fetchedAt : "—") + "。",
          ),
        );
      }

      function TokenHubSettingsPage() {
        var snapshot = useStatus();
        var health = useLabelHealth();
        var quota = snapshot ? snapshot.quota : undefined;
        var primary = quota && quota.available === true ? quota.primary : undefined;
        var perCredit = snapshot && snapshot.pricing ? snapshot.pricing.cnyPerCredit : 0.05;

        var quotaBlock;
        if (snapshot === undefined) {
          quotaBlock = React.createElement("div", { style: { fontSize: "12px", color: T.tertiary } }, "加载中…");
        } else if (primary === undefined) {
          quotaBlock = React.createElement(
            "div",
            { style: { fontSize: "12px", color: T.secondary, lineHeight: 1.7 } },
            quota && quota.missingCredentials === true
              ? React.createElement(
                "span",
                null,
                "未配置云 API 密钥，额度不可见（倍率与本地用量统计不受影响）。",
                React.createElement("br"),
                "额度查询需要访问管理的 SecretId / SecretKey —— 和对话用的 sk-tp- Key 是两套独立凭据。",
                React.createElement("br"),
                React.createElement(
                  "a",
                  { href: "https://console.cloud.tencent.com/capi", target: "_blank", rel: "noreferrer", style: S.link },
                  "前往访问管理创建",
                ),
                " 后，把两个值存进凭据库的 TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY。",
                React.createElement("br"),
                "建议建子账号密钥并只授予 TokenHub 只读权限。",
              )
              : (quota && quota.error ? quota.error : "额度暂不可用"),
          );
        } else {
          quotaBlock = React.createElement(
            "div",
            null,
            React.createElement(Stat, { label: "套餐", value: primary.label + " · " + primary.status }),
            React.createElement(Stat, {
              label: "剩余",
              value: round(primary.remaining, 1) + " 积分 · " + money(primary.remaining, perCredit),
            }),
            React.createElement(Stat, {
              label: "已用",
              value: round(primary.used, 1) + " 积分 · " + round(primary.usedPercent, 2) + "%",
            }),
            React.createElement(Stat, { label: "周期额度", value: primary.cycleCredits + " 积分" }),
            React.createElement(Stat, {
              label: "周期",
              value: String(primary.startTime || "").slice(0, 10) + " ~ " + String(primary.expireTime || "").slice(0, 10),
            }),
          );
        }

        return React.createElement(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "18px" } },
          React.createElement(
            "section",
            null,
            React.createElement("h3", { style: { fontSize: "14px", margin: "0 0 8px" } }, "套餐额度"),
            quotaBlock,
            React.createElement(
              "button",
              {
                type: "button",
                onClick: function () { refresh({ force: true }); },
                style: {
                  marginTop: "10px", padding: "4px 12px", borderRadius: "6px",
                  border: "1px solid " + T.border, background: "transparent",
                  color: T.brand, cursor: "pointer", fontSize: "12px",
                },
              },
              "立即刷新",
            ),
          ),
          React.createElement(
            "section",
            null,
            React.createElement("h3", { style: { fontSize: "14px", margin: "0 0 8px" } }, "模型倍率与积分价"),
            React.createElement(PricingTable, { snapshot: snapshot }),
          ),
          React.createElement(
            "section",
            null,
            React.createElement("h3", { style: { fontSize: "14px", margin: "0 0 8px" } }, "本地用量"),
            React.createElement(Stat, {
              label: "今日合计",
              value: round(snapshot && snapshot.usage ? snapshot.usage.today.total : 0, 2) + " 积分 · "
                + money(snapshot && snapshot.usage ? snapshot.usage.today.total : 0, perCredit),
            }),
            React.createElement(Stat, {
              label: "今日调用次数",
              value: String(snapshot && snapshot.usage ? snapshot.usage.today.calls : 0),
            }),
            React.createElement("div", { style: S.hint },
              "本地用量只统计本 DSH 进程观察到的本 provider 调用；你在其它工具里用同一把 Key 的消耗不在其中。",
              "官方「已用」才是权威口径。"),
          ),
          React.createElement(
            "section",
            null,
            React.createElement("h3", { style: { fontSize: "14px", margin: "0 0 8px" } }, "模型名称显示修复"),
            React.createElement(
              "button",
              {
                type: "button",
                onClick: function () { repairLabel(); },
                style: {
                  padding: "4px 12px", borderRadius: "6px",
                  border: "1px solid " + T.border, background: "transparent",
                  color: T.brand, cursor: "pointer", fontSize: "12px",
                },
              },
              "修复模型名称显示",
            ),
            React.createElement("div", { style: S.hint },
              "模型名突然变空时点此按钮强制重建名称槽；正常情况下「抛错让位 + 官方兜底」会自动恢复，无需手动。",
              React.createElement("br"),
              "自动让位次数：" + String(health.abdicates)
                + (health.lastAbdicateAt ? " · 最近：" + new Date(health.lastAbdicateAt).toLocaleTimeString() : ""),
              React.createElement("br"),
              "手动修复次数：" + String(health.repairs)
                + (health.lastRepairAt ? " · " + (health.lastRepairOk ? "上次成功" : "上次失败")
                  + " " + new Date(health.lastRepairAt).toLocaleTimeString() : ""),
            ),
          ),
        );
      }

      // ---------- 注册槽位 ----------

      ctx.effect(function () {
        if (api.slots === undefined || typeof api.slots.inject !== "function") return undefined;
        return api.slots.inject("conversation.input.model.label", function () {
          // 单一注册入口：首次注册与「修复模型名称显示」按钮共用；
          // 每次调用都会产生一个全新的 entry 对象，不携带旧的 abdicated 标记。
          labelRegisterFn = function () {
            return api.slots.register(
              { name: "conversation.input.model.label", priority: LABEL_PRIORITY, locale: "dsh-llm-tokenhub" },
              function (props) { return React.createElement(ModelLabel, props); },
            );
          };
          try {
            labelDisposeFn = labelRegisterFn();
            return labelDisposeFn;
          } catch (error) {
            console.warn("dsh-llm-tokenhub: 倍率标签注册失败（不影响额度面板）", error);
            return function () {};
          }
        });
      }, "dsh-llm-tokenhub: 倍率标签");

      ctx.effect(function () {
        if (api.slots === undefined || typeof api.slots.inject !== "function") return undefined;
        return api.slots.inject("conversation.input.right", function () {
          try {
            return api.slots.register(
              { name: "conversation.input.right", id: "tokenhub-orb", order: 101, locale: "dsh-llm-tokenhub" },
              function () { return React.createElement(QuotaOrb, null); },
            );
          } catch (error) {
            console.warn("dsh-llm-tokenhub: 额度圆环注册失败", error);
            return function () {};
          }
        });
      }, "dsh-llm-tokenhub: 额度圆环");

      ctx.effect(function () {
        if (api.slots === undefined || typeof api.slots.inject !== "function") return undefined;
        return api.slots.inject("settings.section", function () {
          try {
            return api.slots.register(
              {
                name: "settings.section",
                id: "tokenhub",
                order: 26,
                label: function () { return "腾讯云 TokenHub"; },
              },
              function () { return React.createElement(TokenHubSettingsPage, null); },
            );
          } catch (error) {
            console.warn("dsh-llm-tokenhub: 设置页注册失败", error);
            return function () {};
          }
        });
      }, "dsh-llm-tokenhub: 设置页");

      // ---------- 拉取与轮询 ----------

      refresh({ force: true });
      refreshSiblingMeta();
      var timer = setInterval(function () { refresh(); }, STATUS_POLL_MS);
      var siblingTimer = setInterval(refreshSiblingMeta, 60000);
      ctx.effect(function () {
        return function () { clearInterval(timer); clearInterval(siblingTimer); };
      }, "dsh-llm-tokenhub: 状态轮询");

      if (api.remote && typeof api.remote.$on === "function") {
        ctx.effect(function () {
          return api.remote.$on("credentials/reference-updated", function () { refresh({ force: true }); });
        }, "dsh-llm-tokenhub: 凭据变更");
      }
    }

    /**
     * 必须声明的服务。
     *
     * Cordis 的服务代理只有在该 fiber 的 `inject` 里登记过才可读 —— 直接读未声明
     * 的服务会抛 `cannot get property "<name>" without inject`，并让整个 apply
     * 失败。这类错误只出现在浏览器控制台的 "web boot" 日志里，表面上就是「插件
     * 装了但 UI 什么都没有」，所以每加一个服务都要同步加进这个数组。
     *
     * `remote` 用于监听 `credentials/reference-updated`（凭据变更后重读额度）。
     */
    var inject = [
      "slots",
      "connection",
      "remote",
    ];

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
