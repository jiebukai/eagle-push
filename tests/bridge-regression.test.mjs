/**
 * 下载桥回归测试：在 Node 内置 vm + 本地 HTTP 假服务器中加载真实油猴脚本。
 * 不依赖浏览器扩展、Eagle 或第三方 npm 包，运行：
 *   node --test tests/bridge-regression.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = join(ROOT, 'x作品推送到eagle.user.js');
const SCRIPT = readFileSync(SCRIPT_PATH, 'utf8');

/** 本地 HTTP 假插件：校验 Bearer，记录真实收到的请求，由各测试提供路由行为。 */
async function startFakeBridge(options = {}) {
  const token = options.token || 'bridge-test-token';
  const requests = [];
  let submitHandler = options.submit || (() => ({ status: 202, body: { ok: true, task: { id: 'job-1', status: 'queued' } } }));
  let batchHandler = options.batch ? (typeof options.batch === 'function' ? options.batch : (body) => ({
    status: 202,
    body: { ok: true, tasks: (body.tasks || []).map((task, index) => ({ id: `batch-${index}`, status: 'queued', groupIndex: index })) }
  })) : null;
  let pollHandler = options.poll || (() => ({ status: 200, body: { ok: true, task: { id: 'job-1', status: 'done', itemId: 'item-1' } } }));
  let cancelHandler = options.cancel || (() => ({ status: 200, body: { ok: true, task: { status: 'canceled' } } }));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch (err) { body = { __invalidJson: raw }; }
    }
    const record = { method: req.method, path: req.url, headers: req.headers, body, raw };
    requests.push(record);
    let result;
    if (req.headers.authorization !== `Bearer ${token}`) {
      result = { status: 401, body: { ok: false, error: { code: 'UNAUTHORIZED', message: '无效的下载桥令牌' } } };
    } else if (req.method === 'POST' && req.url === '/tasks') {
      result = await submitHandler(body, record);
    } else if (req.method === 'POST' && req.url === '/tasks/batch' && batchHandler) {
      result = await batchHandler(body, record);
    } else if (req.method === 'GET' && /^\/tasks\/[^/]+$/.test(req.url)) {
      const id = decodeURIComponent(req.url.slice('/tasks/'.length));
      result = await pollHandler(id, record);
    } else if (req.method === 'POST' && /^\/tasks\/[^/]+\/cancel$/.test(req.url)) {
      const id = decodeURIComponent(req.url.slice('/tasks/'.length, -'/cancel'.length));
      result = await cancelHandler(id, record);
    } else {
      result = { status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'no route' } } };
    }
    res.writeHead(result.status, { 'Content-Type': 'application/json' });
    res.end(result.raw !== undefined ? result.raw : JSON.stringify(result.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    setSubmit(fn) { submitHandler = fn; },
    setBatch(fn) { batchHandler = fn; },
    setPoll(fn) { pollHandler = fn; },
    setCancel(fn) { cancelHandler = fn; },
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

/** 把 GM_xmlhttpRequest 转到 Node 内置 fetch；保留错误/超时回调与 abort 接口。 */
function xmlHttpRequestViaFetch(details) {
  const controller = new AbortController();
  let finished = false;
  let timer = null;
  const finish = (fn, value) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    fn(value);
  };
  if (details.timeout > 0) {
    timer = setTimeout(() => {
      controller.abort();
      finish(details.ontimeout || (() => {}));
    }, details.timeout);
  }
  fetch(details.url, {
    method: details.method || 'GET',
    headers: details.headers || {},
    body: details.data,
    signal: controller.signal
  }).then(async (response) => {
    const responseText = await response.text();
    finish(details.onload || (() => {}), { status: response.status, responseText, responseHeaders: '' });
  }).catch((err) => {
    if (err && err.name === 'AbortError' && timer) return;
    finish(details.onerror || (() => {}), err);
  });
  return { abort: () => controller.abort() };
}

/** 加载真实脚本，只 stub 油猴与浏览器加载期依赖；通过显式测试开关读取闭包内入口。 */
function loadUserscript(seed = {}, hooks = {}) {
  // 旧回归主要验证传输协议/顺序；未显式开启时不启用新的浏览器预取，保持隔离。
  const effectiveSeed = Object.prototype.hasOwnProperty.call(seed, 'prefetchImages')
    ? seed
    : Object.assign({ prefetchImages: false }, seed);
  const timerSet = hooks.setTimeout || setTimeout;
  const timerClear = hooks.clearTimeout || clearTimeout;
  let configKey = null;
  const kv = new Map();
  const logs = [];
  const clock = { offset: 0 };
  class FakeDate extends Date {
    static now() { return Date.now() + clock.offset; }
  }
  const capture = (level) => (...args) => {
    logs.push({ level, text: args.map((v) => {
      if (v instanceof Error) return `${v.name}: ${v.message}`;
      try { return typeof v === 'string' ? v : JSON.stringify(v); } catch (err) { return String(v); }
    }).join(' ') });
  };
  const fakeConsole = { log: capture('log'), info: capture('info'), warn: capture('warn'), error: capture('error'), debug: capture('debug') };
  const location = { href: 'https://x.com/alice/status/1234567890', hostname: 'x.com', pathname: '/alice/status/1234567890' };
  const pageWindow = {
    location,
    navigator: { userAgent: 'BridgeRegressionTest/1.0' },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: timerSet,
    clearTimeout: timerClear,
    // fetch / XMLHttpRequest 故意留空：安装网络 hook 时应直接跳过，不影响脚本主体。
    console: fakeConsole
  };
  const document = {
    readyState: 'loading',
    body: hooks.body || null,
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll(selector) { return hooks.queryAll ? hooks.queryAll(selector) : []; },
    getElementById() { return null; },
    createElement(tag) { return hooks.createElement ? hooks.createElement(tag) : undefined; }
  };
  const context = {
    window: pageWindow,
    self: pageWindow,
    unsafeWindow: pageWindow,
    document,
    location,
    navigator: pageWindow.navigator,
    console: fakeConsole,
    URL,
    URLSearchParams,
    setTimeout: timerSet,
    clearTimeout: timerClear,
    requestAnimationFrame: hooks.requestAnimationFrame || ((callback) => callback()),
    setInterval,
    clearInterval,
    Date: FakeDate,
    GM_getValue(key, fallback) {
      if (!configKey) configKey = key;
      if (key === configKey) return JSON.parse(JSON.stringify(effectiveSeed));
      return kv.has(key) ? kv.get(key) : fallback;
    },
    GM_setValue(key, value) { kv.set(key, value); },
    GM_openInTab(url, options) {
      if (hooks.openInTab) return hooks.openInTab(url, options);
      return { closed: false, close() {} };
    },
    GM_xmlhttpRequest: hooks.xhr || xmlHttpRequestViaFetch,
    GM_registerMenuCommand() {},
    btoa: globalThis.btoa,
    __X_EAGLE_BRIDGE_TEST__: true
  };
  vm.createContext(context);
  new vm.Script(SCRIPT, { filename: 'x作品推送到eagle.user.js' }).runInContext(context);
  assert.ok(context.__xEagleBridgeTest, '脚本应提供显式测试入口');
  // 轮询间隔缩短到 5ms，仅测试进程内生效；正式默认仍为 1000ms。
  context.__xEagleBridgeTest.bridge.pollIntervalMs = 5;
  return { sb: context, api: context.__xEagleBridgeTest, kv, logs, clock, configKey };
}

function photo(name) {
  return { type: 'photo', media_url_https: `https://pbs.twimg.com/media/${name}.jpg?name=large` };
}

function makeTweet(options = {}) {
  const id = options.id || '1234567890';
  return {
    id,
    screenName: 'alice',
    displayName: 'Alice',
    fullText: options.text || 'bridge test work #eagle',
    hashtags: ['eagle'],
    media: options.media || [photo('bridgeAAA')]
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('配置迁移与默认值：缺省/旧配置默认直推，超时钳制且不写入额外字段', () => {
  const old = loadUserscript({ eagleURL: 'http://127.0.0.1:41595', eagleToken: 'legacy-direct-token', folderId: 'folder-direct' });
  assert.equal(old.api.config.downloadBridge, false);
  assert.equal(old.api.config.bridgeURL, 'http://127.0.0.1:47831');
  assert.equal(old.api.config.bridgeToken, '');
  assert.equal(old.api.config.bridgeTimeoutSeconds, 300);
  assert.equal(old.api.DEFAULT_CONFIG.downloadBridge, false);
  assert.equal(old.api.eagle.baseURL, 'http://127.0.0.1:41595');
  assert.equal(old.api.eagle.requestTimeoutMs, undefined);
  assert.equal(old.api.normalizeBridgeTimeoutSeconds(1), 10);
  assert.equal(old.api.normalizeBridgeTimeoutSeconds(99999), 3600);
  assert.equal(old.api.normalizeBridgeTimeoutSeconds('abc'), 300);
  assert.equal(old.api.normalizeBridgeTimeoutSeconds(30.6), 31);
  const weird = loadUserscript({ downloadBridge: 'true', bridgeTimeoutSeconds: null, bridgeURL: '   ', bridgeToken: 123 });
  assert.equal(weird.api.config.downloadBridge, false, '只有严格 true 才能开启');
  assert.equal(weird.api.config.bridgeURL, 'http://127.0.0.1:47831');
  assert.equal(weird.api.config.bridgeToken, '');
  assert.equal(weird.api.config.bridgeTimeoutSeconds, 300);
});

test('默认直推逐件确认：载荷保留并带唯一时间标记，确认后才计成功、不触碰桥', async () => {
  const env = loadUserscript({
    eagleURL: 'http://127.0.0.1:41595',
    eagleToken: 'direct-token',
    folderId: 'folder-direct',
    skipExisting: false,
    tags: ['tagA']
  });
  const { api, sb } = env;
  const calls = { bridge: 0, add: [], ordered: [] };
  const originals = { add: api.eagle.addFromURL, indexed: api.eagle.waitUntilIndexed, xhr: sb.GM_xmlhttpRequest };
  api.eagle.addFromURL = async (payload) => { calls.add.push(payload); return { data: { id: 'new-item-id' } }; };
  api.eagle.waitUntilIndexed = async (task, options) => { calls.ordered.push([task.index, options]); return true; };
  // 当前脚本模块在加载时已捕获 GM_xmlhttpRequest；若误入桥会真正尝试请求并失败，故用闭包外标记加报错确认。
  sb.GM_xmlhttpRequest = (...args) => { calls.bridge += 1; throw new Error('直推不应调用桥'); };
  const tweet = makeTweet();
  const websiteKey = api.eagle.normalizeUrl(`https://x.com/alice/status/${tweet.id}`);
  api.eagle.lookupCache.set(websiteKey, [{ name: 'old' }]);
  const progress = [];
  const result = await api.pushTweet(tweet, { silent: true, batchKey: 'direct-check', onProgress: (p) => progress.push(p) });
  assert.equal(result.ok, true);
  assert.equal(result.saved, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.stopped, false);
  assert.equal(result.processed, 1);
  assert.equal(result.total, 1);
  assert.equal(Object.hasOwn(result, 'bridge'), false);
  assert.equal(calls.add.length, 1);
  assert.deepEqual(Object.keys(calls.add[0]), ['url', 'name', 'website', 'tags', 'folders', 'annotation', 'headers', 'modificationTime']);
  assert.equal(calls.add[0].url, 'https://pbs.twimg.com/media/bridgeAAA?format=jpg&name=orig');
  assert.deepEqual(Array.from(calls.add[0].folders), ['folder-direct']);
  assert.deepEqual(Array.from(calls.add[0].tags), ['tagA']);
  assert.equal(calls.add[0].headers.Referer, 'https://x.com/');
  assert.equal(calls.add[0].headers['User-Agent'], 'BridgeRegressionTest/1.0');
  assert.ok(Number.isSafeInteger(calls.add[0].modificationTime) && calls.add[0].modificationTime > 0);
  assert.equal(calls.ordered.length, 1);
  assert.equal(calls.ordered[0][0], 0);
  assert.equal(calls.ordered[0][1].expectedId, 'new-item-id');
  assert.equal(calls.ordered[0][1].modificationTime, calls.add[0].modificationTime);
  assert.equal(calls.ordered[0][1].timeoutMs, 120000);
  assert.equal(calls.ordered[0][1].readyTimeoutMs, 15000);
  assert.equal(progress.length, 1);
  assert.deepEqual({ ...progress[0] }, { done: 1, total: 1, saved: 1, skipped: 0, failed: 0, stopped: false });
  assert.equal(api.eagle.lookupCache.has(websiteKey), false, '直推后清查重缓存语义保留');
  assert.equal(calls.bridge, 0);
  assert.equal(api.config.eagleToken, 'direct-token');
  assert.equal(api.eagle.baseURL, 'http://127.0.0.1:41595');
  // 还原外部 stub 不是必须（VM 隔离），这里仅确认原对象存在并可恢复。
  api.eagle.addFromURL = originals.add;
  api.eagle.waitUntilIndexed = originals.indexed;
  sb.GM_xmlhttpRequest = originals.xhr;
  await sleep(0);
});

test('批量直推按推文和媒体顺序串行入库：A1→A2→B1→B2，不同推文不并发提交', async () => {
  const env = loadUserscript({
    eagleURL: 'http://127.0.0.1:41595', folderId: 'folder-order', skipExisting: false, tags: ['顺序测试']
  });
  const { api } = env;
  const delays = { bridgeA1: 8, bridgeA2: 35, bridgeB1: 14, bridgeB2: 24 };
  const submitted = [];
  const indexed = [];
  const items = new Map();
  const payloadTimes = [];
  let pending = 0;
  let maxPending = 0;
  let nextId = 0;
  api.eagle.addFromURL = async (payload) => {
    const label = Object.keys(delays).find((key) => payload.url.includes(key));
    assert.ok(label, '测试素材 URL 应可识别');
    submitted.push(label);
    payloadTimes.push(payload.modificationTime);
    pending += 1;
    maxPending = Math.max(maxPending, pending);
    const id = `new-item-${++nextId}`;
    setTimeout(() => {
      pending -= 1;
      items.set(id, { id, url: payload.website, name: payload.name });
      indexed.push(label);
    }, delays[label]);
    return { data: { id } };
  };
  api.eagle.waitUntilIndexed = async (task, options) => {
    assert.match(options.expectedId, /^new-item-/);
    const deadline = Date.now() + 1000;
    while (!items.has(options.expectedId) && Date.now() < deadline) await sleep(1);
    return items.has(options.expectedId);
  };

  const progressA = [];
  const a = await api.pushTweet(makeTweet({ id: 'order-A', media: [photo('bridgeA1'), photo('bridgeA2')] }), {
    silent: true, batchKey: 'batch:order', onProgress: (p) => progressA.push({ ...p })
  });
  const b = await api.pushTweet(makeTweet({ id: 'order-B', media: [photo('bridgeB1'), photo('bridgeB2')] }), {
    silent: true, batchKey: 'batch:order'
  });
  assert.deepEqual([a.ok, a.saved, a.unconfirmed, a.processed, a.total], [true, 2, 0, 2, 2]);
  assert.deepEqual([b.ok, b.saved, b.unconfirmed, b.processed, b.total], [true, 2, 0, 2, 2]);
  assert.deepEqual(submitted, ['bridgeA1', 'bridgeA2', 'bridgeB1', 'bridgeB2']);
  assert.deepEqual(indexed, ['bridgeA1', 'bridgeA2', 'bridgeB1', 'bridgeB2']);
  assert.equal(maxPending, 1, '上一件真正入库前不能把下一件交给 Eagle');
  assert.deepEqual(progressA.map((p) => [p.done, p.saved]), [[1, 1], [2, 2]]);
  for (let i = 1; i < payloadTimes.length; i += 1) assert.ok(payloadTimes[i] > payloadTimes[i - 1], '提交时间标记严格递增');
});

test('直推入库确认超时：不提交后续媒体、不虚报成功；v1 时间标记只认新条目', async () => {
  const env = loadUserscript({ folderId: 'folder-timeout', skipExisting: false });
  const { api } = env;
  const submitted = [];
  let progressCalls = 0;
  api.eagle.addFromURL = async (payload) => { submitted.push(payload); return {}; };
  api.eagle.waitUntilIndexed = async () => false;
  const result = await api.pushTweet(makeTweet({ id: 'timeout-A', media: [photo('bridgeA1'), photo('bridgeA2')] }), {
    silent: true, onProgress: () => { progressCalls += 1; }
  });
  assert.equal(submitted.length, 1, '首张未确认入库，第二张不得提交');
  assert.equal(result.ok, false);
  assert.equal(result.saved, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.unconfirmed, 1);
  assert.equal(result.stopped, true);
  assert.equal(result.processed, 0);
  assert.equal(result.total, 2);
  assert.equal(result.committed.length, 0);
  assert.match(result.firstError, /等待 Eagle 入库超时/);
  assert.match(result.firstError, /已停止提交后续 1 个媒体/);
  assert.equal(progressCalls, 0);

  // v1 返回相同 URL/文件名的旧条目时不得误判为本次提交已入库。
  const fresh = loadUserscript({ folderId: 'folder-marker' });
  const task = { url: 'https://pbs.twimg.com/media/same.jpg', name: 'same', website: 'https://x.com/a/status/1' };
  fresh.api.eagle.callApi = async () => ({ data: [
    { id: 'old', url: task.website, name: task.name, modificationTime: 111 },
    { id: 'new', url: task.website, name: task.name, modificationTime: 222 }
  ] });
  assert.equal(await fresh.api.eagle.findExisting(task, { fresh: true }), true);
  assert.equal(await fresh.api.eagle.findExisting(task, { fresh: true, modificationTime: 999 }), false);
  assert.equal(await fresh.api.eagle.findExisting(task, { fresh: true, modificationTime: 222 }), true);
  assert.equal(await fresh.api.eagle.findExisting(task, { fresh: true, expectedId: 'new' }), true);
  assert.equal(await fresh.api.eagle.findExisting(task, { fresh: true, expectedId: 'other' }), false);
});

test('直推入库确认区分排队与下载完成：size=0 继续等，size>0 才放行，长期为 0 有兜底', async () => {
  const env = loadUserscript();
  const eagle = env.api.eagle;
  const task = { name: 'same', website: 'https://x.com/a/status/2' };
  let size = 0;
  let calls = 0;
  eagle.callApi = async () => {
    calls += 1;
    return { data: [{ id: 'new-id', url: task.website, name: task.name, modificationTime: 777, size }] };
  };
  let settled = false;
  const waiting = eagle.waitUntilIndexed(task, { expectedId: 'new-id', modificationTime: 777, timeoutMs: 300, readyTimeoutMs: 30, intervalMs: 2 });
  waiting.then(() => { settled = true; });
  await sleep(12);
  assert.equal(settled, false, '条目已出现但 size=0（仍在下载）时不能提前放行');
  size = 4096;
  assert.equal(await waiting, true);
  assert.ok(calls >= 2, '必须重新查询到 size>0 才确认入库');

  size = 0;
  const started = Date.now();
  assert.equal(await eagle.waitUntilIndexed(task, { expectedId: 'new-id', timeoutMs: 300, readyTimeoutMs: 30, intervalMs: 2 }), true);
  assert.ok(Date.now() - started >= 20, '始终 size=0 时先等 readyTimeoutMs，再按兼容兜底继续');
});

test('桥批量路径：单推文一次整批提交，并行轮询并按原图顺序确认入库', async () => {
  const bridge = await startFakeBridge({
    batch: true,
    poll(id) {
      return { status: 200, body: { ok: true, task: { id, status: 'done', progress: 1, itemId: `item-${id}` } } };
    }
  });
  try {
    const env = loadUserscript({
      downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token',
      bridgeTimeoutSeconds: 30, skipExisting: false, tags: ['批量标签'], folderId: 'folder-batch'
    });
    const { api } = env;
    let directCalled = 0;
    api.eagle.addFromURL = async () => { directCalled += 1; throw new Error('桥模式不应直推'); };
    const tweet = makeTweet({ id: '246813579', media: [photo('batchAAA'), photo('batchBBB'), photo('batchCCC')] });
    const progress = [];
    const result = await api.pushTweet(tweet, { silent: true, onProgress: (p) => progress.push(p) });
    assert.equal(result.ok, true);
    assert.equal(result.bridge, true);
    assert.equal(result.saved, 3);
    assert.equal(result.failed, 0);
    assert.equal(result.doneTasks.length, 3);
    assert.equal(result.committed.length, 3);
    assert.equal(directCalled, 0);
    assert.deepEqual(Array.from(result.committed, (task) => task.url.match(/batch[ABC]{3}/)[0]), ['batchAAA', 'batchBBB', 'batchCCC']);

    const posts = bridge.requests.filter((r) => r.method === 'POST');
    assert.equal(posts.length, 1, '同一条推文只应提交一次批量请求');
    assert.equal(posts[0].path, '/tasks/batch');
    assert.equal(posts[0].headers.authorization, 'Bearer bridge-test-token');
    assert.equal(posts[0].headers['content-type'], 'application/json');
    assert.equal(posts[0].body.tasks.length, 3);
    assert.deepEqual(posts[0].body.tasks.map((task) => task.name && task.url.match(/batch[ABC]{3}/)[0]), ['batchAAA', 'batchBBB', 'batchCCC']);
    for (const task of posts[0].body.tasks) {
      assert.ok(Array.isArray(task.folders) && task.folders.length === 1);
      assert.deepEqual(task.tags, ['批量标签']);
      assert.equal(task.website, 'https://x.com/alice/status/246813579');
      assert.equal(Object.hasOwn(task, 'bookmarkURL'), false);
      assert.equal(task.headers.Referer, 'https://x.com/');
    }
    const gets = bridge.requests.filter((r) => r.method === 'GET');
    assert.deepEqual(gets.map((r) => r.path).sort(), ['/tasks/batch-0', '/tasks/batch-1', '/tasks/batch-2']);
    const doneEvents = progress.filter((p) => p.bridge && p.bridge.status === 'done');
    assert.deepEqual([...new Set(doneEvents.map((p) => p.bridge.taskId))].sort(), ['batch-0', 'batch-1', 'batch-2']);
    assert.equal(doneEvents.at(-1).saved, 3);
    assert.equal(doneEvents.at(-1).done, 3);
  } finally {
    await bridge.close();
  }
});

test('桥批量路径：超过16个媒体分块串行提交，前一块全部结束后才提交下一块', async () => {
  let seq = 0;
  const bridge = await startFakeBridge({
    batch: true,
    batch(body) {
      const tasks = body.tasks || [];
      if (tasks.length > 16) {
        return { status: 400, body: { ok: false, error: { code: 'BATCH_TOO_LARGE', message: '单次批量提交最多 16 个任务' } } };
      }
      return {
        status: 202,
        body: { ok: true, tasks: tasks.map((task, index) => ({ id: `gallery-${++seq}`, status: 'queued', groupIndex: index })) }
      };
    },
    poll(id) {
      return { status: 200, body: { ok: true, task: { id, status: 'done', progress: 1, itemId: `item-${id}` } } };
    }
  });
  try {
    const names = Array.from({ length: 20 }, (_, index) => `gallery${String(index).padStart(2, '0')}`);
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token', bridgeTimeoutSeconds: 30, skipExisting: false });
    const result = await env.api.pushTweet(makeTweet({ id: '246813580', media: names.map(photo) }), { silent: true });
    assert.equal(result.ok, true);
    assert.equal(result.saved, 20);
    assert.equal(result.failed, 0);
    assert.equal(result.processed, 20);
    const posts = bridge.requests.filter((request) => request.method === 'POST');
    assert.deepEqual(posts.map((request) => request.body.tasks.length), [16, 4]);
    const submitted = posts.flatMap((request) => request.body.tasks.map((task) => task.url.match(/gallery\d+/)[0]));
    assert.deepEqual(submitted, names, '分块后提交顺序仍应与推文媒体顺序一致');
    assert.deepEqual(Array.from(result.committed, (task) => task.url.match(/gallery\d+/)[0]), names);
    const postIndexes = bridge.requests.flatMap((request, index) => request.method === 'POST' ? [index] : []);
    assert.equal(postIndexes.length, 2);
    const between = bridge.requests.slice(postIndexes[0] + 1, postIndexes[1]);
    assert.equal(between.length, 16, '第一块的16个任务全部确认后才应提交第二块');
    assert.ok(between.every((request) => request.method === 'GET'));
    assert.equal(new Set(between.map((request) => request.path)).size, 16);
  } finally {
    await bridge.close();
  }
});

test('桥批量路径：分块后单张终态失败只计该张，不重提且仍处理后续分块', async () => {
  let seq = 0;
  const bridge = await startFakeBridge({
    batch: true,
    batch(body) {
      const tasks = body.tasks || [];
      assert.ok(tasks.length <= 16);
      return {
        status: 202,
        body: { ok: true, tasks: tasks.map((task, index) => ({ id: `split-${++seq}`, status: 'queued', groupIndex: index })) }
      };
    },
    poll(id) {
      if (id === 'split-2') {
        return { status: 200, body: { ok: true, task: { id, status: 'failed', error: { code: 'DOWNLOAD_FAILED', message: '模拟分块内单张失败' } } } };
      }
      return { status: 200, body: { ok: true, task: { id, status: 'done', progress: 1, itemId: `item-${id}` } } };
    }
  });
  try {
    const names = Array.from({ length: 17 }, (_, index) => `split${String(index).padStart(2, '0')}`);
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token', bridgeTimeoutSeconds: 30, skipExisting: false });
    const result = await env.api.pushTweet(makeTweet({ id: '246813581', media: names.map(photo) }), { silent: true });
    assert.equal(result.ok, false);
    assert.equal(result.saved, 16);
    assert.equal(result.failed, 1);
    assert.equal(result.processed, 17);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /模拟分块内单张失败/);
    assert.deepEqual(Array.from(result.committed, (task) => task.url.match(/split\d+/)[0]), names.filter((name) => name !== 'split01'));
    const posts = bridge.requests.filter((request) => request.method === 'POST');
    assert.deepEqual(posts.map((request) => request.body.tasks.length), [16, 1], '失败张不得重新提交');
    assert.equal(posts.flatMap((request) => request.body.tasks).length, 17);
  } finally {
    await bridge.close();
  }
});

test('桥批量路径：前一块有任务超时仍可能入库时，不提交后续分块并明确报告剩余媒体', async () => {
  let seq = 0;
  const bridge = await startFakeBridge({
    batch: true,
    batch(body) {
      const tasks = body.tasks || [];
      return {
        status: 202,
        body: { ok: true, tasks: tasks.map((task, index) => ({ id: `uncertain-${++seq}`, status: 'queued', groupIndex: index })) }
      };
    },
    poll(id) {
      if (id === 'uncertain-3') {
        return { status: 200, body: { ok: true, task: { id, status: 'queued', progress: 0 } } };
      }
      return { status: 200, body: { ok: true, task: { id, status: 'done', progress: 1, itemId: `item-${id}` } } };
    }
  });
  try {
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token', bridgeTimeoutSeconds: 10, skipExisting: false });
    let baseClock = null;
    const originalSetTimeout = globalThis.setTimeout;
    env.sb.setTimeout = (fn, ms, ...args) => originalSetTimeout(() => {
      if (ms === 5 && baseClock === null) {
        baseClock = 11000;
        env.clock.offset = baseClock;
      }
      fn(...args);
    }, ms);
    const names = Array.from({ length: 20 }, (_, index) => `held${String(index).padStart(2, '0')}`);
    const result = await env.api.pushTweet(makeTweet({ id: '246813582', media: names.map(photo) }), { silent: true });
    assert.equal(result.ok, false);
    assert.equal(result.saved, 15);
    assert.equal(result.failed, 5);
    assert.equal(result.processed, 20);
    assert.equal(result.stopped, false);
    assert.equal(result.committed.length, 15);
    assert.ok(result.errors.some((message) => /BRIDGE_TIMEOUT/.test(message) && /uncertain-3/.test(message)));
    assert.equal(result.errors.filter((message) => /BRIDGE_PREVIOUS_UNCONFIRMED/.test(message)).length, 4);
    const posts = bridge.requests.filter((request) => request.method === 'POST');
    assert.equal(posts.length, 1, '前一块结果不明时不得提交后续媒体');
    assert.equal(posts[0].body.tasks.length, 16);
  } finally {
    await bridge.close();
  }
});

test('桥批量路径：组内某张 failed 不阻塞其余轮询，只计真实 done 入库并保持提交单据顺序', async () => {
  const bridge = await startFakeBridge({
    batch: true,
    poll(id) {
      if (id === 'batch-1') {
        return { status: 200, body: { ok: true, task: { id, status: 'failed', error: { code: 'DOWNLOAD_FAILED', message: '模拟单张失败' } } } };
      }
      return { status: 200, body: { ok: true, task: { id, status: 'done', progress: 1, itemId: `item-${id}` } } };
    }
  });
  try {
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token', bridgeTimeoutSeconds: 30, skipExisting: false });
    const tweet = makeTweet({ id: '135792468', media: [photo('batchAAA'), photo('batchBBB'), photo('batchCCC')] });
    const result = await env.api.pushTweet(tweet, { silent: true });
    assert.equal(result.ok, false);
    assert.equal(result.saved, 2);
    assert.equal(result.failed, 1);
    assert.equal(result.processed, 3);
    assert.equal(result.committed.length, 2);
    assert.deepEqual(Array.from(result.committed, (task) => task.url.match(/batch[ABC]{3}/)[0]), ['batchAAA', 'batchCCC']);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /模拟单张失败/);
    assert.match(result.errors[0], /DOWNLOAD_FAILED/);
    assert.match(result.errors[0], /batch-1/);
    assert.match(result.firstError, /DOWNLOAD_FAILED|模拟单张失败|下载桥任务失败/);
    assert.equal(bridge.requests.some((r) => r.method === 'POST' && r.path === '/tasks'), false);
    const recordKey = [...env.kv.keys()].find((key) => key !== env.configKey);
    assert.ok(recordKey);
    assert.equal(env.kv.get(recordKey)['135792468'].length, 2, '只把真实入库的两张记为已推送');
  } finally {
    await bridge.close();
  }
});

test('桥批量路径：停止时取消组内待下载任务，取消终态不算入库', async () => {
  const bridge = await startFakeBridge({
    batch: true,
    poll(id) { return { status: 200, body: { ok: true, task: { id, status: 'downloading', progress: 0.1 } } }; },
    cancel(id) { return { status: 200, body: { ok: true, task: { id, status: 'canceled' } } }; }
  });
  try {
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token', bridgeTimeoutSeconds: 30, skipExisting: false });
    let stop = false;
    const result = await env.api.pushTweet(makeTweet({ id: '975318642', media: [photo('batchAAA'), photo('batchBBB'), photo('batchCCC')] }), {
      silent: true, shouldStop: () => stop, onProgress: (p) => { if (p.bridge) stop = true; }
    });
    assert.equal(result.stopped, true);
    assert.equal(result.saved, 0);
    assert.equal(result.failed, 3);
    assert.equal(result.committed.length, 0);
    const cancels = bridge.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/cancel'));
    assert.deepEqual(cancels.map((r) => r.path).sort(), ['/tasks/batch-0/cancel', '/tasks/batch-1/cancel', '/tasks/batch-2/cancel']);
  } finally {
    await bridge.close();
  }
});

test('桥成功路径：Bearer 鉴权、完整载荷、状态轮询到 done 才计入库、不调用原直推', async () => {
  let seqNo = 0;
  const sequences = new Map();
  const bridge = await startFakeBridge({
    submit(body) {
      seqNo += 1;
      const id = `job-${seqNo}`;
      sequences.set(id, [
        { id, status: 'downloading', progress: 0.25, bytes: 25, totalBytes: 100, speedBps: 1024 },
        { id, status: 'importing', progress: 0.75, bytes: 75, totalBytes: 100 },
        { id, status: 'done', progress: 1, itemId: `item-${seqNo}` }
      ]);
      return { status: 202, body: { ok: true, task: { id, status: 'queued', progress: 0 } } };
    },
    poll(id) {
      const list = sequences.get(id);
      assert.ok(list && list.length > 0, `任务 ${id} 应至少被轮询一次`);
      const task = list.length === 1 ? list[0] : list.shift();
      return { status: 200, body: { ok: true, task } };
    }
  });
  try {
    const env = loadUserscript({
      downloadBridge: true,
      bridgeURL: `${bridge.url}/`,
      bridgeToken: 'bridge-test-token',
      bridgeTimeoutSeconds: 30,
      eagleURL: 'http://127.0.0.1:41595',
      eagleToken: 'direct-token-must-stay',
      folderId: 'folder-selected-id',
      tags: ['one', 'two'],
      skipExisting: false
    });
    const { api } = env;
    let directCalled = 0;
    api.eagle.addFromURL = async () => { directCalled += 1; throw new Error('桥模式不应调用原直推'); };
    api.eagle.findExisting = async () => { directCalled += 1; throw new Error('skipExisting=false 不应查重'); };
    const tweet = makeTweet({ id: '987654321', media: [photo('bridgeAAA'), photo('bridgeBBB')] });
    const progress = [];
    const result = await api.pushTweet(tweet, { silent: true, onProgress: (p) => progress.push(p) });
    assert.equal(result.bridge, true);
    assert.equal(result.ok, true);
    assert.equal(result.saved, 2);
    assert.equal(result.skipped, 0);
    assert.equal(result.failed, 0);
    assert.equal(result.unconfirmed, 0);
    assert.equal(result.processed, 2);
    assert.equal(result.total, 2);
    assert.equal(result.stopped, false);
    assert.equal(result.committed.length, 2);
    assert.equal(result.doneTasks.length, 2);
    assert.equal(directCalled, 0, '不得调用原直推/原查重/后台二次确认');
    assert.equal(api.config.eagleToken, 'direct-token-must-stay');
    assert.equal(api.config.eagleURL, 'http://127.0.0.1:41595');
    assert.equal(api.eagle.baseURL, 'http://127.0.0.1:41595');
    assert.equal(api.eagle.lookupCache.size, 0);

    const submitted = bridge.requests.filter((r) => r.method === 'POST' && r.path === '/tasks');
    assert.equal(submitted.length, 2);
    const submittedUrls = submitted.map((req) => req.body.url).sort();
    assert.deepEqual(submittedUrls, [
      'https://pbs.twimg.com/media/bridgeAAA?format=jpg&name=orig',
      'https://pbs.twimg.com/media/bridgeBBB?format=jpg&name=orig'
    ]);
    for (const req of submitted) {
      assert.equal(req.headers.authorization, 'Bearer bridge-test-token');
      assert.equal(req.headers['content-type'], 'application/json');
      assert.match(req.body.url, /^https:\/\/pbs\.twimg\.com\/media\/bridge(AAA|BBB)\?format=jpg&name=orig$/);
      assert.deepEqual(Object.keys(req.body).sort(), ['annotation', 'folders', 'headers', 'name', 'tags', 'url', 'website']);
      assert.equal(req.body.website, 'https://x.com/alice/status/987654321');
      assert.deepEqual(req.body.folders, ['folder-selected-id'], 'folders 必须是 Eagle 文件夹 ID 字符串数组');
      assert.ok(req.body.folders.every((id) => typeof id === 'string'));
      assert.deepEqual(req.body.tags, ['one', 'two']);
      assert.equal(req.body.headers.Referer, 'https://x.com/');
      assert.equal(req.body.headers['User-Agent'], 'BridgeRegressionTest/1.0');
      assert.match(req.body.annotation, /bridge test work|Alice|alice|987654321/);
      assert.equal(Object.hasOwn(req.body, 'bookmarkURL'), false);
      assert.equal(Object.hasOwn(req.body, 'folderIds'), false);
      assert.equal(typeof req.body.name, 'string');
      assert.ok(req.body.name.length > 0);
    }
    assert.equal(new Set(submitted.map((r) => r.body.url)).size, 2);
    const gets = bridge.requests.filter((r) => r.method === 'GET');
    assert.ok(gets.length >= 6);
    assert.ok(bridge.requests.every((r) => r.headers.authorization === 'Bearer bridge-test-token'));
    assert.ok(gets.every((r) => /^\/tasks\/job-\d+$/.test(r.path)));
    assert.equal(bridge.requests.some((r) => r.path.endsWith('/cancel')), false);

    const bridgeProgress = progress.filter((p) => p.bridge);
    assert.ok(bridgeProgress.length > 0);
    for (const p of bridgeProgress) {
      assert.deepEqual(Object.keys(p).sort(), ['bridge', 'done', 'failed', 'saved', 'skipped', 'stopped', 'total']);
      assert.equal(typeof p.bridge.taskId, 'string');
      assert.ok(['queued', 'downloading', 'importing', 'done'].includes(p.bridge.status));
    }
    const downloading = bridgeProgress.find((p) => p.bridge.status === 'downloading');
    assert.equal(downloading.bridge.progress, 0.25);
    assert.equal(downloading.bridge.bytes, 25);
    assert.equal(downloading.bridge.totalBytes, 100);
    assert.equal(downloading.bridge.speedBps, 1024);
    assert.ok(api.formatBridgeTaskProgress(downloading.bridge).includes('下载中'));
    assert.ok(bridgeProgress.some((p) => p.bridge.status === 'importing'));
    assert.ok(bridgeProgress.some((p) => p.bridge.status === 'done' && p.bridge.progress === 1));
    // 第一条 done 后才 saved=1，第二条未完成时存在 done=1/saved=1 的事件。
    assert.ok(bridgeProgress.some((p) => p.bridge.status === 'done' && p.done === 1 && p.saved === 1));
    assert.equal(bridgeProgress.some((p) => p.bridge.taskId === 'job-1' && p.bridge.status !== 'done' && p.saved > 0), false, '第一个任务未 done 前绝不能提前计入 saved');
    assert.ok(bridgeProgress.some((p) => p.bridge.taskId === 'job-2' && p.bridge.status === 'done' && p.saved === 2), '第二个任务 done 后才计入 2');
    assert.equal(bridgeProgress.some((p) => p.bridge.taskId === 'job-2' && p.bridge.status !== 'done' && p.saved > 1), false, '第二个任务未 done 前不能多计 saved');
    // 已写入已推送记录：再次推送可由查询记录得出进度（不调用插件即可见）。
    const mediaKey = [...env.kv.keys()].find((key) => key !== env.configKey);
    assert.ok(mediaKey, 'recordPushedTasks 应落盘媒体级已推送记录');
    assert.deepEqual(Object.keys(env.kv.get(mediaKey)).sort(), ['987654321']);

    const combinedLogs = env.logs.map((line) => line.text).join('\n');
    assert.equal(combinedLogs.includes('bridge-test-token'), false, '日志不得泄露桥令牌');
    assert.equal(combinedLogs.includes('direct-token-must-stay'), false, '日志不得泄露直推令牌');
  } finally {
    await bridge.close();
  }
});

test('桥地址/令牌异常：401、缺失令牌、不可达都明确失败且不误报入库', async () => {
  const bridge = await startFakeBridge();
  try {
    // 401：Bearer 错令牌，不能继续轮询。
    const env401 = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'wrong-token', skipExisting: false });
    const bad = await env401.api.pushTweet(makeTweet(), { silent: true });
    assert.equal(bad.ok, false);
    assert.equal(bad.saved, 0);
    assert.equal(bad.failed, 1);
    assert.equal(bad.committed.length, 0);
    assert.match(bad.firstError, /下载桥令牌错误或缺失/);
    assert.match(bad.firstError, /HTTP 401/);
    assert.match(bad.firstError, /UNAUTHORIZED/);
    assert.equal(bridge.requests.filter((r) => r.method === 'POST').length, 1);
    assert.equal(bridge.requests.filter((r) => r.method === 'POST')[0].path, '/tasks/batch');
    assert.equal(bridge.requests.some((r) => r.method === 'GET'), false);
    assert.equal(env401.logs.map((line) => line.text).join('\n').includes('wrong-token'), false);

    // 缺少令牌在本地直接拒绝，不发出请求。
    const before = bridge.requests.length;
    const envMissing = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: '', skipExisting: false });
    const missing = await envMissing.api.pushTweet(makeTweet(), { silent: true });
    assert.equal(missing.ok, false);
    assert.equal(missing.failed, 1);
    assert.match(missing.firstError, /尚未填写下载桥令牌/);
    assert.equal(bridge.requests.length, before, '缺令牌时不应发网络请求');

    // 不可达：使用已关闭端口，提示 Eagle/插件/桥地址。
    await bridge.close();
    const envDown = loadUserscript({ downloadBridge: true, bridgeURL: 'http://127.0.0.1:1', bridgeToken: 'bridge-test-token', skipExisting: false });
    const down = await envDown.api.pushTweet(makeTweet(), { silent: true });
    assert.equal(down.ok, false);
    assert.equal(down.failed, 1);
    assert.equal(down.saved, 0);
    assert.match(down.firstError, /无法连接下载桥/);
    assert.match(down.firstError, /Eagle 已启动|下载桥插件/);
    assert.equal(down.errors.length, 1);
  } finally {
    // 上面已关闭；重复 close 对 node:http Server 是安全的（回调 Unknown 时仍 resolve）。
    await bridge.close();
  }
});

