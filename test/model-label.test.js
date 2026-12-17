/**
 * 回归：single label 槽 winner 不得返回 undefined，否则弹窗整行模型名空白。
 *
 * 直接加载浏览器半边 client.js（module-loader 信封），捕获注册到
 * `conversation.input.model.label` 的 occupant，对截图里出现的每个分组渲染一次，
 * 断言都能产出非空文字。用极小的 React 桩（createElement 返回可遍历节点），
 * 不引入 react/react-dom 依赖 —— 它们由 DSH 在运行时注入，不是本包依赖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const clientPath = join(here, '..', 'lib', 'client.js');

/** 把 createElement 结果压平成可见文本，模拟 React 渲染后的 textContent。 */
function textOf(node) {
  if (node === undefined || node === null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const props = node.props || {};
  return textOf(props.children);
}

/** 最小 React 桩：createElement(type, props, ...children)。 */
const ReactStub = {
  createElement(type, props, ...children) {
    const p = Object.assign({}, props || {});
    if (children.length === 1) p.children = children[0];
    else if (children.length > 1) p.children = children;
    // 函数组件（如 occupant 包着的 ModelLabel / Tooltip）立即求值，
    // 才能在无 react-dom 的情况下拿到真正渲染出的节点树。
    if (typeof type === 'function') {
      // 保留真实 React 的语义：组件渲染期抛错必须向上传播，
      // 这样宿主 SlotErrorBoundary 才能捕获并触发 abdicate。
      return type(p);
    }
    return { type, props: p };
  },
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
  useEffect() {},
  useMemo(fn) { return fn(); },
  useRef(v) { return { current: v }; },
  useCallback(fn) { return fn; },
  useSyncExternalStore(get) { return get(); },
  Fragment: Symbol('Fragment'),
};

function loadLabelOccupant() {
  const source = fs.readFileSync(clientPath, 'utf8');
  let envelope = null;
  const rpcCalls = [];
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document: { documentElement: { style: {} }, querySelector() { return null; } },
    setInterval() { return 0; }, clearInterval() {}, setTimeout(fn) { fn(); return 0; }, clearTimeout() {},
    Date, Promise, Object, Array, String, Number, Map, Set, JSON, Math, RegExp, Error, Symbol,
    window: { __ModuleLoader__: { load(e) { envelope = e; } } },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: clientPath });
  assert.ok(envelope && typeof envelope.factory === 'function', 'module-loader 信封存在');

  const mod = envelope.factory((id) => id === 'react' ? ReactStub : {});

  let occupant = null;
  let registerOptions = null;
  const ctx = {
    get(id) { return id === 'react' ? ReactStub : undefined; },
    slots: {
      inject(name, cb) { try { cb(); } catch { /* ignore */ } return () => {}; },
      register(options, component) {
        if (options.name === 'conversation.input.model.label') {
          occupant = component;
          registerOptions = options;
        }
        return () => {};
      },
    },
    connection: {
      rpc: {
        call(channel, endpoint, payload) {
          rpcCalls.push({ channel, endpoint, payload });
          return Promise.resolve(undefined);
        },
      },
      fetch: { register() {} },
    },
    remote: {},
    effect(fn) { try { fn(); } catch { /* ignore */ } return () => {}; },
    logger: { info() {}, warn() {}, error() {} },
    inject: [],
  };
  mod.apply(ctx);
  assert.ok(typeof occupant === 'function', 'conversation.input.model.label 有 occupant');
  return { occupant, rpcCalls, registerOptions };
}

const harness = loadLabelOccupant();
const { occupant, rpcCalls, registerOptions } = harness;

const rows = [
  { provider: { id: 'tencent-tokenhub' }, model: { id: 'th-auto', name: 'Auto（网关自动选模）' }, fallback: undefined, group: '腾讯云 TokenHub' },
  { provider: { id: 'chatgpt-subscription' }, model: { id: 'gpt-63', name: 'GPT-6.3-Astra' }, fallback: undefined, group: 'ChatGPT subscription' },
  { provider: { id: 'tencent-intranet' }, model: { id: 'hy4std', name: 'Hy4' }, fallback: undefined, group: 'Tencent Intranet' },
  { provider: { id: 'deepseek-official' }, model: { id: 'ds-pro', name: 'DeepSeek-V4-Pro' }, fallback: undefined, group: 'DeepSeek 账号' },
  { provider: { id: 'minimax-cn' }, model: { id: 'mm3', name: 'MiniMax-M3' }, fallback: undefined, group: 'minimax-cn' },
  { provider: { id: 'chatgpt-subscription' }, model: { id: 'gpt-62', name: 'GPT-6.2-Sol' }, fallback: { type: 'span', props: { children: 'GPT-6.2-Sol' } }, group: 'ChatGPT subscription (fallback)' },
];

test('label occupant 对所有 provider 都渲染非空模型名（弹窗不空白）', () => {
  for (const row of rows) {
    const el = occupant(row);
    assert.notEqual(el, undefined, `${row.group} / ${row.model.name}: occupant 不得返回 undefined`);
    assert.notEqual(el, null, `${row.group} / ${row.model.name}: occupant 不得返回 null`);
    const text = textOf(el).trim();
    assert.ok(text.length > 0, `${row.group} / ${row.model.name}: 模型名不得为空`);
  }
});

test('模型名/id/fallback 全空时抛受控 Error 触发官方 abdicate 让位', () => {
  rpcCalls.length = 0;
  const empty = { provider: { id: '' }, model: { id: '', name: '' }, fallback: undefined, placement: 'trigger' };
  assert.throws(() => occupant(empty), (error) => {
    assert.ok(error instanceof Error, '抛出的是 Error（宿主 SlotErrorBoundary 才能捕获）');
    assert.equal(error.code, 'DSH_LABEL_ABDICATE_NO_NAME');
    assert.match(error.message, /abdicate: no name available/);
    return true;
  });
  // abdicate 上报：stage 与结构化 detail 都在，且异常行不被节流。
  const abdicateCalls = rpcCalls.filter(c =>
    c.endpoint === 'report' && c.payload && c.payload.stage === 'popup-row-render-abdicated');
  assert.equal(abdicateCalls.length, 1, '抛错时上报一次 popup-row-render-abdicated');
  const detail = abdicateCalls[0].payload.detail;
  assert.equal(detail.winner, 'dsh-llm-tokenhub');
  assert.equal(detail.hasName, false);
  assert.equal(typeof detail.at, 'number');
});

test('只有 model.id（name 空）也能画名字，绝不抛错让位', () => {
  const onlyId = { provider: { id: 'x' }, model: { id: 'fallback-id', name: '' }, fallback: undefined };
  const el = occupant(onlyId);
  assert.notEqual(el, undefined);
  assert.ok(textOf(el).includes('fallback-id'), '用 model.id 兜底出文字');
});

test('正常模型（含倍率/徽章行）连续渲染不抛错、不误报 abdicate', () => {
  rpcCalls.length = 0;
  for (const row of rows) assert.doesNotThrow(() => occupant(row));
  const abdicates = rpcCalls.filter(c => c.payload && c.payload.stage === 'popup-row-render-abdicated');
  assert.equal(abdicates.length, 0, '正常渲染绝不上报 abdicate');
});

test('注册使用单一 priority，保证 single 槽 winner 稳定', () => {
  assert.ok(registerOptions, 'label 槽有注册 entry');
  assert.equal(registerOptions.name, 'conversation.input.model.label');
  assert.equal(typeof registerOptions.priority, 'number');
});
