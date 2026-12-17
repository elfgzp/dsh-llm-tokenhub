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
      try { return type(p); } catch { /* 组件抛错时保留壳节点，让断言报空 */ }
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
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document: { documentElement: { style: {} }, querySelector() { return null; } },
    setInterval() { return 0; }, clearInterval() {},
    Date, Promise, Object, Array, String, Number, Map, Set, JSON, Math, RegExp, Error, Symbol,
    window: { __ModuleLoader__: { load(e) { envelope = e; } } },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: clientPath });
  assert.ok(envelope && typeof envelope.factory === 'function', 'module-loader 信封存在');

  const mod = envelope.factory((id) => id === 'react' ? ReactStub : {});

  let occupant = null;
  const ctx = {
    get(id) { return id === 'react' ? ReactStub : undefined; },
    slots: {
      inject(name, cb) { try { cb(); } catch { /* ignore */ } return () => {}; },
      register(options, component) {
        if (options.name === 'conversation.input.model.label') occupant = component;
        return () => {};
      },
    },
    connection: { rpc: { call: () => Promise.resolve(undefined) }, fetch: { register() {} } },
    remote: {},
    effect(fn) { try { fn(); } catch { /* ignore */ } return () => {}; },
    logger: { info() {}, warn() {}, error() {} },
    inject: [],
  };
  mod.apply(ctx);
  assert.ok(typeof occupant === 'function', 'conversation.input.model.label 有 occupant');
  return occupant;
}

const occupant = loadLabelOccupant();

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