test('部分成功与 failed 轮询：只有 done 的媒体入库，failed 必须带 code/message 与任务 ID', async () => {
  let seqNo = 0;
  const polls = new Map();
  const bridge = await startFakeBridge({
    submit() {
      seqNo += 1;
      const id = `partial-${seqNo}`;
      polls.set(id, 0);
      return { status: 202, body: { ok: true, task: { id, status: 'queued' } } };
    },
    poll(id) {
      polls.set(id, polls.get(id) + 1);
      if (id === 'partial-1') {
        return polls.get(id) === 1
          ? { status: 200, body: { ok: true, task: { id, status: 'downloading', progress: 0.5 } } }
          : { status: 200, body: { ok: true, task: { id, status: 'done', progress: 1, itemId: 'eagle-item-1' } } };
      }
      return polls.get(id) === 1
        ? { status: 200, body: { ok: true, task: { id, status: 'importing', progress: 0.9 } } }
        : { status: 200, body: { ok: true, task: { id, status: 'failed', progress: 0.9, error: { code: 'DOWNLOAD_FAILED', message: '素材服务器 403' } } } };
    }
  });
  try {
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token', folderId: 'fid', skipExisting: false });
    const progress = [];
    const tweet = makeTweet({ id: '222222222', media: [photo('bridgeAAA'), photo('bridgeBBB')] });
    const result = await env.api.pushTweet(tweet, { silent: true, onProgress: (p) => progress.push(p) });
    assert.equal(result.bridge, true);
    assert.equal(result.ok, false);
    assert.equal(result.saved, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.processed, 2);
    assert.equal(result.committed.length, 1);
    assert.equal(result.committed[0].index, 0);
    assert.equal(result.doneTasks.length, 1);
    assert.match(result.firstError, /DOWNLOAD_FAILED/);
    assert.match(result.firstError, /素材服务器 403/);
    assert.match(result.firstError, /partial-2/);
    const failedEvent = progress.filter((p) => p.bridge && p.bridge.status === 'failed').at(-1);
    assert.ok(failedEvent, '失败状态应进入进度回调');
    assert.equal(failedEvent.skipped, 0);
    assert.equal(failedEvent.done, 2);
    assert.equal(failedEvent.saved, 1);
    assert.equal(failedEvent.failed, 1);
    const mediaKey = [...env.kv.keys()].find((key) => key !== env.configKey);
    assert.deepEqual(Array.from(env.kv.get(mediaKey)['222222222']), [0], '仅成功入库的那一个媒体写入已推记录');
  } finally {
    await bridge.close();
  }
});

