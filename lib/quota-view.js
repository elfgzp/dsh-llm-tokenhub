export const QUOTA_REFRESH_MS = 5 * 60 * 1000;

const windows = new Map([
  ['personal', '通用套餐 · 计费周期'],
  ['personal-hunyuan', '混元套餐 · 计费周期'],
]);

function project(cache) {
  const pools = [];
  const sampledAt = cache?.readAt;
  const now = Date.now();
  if (cache?.available !== true || cache.source !== 'cloud-api' || !Array.isArray(cache.packages) ||
      !Number.isSafeInteger(sampledAt) || sampledAt <= 0 || sampledAt > now) return { pools };
  const validUntil = sampledAt + QUOTA_REFRESH_MS;
  if (!Number.isSafeInteger(validUntil) || validUntil <= now) return { pools };
  for (const [type, window] of windows) {
    const matches = cache.packages.filter(item => item?.productType === type);
    if (!matches.length) continue;
    const item = matches[0];
    const known = matches.length === 1 && item.balanceVerified === true &&
      Number.isFinite(item.remaining) && item.remaining >= 0;
    pools.push({
      id: 'tokenhub', label: '腾讯云 TokenHub', window, unit: '积分',
      remaining: known ? item.remaining : null, reserved: null, sampledAt, validUntil,
    });
  }
  return { pools };
}

// Only the service crosses the plugin boundary. A notification carries no payload.
export function createQuotaView(readCache) {
  const listeners = new Set();
  let timer;
  let disposed = false;
  function snapshot() {
    return disposed ? { pools: [] } : project(readCache());
  }
  function onUpdate(listener) {
    if (typeof listener !== 'function') throw new TypeError('Expected a callback');
    if (!disposed) listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  function emit() {
    for (const listener of [...listeners]) {
      // A failed subscriber must not turn a successful provider read into an error.
      try { Promise.resolve(listener()).catch(() => {}); } catch {}
    }
  }
  function notify() {
    if (disposed) return;
    clearTimeout(timer);
    const expires = snapshot().pools[0]?.validUntil;
    if (expires) {
      timer = setTimeout(emit, Math.max(0, expires - Date.now()));
      timer.unref?.();
    }
    emit();
  }
  function dispose() {
    disposed = true;
    clearTimeout(timer);
    listeners.clear();
  }
  function health() {
    if (disposed) return 'detached';
    const value = readCache();
    if (!value) return 'pending';
    if (value.missingCredentials === true) return 'unconfigured';
    if (!value.available) {
      return Array.isArray(value.packages) && value.packages.length &&
        value.packages.every(p => p && p.error === undefined) ? 'inactive' : 'failed';
    }
    if (value.readAt + QUOTA_REFRESH_MS <= Date.now()) return 'expired';
    return project(value).pools.some(p => p.remaining !== null) ? 'ready' : 'incomplete';
  }
  return { service: Object.freeze({ snapshot, onUpdate, health }), notify, dispose };
}