test('取消终态计入失败；停止时只在 queued/downloading 发起取消，importing 不误报取消', async () => {
  // 1) 在 queued/downloading 阶段用户点停止：发 cancel；插件返回 canceled 后不能计成功。
  const requests = [];
  const bridgeA = await startFakeBridge({
    submit() { return { status: 202, body: { ok: true, task: { id: 'stop-me', status: 'queued' } } }; },
    poll() { return { status: 200, body: { ok: true, task: { id: 'stop-me', status: 'downloading', progress: 0.1 } } }; },
    cancel(id) { return { status: 200, body: { ok: true, task: { id, status: 'canceled' } } }; }
  });
  try {
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridgeA.url, bridgeToken: 'bridge-test-token', skipExisting: false });
    let stop = false;
    const progress = [];
    const result = await env.api.pushTweet(makeTweet({ id: '333333333' }), {
      silent: true,
      shouldStop: () => stop,
      onProgress: (p) => { progress.push(p); stop = true; }
    });
    assert.equal(result.ok, false);
    assert.equal(result.stopped, true);
    assert.equal(result.saved, 0);
    assert.equal(result.failed, 1);
    assert.match(result.firstError, /取消/);
    const cancels = bridgeA.requests.filter((r) => r.method === 'POST' && r.path === '/tasks/stop-me/cancel');
    assert.equal(cancels.length, 1, '队列/下载中停止应尽力调用取消接口一次');
    assert.equal(cancels[0].headers.authorization, 'Bearer bridge-test-token');
    assert.equal(cancels[0].raw, '');
    requests.push(...bridgeA.requests);
  } finally {
    await bridgeA.close();
  }

  // 2) importing 阶段已不可取消：停止后不得发 cancel，也不得显示 canceled；继续等待真实 done 并记入库。
  const bridgeB = await startFakeBridge({
    submit() { return { status: 202, body: { ok: true, task: { id: 'inside-import', status: 'queued' } } }; },
    poll() {
      return { status: 200, body: { ok: true, task: { id: 'inside-import', status: 'importing', progress: 0.8 } } };
    }
  });
  try {
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridgeB.url, bridgeToken: 'bridge-test-token', skipExisting: false });
    let stop = false;
    let importingSeen = 0;
    let doneSeen = 0;
    const progress = [];
    const result = await env.api.pushTweet(makeTweet({ id: '444444444' }), {
      silent: true,
      shouldStop: () => stop,
      onProgress: (p) => {
        progress.push(p);
        if (!p.bridge) return;
        if (p.bridge.status === 'importing') {
          importingSeen += 1;
          stop = true;
          if (importingSeen >= 2) {
            // 之后返回 done：通过控制 poll 的闭包切换状态。
            bridgeB.setPoll(() => ({ status: 200, body: { ok: true, task: { id: 'inside-import', status: 'done', progress: 1, itemId: 'saved-while-stopping' } } }));
          }
        }
        if (p.bridge.status === 'done') doneSeen += 1;
      }
    });
    assert.equal(bridgeB.requests.some((r) => r.path.endsWith('/cancel')), false, 'importing 阶段不得调用取消接口');
    assert.equal(importingSeen >= 2, true);
    assert.ok(doneSeen >= 1, '最终真实状态应为 done，而不是 canceled');
    const finalEvent = progress.filter((p) => p.bridge).at(-1);
    assert.equal(finalEvent.bridge.status, 'done');
    assert.equal(finalEvent.done, 1);
    assert.equal(result.ok, false, '用户已停止整次推送，不宣称全部完成');
    assert.equal(result.stopped, true);
    assert.equal(result.saved, 1, 'importing 真实 done 后仍应计入库');
    assert.equal(result.failed, 0, '已在入库的任务不得因停止被误报失败/取消');
    assert.equal(result.committed.length, 1);
  } finally {
    await bridgeB.close();
  }
});

test('轮询超时：明确报 BRIDGE_TIMEOUT 与任务 ID，未完成不计 saved，也不调用原直推', async () => {
  const bridge = await startFakeBridge({
    submit() { return { status: 202, body: { ok: true, task: { id: 'slow-task', status: 'queued' } } }; },
    poll() { return { status: 200, body: { ok: true, task: { id: 'slow-task', status: 'queued' } } }; }
  });
  try {
    const env = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token', bridgeTimeoutSeconds: 10, skipExisting: false });
    let baseClock = null;
    const originalSetTimeout = globalThis.setTimeout;
    // 在首个 GET 得到 queued 后，把脚本可见时钟拨过 10 秒；不能真的等十秒。
    env.sb.setTimeout = (fn, ms, ...args) => originalSetTimeout(() => {
      if (ms === 5 && baseClock === null) {
        baseClock = 11000;
        env.clock.offset = baseClock;
      }
      fn(...args);
    }, ms);
    let stopChecks = 0;
    const result = await env.api.pushTweet(makeTweet({ id: '555555555' }), { silent: true, shouldStop: () => { stopChecks += 1; return false; } });
    assert.equal(result.ok, false);
    assert.equal(result.saved, 0);
    assert.equal(result.failed, 1);
    assert.equal(result.stopped, false);
    assert.equal(result.committed.length, 0);
    assert.match(result.firstError, /BRIDGE_TIMEOUT/);
    assert.match(result.firstError, /slow-task/);
    assert.match(result.firstError, /超时/);
    assert.match(result.firstError, /10 秒/);
    assert.match(result.firstError, /下载桥超时/);
    assert.ok(bridge.requests.filter((r) => r.method === 'GET').length >= 1);
    assert.equal(bridge.requests.some((r) => r.path.endsWith('/cancel')), false);
  } finally {
    await bridge.close();
  }
});

test('原生 Eagle 查重或作者文件夹定位不可用时桥模式优雅降级告警；查到已存在则跳过不提交', async () => {
  let submitCount = 0;
  const bridge = await startFakeBridge({
    submit() {
      submitCount += 1;
      return { status: 202, body: { ok: true, task: { id: `skip-${submitCount}`, status: 'done', progress: 1, itemId: 'already' } } };
    }
  });
  try {
    const env = loadUserscript({
      downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token',
      skipExisting: true, bridgeTimeoutSeconds: 'not-a-number'
    });
    // 默认 skipExisting=true；让模拟的 Eagle 41595 查重接口明确抛错，桥应继续并告警。
    env.api.eagle.findExisting = async () => { throw new Error('Eagle API 请求失败（Eagle 未运行？）'); };
    const result = await env.api.pushTweet(makeTweet({ id: '666666666' }), { silent: true });
    assert.equal(result.ok, true);
    assert.equal(result.saved, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /查重不可用/);
    assert.match(result.warnings[0], /可能重复入库/);
    assert.equal(bridge.requests.filter((r) => r.path === '/tasks').length, 1);
    assert.equal(env.api.config.bridgeTimeoutSeconds, 300, '非法超时配置归一为默认 300 秒');

    // 可选的作者名文件夹依赖原 Eagle API；它不可用时回退到已选目录，仍走桥且两项告警都保留。
    env.api.config.authorAsFolder = true;
    env.api.eagle.resolveAuthorFolder = async () => { throw new Error('Eagle API 暂不可用'); };
    const folderDegraded = await env.api.pushTweet(makeTweet({ id: '666666667' }), { silent: true });
    assert.equal(folderDegraded.ok, true);
    assert.equal(folderDegraded.saved, 1);
    assert.equal(folderDegraded.failed, 0);
    assert.equal(folderDegraded.warnings.length, 2);
    assert.match(folderDegraded.warnings.join('\n'), /作者名文件夹/);
    assert.match(folderDegraded.warnings.join('\n'), /查重不可用/);
    assert.equal(bridge.requests.filter((r) => r.path === '/tasks').length, 2);
    env.api.config.authorAsFolder = false;

    // 查重确实命中（模拟原直推 API 可用）→ 记 skipped，不发桥任务、不误记 saved。
    env.api.config.skipExisting = true;
    env.api.eagle.findExisting = async () => true;
    const before = bridge.requests.length;
    const skipped = await env.api.pushTweet(makeTweet({ id: '666666666' }), { silent: true });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.saved, 0);
    assert.equal(skipped.skipped, 1);
    assert.equal(skipped.failed, 0);
    assert.equal(skipped.bridge, true);
    assert.equal(bridge.requests.length, before, '已存在跳过不应提交新任务');
  } finally {
    await bridge.close();
  }
});

test('桥响应的错误/坏数据边界：非 JSON、错误信封、done 缺 itemId、任务 ID 不匹配均不误判成功', async () => {
  const modes = ['bad-json', 'error-envelope', 'done-no-item', 'id-mismatch', 'bad-status'];
  const bridge = await startFakeBridge();
  try {
    for (const mode of modes) {
      let submitted = false;
      bridge.setSubmit(() => {
        submitted = true;
        return { status: 202, body: { ok: true, task: { id: 'edge-1', status: 'queued' } } };
      });
      bridge.setPoll(() => {
        if (mode === 'bad-json') return { status: 200, raw: '<html>not json</html>' };
        if (mode === 'error-envelope') return { status: 200, body: { ok: false, error: { code: 'QUEUE_FULL', message: '队列已满', details: { capacity: 10 } } } };
        if (mode === 'done-no-item') return { status: 200, body: { ok: true, task: { id: 'edge-1', status: 'done', progress: 1 } } };
        if (mode === 'id-mismatch') return { status: 200, body: { ok: true, task: { id: 'edge-other', status: 'done', itemId: 'x' } } };
        if (mode === 'bad-status') return { status: 200, body: { ok: true, task: { id: 'edge-1', status: 'paused', progress: 0.4 } } };
        return { status: 200, body: { ok: true, task: { id: 'edge-1', status: 'queued' } } };
      });
      const env = loadUserscript({ downloadBridge: true, bridgeURL: bridge.url, bridgeToken: 'bridge-test-token', skipExisting: false });
      const result = await env.api.pushTweet(makeTweet({ id: `77777777${modes.indexOf(mode)}` }), { silent: true });
      assert.equal(result.ok, false, mode);
      assert.equal(result.saved, 0, mode);
      assert.equal(result.failed, 1, mode);
      assert.equal(result.committed.length, 0, mode);
      assert.ok(result.firstError.length > 0, mode);
      if (mode === 'bad-json') assert.match(result.firstError, /BRIDGE_BAD_RESPONSE/);
      if (mode === 'done-no-item') assert.match(result.firstError, /itemId/);
      if (mode === 'id-mismatch') assert.match(result.firstError, /ID 不匹配/);
      if (mode === 'error-envelope') {
        assert.match(result.firstError, /QUEUE_FULL/);
        assert.match(result.firstError, /队列已满/);
      }
      if (mode === 'bad-status') {
        assert.match(result.firstError, /paused/);
        assert.match(result.firstError, /BRIDGE_BAD_RESPONSE/);
      }
      assert.equal(submitted || mode === 'bad-json', true);
    }
  } finally {
    await bridge.close();
  }
});

test('工具函数与凭据显示：payload 可选 filename、URL 校验、进度边界、输入框隐藏令牌', () => {
  const env = loadUserscript({ downloadBridge: true, bridgeToken: 'secret-token-never-display' });
  const { api } = env;
  const baseTask = { url: 'https://example.test/a.jpg', name: 'n', website: 'https://x.com/a/status/1', annotation: 'a', filename: 'explicit.jpg' };
  const payload = api.buildBridgeTaskPayload(baseTask, ['t'], ['folder-id']);
  assert.equal(payload.filename, 'explicit.jpg');
  assert.deepEqual(Object.keys(payload.headers), []);
  assert.deepEqual(Array.from(payload.folders), ['folder-id']);
  assert.equal(api.validateBridgeTaskUrl('https://example.test/a'), null);
  assert.equal(api.validateBridgeTaskUrl('').code, 'INVALID_TASK_URL');
  assert.equal(api.validateBridgeTaskUrl('ftp://example.test/a').code, 'INVALID_TASK_URL');
  assert.equal(api.validateBridgeTaskUrl('https://user:' + 'x-pass' + '@example.test/a').code, 'INVALID_TASK_URL');
  const progress = api.getBridgeTaskProgress({ id: 't1', status: 'downloading', progress: 2, bytes: -1, totalBytes: 'x', speedBps: Infinity });
  assert.equal(progress.progress, 1);
  assert.equal(progress.bytes, -1);
  assert.equal(progress.totalBytes, null);
  assert.equal(progress.speedBps, null);
  assert.equal(api.getBridgeTaskProgress({ id: 't2', status: 'queued' }).status, 'queued');
  assert.equal(api.formatBridgeTaskProgress({ status: 'queued', progress: null }), '排队中');
  assert.equal(api.formatBridgeError(Object.assign(new Error('msg'), { code: 'E_CODE', taskId: 't9' })), 'msg（错误码：E_CODE，任务 ID：t9）');
  // 密码框以掩码方式呈现；源码不把令牌写入 value 之外的日志或文本。
  const source = SCRIPT;
  const maskInput = source.match(/const makeSecretInput = [^]*?input\.type = show \? '([^']+)' : '([^']+)'/);
  assert.ok(maskInput, '应存在令牌输入框显示切换');
  assert.equal(source.includes("makeSecretInput(config.bridgeToken"), true);
  assert.equal(source.includes('type = show ?'), true);
});

test('目标父文件夹：ID 失效时按唯一名称重新绑定；同名歧义或不存在时拒绝猜根目录', async () => {
  const env = loadUserscript({ folderId: 'old-twitter', folderName: 'Twitter', authorAsFolder: true });
  const { api } = env;
  const twitterTree = [{
    id: 'twitter-new', name: 'Twitter', children: [
      { id: 'alice-under-twitter', name: 'Alice', children: [] }
    ]
  }];
  api.eagle.getFolders = async () => twitterTree;
  const created = [];
  api.eagle.createFolder = async (name, parentId) => { created.push([name, parentId]); return 'new-child'; };

  assert.equal(await api.eagle.resolveAuthorFolder('Alice', 'batch-rebind'), 'alice-under-twitter');
  assert.equal(api.config.folderId, 'twitter-new');
  assert.equal(api.config.folderName, 'Twitter');
  assert.equal(env.kv.get(env.configKey).folderId, 'twitter-new');
  assert.deepEqual(created, []);

  const duplicate = loadUserscript({ folderId: 'gone', folderName: 'Twitter', authorAsFolder: true });
  duplicate.api.eagle.getFolders = async () => [
    { id: 't1', name: 'Twitter', children: [] },
    { id: 't2', name: 'Twitter', children: [] }
  ];
  duplicate.api.eagle.createFolder = async (...args) => { created.push(args); return 'bad'; };
  await assert.rejects(() => duplicate.api.eagle.resolveAuthorFolder('Alice', 'batch-ambiguous'),
    (err) => err.code === 'EAGLE_TARGET_FOLDER_UNAVAILABLE' && err.message.includes('2 个同名文件夹'));

  const missing = loadUserscript({ folderId: 'gone', folderName: 'Twitter', authorAsFolder: true });
  missing.api.eagle.getFolders = async () => [{ id: 'other', name: '其它目录', children: [] }];
  missing.api.eagle.createFolder = async (...args) => { created.push(args); return 'bad'; };
  await assert.rejects(() => missing.api.eagle.resolveAuthorFolder('Alice', 'batch-missing'),
    (err) => err.code === 'EAGLE_TARGET_FOLDER_UNAVAILABLE' && err.message.includes('「Twitter」') && err.message.includes('不存在'));
  assert.deepEqual(created, [], '无法确认父文件夹时绝不能创建作者夹或退回根目录');
});

test('作者文件夹：在用户选中的父夹下复用或创建，传给直推的 folders 是作者子夹', async () => {
  const env = loadUserscript({
    folderId: 'twitter-root-id', folderName: 'Twitter', authorAsFolder: true, skipExisting: false
  });
  const { api, sb } = env;
  const tree = [{ id: 'twitter-root-id', name: 'Twitter', children: [] }];
  api.eagle.getFolders = async () => tree;
  api.eagle.getApiStyle = async () => 'v1';
  const sent = [];
  let createdArgs = null;
  api.eagle.createFolder = async (name, parentId) => {
    createdArgs = [name, parentId];
    const child = { id: 'created-alice', name, children: [] };
    tree[0].children.push(child);
    return child.id;
  };
  api.eagle.addFromURL = async (payload) => { sent.push(payload); };
  api.eagle.waitUntilIndexed = async () => true;
  sb.GM_xmlhttpRequest = () => { throw new Error('直推不应走下载桥'); };

  const result = await api.pushTweet(makeTweet(), { silent: true, batchKey: 'batch-create-author' });
  assert.equal(result.ok, true);
  assert.equal(result.saved, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(createdArgs, ['Alice', 'twitter-root-id']);
  assert.equal(sent.length, 1);
  assert.deepEqual(Array.from(sent[0].folders), ['created-alice']);
  assert.equal(api.config.folderId, 'twitter-root-id', '创建作者夹不能改写用户选择的父夹');
});

test('父文件夹不可用时，直推和桥模式都在提交前中止并明确报错，不把作品推到根目录', async () => {
  for (const downloadBridge of [false, true]) {
    const env = loadUserscript({
      folderId: 'deleted-twitter-id', folderName: 'Twitter', authorAsFolder: true,
      downloadBridge, bridgeToken: 'test-bridge-token'
    });
    const { api, sb } = env;
    api.eagle.getFolders = async () => [{ id: 'some-other-folder', name: '其它目录', children: [] }];
    let eagleCalls = 0;
    let bridgeCalls = 0;
    let createCalls = 0;
    api.eagle.addFromURL = async () => { eagleCalls += 1; };
    api.eagle.createFolder = async () => { createCalls += 1; return 'must-not-create'; };
    sb.GM_xmlhttpRequest = () => { bridgeCalls += 1; throw new Error('目标目录失效时不应请求下载桥'); };

    const result = await api.pushTweet(makeTweet(), { silent: true, batchKey: `batch-bad-parent-${downloadBridge}` });
    assert.equal(result.ok, false);
    assert.equal(result.saved, 0);
    assert.equal(result.skipped, 0);
    assert.equal(result.failed, 1);
    assert.equal(result.processed, 0);
    assert.equal(result.total, 1);
    assert.equal(result.bridge, downloadBridge);
    assert.match(result.firstError, /目标文件夹「Twitter」.*不存在/);
    assert.equal(eagleCalls, 0);
    assert.equal(bridgeCalls, 0);
    assert.equal(createCalls, 0);
  }
});

test('图片预取默认开启且可关闭：旧配置迁移为开启，base64 编码分块后与标准结果一致', () => {
  const migrated = loadUserscript({ prefetchImages: undefined, eagleURL: 'http://127.0.0.1:41595', folderId: 'old-config' });
  assert.equal(migrated.api.DEFAULT_CONFIG.prefetchImages, true);
  assert.equal(migrated.api.config.prefetchImages, true);
  const disabled = loadUserscript({ prefetchImages: false });
  assert.equal(disabled.api.config.prefetchImages, false);
  assert.equal(disabled.api.createImagePrefetchSession().enabled, false);

  const env = loadUserscript({ prefetchImages: true });
  const bytes = Buffer.alloc(0x6000 * 2 + 17);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 31 + 7) % 256;
  assert.equal(env.api.arrayBufferToBase64(bytes), bytes.toString('base64'));
  assert.equal(env.api.arrayBufferToBase64(new Uint8Array(bytes.buffer, bytes.byteOffset + 3, bytes.length - 6)),
    bytes.subarray(3, bytes.length - 3).toString('base64'));
  assert.equal(env.api.arrayBufferToBase64(new Uint8Array(0)), '');
  assert.equal(env.api.isPrefetchableImageTask({ url: 'https://pbs.twimg.com/media/abc?format=jpg&name=orig' }), true);
  assert.equal(env.api.isPrefetchableImageTask({ url: 'https://video.twimg.com/ext_tw_video/abc/vid.mp4' }), false);
});

test('浏览器预取按推文/媒体严格顺序提交，且同时在途取图不超过并发上限', async () => {
  const env = loadUserscript({
    prefetchImages: true,
    folderId: 'folder-prefetch',
    skipExisting: false,
    tags: ['预取测试']
  });
  const { api, sb } = env;
  const names = ['prefetchA1', 'prefetchA2', 'prefetchB1', 'prefetchB2', 'prefetchC1', 'prefetchC2'];
  const delays = { prefetchA1: 42, prefetchA2: 12, prefetchB1: 28, prefetchB2: 6, prefetchC1: 18, prefetchC2: 9 };
  const source = {};
  names.forEach((name, index) => {
    source[name] = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.from(`${name}:${'payload-'.repeat(index + 4)}`)
    ]);
  });
  const started = [];
  const inflight = new Set();
  let maxInFlight = 0;
  sb.GM_xmlhttpRequest = (details) => {
    const name = names.find((item) => details.url.includes(`/media/${item}?`));
    assert.ok(name, `预取应请求原图：${details.url}`);
    assert.equal(details.responseType, 'arraybuffer');
    started.push(name);
    inflight.add(name);
    maxInFlight = Math.max(maxInFlight, inflight.size);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      inflight.delete(name);
      details.onload({
        status: 200,
        response: new Uint8Array(source[name]),
        responseHeaders: 'content-type: image/jpg; charset=binary\r\n'
      });
    }, delays[name]);
    return {
      abort() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        inflight.delete(name);
        if (typeof details.onabort === 'function') details.onabort();
      }
    };
  };

  const submitted = [];
  const confirmed = [];
  api.eagle.addFromURL = async (payload) => {
    const label = names.find((item) => payload.url.includes(`/media/${item}?`));
    assert.ok(label);
    submitted.push({ label, payload });
    return { data: { id: `prefetch-new-${label}` } };
  };
  api.eagle.waitUntilIndexed = async (task, options) => {
    const label = names.find((item) => task.url.includes(`/media/${item}?`));
    confirmed.push(label);
    assert.equal(options.expectedId, `prefetch-new-${label}`);
    // 模拟 Eagle 入库确认快慢不一；下一张仍只能在本张确认之后提交。
    await sleep(label.endsWith('A1') ? 14 : 2);
    return true;
  };
  const session = api.createImagePrefetchSession();
  const makeTasks = (id, labels) => labels.map((label, index) => ({
    url: `https://pbs.twimg.com/media/${label}?format=jpg&name=orig`,
    name: `${label}.jpg`,
    website: `https://x.com/alice/status/${id}`,
    annotation: label,
    fileType: 'image',
    index,
    dedupeTag: `x:${id}:${index}:image`
  }));
  const aTasks = makeTasks('prefetch-A', ['prefetchA1', 'prefetchA2']);
  session.schedule(aTasks.concat(
    makeTasks('prefetch-B', ['prefetchB1', 'prefetchB2']),
    makeTasks('prefetch-C', ['prefetchC1', 'prefetchC2'])
  ));
  const progressA = [];
  const a = await api.pushTweet(makeTweet({ id: 'prefetch-A', media: [photo('prefetchA1'), photo('prefetchA2')] }), {
    silent: true, batchKey: 'batch:prefetch', prefetchSession: session,
    onProgress: (p) => progressA.push({ ...p })
  });
  const b = await api.pushTweet(makeTweet({ id: 'prefetch-B', media: [photo('prefetchB1'), photo('prefetchB2')] }), {
    silent: true, batchKey: 'batch:prefetch', prefetchSession: session
  });
  const c = await api.pushTweet(makeTweet({ id: 'prefetch-C', media: [photo('prefetchC1'), photo('prefetchC2')] }), {
    silent: true, batchKey: 'batch:prefetch', prefetchSession: session
  });
  session.close();

  const expectedOrder = ['prefetchA1', 'prefetchA2', 'prefetchB1', 'prefetchB2', 'prefetchC1', 'prefetchC2'];
  assert.deepEqual(submitted.map((item) => item.label), expectedOrder, '提交顺序必须严格按推文与图集顺序');
  assert.deepEqual(confirmed, expectedOrder, '每张确认完成后才提交下一张');
  assert.deepEqual(progressA.map((p) => [p.done, p.saved]), [[1, 1], [2, 2]]);
  assert.deepEqual([a.ok, b.ok, c.ok], [true, true, true]);
  assert.deepEqual([a.saved, b.saved, c.saved], [2, 2, 2]);
  assert.equal(maxInFlight, 4, '只允许 4 张在途/待消费，既不串行慢等也不无限占内存');
  assert.equal(started.length, 6, '消费掉前面的图片后会继续预取后面的图片');
  assert.deepEqual(started.slice(0, 4), expectedOrder.slice(0, 4), '按队列顺序启动前 4 张');
  for (const { label, payload } of submitted) {
    assert.equal(payload.base64, `data:image/jpeg;base64,${source[label].toString('base64')}`);
    assert.equal(payload.url, `https://pbs.twimg.com/media/${label}?format=jpg&name=orig`);
    const group = label['prefetch'.length];
    const index = label.endsWith('1') ? 1 : 2;
    assert.ok(payload.name.includes(`prefetch-${group}`), '载荷仍保留原任务文件名');
    assert.ok(payload.name.endsWith(`_0${index}`), '图集序号仍在文件名里');
    assert.equal(payload.website, `https://x.com/alice/status/prefetch-${group}`);
  }
});

test('预取失败不阻断推送：回退原图 URL 交给 Eagle 下载，不伪造 base64', async () => {
  const env = loadUserscript({ prefetchImages: true, folderId: 'folder-prefetch', skipExisting: false });
  const { api, sb } = env;
  let prefetchRequests = 0;
  sb.GM_xmlhttpRequest = (details) => {
    prefetchRequests += 1;
    let done = false;
    setTimeout(() => {
      if (done) return;
      done = true;
      details.onload({ status: 403, response: new Uint8Array(0), responseHeaders: 'content-type: text/html' });
    }, 1);
    return { abort() { done = true; } };
  };
  const added = [];
  api.eagle.addFromURL = async (payload) => {
    added.push({ ...payload });
    return { data: { id: `fallback-${added.length}` } };
  };
  api.eagle.waitUntilIndexed = async () => true;

  const result = await api.pushTweet(makeTweet({ id: 'fallback-A', media: [photo('fallbackA1'), photo('fallbackA2')] }), {
    silent: true
  });
  assert.equal(result.ok, true);
  assert.equal(result.saved, 2);
  assert.equal(result.failed, 0);
  assert.equal(prefetchRequests, 2, '两张图都先尝试预取');
  assert.equal(added.length, 2);
  assert.deepEqual(added.map((item) => item.url), [
    'https://pbs.twimg.com/media/fallbackA1?format=jpg&name=orig',
    'https://pbs.twimg.com/media/fallbackA2?format=jpg&name=orig'
  ]);
  assert.ok(added.every((item) => !Object.hasOwn(item, 'base64')), '回退载荷应与原直推一致，不添空 base64');
  assert.ok(env.logs.some((entry) => entry.level === 'warn' && entry.text.includes('HTTP 403')));
});

test('停止批次时立即取消挂起的预取，不等 60 秒，也不提交当前或后续媒体', async () => {
  const env = loadUserscript({ prefetchImages: true, folderId: 'folder-prefetch', skipExisting: false });
  const { api, sb } = env;
  const events = [];
  let submitted = 0;
  sb.GM_xmlhttpRequest = (details) => {
    events.push('start');
    return {
      abort() {
        events.push('abort');
        if (typeof details.onabort === 'function') details.onabort();
      }
    };
  };
  api.eagle.addFromURL = async () => { submitted += 1; return { data: { id: 'should-not-add' } }; };
  api.eagle.waitUntilIndexed = async () => true;

  const startedAt = Date.now();
  const result = await api.pushTweet(makeTweet({ id: 'stop-A', media: [photo('stopA1'), photo('stopA2'), photo('stopA3')] }), {
    silent: true,
    shouldStop: () => Date.now() - startedAt >= 120
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.stopped, true);
  assert.equal(result.saved, 0);
  assert.equal(result.failed, 0);
  assert.equal(submitted, 0);
  assert.ok(elapsed < 1500, `停止应在一秒多内返回，实际 ${elapsed}ms`);
  assert.ok(events.includes('abort'), '挂起的浏览器请求必须被取消');
  assert.match(result.firstError, /已停止/);
});

test('批量共享预取遇到停止会清理尚未消费的引用，恢复后能重新预取被取消的媒体', async () => {
  const env = loadUserscript({ prefetchImages: true, folderId: 'folder-prefetch', skipExisting: false });
  const { api, sb } = env;
  const pending = new Map();
  sb.GM_xmlhttpRequest = (details) => {
    const name = /\/media\/([^?]+)/.exec(details.url)[1];
    pending.set(name, details);
    return {
      abort() {
        const entry = pending.get(name);
        pending.delete(name);
        if (entry && typeof entry.onabort === 'function') entry.onabort();
      }
    };
  };
  const added = [];
  api.eagle.addFromURL = async (payload) => {
    added.push(payload.url);
    return { data: { id: `resume-${added.length}` } };
  };
  api.eagle.waitUntilIndexed = async () => true;
  const finishOne = (name) => {
    const details = pending.get(name);
    assert.ok(details, `应存在 ${name} 的挂起请求`);
    pending.delete(name);
    details.onload({
      status: 200,
      response: new Uint8Array(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])),
      responseHeaders: 'content-type: image/jpeg'
    });
  };

  const session = api.createImagePrefetchSession();
  const aTasks = [
    { url: 'https://pbs.twimg.com/media/resumeA1?format=jpg&name=orig', dedupeTag: 'x:resume-A:0:image' },
    { url: 'https://pbs.twimg.com/media/resumeA2?format=jpg&name=orig', dedupeTag: 'x:resume-A:1:image' }
  ];
  session.schedule(aTasks);
  assert.deepEqual([...pending.keys()], ['resumeA1', 'resumeA2']);
  const firstStartedAt = Date.now();
  const first = await api.pushTweet(makeTweet({ id: 'resume-A', media: [photo('resumeA1'), photo('resumeA2')] }), {
    silent: true, prefetchSession: session,
    shouldStop: () => Date.now() - firstStartedAt >= 120
  });
  assert.equal(first.stopped, true);
  assert.equal(first.saved, 0);
  assert.deepEqual([...pending.keys()], [], '停止应取消当前推文尚未消费的预取');
  assert.deepEqual(added, []);

  // 同一会话恢复：批次再次排入这两张图，前面的 aborted 状态不能污染新请求。
  session.schedule(aTasks);
  assert.deepEqual([...pending.keys()], ['resumeA1', 'resumeA2']);
  const secondPromise = api.pushTweet(makeTweet({ id: 'resume-A', media: [photo('resumeA1'), photo('resumeA2')] }), {
    silent: true, prefetchSession: session
  });
  finishOne('resumeA1');
  finishOne('resumeA2');
  const second = await secondPromise;
  assert.equal(second.ok, true);
  assert.equal(second.saved, 2);
  assert.deepEqual(added, [
    'https://pbs.twimg.com/media/resumeA1?format=jpg&name=orig',
    'https://pbs.twimg.com/media/resumeA2?format=jpg&name=orig'
  ]);
  session.close();
  assert.deepEqual([...pending.keys()], []);
});

test('预取 data URI 只经 v2 item/add 的 base64 字段传给 Eagle；v1 自动退回原 URL 字段', async () => {
  const env = loadUserscript({ prefetchImages: true });
  const { api, sb } = env;
  const requests = [];
  sb.GM_xmlhttpRequest = (details) => {
    requests.push({ url: details.url, method: details.method, body: details.data ? JSON.parse(details.data) : null });
    details.onload({ status: 200, responseText: JSON.stringify({ status: 'success', data: { id: 'body-test-id' } }) });
    return { abort() {} };
  };
  const dataUrl = 'data:image/jpeg;base64,/9j/4AEx';
  const payload = {
    url: 'https://pbs.twimg.com/media/body-test?format=jpg&name=orig',
    name: 'body test_01', website: 'https://x.com/alice/status/100', tags: ['t'], annotation: 'note',
    folders: ['f'], headers: { Referer: 'https://x.com/' }, modificationTime: 123, base64: dataUrl
  };
  api.eagle.apiStyle = 'v2';
  await api.eagle.addFromURL(payload);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:41595/api/v2/item/add');
  assert.equal(requests[0].body.base64, dataUrl);
  assert.equal(requests[0].body.url, payload.url);
  assert.equal(requests[0].body.name, payload.name);
  assert.equal(requests[0].body.website, payload.website);
  assert.deepEqual(requests[0].body.folders, ['f']);
  assert.equal(Object.hasOwn(requests[0].body, 'modificationTime'), false, 'v2 继续不写额外字段');

  api.eagle.apiStyle = 'v1';
  await api.eagle.addFromURL(payload);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, 'http://127.0.0.1:41595/api/item/addFromURL');
  assert.equal(requests[1].body.url, payload.url);
  assert.equal(Object.hasOwn(requests[1].body, 'base64'), false, 'v1 不支持的 base64 不得泄漏进请求');
});

test('预取在响应头不可靠时按文件内容识别图片类型；网页内容不当成图片', async () => {
  const env = loadUserscript({ prefetchImages: true });
  const { api, sb } = env;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]);
  sb.GM_xmlhttpRequest = (details) => {
    const isPng = details.url.includes('/mimePng?');
    setTimeout(() => {
      details.onload(isPng
        ? {
            status: 200,
            response: png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
            responseHeaders: 'content-type: application/octet-stream'
          }
        : {
            status: 200,
            response: new Uint8Array(Buffer.from('<!doctype html><title>blocked</title>')),
            responseHeaders: 'content-type: text/html'
          });
    }, 1);
    return { abort() {} };
  };
  const session = api.createImagePrefetchSession({ concurrency: 2 });
  const good = { url: 'https://pbs.twimg.com/media/mimePng?format=png&name=orig', dedupeTag: 'mime:png' };
  const bad = { url: 'https://pbs.twimg.com/media/mimeHtml?format=jpg&name=orig', dedupeTag: 'mime:html' };
  session.schedule([good, bad]);
  const goodResult = await session.take(good);
  const badResult = await session.take(bad);
  session.close();
  assert.ok(goodResult);
  assert.equal(goodResult.mime, 'image/png');
  assert.equal(goodResult.dataUrl, `data:image/png;base64,${png.toString('base64')}`);
  assert.equal(badResult, null, '取回错误内容时应当回退原直推，而不是把 HTML 装成图片');
  assert.ok(env.logs.some((entry) => entry.level === 'warn' && entry.text.includes('受支持的图片内容')));
});

test('批量列表跳转：目标未渲染时按条目作者和推文 id 打开详情页', () => {
  const env = loadUserscript({});
  const original = env.sb.location.href;
  const target = env.api.resolveBatchJumpTarget({ id: '987654321', handle: 'bob', tweet: { id: '987654321' } });
  assert.equal(target.url, 'https://x.com/bob/status/987654321');
  assert.equal(target.article, null);
  assert.equal(env.sb.location.href, original, '解析目标本身不应触发页面跳转');
  assert.equal(env.api.resolveBatchJumpTarget({ id: '987654321', handle: '', tweet: { id: '987654321' } }).url, 'https://x.com/i/web/status/987654321');
});

test('未加载推文打开方式：旧配置与非法值默认加载到目标，显式选择才使用新标签页', () => {
  const legacy = loadUserscript({});
  assert.equal(legacy.api.DEFAULT_CONFIG.jumpUnloadedMode, 'load');
  assert.equal(legacy.api.config.jumpUnloadedMode, 'load');
  assert.deepEqual(Array.from(legacy.api.JUMP_UNLOADED_OPTIONS, (entry) => entry.value), ['load', 'newTab']);
  assert.equal(legacy.api.JUMP_UNLOADED_OPTIONS[0].label, '加载到目标再跳转（默认）');
  assert.equal(legacy.api.JUMP_UNLOADED_OPTIONS[1].label, '在新标签页打开尚未加载的推文');
  const chosen = loadUserscript({ jumpUnloadedMode: 'newTab' });
  assert.equal(chosen.api.config.jumpUnloadedMode, 'newTab');
  const invalid = loadUserscript({ jumpUnloadedMode: 'popup' });
  assert.equal(invalid.api.config.jumpUnloadedMode, 'load');
});

test('批量列表跳转：未加载时选择新标签页模式，直接打开详情页，原页面与已获取列表保持不变', async () => {
  const opened = [];
  let toast = null;
  const env = loadUserscript({ jumpUnloadedMode: 'newTab' }, {
    openInTab(url, options) {
      opened.push({ url, options });
      return { closed: false, close() {} };
    },
    createElement() {
      toast = { className: '', textContent: '', classList: { add() {}, remove() {} } };
      return toast;
    },
    setTimeout: () => 0,
    clearTimeout() {}
  });
  env.sb.document.body = { appendChild() {} };
  let scrolls = 0;
  env.sb.window.scrollBy = () => { scrolls += 1; };
  const original = env.sb.location.href;
  await env.api.jumpToBatchItem({ id: '987654321', handle: 'bob', tweet: { id: '987654321' } });
  assert.equal(opened.length, 1);
  assert.equal(scrolls, 0, '新标签页模式对未加载目标不应先滚动时间线');
  assert.equal(opened[0].url, 'https://x.com/bob/status/987654321');
  assert.equal(opened[0].options.active, true, '新标签页应切到前台显示详情');
  assert.equal(env.sb.location.href, original, '打开新标签后不得改写原标签地址或重载列表');
  assert.match(toast.textContent, /已在新标签页打开/);
  assert.match(toast.textContent, /当前页面保持不变/);
});

test('批量列表跳转：新标签页模式被拦截时留在原页面并提示，不退回同标签打开', async () => {
  let toast = null;
  const env = loadUserscript({ jumpUnloadedMode: 'newTab' }, {
    openInTab() { throw new Error('popup blocked'); },
    createElement() {
      toast = { className: '', textContent: '', classList: { add() {}, remove() {} } };
      return toast;
    },
    setTimeout: () => 0,
    clearTimeout() {}
  });
  env.sb.document.body = { appendChild() {} };
  const original = env.sb.location.href;
  await env.api.jumpToBatchItem({ id: '987654321', handle: 'bob', tweet: { id: '987654321' } });
  assert.equal(env.sb.location.href, original);
  assert.ok(env.logs.some((entry) => entry.level === 'warn' && entry.text.includes('新标签页打开失败')));
  assert.match(toast.textContent, /未能打开新标签页/);
  assert.match(toast.textContent, /当前页面未离开/);
});

test('批量列表跳转：新标签页模式接口返回 null 也按拦截处理，不改写原标签地址', async () => {
  let toast = null;
  const env = loadUserscript({ jumpUnloadedMode: 'newTab' }, {
    openInTab() { return null; },
    createElement() {
      toast = { className: '', textContent: '', classList: { add() {}, remove() {} } };
      return toast;
    },
    setTimeout: () => 0,
    clearTimeout() {}
  });
  env.sb.document.body = { appendChild() {} };
  const original = env.sb.location.href;
  await env.api.jumpToBatchItem({ id: '987654321', handle: 'bob', tweet: { id: '987654321' } });
  assert.equal(env.sb.location.href, original);
  assert.ok(env.logs.some((entry) => entry.level === 'warn' && entry.text.includes('拒绝了新标签页请求')));
  assert.match(toast.textContent, /未能打开新标签页/);
  assert.match(toast.textContent, /当前页面未离开/);
});

test('批量列表跳转：目标已在页面中时滚动高亮而不是打开详情页', () => {
  const classNames = new Set();
  let scrolled = false;
  const article = {
    isConnected: true,
    offsetWidth: 320,
    querySelector(selector) {
      if (selector !== 'time') return null;
      return { closest: () => ({ getAttribute: () => '/alice/status/987654321' }) };
    },
    scrollIntoView() { scrolled = true; },
    classList: {
      add(name) { classNames.add(name); },
      remove(name) { classNames.delete(name); }
    }
  };
  const timers = [];
  const env = loadUserscript({}, {
    queryAll: (selector) => selector === 'article[data-testid="tweet"]' ? [article] : [],
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {}
  });
  const original = env.sb.location.href;
  const target = env.api.resolveBatchJumpTarget({ id: '987654321', handle: 'alice', tweet: { id: '987654321' } });
  assert.equal(target.article, article);
  assert.equal(target.url, '');
  env.api.revealJumpArticle(target.article);
  assert.equal(scrolled, true);
  assert.equal(classNames.has('x-eagle-jump-focus'), true);
  assert.equal(timers.at(-1).ms, 3200);
  timers.at(-1).fn();
  assert.equal(classNames.has('x-eagle-jump-focus'), false, '高亮应在 3.2 秒后自动移除');
  assert.equal(env.sb.location.href, original, '已渲染目标不应触发详情页跳转');
  const secondClassNames = new Set();
  const secondArticle = {
    isConnected: true,
    offsetWidth: 320,
    scrollIntoView() {},
    classList: {
      add(name) { secondClassNames.add(name); },
      remove(name) { secondClassNames.delete(name); }
    }
  };
  env.api.revealJumpArticle(article);
  env.api.revealJumpArticle(secondArticle);
  assert.equal(classNames.has('x-eagle-jump-focus'), false, '连续跳转时上一条推文不应残留高亮');
  assert.equal(secondClassNames.has('x-eagle-jump-focus'), true);
  timers.at(-1).fn();
  assert.equal(secondClassNames.has('x-eagle-jump-focus'), false);
});

test('默认加载模式：沿时间线滚动直到目标推文真正出现，再高亮定位且不新开标签', async () => {
  const classes = new Set();
  let scrolledIntoView = false;
  let opened = 0;
  let toast = null;
  let scrollCalls = 0;
  let rendered = [];
  const article = {
    isConnected: true,
    offsetWidth: 320,
    querySelector(selector) {
      if (selector !== 'time') return null;
      return { closest: () => ({ getAttribute: () => '/bob/status/987654321' }) };
    },
    scrollIntoView() { scrolledIntoView = true; },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); }
    }
  };
  const env = loadUserscript({}, {
    queryAll: (selector) => selector === 'article[data-testid="tweet"]' ? rendered : [],
    openInTab() { opened += 1; return { closed: false }; },
    createElement() {
      toast = { className: '', textContent: '', classList: { add() {}, remove() {} } };
      return toast;
    },
    setTimeout: () => 0,
    clearTimeout() {}
  });
  env.sb.document.body = { appendChild() {} };
  env.sb.document.documentElement = { scrollHeight: 10000 };
  env.sb.window.innerHeight = 1000;
  env.sb.window.scrollY = 0;
  env.sb.window.scrollBy = ({ top }) => {
    scrollCalls += 1;
    env.sb.window.scrollY += top;
    if (scrollCalls === 3) rendered = [article];
  };
  // 只让脚本的 sleep（800/1000ms）立即完成；toast 与高亮定时器保留，方便断言。
  env.sb.setTimeout = (fn, ms) => {
    if (ms <= 1100) queueMicrotask(fn);
    return 1;
  };
  env.sb.clearTimeout = () => {};
  const original = env.sb.location.href;
  await env.api.jumpToBatchItem({ id: '987654321', handle: 'bob', tweet: { id: '987654321' } });
  assert.equal(scrollCalls, 3, '应持续向下滚动到第 3 次目标出现为止');
  assert.equal(opened, 0, '加载到目标后不应打开新标签页');
  assert.equal(scrolledIntoView, true, '目标渲染后应滚动到它所在位置');
  assert.equal(classes.has('x-eagle-jump-focus'), true);
  assert.match(toast.textContent, /已加载并定位到这条推文/);
  assert.equal(env.sb.location.href, original, '整个加载过程不得改写当前标签页地址');
});

test('默认加载模式：到列表尽头仍未加载到目标时明确失败提示，留在原页面可重试', async () => {
  let opened = 0;
  let toast = null;
  let scrollCalls = 0;
  const env = loadUserscript({}, {
    openInTab() { opened += 1; return { closed: false }; },
    createElement() {
      toast = { className: '', textContent: '', classList: { add() {}, remove() {} } };
      return toast;
    },
    setTimeout: () => 0,
    clearTimeout() {}
  });
  env.sb.document.body = { appendChild() {} };
  env.sb.document.documentElement = { scrollHeight: 4000 };
  env.sb.window.innerHeight = 1000;
  env.sb.window.scrollY = 0;
  env.sb.window.scrollBy = ({ top }) => {
    scrollCalls += 1;
    env.sb.window.scrollY = Math.min(3000, env.sb.window.scrollY + top);
  };
  env.sb.setTimeout = (fn, ms) => {
    if (ms <= 1100) queueMicrotask(fn);
    return 1;
  };
  env.sb.clearTimeout = () => {};
  const original = env.sb.location.href;
  await env.api.jumpToBatchItem({ id: '987654321', handle: 'bob', tweet: { id: '987654321' } });
  assert.ok(scrollCalls >= 4 && scrollCalls < 20, `到尽头后应在有限次滚动内停止，实际 ${scrollCalls}`);
  assert.equal(opened, 0, '加载失败不得悄悄退回到新标签页打开');
  assert.equal(env.sb.location.href, original);
  assert.match(toast.textContent, /未能把目标推文加载到当前页面/);
  assert.match(toast.textContent, /页面停止加载/);
  assert.match(toast.textContent, /在新标签页打开尚未加载的推文/);
  assert.match(toast.textContent, /当前页面未离开/);
  const callsBeforeRetry = scrollCalls;
  await env.api.jumpToBatchItem({ id: '987654321', handle: 'bob', tweet: { id: '987654321' } });
  assert.ok(scrollCalls > callsBeforeRetry, '失败后应复位定位状态，允许用户重试');
  assert.equal(opened, 0);
});

test('默认加载模式：逐帧小步滚动，滑到边界后等新内容追加并可立即继续', async () => {
  const classes = new Set();
  let scrolledIntoView = false;
  let scrolledIntoViewTimes = 0;
  let toast = null;
  const scrollTops = [];
  let rendered = [];
  let boundaryPolls = 0;
  let callsAtGrowth = 0;
  let boundaryDone = false;
  const waits = [];
  const article = {
    isConnected: true,
    offsetWidth: 320,
    querySelector(selector) {
      if (selector !== 'time') return null;
      return { closest: () => ({ getAttribute: () => '/bob/status/987654321' }) };
    },
    scrollIntoView() { scrolledIntoView = true; scrolledIntoViewTimes += 1; },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); }
    }
  };
  const env = loadUserscript({}, {
    queryAll: (selector) => selector === 'article[data-testid="tweet"]' ? rendered : [],
    createElement() {
      toast = { className: '', textContent: '', classList: { add() {}, remove() {} } };
      return toast;
    },
    setTimeout: () => 0,
    clearTimeout() {}
  });
  const docEl = env.sb.document.documentElement = { scrollHeight: 5000 };
  env.sb.document.body = { appendChild() {} };
  env.sb.window.innerHeight = 1000;
  env.sb.window.scrollY = 0;
  env.sb.window.scrollBy = ({ top }) => {
    scrollTops.push(top);
    env.sb.window.scrollY = Math.max(0, Math.min(docEl.scrollHeight - env.sb.window.innerHeight, env.sb.window.scrollY + top));
    if (!boundaryDone) callsAtGrowth = scrollTops.length;
    if (env.sb.window.scrollY >= 6100) rendered = [article];
  };
  env.sb.setTimeout = (fn, ms) => {
    waits.push(ms);
    if (ms === 120) {
      boundaryPolls += 1;
      // 模拟 X 在到达底部后的网络往返：约 360ms 后才追加下一段内容。
      if (boundaryPolls === 3) {
        callsAtGrowth = scrollTops.length;
        docEl.scrollHeight += 5000;
        boundaryDone = true;
      }
    }
    if (ms <= 1100) queueMicrotask(fn);
    return 1;
  };
  env.sb.clearTimeout = () => {};
  await env.api.jumpToBatchItem({ id: '987654321', handle: 'bob', tweet: { id: '987654321' } });
  assert.equal(boundaryPolls, 3, '应先滑到边界，再等待新增内容，而不是每帧空滚');
  assert.equal(scrollTops.length > callsAtGrowth, true, '新内容追加后应继续滚动');
  assert.ok(scrollTops.every((top) => top > 0 && top < env.sb.window.innerHeight), '应逐帧小步滚动，不整屏瞬跳');
  assert.equal(waits.filter((ms) => ms === 120).length, 3, '边界等待应按短间隔轮询，新增内容就绪后立即恢复');
  assert.equal(waits.some((ms) => ms === 800 || ms === 1000), false, '正常滚动不应再每屏固定等待 0.8～1 秒');
  assert.equal(scrolledIntoView, true, '目标滑入后应滚到视口中央');
  assert.equal(scrolledIntoViewTimes, 1, '找到目标后应停止逐帧推进，只做一次最终定位');
  assert.equal(classes.has('x-eagle-jump-focus'), true);
  assert.match(toast.textContent, /已加载并定位到这条推文/);
});

test('跳转到未推送：默认模式持续加载到目标出现再定位，不打开新标签页', async () => {
  const classes = new Set();
  let scrolledIntoView = false;
  let opened = 0;
  let toast = null;
  let scrollCalls = 0;
  let rendered = [];
  const targetArticle = {
    isConnected: true,
    offsetWidth: 320,
    querySelector(selector) {
      if (selector !== 'time') return null;
      return { closest: () => ({ getAttribute: () => '/alice/status/987654321' }) };
    },
    scrollIntoView() { scrolledIntoView = true; },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); }
    }
  };
  const env = loadUserscript({}, {
    queryAll: (selector) => selector === 'article[data-testid="tweet"]' ? rendered : [],
    openInTab() { opened += 1; return { closed: false }; },
    createElement() {
      toast = { className: '', textContent: '', classList: { add() {}, remove() {} } };
      return toast;
    },
    setTimeout: () => 0,
    clearTimeout() {}
  });
  env.sb.location.pathname = '/alice';
  env.sb.location.href = 'https://x.com/alice';
  env.sb.document.body = { appendChild() {} };
  env.sb.document.documentElement = { scrollHeight: 10000 };
  env.sb.window.innerHeight = 1000;
  env.sb.window.scrollY = 0;
  env.sb.window.scrollBy = ({ top }) => {
    scrollCalls += 1;
    env.sb.window.scrollY += top;
    if (scrollCalls === 2) rendered = [targetArticle];
  };
  env.sb.setTimeout = (fn, ms) => {
    if (ms <= 1100) queueMicrotask(fn);
    return 1;
  };
  env.sb.clearTimeout = () => {};
  const item = env.api.makeBatchItemFromTweet(makeTweet({ id: '987654321' }), { id: '987654321', fallbackHandle: 'alice' });
  env.api.seedBatchForTest({ items: [item] });
  await env.api.jumpToNextUnpushed();
  assert.equal(scrollCalls, 2, '应持续滚动到第 2 次目标出现为止');
  assert.equal(opened, 0, '加载成功后不应打开新标签页');
  assert.equal(scrolledIntoView, true);
  assert.equal(classes.has('x-eagle-jump-focus'), true);
  assert.match(toast.textContent, /已定位到下一条未推送推文/);
  assert.equal(env.sb.location.href, 'https://x.com/alice');
});

test('跳转到未推送：设置选择新标签页模式时，未加载目标直接新开且不滚动原列表', async () => {
  const opened = [];
  let toast = null;
  let scrollCalls = 0;
  const env = loadUserscript({ jumpUnloadedMode: 'newTab' }, {
    openInTab(url, options) {
      opened.push({ url, options });
      return { closed: false };
    },
    createElement() {
      toast = { className: '', textContent: '', classList: { add() {}, remove() {} } };
      return toast;
    },
    setTimeout: () => 0,
    clearTimeout() {}
  });
  env.sb.location.pathname = '/alice';
  env.sb.location.href = 'https://x.com/alice';
  env.sb.document.body = { appendChild() {} };
  env.sb.window.scrollBy = () => { scrollCalls += 1; };
  const item = env.api.makeBatchItemFromTweet(makeTweet({ id: '987654321' }), { id: '987654321', fallbackHandle: 'alice' });
  env.api.seedBatchForTest({ items: [item] });
  await env.api.jumpToNextUnpushed();
  assert.equal(scrollCalls, 0, '新标签页模式不应先滚动加载未找到的目标');
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, 'https://x.com/alice/status/987654321');
  assert.match(toast.textContent, /已在新标签页打开/);
  assert.equal(env.sb.location.href, 'https://x.com/alice');
});
