// ==UserScript==
// @name         x作品推送到eagle
// @namespace    https://github.com/jiebukai/eagle-push
// @version      1.11.1
// @description  X（x.com，原 Twitter）作品（图片/视频/GIF）推送到 Eagle 素材库：批量面板（滚动加载/快速 API/已推送媒体状态/暂停续传）、目标文件夹与标签
// @author       jiebukai
// @match        https://x.com/*
// @match        https://twitter.com/*
// @icon         https://abs.twimg.com/favicons/twitter.3.ico
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        unsafeWindow
// @grant        GM_registerMenuCommand
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// @run-at       document-start
// @supportURL   https://github.com/jiebukai/eagle-push/issues
// @downloadURL  https://raw.githubusercontent.com/jiebukai/eagle-push/main/x%E4%BD%9C%E5%93%81%E6%8E%A8%E9%80%81%E5%88%B0eagle.user.js
// @updateURL    https://raw.githubusercontent.com/jiebukai/eagle-push/main/x%E4%BD%9C%E5%93%81%E6%8E%A8%E9%80%81%E5%88%B0eagle.user.js
// @homepageURL  https://github.com/jiebukai/eagle-push
// ==/UserScript==
/*
 * 说明
 * ----
 * 这是 eagle-push 系列的第 4 个平台脚本（抖音 3.3.0 / 小红书 1.4.0 / 微博 1.3.0 之后的 X 版），
 * 复用同一套 Eagle 接口契约（v2/v1 自动探测、addFromURL + folderIds、按 url + 文件名查重），
 * UI 形态与小红书 1.4.0 一致：可拖动的悬浮按钮 + 卡片面板 + 选择目录/标签的弹层 + 快捷键。
 *
 * 与小红书脚本的差异只在「数据提取」一节：
 *   - 小红书从 window.__INITIAL_STATE__ 读 noteData；
 *   - X 没有可靠的全局状态可读，改为拦截页面自己的 graphql 请求响应（TweetDetail / UserOriginalsTimeline /
 *     UserTweets /
 *     HomeTimeline 等），从响应里递归收集 tweet 对象并按作品 id 缓存；图片另有 DOM 兜底
 *     （article[data-testid="tweet"] 里的 img[src*="pbs.twimg.com/media/"]），视频没有 DOM 直链
 *     （页面播放器是 blob:），只能依赖拦截到的缓存。
 *   - 因此 @run-at 用 document-start：hook 必须在 X 发出首个 graphql 请求之前装好，否则首屏
 *     详情页的视频直链会拿不到（图片不受影响）。
 *
 * TODO（需要确认/补充的信息，见交付说明）：
 *   TODO-2: X 的 graphql operation 名与响应结构随官方改版可能变化，harvestTweets 做了递归
 *           兜底提取，但若 X 大改（如彻底换掉 extended_entities.media 字段名）需要同步更新。
 * 1.4/1.5 已实现：批量勾选面板、已推送记录与媒体级状态、滚动加载、快速 API 与暂停/续传。
 */

(function () {
  'use strict';

  const LOG = '[X-Eagle]';
  const log = {
    info: (...args) => console.log(LOG, ...args),
    warn: (...args) => console.warn(LOG, ...args),
    error: (...args) => console.error(LOG, ...args),
    debug: (...args) => console.debug(LOG, ...args)
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 1. 配置                                                    ║
  // ╚════════════════════════════════════════════════════════════╝

  const CONFIG_KEY = 'x-eagle-config-v1';
  const FAB_POS_KEY = 'x-eagle-fab-pos-v1';
  const NAME_FIELDS = ['发布时间', '作者昵称', '作品标题', '作品ID', '作品描述', '作品类型', '作品标签', '点赞数量', '收藏数量', '评论数量', '分享数量', '作者ID'];
  const DEFAULT_CONFIG = {
    eagleURL: 'http://127.0.0.1:41595',
    eagleToken: '',
    // 实验性下载桥：必须显式打开才走 Eagle 下载桥插件，默认仍由 Eagle 41595 直推。
    downloadBridge: false,
    bridgeURL: 'http://127.0.0.1:47831',
    bridgeToken: '',
    bridgeTimeoutSeconds: 300,
    folderId: '',
    folderName: '',
    tags: [],
    skipExisting: true,
    authorAsTag: false,
    authorAsFolder: false,
    // 作者名文件夹用哪个名字：display=昵称、handle=账号、both=昵称@账号
    authorFolderName: 'display',
    inlinePush: true,
    pushedBadge: true,
    batchPush: true,
    jumpSkipImages: false,
    jumpSkipVideos: false,
    jumpNoUp: false,
    // 未加载到当前页面的推文：load=滚动加载到目标再定位（默认）；newTab=在新标签页打开并保留当前列表。
    jumpUnloadedMode: 'load',
    enableShortcuts: true,
    shortcutPush: 's',
    filenameFields: ['发布时间', '作者昵称', '作品标题', '作品ID'],
    // 直推前由浏览器并发下载图片，再逐张转成 data URI 交给 Eagle v2 入库。
    // 只改变取图端；提交、确认和入库的先后仍严格按推文/媒体顺序串行。
    prefetchImages: true,
    // X 的图片走 pbs.twimg.com 参数化接口：orig=保持原格式取原图；jpeg/png/webp=转码
    imageFormat: 'orig'
  };
  const config = Object.assign({}, DEFAULT_CONFIG, GM_getValue(CONFIG_KEY, {}) || {});
  // 1.2.7 起内联注入固定开启；清掉旧版本遗留的关开关，避免老用户被永久关闭
  delete config.inlinePush;
  // 旧配置没有该字段时沿用新默认开启；只有明确关闭过才保留关闭。
  config.prefetchImages = config.prefetchImages !== false;
  // 旧配置没有该字段或值无效时沿用新的默认模式，避免升级后悄悄改成新标签页行为。
  config.jumpUnloadedMode = config.jumpUnloadedMode === 'newTab' ? 'newTab' : 'load';
  const normalizeBridgeTimeoutSeconds = (value) => {
    if (value === null || value === undefined || typeof value === 'boolean') return DEFAULT_CONFIG.bridgeTimeoutSeconds;
    if (typeof value === 'string' && !value.trim()) return DEFAULT_CONFIG.bridgeTimeoutSeconds;
    const number = Number(value);
    if (!Number.isFinite(number)) return DEFAULT_CONFIG.bridgeTimeoutSeconds;
    return Math.min(3600, Math.max(10, Math.round(number)));
  };
  // 布尔值必须严格为 true。旧配置没有下载桥字段时保留默认的关闭状态。
  config.downloadBridge = config.downloadBridge === true;
  if (typeof config.bridgeURL !== 'string' || !config.bridgeURL.trim()) {
    config.bridgeURL = DEFAULT_CONFIG.bridgeURL;
  }
  if (typeof config.bridgeToken !== 'string') config.bridgeToken = '';
  config.bridgeTimeoutSeconds = normalizeBridgeTimeoutSeconds(config.bridgeTimeoutSeconds);
  const saveConfig = () => GM_setValue(CONFIG_KEY, config);
  if (!Array.isArray(config.tags)) config.tags = [];
  if (!Array.isArray(config.filenameFields) || config.filenameFields.length === 0) {
    config.filenameFields = [...DEFAULT_CONFIG.filenameFields];
  }

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 2. 通用工具                                                ║
  // ╚════════════════════════════════════════════════════════════╝

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const sanitizeName = (raw, max = 80) => {
    const text = String(raw == null ? '' : raw)
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/, '')
      .trim();
    return text.length > max ? text.slice(0, max).trim() : text;
  };

  /**
   * 统一输出 yyyyMMdd。
   * 小红书给的是秒/毫秒时间戳；X 的 created_at 是 RFC2822 风格字符串
   * （"Wed Oct 10 20:19:24 +0000 2018"），所以数字优先、解析失败退回 Date.parse。
   */
  const formatTime = (value) => {
    if (value === undefined || value === null || value === '') return '';
    const ts = Number(value);
    let date;
    if (Number.isFinite(ts) && ts > 0) {
      date = new Date(ts > 1000000000000 ? ts : ts * 1000);
    } else {
      date = new Date(String(value).trim());
    }
    if (!date || Number.isNaN(date.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  };

  const getPageWindow = () => (typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window);

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 3. X 数据提取                                              ║
  // ╚════════════════════════════════════════════════════════════╝

  /**
   * 拦截 X 页面自己的 graphql 响应，把 tweet 对象按 id 缓存。
   * 缓存按 id 键控：详情页 /status/<id> 打开时按地址栏 id 取，天然不会错位；
   * 后到的响应（如 TweetDetail 比 timeline 更完整）直接覆盖旧值。
   */
  const tweetCache = new Map();
  const TWEET_CACHE_LIMIT = 800;
  const userCache = new Map();
  const userIdCache = new Map();
  const USER_CACHE_LIMIT = 500;

  // Map 保持插入序：重插会移到末尾；超限删最早条目，防长时间挂机内存膨胀
  const putCapped = (map, key, value, limit) => {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > limit) map.delete(map.keys().next().value);
  };

  const cacheTweet = (tweet) => {
    if (!tweet || !tweet.id) return;
    putCapped(tweetCache, tweet.id, tweet, TWEET_CACHE_LIMIT);
  };

  const pickCount = (value) => {
    if (value === undefined || value === null || value === '') return NaN;
    const num = Number(value);
    return Number.isFinite(num) ? num : NaN;
  };

  /**
   * 从 X 的 user result 读作者资料。GraphQL、RSC 载荷与 DOM 兜底共用同一套字段，
   * 资料卡就不用区分数据来自哪个接口。
   */
  const readUserProfile = (raw) => {
    const result = raw?.user_results?.result || raw;
    if (!result || typeof result !== 'object') return null;
    const legacy = result.legacy || {};
    const core = result.core || {};
    const rawHandle = legacy.screen_name || core.screen_name || result.screen_name || result.handle || '';
    const handle = String(rawHandle || '').replace(/^@/, '').trim();
    if (!handle) return null;
    return {
      restId: String(result.rest_id || legacy.id_str || result.userId || ''),
      handle,
      displayName: String(legacy.name || core.name || result.name || result.displayName || '').trim(),
      avatar: String(legacy.profile_image_url_https || core.profile_image_url || result.avatar || '').trim(),
      description: String(legacy.description || core.description || result.description || '').trim(),
      location: String(legacy.location || result.location || '').trim(),
      website: String(legacy.url || result.website || '').trim(),
      joined: String(legacy.created_at || core.created_at || result.joined || '').trim(),
      joinedText: String(result.joinedText || '').trim(),
      followers: pickCount(legacy.followers_count ?? core.followers_count ?? result.followers),
      following: pickCount(legacy.friends_count ?? core.friends_count ?? result.following),
      tweets: pickCount(legacy.statuses_count ?? result.tweets),
      mediaCount: pickCount(legacy.media_count ?? result.mediaCount),
      likes: pickCount(legacy.favourites_count ?? result.likes),
      verified: Boolean(legacy.verified || core.verified || result.is_blue_verified || result.verified),
      protected: Boolean(legacy.protected || result.protected),
      updatedAt: Date.now()
    };
  };

  const cacheUser = (raw) => {
    try {
      const profile = readUserProfile(raw);
      if (!profile) return null;
      const key = profile.handle.toLowerCase();
      const prev = userCache.get(key) || {};
      const merged = Object.assign({}, prev);
      for (const field of Object.keys(profile)) {
        const value = profile[field];
        if (value === undefined || value === null || value === '') continue;
        if (typeof value === 'number' && Number.isNaN(value)) continue;
        merged[field] = value;
      }
      putCapped(userCache, key, merged, USER_CACHE_LIMIT);
      if (merged.restId) userIdCache.set(String(merged.restId), key);
      return merged;
    } catch (err) {
      log.debug('cacheUser failed', err);
      return null;
    }
  };

  const getUserProfile = (handle) => {
    const key = String(handle || '').replace(/^@/, '').trim().toLowerCase();
    return key ? (userCache.get(key) || null) : null;
  };

  // 新版前端请求域从 x.com/i/api 换成 api.x.com，前缀不能写死
  const TWEET_API_PATTERN = /\/(?:i\/api\/)?graphql\/[^/]+\//;
  const TWEET_API_OPS = /(TweetDetail|TweetResultByRestId|UserTweets|UserTweetsAndReplies|UserMedia|UserPhotoTimeline|UserVideoTimeline|UserOriginals?Timeline|UserRepliesTimeline|UserRepostsTimeline|UserArticlesTweets|UserHighlightsTweets|UserLikes|Bookmarks|HomeTimeline|HomeLatestTimeline|HomeTimelineRelease|SearchTimeline|SearchAdaptive|ListLatestTweetsTimeline|ListTweetsTimeline|ListTimeline|UserTweetsTimeline|UserHomeTimeline)/;
  const USER_API_OPS = /(UserByScreenName|UserByRestId|UserByScreenNameV2|UserSuspended|UserUnavailable)/;

  const isTweetApiUrl = (url) => TWEET_API_PATTERN.test(url) && TWEET_API_OPS.test(url);
  const isUserApiUrl = (url) => TWEET_API_PATTERN.test(url) && USER_API_OPS.test(url);
  const isHarvestableApiUrl = (url) => isTweetApiUrl(url) || isUserApiUrl(url);

  const GRAPHQL_PATH_RE = /\/(?:i\/api\/)?graphql\/([^/?#]+)\/([^/?#]+)/i;
  const graphqlOps = new Map();

  const headersToObject = (headers) => {
    const out = {};
    if (!headers) return out;
    try {
      const entries = typeof headers.entries === 'function' ? headers.entries() : Array.isArray(headers) ? headers : Object.entries(headers);
      for (const [key, value] of entries) {
        if (value !== undefined && value !== null) out[String(key).toLowerCase()] = String(value);
      }
    } catch (err) {
      log.debug('headersToObject failed', err);
    }
    return out;
  };

  const requestHeadersToObject = (input, init) => {
    const out = {};
    try {
      if (input && typeof input === 'object' && input.headers) Object.assign(out, headersToObject(input.headers));
      if (init && init.headers) Object.assign(out, headersToObject(init.headers));
    } catch (err) { /* noop */ }
    return out;
  };

  /**
   * 记录页面自己发出的 GraphQL 操作配置（queryId、原始 variables、请求头）。
   * 不长期硬编码 queryId：X 改版本后 id 会变；快速 API 只复用页面当前会话里已捕获的配置。
   */
  const recordGraphqlOperation = (url, rawHeaders) => {
    try {
      const full = new URL(url, location.href);
      const match = full.pathname.match(GRAPHQL_PATH_RE);
      if (!match) return null;
      const queryId = match[1];
      const operationName = match[2];
      const params = new URLSearchParams(full.search);
      let variables = {};
      try { variables = JSON.parse(params.get('variables') || '{}') || {}; } catch (err) { variables = {}; }
      const prev = graphqlOps.get(operationName) || {};
      const headers = Object.assign({}, prev.headers || {}, headersToObject(rawHeaders));
      const entry = {
        queryId,
        operationName,
        origin: full.origin,
        pathname: full.pathname,
        search: full.search,
        variables,
        headers,
        pagePath: location.pathname,
        capturedAt: Date.now()
      };
      graphqlOps.set(operationName, entry);
      if (!prev.operationName) console.info(`[x-eagle] 捕获 X 接口操作：${operationName}（${queryId}）`);
      return entry;
    } catch (err) {
      log.debug('recordGraphqlOperation failed', err);
      return null;
    }
  };

  const unwrapTweet = (node) => {
    // TweetDetail 的新形态会把主体包在 { tweet: {...} } 里，剥开一层再认
    if (node && typeof node === 'object' && node.tweet && node.tweet.legacy) return node.tweet;
    return node;
  };

  const getScreenNameFromUserResult = (result) => {
    try {
      return String(
        result?.core?.screen_name ||
        result?.core?.user?.legacy?.screen_name ||
        result?.legacy?.screen_name ||
        ''
      ).trim();
    } catch (err) {
      return '';
    }
  };

  const getDisplayNameFromUserResult = (result) => {
    try {
      return String(
        result?.core?.name ||
        result?.core?.user?.legacy?.name ||
        result?.legacy?.name ||
        ''
      ).trim();
    } catch (err) {
      return '';
    }
  };

  // 新版 RSC 载荷里 legacy.entities.media 只剩 expanded_url（残缺），完整媒体（带 media_url_https / video_info）
  // 只在 media_entities2，所以按「谁更完整」挑，而不是按顺序取第一个非空。
  const mediaOf = (node) => {
    const legacy = node?.legacy || {};
    const extended = Array.isArray(legacy.extended_entities?.media) ? legacy.extended_entities.media : [];
    const entities = Array.isArray(legacy.entities?.media) ? legacy.entities.media : [];
    const entities2 = Array.isArray(node?.media_entities2) ? node.media_entities2 : [];
    const complete = (list) => list.filter((m) => m && (m.media_url_https || m.video_info));
    const pick = complete(extended).length > 0 ? complete(extended)
      : complete(entities2).length > 0 ? complete(entities2)
        : complete(entities).length > 0 ? complete(entities)
          : [];
    if (pick.length > 0) return pick;
    return extended.length > 0 ? extended : (entities2.length > 0 ? entities2 : entities);
  };

  /**
   * 把递归扫出来的 tweet 节点规整成脚本内统一结构。
   * 转发（RT）的媒体在 retweeted_status_result 里：媒体/文本/计数/标签取内层原帖，
   * 作者保留外层（作品页归属转发者），annotation 里补「转发自」。
   */
  const normalizeTweet = (raw) => {
    try {
      const node = unwrapTweet(raw);
      const legacy = node?.legacy;
      if (!legacy || typeof legacy !== 'object') return null;
      const id = String(node.rest_id || legacy.id_str || '');
      if (!id) return null;

      const innerRaw = legacy.retweeted_status_result?.result || node?.retweeted_status_result?.result || null;
      const inner = innerRaw ? unwrapTweet(innerRaw) : null;

      let media = mediaOf(node);
      let textSource = node;
      if (inner && mediaOf(inner).length > 0) {
        media = mediaOf(inner);
        textSource = inner;
      } else if (inner && media.length === 0) {
        textSource = inner;
      }

      const userResult = node?.core?.user_results?.result || node?.core?.user || null;
      if (userResult) cacheUser(userResult);
      const innerHandle = inner ? getScreenNameFromUserResult(inner?.core?.user_results?.result || inner?.core?.user) : '';
      const textLegacy = textSource?.legacy || {};
      const textDetails = textSource?.details || {};
      const textCounts = textSource?.counts || {};
      const hashtags = [
        ...(Array.isArray(textLegacy.entities?.hashtags) ? textLegacy.entities.hashtags : []),
        ...(Array.isArray(textDetails.hashtag_entities) ? textDetails.hashtag_entities : [])
      ]
        .map((tag) => String(tag?.text || '').trim()).filter(Boolean);

      return {
        id,
        screenName: getScreenNameFromUserResult(userResult),
        displayName: getDisplayNameFromUserResult(userResult),
        userId: String(userResult?.rest_id || textLegacy.user_id_str || ''),
        createdAt: String(textLegacy.created_at || (textDetails.created_at_ms ? new Date(textDetails.created_at_ms).toISOString() : '')),
        fullText: String(textLegacy.full_text || textDetails.full_text || textSource?.text || ''),
        hashtags,
        counts: {
          likes: textLegacy.favorite_count ?? textCounts.favorite_count ?? '',
          bookmarks: textLegacy.bookmark_count ?? textCounts.bookmark_count ?? '',
          replies: textLegacy.reply_count ?? textCounts.reply_count ?? '',
          retweets: textLegacy.retweet_count ?? textCounts.retweet_count ?? '',
          quotes: textLegacy.quote_count ?? textCounts.quote_count ?? '',
          views: String(textSource?.views?.count || '')
        },
        media,
        isRetweet: Boolean(innerRaw),
        retweetOf: innerHandle
      };
    } catch (err) {
      log.debug('normalizeTweet failed', err);
      return null;
    }
  };

  const collectTweets = (node, out, depth) => {
    if (!node || typeof node !== 'object' || depth > 30 || out.size > 200) return;
    if (Array.isArray(node)) {
      node.forEach((item) => collectTweets(item, out, depth + 1));
      return;
    }
    if (node.legacy && typeof node.legacy === 'object' && (node.rest_id || node.legacy.id_str)) {
      const tweet = normalizeTweet(node);
      if (tweet) out.set(tweet.id, tweet);
    }
    for (const key of Object.keys(node)) {
      collectTweets(node[key], out, depth + 1);
    }
  };

  const harvestTweets = (json) => {
    try {
      const out = new Map();
      collectTweets(json, out, 0);
      out.forEach((tweet) => cacheTweet(tweet));
      if (out.size) console.info(`[x-eagle] 响应解析到 ${out.size} 条推文数据`);
    } catch (err) {
      log.debug('harvestTweets failed', err);
    }
  };

  /**
   * 从 GraphQL / RSC 载荷里收集作者资料（UserByScreenName、UserTweets 带的 user_results 等）。
   * 只读带 screen_name 的 user result，不碰推文正文。
   */
  const harvestUsersFromJson = (json) => {
    try {
      let count = 0;
      const found = new Set();
      const visit = (node, depth) => {
        if (!node || typeof node !== 'object' || depth > 24 || count >= 100) return;
        if (Array.isArray(node)) {
          for (const item of node) visit(item, depth + 1);
          return;
        }
        const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : null;
        const core = node.core && typeof node.core === 'object' ? node.core : null;
        if ((legacy?.screen_name || core?.screen_name) && !legacy?.full_text) {
          const profile = cacheUser(node);
          if (profile && !found.has(profile.handle.toLowerCase())) {
            found.add(profile.handle.toLowerCase());
            count += 1;
          }
          return;
        }
        for (const key of Object.keys(node)) {
          if (key === 'legacy' || key === 'core') continue;
          visit(node[key], depth + 1);
        }
      };
      visit(json, 0);
    } catch (err) {
      log.debug('harvestUsersFromJson failed', err);
    }
  };

  const harvestJsonText = (text) => {
    try {
      if (!text || text.length > 10 * 1024 * 1024) return;
      if (text.charCodeAt(0) === 65279) text = text.slice(1);
      const json = JSON.parse(text);
      harvestTweets(json);
      harvestUsersFromJson(json);
    } catch (err) {
      log.debug('harvestJsonText failed', err);
    }
  };

  /**
   * 新版前端详情页可能完全不走 graphql（数据 SSR 内嵌在 #__INITIAL_STATE__），
   * 此时 hook 一次都拦不到，只能从页面自带的初始状态里捞。
   */
  const harvestInitialState = () => {
    try {
      const boot = document.getElementById('__INITIAL_STATE__');
      if (!boot || !boot.textContent) return;
      const text = boot.textContent;
      if (text.length > 12 * 1024 * 1024) return;
      const json = JSON.parse(text);
      const out = new Map();
      collectTweets(json, out, 0);
      out.forEach((tweet) => cacheTweet(tweet));
      harvestUsersFromJson(json);
      if (out.size) console.info(`[x-eagle] 初始状态解析到 ${out.size} 条推文数据`);
    } catch (err) {
      log.debug('harvestInitialState failed', err);
    }
  };

  /** 从 HTML 的 RSC 流式载荷（script[data-tsr-stream-part]）解析并收集推文与用户。 */
  const parseRscTweets = (html) => {
    const out = new Map();
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script[data-tsr-stream-part]').forEach((part) => {
      for (const m of (part.textContent || '').matchAll(/value:"((?:[^"\\]|\\.)*)"/g)) {
        try {
          const obj = JSON.parse(JSON.parse('"' + m[1] + '"'));
          collectTweets(obj, out, 0);
          harvestUsersFromJson(obj);
        } catch (err) { /* 单段解析失败不影响其它段 */ }
      }
    });
    return out;
  };

  /**
   * 新版详情页既不请求 TweetDetail，也不留 __INITIAL_STATE__，
   * 推文数据（含视频 variants）只存在于首屏 HTML 的 RSC 流式载荷里。
   * 用同源请求重取一次 HTML，解析后补齐缓存。
   */
  const harvestFromHtml = () => {
    try {
      GM_xmlhttpRequest({
        method: 'GET',
        url: location.href,
        headers: { 'x-twitter-client-language': 'en' },
        onload: (res) => {
          try {
            if (!res || res.status !== 200 || !res.responseText) return;
            const out = parseRscTweets(res.responseText);
            out.forEach((tweet) => cacheTweet(tweet));
            const got = out.size;
            if (got) console.info(`[x-eagle] HTML 载荷解析到 ${got} 条推文数据`);
            else console.info('[x-eagle] HTML 载荷里没解析到推文');
          } catch (err) {
            log.debug('harvestFromHtml parse failed', err);
          }
        },
        onerror: () => { log.debug('harvestFromHtml request failed'); },
      });
    } catch (err) {
      log.debug('harvestFromHtml failed', err);
    }
  };

  /**
   * 按 id 现取该推文详情页 HTML，从 RSC 载荷里解析。
   * 详情页 SSR 只带主推文和少量回复，列表页/更多回复里的推文都没进缓存，靠这里兜底。
   */
  const harvestTweetById = (id) => new Promise((resolve) => {
    if (!id) return resolve(null);
    try {
      GM_xmlhttpRequest({
        method: 'GET',
        url: `https://x.com/i/status/${id}`,
        headers: { 'x-twitter-client-language': 'en' },
        timeout: 15000,
        onload: (res) => {
          try {
            if (!res || res.status !== 200 || !res.responseText) return resolve(null);
            const out = parseRscTweets(res.responseText);
            out.forEach((tweet) => cacheTweet(tweet));
            const hit = out.get(String(id)) || null;
            if (hit) console.info(`[x-eagle] 按 id 现取成功：${id}（媒体 ${(hit.media || []).length} 个）`);
            resolve(hit);
          } catch (err) {
            log.debug('harvestTweetById parse failed', err);
            resolve(null);
          }
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    } catch (err) {
      log.debug('harvestTweetById failed', err);
      resolve(null);
    }
  });

  /** 在页面上下文安装 fetch/XHR hook（只装一次），把 graphql 响应喂给 harvestTweets */
  const installNetworkHook = () => {
    const pageWindow = getPageWindow();
    try {
      if (pageWindow.__xEagleHookInstalled) return;
      pageWindow.__xEagleHookInstalled = true;
    } catch (err) {
      log.debug('hook mark failed', err);
    }

    const originalFetch = pageWindow.fetch;
    if (typeof originalFetch === 'function') {
      pageWindow.fetch = function hookedFetch(...args) {
        if (pageWindow.__xEagleInternalFetch) {
          return originalFetch.apply(this, args);
        }
        const input = args[0];
        const url = typeof input === 'string' ? input : String((input && input.url) || '');
        try {
          if (url && /\/graphql\//i.test(url)) {
            recordGraphqlOperation(url, requestHeadersToObject(input, args[1]));
          }
        } catch (err) {
          log.debug('fetch record op failed', err);
        }
        const promise = originalFetch.apply(this, args);
        try {
          if (isHarvestableApiUrl(url)) {
            log.debug('拦截 graphql：', url.slice(0, 200));
            promise.then((res) => {
              try {
                if (!res || !res.clone) return;
                res.clone().json().then((json) => {
                  harvestTweets(json);
                  harvestUsersFromJson(json);
                }).catch(() => {});
              } catch (err) {
                log.debug('fetch harvest failed', err);
              }
            }).catch(() => {});
          }
        } catch (err) {
          log.debug('fetch hook failed', err);
        }
        return promise;
      };
    }

    const XHR = pageWindow.XMLHttpRequest;
    if (XHR && XHR.prototype && typeof XHR.prototype.open === 'function') {
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;
      const origSetHeader = XHR.prototype.setRequestHeader;
      XHR.prototype.open = function (method, url, ...rest) {
        try {
          const xhrUrl = String(url || '');
          this.__xEagleUrl = xhrUrl;
          this.__xEagleHeaders = {};
          this.__xEagleGraphql = /\/graphql\//i.test(xhrUrl);
          this.__xEagleWatch = isHarvestableApiUrl(xhrUrl);
          if (this.__xEagleGraphql) log.debug('xhr graphql：', xhrUrl.slice(0, 200));
        } catch (err) { /* noop */ }
        return origOpen.call(this, method, url, ...rest);
      };
      if (typeof origSetHeader === 'function') {
        XHR.prototype.setRequestHeader = function (name, value) {
          try {
            if (this.__xEagleHeaders) this.__xEagleHeaders[String(name).toLowerCase()] = String(value);
          } catch (err) { /* noop */ }
          return origSetHeader.call(this, name, value);
        };
      }
      XHR.prototype.send = function (...args) {
        try {
          if (this.__xEagleGraphql) recordGraphqlOperation(this.__xEagleUrl, this.__xEagleHeaders || {});
        } catch (err) {
          log.debug('xhr record op failed', err);
        }
        if (this.__xEagleWatch) {
          this.addEventListener('load', () => {
            try {
              const type = String(this.responseType || '');
              if (type && type !== 'text') return;
              harvestJsonText(this.responseText);
            } catch (err) {
              log.debug('xhr harvest failed', err);
            }
          });
        }
        return origSend.apply(this, args);
      };
    }
    console.info('[x-eagle] 网络 hook 已安装 (fetch=' + (typeof originalFetch === 'function') + ')');
  };

  // ── DOM 兜底：视频拿不到时至少把图片推上去 ──

  /**
   * pbs.twimg.com 图片地址存在两种真实形态：
   *   A 带扩展名 https://pbs.twimg.com/media/XXX.jpg?name=large     （api 的 media_url_https 常见）
   *   B 无扩展名 https://pbs.twimg.com/media/XXX?format=jpg&name=large（页面 <img src> 实测形态，
   *     老正则在此直接匹配失败、原样放行，导致 Eagle 拿到 name=large 的缩图而不是原图）
   * 统一解析出 base（不含扩展名与查询串）与真实扩展名，再交给 buildPhotoUrl 重写为原图档。
   */
  const parsePhotoUrl = (raw) => {
    const text = String(raw || '').trim();
    if (!/^https:\/\/pbs\.twimg\.com\/media\//i.test(text)) return null;
    let m = text.match(/^(https:\/\/pbs\.twimg\.com\/media\/[^?#]+)\.([a-z0-9]{2,5})(?:\?([^#]*))?$/i);
    if (m) return { base: m[1], ext: m[2].toLowerCase(), query: m[3] || '' };
    m = text.match(/^(https:\/\/pbs\.twimg\.com\/media\/[^?#]+)\?format=([a-z0-9]{2,5})(?:&([^#]*))?$/i);
    if (m) return { base: m[1], ext: m[2].toLowerCase(), query: m[3] || '' };
    m = text.match(/^(https:\/\/pbs\.twimg\.com\/media\/[^?#]+)$/i);
    if (m) return { base: m[1], ext: '', query: '' };
    return null;
  };

  /** 规整为「base.扩展名」形态（parsePhotoUrl 分支 A 一定能再次解析），无扩展名时取查询串 format，再退 jpg */
  const canonicalPhotoUrl = (raw) => {
    const parsed = parsePhotoUrl(raw);
    if (!parsed) return '';
    const ext = parsed.ext || ((parsed.query.match(/format=([a-z0-9]{2,5})/i) || [])[1] || 'jpg');
    return `${parsed.base}.${ext}`;
  };

  const getCurrentTweetId = () => {
    // 详情页 /<user>/status/<id>、/i/web/status/<id> 都能命中
    const match = location.pathname.match(/\/status\/(\d+)/);
    return match ? match[1] : '';
  };

  const getTweetId = (tweet) => String(tweet?.id || getCurrentTweetId() || '');

  const tweetAuthor = (tweet) => String(tweet?.screenName || '').trim();

  const tweetDisplayName = (tweet) => String(tweet?.displayName || '').trim();

  /**
   * 作者名文件夹用的名字：按设置取昵称 / 账号 / 昵称@账号。
   * 昵称为空时退回账号，避免建出空文件夹。
   */
  const authorFolderLabel = (tweet) => {
    const handle = tweetAuthor(tweet);
    const display = tweetDisplayName(tweet);
    const mode = String(config.authorFolderName || 'display');
    if (mode === 'handle') return handle;
    if (mode === 'both') {
      if (display && handle) return `${display}@${handle}`;
      return display || handle;
    }
    return display || handle;
  };

  const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /**
   * X 的 full_text 会在正文末尾附上带图/带视频的 t.co 短链（同一媒体组共用一条）。
   * 这条链接不属于作品文案，推 Eagle 时不能留在文件名或描述里；只剔除媒体实体
   * entities.media[].url 对应的链接，正文里用户自己写的其它链接保持不动。
   */
  const tweetPlainText = (tweet) => {
    let text = String(tweet?.fullText || '');
    const media = Array.isArray(tweet?.media) ? tweet.media : [];
    const mediaLinks = new Set();
    media.forEach((m) => {
      const link = String(m?.url || '').trim();
      if (/^https?:\/\/t\.co\/[A-Za-z0-9]+$/i.test(link)) mediaLinks.add(link);
    });
    mediaLinks.forEach((link) => {
      text = text.replace(new RegExp(`${escapeRegExp(link)}(?=\\s|$|[.,!?;)\\]])`, 'gi'), '');
    });
    // 媒体实体缺 url 时兜底：带媒体作品末尾的 t.co 链接是媒体链接。
    if (media.length > 0 && mediaLinks.size === 0) {
      text = text.replace(/\s*https?:\/\/t\.co\/[A-Za-z0-9]+\s*$/i, '');
    }
    return text
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  };

  const tweetTitle = (tweet) => tweetPlainText(tweet).split('\n')[0].trim();

  const tweetDesc = (tweet) => tweetPlainText(tweet);

  const tweetHashtags = (tweet) => (Array.isArray(tweet?.hashtags) ? tweet.hashtags : []);

  const isVideoTweet = (tweet) => {
    const media = Array.isArray(tweet?.media) ? tweet.media : [];
    const type = String(media[0]?.type || '');
    return type === 'video' || type === 'animated_gif';
  };

  /** 从 article 里取 status 链接（time 的父级 a 最可靠），返回 { handle, id } */
  const readStatusLink = (article) => {
    try {
      const time = article.querySelector('time');
      const link = time && time.closest ? time.closest('a') : null;
      const fallback = link ? null : article.querySelector('a[href*="/status/"]');
      const node = link || fallback;
      const href = String(node && node.getAttribute ? node.getAttribute('href') : '');
      const m = href.match(/\/status\/(\d+)/);
      const h = href.match(/^\/([A-Za-z0-9_]{1,20})\/status\//);
      return { handle: (h && h[1]) || '', id: (m && m[1]) || '' };
    } catch (err) {
      log.debug('readStatusLink failed', err);
      return { handle: '', id: '' };
    }
  };

  /**
   * 从详情页/时间线的 article 里收图片直链与文本（视频在 DOM 里是 blob:，兜底不了）。
   * articleEl 供时间线内联按钮传入所在 article，不传则按 id 在全页定位。
   */
  const readDisplayNameFromArticle = (article, handle) => {
    if (!article) return '';
    const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const looksLikeHandle = (t) => {
      if (!t) return true;
      if (t.startsWith('@')) return true;
      if (handle && (t === handle || t === `@${handle}`)) return true;
      return false;
    };
    const nameFromText = (raw) => {
      const t = clean(raw);
      if (!t) return '';
      if (handle && t.includes(`@${handle}`)) {
        const pre = clean(t.split(`@${handle}`)[0]);
        return pre && !looksLikeHandle(pre) ? pre : '';
      }
      return looksLikeHandle(t) ? '' : t;
    };
    const nameBox = article.querySelector('[data-testid="User-Name"], [data-testid="UserName"]');
    if (nameBox) {
      const spans = [...nameBox.querySelectorAll('span')]
        .map((s) => clean(s.textContent))
        .filter(Boolean);
      let name = '';
      for (const t of spans) {
        name = nameFromText(t);
        if (name) break;
      }
      // 新版页面可能没有昵称 span（或第一个 span 就是 @账号），改从作者链接的整段文字取
      if (!name && handle) {
        const anchors = [...nameBox.querySelectorAll('a[href]')];
        for (const a of anchors) {
          const href = a.getAttribute('href') || '';
          if (href !== `/${handle}` && !href.startsWith(`/${handle}?`)) continue;
          name = nameFromText(a.textContent);
          if (name) break;
        }
      }
      if (!name) {
        const lines = String(nameBox.innerText || '').split('\n').map(clean).filter(Boolean);
        for (const line of lines) {
          name = nameFromText(line.split('·')[0]);
          if (name) break;
        }
      }
      if (name) return name;
    }
    if (!handle) return '';
    const authorLinks = [...article.querySelectorAll('a[href]')].filter((a) => {
      const href = a.getAttribute('href') || '';
      if (/\/status\//.test(href)) return false;
      return href === `/${handle}` || href.startsWith(`/${handle}?`) || href.startsWith(`/${handle}/`);
    });
    for (const a of authorLinks) {
      const name = nameFromText(a.textContent);
      if (name) return name;
    }
    return '';
  };

  const extractTweetFromDom = (id, articleEl) => {
    try {
      if (!id) return null;
      let article = articleEl || null;
      if (!article) {
        const link = document.querySelector(`a[href*="/status/${id}"]`);
        article = (link && link.closest('article')) || document.querySelector('article[data-testid="tweet"]');
      }
      if (!article) return null;
      const media = [];
      article.querySelectorAll('img[src*="pbs.twimg.com/media/"]').forEach((img) => {
        const canonical = canonicalPhotoUrl(img.getAttribute('src'));
        media.push({
          type: 'photo',
          media_url_https: canonical,
          original_info: { width: img.naturalWidth || 0, height: img.naturalHeight || 0 }
        });
      });
      const text = String(article.querySelector('[data-testid="tweetText"]')?.innerText || '').trim();
      const needsVideo = Boolean(article.querySelector('video'));
      if (media.length === 0 && !text) return null;
      const status = readStatusLink(article);
      const handle = status.handle || (location.pathname.match(/^\/([A-Za-z0-9_]{1,20})\/status/) || [])[1] || '';
      // DOM 兜底也尽量补齐昵称 / 标签 / 互动数：新版页面多数走 RSC 载荷，
      // 但时间线点击进入等场景会退到 DOM，缺了它们文件名里的对应字段就是空的。
      const displayName = readDisplayNameFromArticle(article, handle);
      const hashtags = [...article.querySelectorAll('[data-testid="tweetText"] a[href*="/hashtag/"]')]
        .map((a) => String(a.textContent || '').replace(/^#/, '').trim())
        .filter(Boolean);
      const readCount = (testId) => {
        const el = article.querySelector(`[data-testid="${testId}"]`);
        if (!el) return '';
        const span = el.querySelector('[data-testid="app-text-transition-container"]') || el.querySelector('span[dir="ltr"]');
        return String(span?.textContent || '').trim();
      };
      return {
        id: status.id || id,
        screenName: handle,
        displayName,
        userId: '',
        createdAt: String(article.querySelector('time')?.getAttribute('datetime') || ''),
        fullText: text,
        hashtags,
        counts: {
          likes: readCount('like'),
          bookmarks: readCount('bookmark'),
          replies: readCount('reply'),
          retweets: readCount('retweet'),
          quotes: '',
          views: readCount('analytics')
        },
        media,
        isRetweet: false,
        retweetOf: '',
        domOnly: true,
        needsVideo
      };
    } catch (err) {
      log.debug('extractTweetFromDom failed', err);
      return null;
    }
  };

  /**
   * 取「与地址栏一致」的作品数据：先等拦截缓存（视频直链只在这里有），
   * 页面明显是视频（有 <video> 元素）而缓存迟迟不到时等到超时再退 DOM。
   * 缓存按 id 键控，不存在小红书那种「state 停在上一件」的错位问题，所以没有 stale 态。
   */
  const resolveTweet = async (timeout = 2000) => {
    const expected = getCurrentTweetId();
    const deadline = Date.now() + Math.max(0, timeout);
    let domTweet = null;
    for (;;) {
      const cached = expected ? tweetCache.get(expected) : null;
      if (cached) return { tweet: cached, source: 'api' };
      if (!domTweet) domTweet = extractTweetFromDom(expected);
      if (domTweet && !domTweet.needsVideo) return { tweet: domTweet, source: 'dom' };
      if (Date.now() >= deadline) break;
      await sleep(120);
    }
    if (domTweet) return { tweet: domTweet, source: 'dom' };
    return { tweet: null, source: '' };
  };

  // ── 媒体直链 ──

  /**
   * 图片原图：pbs.twimg.com 支持参数化取图
   *   https://pbs.twimg.com/media/XXX.jpg?format=jpg&name=orig
   * name=orig 是原图档；format 缺省时跟随原扩展名。GIF 强制原格式，转码会变静图。
   */
  const buildPhotoUrl = (item) => {
    const parsed = parsePhotoUrl(String(item?.media_url_https || item?.media_url || '').trim());
    if (!parsed) return '';
    const baseExt = parsed.ext || ((parsed.query.match(/format=([a-z0-9]{2,5})/i) || [])[1] || 'jpg');
    if (String(item?.type || '') === 'animated_gif') return `${parsed.base}?format=${baseExt}&name=orig`;
    const format = String(config.imageFormat || 'orig').toLowerCase();
    const ext = format === 'jpeg' ? 'jpg' : (['jpg', 'png', 'webp'].includes(format) ? format : baseExt);
    return `${parsed.base}?format=${ext}&name=orig`;
  };

  /** 视频直链：variants 里挑 bitrate 最高的 mp4（页面播放器是 blob:，只能用这个） */
  const pickBestVideoVariant = (item) => {
    try {
      const variants = Array.isArray(item?.video_info?.variants) ? item.video_info.variants : [];
      const mp4 = variants.filter((v) => String(v?.content_type || '').includes('mp4') && v?.bitrate);
      if (mp4.length > 0) {
        mp4.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
        return String(mp4[0].url || '');
      }
      const any = variants.find((v) => v?.url);
      return any ? String(any.url) : '';
    } catch (err) {
      log.debug('pickBestVideoVariant failed', err);
      return '';
    }
  };

  const buildMediaUrls = (tweet) => {
    const media = Array.isArray(tweet?.media) ? tweet.media : [];
    const urls = [];
    media.forEach((item) => {
      const type = String(item?.type || '');
      const url = (type === 'video' || type === 'animated_gif') ? pickBestVideoVariant(item) : buildPhotoUrl(item);
      if (url) urls.push(url);
    });
    return urls;
  };

  /** 媒体明细：直链 + 分辨率（图片取 original_info/sizes，视频没有绝对宽高，给宽高比） */
  const buildMediaDetails = (tweet) => {
    const media = Array.isArray(tweet?.media) ? tweet.media : [];
    const urls = buildMediaUrls(tweet);
    return urls.map((url, index) => {
      const item = media[index] || {};
      const info = item?.original_info || {};
      const size = item?.sizes?.large || {};
      const isVideo = ['video', 'animated_gif'].includes(String(item?.type || ''));
      const ratio = isVideo ? item?.video_info?.aspect_ratio : null;
      return {
        url,
        width: Number(info.width || size.w || 0),
        height: Number(info.height || size.h || 0),
        label: Array.isArray(ratio) && ratio.length === 2 ? `${ratio[0]}:${ratio[1]}` : '',
        kind: isVideo ? 'video' : 'image',
        index
      };
    });
  };

  const formatSize = (width, height) => {
    if (!width || !height) return '';
    return `${width} × ${height}`;
  };

  // ── 文件名 ──

  const NAME_EXTRACTORS = {
    '发布时间': (tweet) => formatTime(tweet?.createdAt),
    '作者昵称': (tweet) => tweetDisplayName(tweet) || tweetAuthor(tweet),
    '作品标题': (tweet) => tweetTitle(tweet) || getTweetId(tweet),
    '作品ID': (tweet) => getTweetId(tweet),
    '作品描述': (tweet) => tweetDesc(tweet),
    '作品类型': (tweet) => {
      const media = Array.isArray(tweet?.media) ? tweet.media : [];
      if (media.length === 0) return '文字';
      const type = String(media[0]?.type || '');
      if (type === 'video') return '视频';
      if (type === 'animated_gif') return 'GIF';
      return `图集（${media.length} 张）`;
    },
    '作品标签': (tweet) => tweetHashtags(tweet).join(' '),
    '点赞数量': (tweet) => String(tweet?.counts?.likes ?? ''),
    '收藏数量': (tweet) => String(tweet?.counts?.bookmarks ?? ''),
    '评论数量': (tweet) => String(tweet?.counts?.replies ?? ''),
    '分享数量': (tweet) => String(tweet?.counts?.retweets ?? ''),
    '作者ID': (tweet) => String(tweet?.userId || '')
  };

  const buildBaseName = (tweet) => {
    const fields = Array.isArray(config.filenameFields) && config.filenameFields.length > 0
      ? config.filenameFields
      : DEFAULT_CONFIG.filenameFields;
    const parts = fields
      .map((field) => {
        const extractor = NAME_EXTRACTORS[field];
        if (!extractor) return '';
        return sanitizeName(extractor(tweet), field === '作品描述' ? 60 : 40);
      })
      .filter(Boolean);
    // 多字段拼接后再整体截断（与小红书同规则）：Eagle / Windows 侧对文件名另有上限
    const name = sanitizeName(parts.join('_'), 120);
    return name || sanitizeName(tweetTitle(tweet) || getTweetId(tweet) || 'x作品', 80);
  };

  /**
   * 作品页地址（写进 Eagle 的来源 URL，也是查重依据）。
   * 必须统一成 https://x.com/<handle>/status/<id> 一种形态：
   * twitter.com 与 x.com、/i/web/status/ 与 /<user>/status/ 都指向同一件作品，
   * 不归一的话下次从另一入口推送时查重对不上，会重复入库。
   */
  const buildWebsite = (tweet) => {
    const id = getTweetId(tweet);
    const handle = tweetAuthor(tweet);
    if (id && handle) return `https://x.com/${handle}/status/${id}`;
    if (id) return `https://x.com/i/web/status/${id}`;
    const fromUrl = getCurrentTweetId();
    if (fromUrl) return `https://x.com/i/web/status/${fromUrl}`;
    return location.href.split('?')[0];
  };

  const buildAnnotation = (tweet) => {
    const lines = [];
    const desc = tweetDesc(tweet);
    if (desc) lines.push(desc);
    const handle = tweetAuthor(tweet);
    const display = tweetDisplayName(tweet);
    const userId = String(tweet?.userId || '');
    if (handle || display) {
      const who = display ? `${display} (@${handle})` : `@${handle}`;
      lines.push(`作者: ${who}${userId ? ` (${userId})` : ''}`);
    }
    if (tweet?.isRetweet && tweet?.retweetOf) lines.push(`转发自: @${tweet.retweetOf}`);
    const published = formatTime(tweet?.createdAt);
    if (published) lines.push(`发布: ${published}`);
    const tags = tweetHashtags(tweet);
    if (tags.length > 0) lines.push(`标签: ${tags.map((tag) => `#${tag}`).join(' ')}`);
    lines.push(buildWebsite(tweet));
    lines.push(`[x-eagle] tweet:${getTweetId(tweet)} type:${isVideoTweet(tweet) ? 'video' : 'image'}`);
    return lines.filter(Boolean).join('\n');
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 4. Eagle 客户端（与小红书 1.4.0 同一套接口契约）             ║
  // ╚════════════════════════════════════════════════════════════╝

  const EAGLE_MEDIA_HOSTS = ['twimg.com'];

  /** 文件夹树 / 标签缓存的存活时间：Eagle 侧改名、删夹后最多这么久就会重新拉取 */
  const FOLDER_TREE_TTL_MS = 10 * 1000;

  const EAGLE_API_MAP = {
    appInfo: {
      v2: { path: '/api/v2/app/info', method: 'GET' },
      v1: { path: '/api/application/info', method: 'GET' }
    },
    folderList: {
      v2: { path: '/api/v2/folder/get', method: 'GET', query: (p) => `?offset=${p.offset || 0}&limit=${p.limit || 200}` },
      v1: { path: '/api/folder/list', method: 'GET' }
    },
    folderCreate: {
      v2: { path: '/api/v2/folder/create', method: 'POST', body: (p) => ({ name: p.name, parent: p.parent || undefined }) },
      v1: { path: '/api/folder/create', method: 'POST', body: (p) => ({ folderName: p.name, parent: p.parent || undefined }) }
    },
    tagList: {
      v2: { path: '/api/v2/tag/get', method: 'GET', query: (p) => `?offset=${p.offset || 0}&limit=${p.limit || 50}` },
      v1: { path: '/api/tag/list', method: 'GET' }
    },
    itemLookupByUrl: {
      v2: { path: '/api/v2/item/get', method: 'GET', query: (p) => `?url=${encodeURIComponent(p.url)}&limit=${p.limit || 100}` },
      v1: { path: '/api/item/list', method: 'GET', query: (p) => `?url=${encodeURIComponent(p.url)}&limit=${p.limit || 100}` }
    },
    itemAdd: {
      v2: {
        path: '/api/v2/item/add',
        method: 'POST',
        body: (p) => {
          const body = { url: p.url, name: p.name, website: p.website, tags: p.tags, annotation: p.annotation, folders: p.folders, headers: p.headers };
          // 浏览器预取的 data URI：Eagle v2 收到 base64 时直接解码入库，不再自行下载 url。
          if (p.base64) body.base64 = p.base64;
          return body;
        }
      },
      v1: {
        path: '/api/item/addFromURL',
        method: 'POST',
        body: (p) => ({ url: p.url, name: p.name, website: p.website, tags: p.tags, annotation: p.annotation, folderIds: p.folders, headers: p.headers, modificationTime: p.modificationTime })
      }
    }
  };

  const eagle = {
    baseURL: String(config.eagleURL || DEFAULT_CONFIG.eagleURL).replace(/\/+$/, ''),
    apiStyle: null,
    apiStyleFailedAt: 0,
    folderTree: null,
    folderTreeAt: 0,
    tagNames: null,
    tagNamesAt: 0,
    lookupCache: new Map(),
    batchKey: '',
    lastDirectModificationTime: 0,

    request(path, method, data) {
      return new Promise((resolve, reject) => {
        const headers = { 'Content-Type': 'application/json' };
        if (config.eagleToken) headers['X-Api-Token'] = config.eagleToken;
        GM_xmlhttpRequest({
          method: method || 'GET',
          url: this.baseURL + path,
          headers,
          data: data ? JSON.stringify(data) : undefined,
          // 本地 HTTP 服务，8 秒还没响应基本就是 Eagle 卡住了，没必要让用户干等 15 秒
          timeout: 8000,
          onload: (res) => {
            let parsed;
            try {
              parsed = JSON.parse(res.responseText || '{}');
            } catch (err) {
              reject(new Error('Eagle 返回了无法解析的内容'));
              return;
            }
            if (!(res.status >= 200 && res.status < 300)) {
              reject(new Error(`Eagle HTTP ${res.status}`));
              return;
            }
            if (parsed && parsed.status && parsed.status !== 'success') {
              reject(new Error(parsed.message || (typeof parsed.data === 'string' ? parsed.data : '') || 'Eagle API 错误'));
              return;
            }
            resolve(parsed);
          },
          onerror: () => reject(new Error('Eagle API 请求失败（Eagle 未运行？）')),
          ontimeout: () => reject(new Error('Eagle API 请求超时'))
        });
      });
    },

    extractList(response) {
      if (Array.isArray(response?.data?.data)) return response.data.data;
      if (Array.isArray(response?.data)) return response.data;
      return [];
    },

    async getApiStyle(force) {
      if (this.apiStyle && !force) return this.apiStyle;
      if (!force && this.apiStyleFailedAt && Date.now() - this.apiStyleFailedAt < 5000) {
        // 刚刚失败过就别再连打两次探测：面板一次渲染会并发问文件夹和标签
        throw new Error('Eagle API 暂时不可用');
      }
      let lastError = null;
      for (const style of ['v2', 'v1']) {
        const spec = EAGLE_API_MAP.appInfo[style];
        try {
          await this.request(spec.path, spec.method);
          this.apiStyle = style;
          this.apiStyleFailedAt = 0;
          return style;
        } catch (err) {
          lastError = err;
        }
      }
      this.apiStyle = null;
      this.apiStyleFailedAt = Date.now();
      throw lastError || new Error('Eagle API 不可用');
    },

    async callApi(key, params) {
      const options = params || {};
      const style = await this.getApiStyle();
      const spec = EAGLE_API_MAP[key] && EAGLE_API_MAP[key][style];
      if (!spec) throw new Error(`当前 Eagle（${style}）不支持该操作：${key}`);
      const build = (target) => ({
        path: target.path + (typeof target.query === 'function' ? target.query(options) : ''),
        method: target.method,
        data: typeof target.body === 'function' ? target.body(options) : undefined
      });
      const call = build(spec);
      try {
        return await this.request(call.path, call.method, call.data);
      } catch (err) {
        const text = String((err && err.message) || err);
        if (text.includes('404') || text.includes('method not allowed')) {
          const other = style === 'v2' ? 'v1' : 'v2';
          const otherSpec = EAGLE_API_MAP[key] && EAGLE_API_MAP[key][other];
          if (otherSpec) {
            this.apiStyle = other;
            const retried = build(otherSpec);
            return await this.request(retried.path, retried.method, retried.data);
          }
        }
        throw err;
      }
    },

    async getFolders(force) {
      const expired = !this.folderTreeAt || Date.now() - this.folderTreeAt > FOLDER_TREE_TTL_MS;
      if (!force && Array.isArray(this.folderTree) && !expired) return this.folderTree;
      const style = await this.getApiStyle();
      const all = [];
      if (style === 'v2') {
        const limit = 200;
        let offset = 0;
        let total = 0;
        do {
          const response = await this.callApi('folderList', { offset, limit });
          const page = this.extractList(response);
          total = Number(response?.data?.total || page.length || 0);
          all.push(...page);
          offset += limit;
          if (page.length === 0) break;
        } while (offset < total);
      } else {
        const response = await this.callApi('folderList', {});
        all.push(...this.extractList(response));
      }
      this.folderTree = this.buildFolderTree(all);
      this.folderTreeAt = Date.now();
      return this.folderTree;
    },

    buildFolderTree(list) {
      const nodes = (Array.isArray(list) ? list : []).filter((node) => node && node.id);
      if (nodes.some((node) => Array.isArray(node.children) && node.children.length > 0)) {
        return nodes.map((node) => this.cloneFolderNode(node));
      }
      const map = new Map();
      nodes.forEach((node) => map.set(node.id, { id: node.id, name: String(node.name || ''), children: [] }));
      const roots = [];
      nodes.forEach((node) => {
        const self = map.get(node.id);
        const parentId = node.parent || node.parentId || '';
        if (parentId && map.has(parentId) && parentId !== node.id) map.get(parentId).children.push(self);
        else roots.push(self);
      });
      return roots;
    },

    cloneFolderNode(node) {
      return {
        id: node.id,
        name: String(node.name || ''),
        children: (Array.isArray(node.children) ? node.children : [])
          .filter((child) => child && child.id)
          .map((child) => this.cloneFolderNode(child))
      };
    },

    async getTags(force) {
      const expired = !this.tagNamesAt || Date.now() - this.tagNamesAt > FOLDER_TREE_TTL_MS;
      if (!force && Array.isArray(this.tagNames) && !expired) return this.tagNames;
      const style = await this.getApiStyle();
      const raw = [];
      if (style === 'v2') {
        let offset = 0;
        let total = Infinity;
        do {
          const response = await this.callApi('tagList', { offset, limit: 50 });
          const page = this.extractList(response);
          raw.push(...page);
          total = Number(response?.data?.total || raw.length);
          offset += page.length;
          if (page.length === 0) break;
        } while (offset < total);
      } else {
        const response = await this.callApi('tagList', {});
        raw.push(...this.extractList(response));
      }
      const names = new Set();
      raw.forEach((tag) => {
        const name = typeof tag === 'string' ? tag : tag && tag.name;
        if (name && String(name).trim()) names.add(String(name).trim());
      });
      this.tagNames = Array.from(names).sort((a, b) => a.localeCompare(b, 'zh-CN'));
      this.tagNamesAt = Date.now();
      return this.tagNames;
    },

    /** 在文件夹树里按 id 找节点 */
    findFolderById(nodes, id) {
      const target = String(id || '');
      if (!target) return null;
      for (const node of Array.isArray(nodes) ? nodes : []) {
        if (node.id === target) return node;
        const found = this.findFolderById(node.children, target);
        if (found) return found;
      }
      return null;
    },

    /** 在给定层级里按名字找文件夹 */
    findFolderByName(nodes, name) {
      const target = String(name || '').trim();
      if (!target) return null;
      for (const node of Array.isArray(nodes) ? nodes : []) {
        if (String(node.name || '').trim() === target) return node;
        const found = this.findFolderByName(node.children, target);
        if (found) return found;
      }
      return null;
    },

    findFoldersByName(nodes, name) {
      const target = String(name || '').trim();
      const found = [];
      if (!target) return found;
      for (const node of Array.isArray(nodes) ? nodes : []) {
        if (node && String(node.name || '').trim() === target) found.push(node);
        found.push(...this.findFoldersByName(node && node.children, target));
      }
      return found;
    },

    targetFolderError(message) {
      const err = new Error(message);
      err.code = 'EAGLE_TARGET_FOLDER_UNAVAILABLE';
      return err;
    },

    /**
     * 定位用户选择的父文件夹。ID 失效时只允许按已保存的名称做唯一匹配并重新绑定；
     * 不把失效 ID 或根目录当成父文件夹，否则作者夹和素材会被 Eagle 静默放到根层。
     */
    async resolveTargetFolder(force) {
      const originalId = String(config.folderId || '');
      if (!originalId) return null;
      let tree = await this.getFolders(force);
      let node = this.findFolderById(tree, originalId);
      if (!node) {
        tree = await this.getFolders(true);
        node = this.findFolderById(tree, originalId);
      }
      if (!node) {
        const declaredName = String(config.folderName || '').trim();
        const sameName = declaredName ? this.findFoldersByName(tree, declaredName) : [];
        if (sameName.length === 1) {
          node = sameName[0];
          config.folderId = node.id;
          saveConfig();
          log.warn('Eagle 目标文件夹 ID 已更新，已按保存的名称重新定位', { folderId: node.id });
        } else {
          const label = declaredName ? `「${declaredName}」` : '（设置中未保存名称）';
          const why = sameName.length > 1
            ? `当前素材库中有 ${sameName.length} 个同名文件夹，无法确定是哪一个`
            : '在当前 Eagle 素材库中不存在；它可能已被删除、改名，或属于另一个素材库';
          throw this.targetFolderError(`目标文件夹${label}${why}，请到脚本设置重新选择「目录」。`);
        }
      }
      if (config.folderName !== node.name) {
        config.folderName = node.name;
        saveConfig();
      }
      return node;
    },

    async createFolder(name, parentId) {
      const safe = String(name || '').trim();
      if (!safe) return '';
      const response = await this.callApi('folderCreate', { name: safe, parent: parentId || '' });
      const id = response && response.data && response.data.id ? response.data.id : '';
      // 新节点挂回已缓存的树，一次批次只拉一次整棵树
      if (id && Array.isArray(this.folderTree)) {
        const node = { id, name: safe, children: [] };
        const parentNode = parentId ? this.findFolderById(this.folderTree, parentId) : null;
        if (parentNode) {
          if (!Array.isArray(parentNode.children)) parentNode.children = [];
          parentNode.children.push(node);
        } else if (!parentId) {
          this.folderTree.push(node);
        } else {
          this.folderTree = null;
          this.folderTreeAt = 0;
        }
      }
      return id || '';
    },

    /**
     * 解析「作者名」对应的文件夹 id：在「目录」所选的目标文件夹 A 的直接子级里
     * 按名字找，找到就复用；找不到才在 A 下新建（与小红书 1.3.0 起的行为一致，
     * 「目录」选什么就归到什么，不自动推断平台子文件夹）。
     * batchKey 变化（新的一次推送）时强制重拉一次树，避免 Eagle 里刚改过名字
     * 或删掉文件夹后，脚本还拿着旧 id 把素材推进「未分类」。
     */
    async resolveAuthorFolder(authorName, batchKey) {
      const safe = sanitizeName(authorName, 60);
      if (!safe) return '';
      const key = String(batchKey || '');
      if (key && key !== this.batchKey) {
        this.batchKey = key;
        this.folderTree = null;
        this.folderTreeAt = 0;
      }
      // 有设置父目录时必须先确认它真实存在；失败就中止本次推送，不退回素材库根层。
      let parentNode = await this.resolveTargetFolder(false);
      const locate = (tree) => {
        if (parentNode) parentNode = this.findFolderById(tree, parentNode.id) || parentNode;
        const scope = parentNode ? parentNode.children : tree;
        return this.findFolderByName(scope, safe);
      };
      let found = locate(await this.getFolders());
      if (!found) {
        // 缓存里没有：先强制刷新一次，确认 Eagle 侧确实没有同名文件夹再创建，
        // 否则会在作者改名/手动建夹之后重复建出一堆同名文件夹。
        found = locate(await this.getFolders(true));
      }
      if (found && found.id) return found.id;
      const parentId = parentNode ? parentNode.id : '';
      const createdId = await this.createFolder(safe, parentId);
      if (!createdId) {
        const where = parentNode ? `「${parentNode.name}」下` : '素材库根层';
        throw this.targetFolderError(`未能在${where}创建作者文件夹「${safe}」，请检查 Eagle 后重试。`);
      }
      return createdId;
    },

    normalizeUrl(url) {
      return String(url || '').trim().replace(/[?#].*$/, '');
    },

    isSameName(a, b) {
      const left = String(a || '').trim();
      const right = String(b || '').trim();
      if (!left || !right) return false;
      if (left === right) return true;
      return left.replace(/\.[a-z0-9]{1,5}$/i, '') === right.replace(/\.[a-z0-9]{1,5}$/i, '');
    },

    /**
     * 按来源 URL + 文件名在 Eagle 里查重（v1 的 url 查询是子串匹配，必须逐条复核）。
     * 确认刚提交的媒体时还可限定 Eagle 返回的条目 id，或 v1 接口原样保留的 modificationTime，
     * 避免库里原有同名素材让等待“秒过”，也使 skipExisting=false 的重复推送仍能判清新的那一次入库。
     */
    async findExistingItem(task, options) {
      const website = String(task?.website || '').trim();
      if (!website) return null;
      const cacheKey = this.normalizeUrl(website) || website;
      const fresh = Boolean(options && options.fresh);
      const expectedId = options && options.expectedId ? String(options.expectedId) : '';
      const expectedModificationTime = Number(options && options.modificationTime) || 0;
      if (fresh) this.lookupCache.delete(cacheKey);
      let items = this.lookupCache.get(cacheKey);
      if (!Array.isArray(items)) {
        const response = await this.callApi('itemLookupByUrl', { url: website, limit: 100 });
        items = this.extractList(response);
        this.lookupCache.set(cacheKey, items);
      }
      const targetUrl = this.normalizeUrl(website);
      return items.find((item) => {
        if (this.normalizeUrl(item?.url || '') !== targetUrl) return false;
        if (!this.isSameName(item?.name, task?.name)) return false;
        if (expectedId) return String(item?.id || '') === expectedId;
        if (expectedModificationTime > 0) return Number(item?.modificationTime) === expectedModificationTime;
        return true;
      }) || null;
    },

    async findExisting(task, options) {
      return Boolean(await this.findExistingItem(task, options));
    },

    /**
     * Eagle 排队时就会把条目写进列表，此时 size 还是 0，下载完成后才变成正数。
     * size 缺失（老版本或其它接口）不能当成 0；只有明确为 0 才继续等。
     */
    isItemReady(item) {
      if (!item) return false;
      const size = Number(item.size);
      return !(Number.isFinite(size) && size === 0);
    },

    /**
     * 等素材真正进库。Eagle 的 item/add 只是把下载任务排进队列就返回，
     * 图集多张图时若立刻返回，用户看到「全部成功」但库里其实还在下，
     * 失败（防盗链过期等）也无从得知。这里轮询到条目出现且 size>0 为止。
     */
    async waitUntilIndexed(task, options) {
      const opts = options || {};
      const timeoutMs = Number(opts.timeoutMs || 30000);
      const intervalMs = Number(opts.intervalMs || 800);
      // 个别 Eagle 直链条目的 size 会一直是 0：已出现后最多再等这么久就放行，避免整批永远卡住。
      const readyTimeoutMs = Number(opts.readyTimeoutMs) > 0 ? Number(opts.readyTimeoutMs) : 15000;
      const started = Date.now();
      const deadline = started + timeoutMs;
      let firstFoundAt = 0;
      let round = 0;
      for (;;) {
        round += 1;
        let found = null;
        try {
          found = await this.findExistingItem(task, { fresh: true, expectedId: opts.expectedId, modificationTime: opts.modificationTime });
        } catch (err) {
          log.debug('waitUntilIndexed lookup failed', err);
        }
        if (found) {
          if (this.isItemReady(found)) return true;
          if (!firstFoundAt) firstFoundAt = Date.now();
          if (Date.now() - firstFoundAt >= readyTimeoutMs) {
            log.debug('waitUntilIndexed item size stays 0; continue as ready', task?.url);
            return true;
          }
        }
        if (typeof opts.shouldStop === 'function' && opts.shouldStop()) return false;
        if (Date.now() >= deadline) return false;
        // 前两次只歇 120ms；之后 500→2000ms 递增，轮询次数少一半以上
        let pause = round <= 2 ? 120 : Math.min(intervalMs * Math.ceil((round - 2) / 2), 2000);
        const readyLeft = firstFoundAt ? firstFoundAt + readyTimeoutMs - Date.now() : pause;
        pause = Math.min(pause, readyLeft, deadline - Date.now());
        if (pause > 0) await sleep(pause);
      }
    },

    buildDownloadHeaders(rawUrl) {
      const url = String(rawUrl || '').trim();
      if (!/^https?:\/\//i.test(url)) return undefined;
      let host = '';
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch (err) {
        return undefined;
      }
      const matched = EAGLE_MEDIA_HOSTS.some((suffix) => host === suffix || host.endsWith('.' + suffix));
      if (!matched) return undefined;
      // twimg 域名（pbs.twimg.com / video.twimg.com）统一按 X 的主站发 Referer；
      // Eagle 服务端下载缺 Referer 时部分视频档位会 403
      const headers = { Referer: 'https://x.com/' };
      if (navigator.userAgent) headers['User-Agent'] = navigator.userAgent;
      return headers;
    },

    async addFromURL(task) {
      const params = {
        url: task.url,
        name: task.name,
        website: task.website,
        tags: Array.isArray(task.tags) ? task.tags : [],
        annotation: task.annotation || '',
        folders: Array.isArray(task.folders) ? task.folders.filter(Boolean) : [],
        headers: task.headers,
        modificationTime: task.modificationTime
      };
      if (task.base64) params.base64 = task.base64;
      return this.callApi('itemAdd', params);
    }
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 4.5 下载桥（Eagle 本地插件，默认关闭）                       ║
  // ╚════════════════════════════════════════════════════════════╝

  const BRIDGE_STATUS_LABELS = {
    queued: '排队中',
    downloading: '下载中',
    importing: '入库中',
    done: '已入库',
    failed: '失败',
    canceled: '已取消'
  };
  const createBridgeError = (message, details) => {
    const error = new Error(message);
    const extra = details || {};
    Object.keys(extra).forEach((key) => {
      if (extra[key] !== undefined && extra[key] !== null && extra[key] !== '') error[key] = extra[key];
    });
    return error;
  };
  const formatBridgeError = (err, taskId) => {
    const text = String((err && err.message) || err || '未知错误');
    const code = err && err.code ? String(err.code) : '';
    const id = String(taskId || (err && err.taskId) || '');
    const tags = [];
    if (code) tags.push(`错误码：${code}`);
    if (id) tags.push(`任务 ID：${id}`);
    return tags.length > 0 ? `${text}（${tags.join('，')}）` : text;
  };
  const bridgeStatusLabel = (status) => BRIDGE_STATUS_LABELS[String(status || '')] || String(status || '处理中');
  const formatBridgeTaskProgress = (info) => {
    if (!info) return '';
    const parts = [bridgeStatusLabel(info.status)];
    if (info.progress !== null && info.progress !== undefined) {
      parts.push(`${Math.round(Math.max(0, Math.min(1, Number(info.progress))) * 100)}%`);
    }
    return parts.join(' ');
  };
  const finiteBridgeNumber = (value) => (
    value !== null && value !== '' && value !== undefined && Number.isFinite(Number(value)) ? Number(value) : null
  );
  const getBridgeTaskProgress = (task) => {
    const data = task || {};
    const id = String(data.id || '');
    if (!id) return null;
    const progress = finiteBridgeNumber(data.progress);
    return {
      taskId: id,
      status: String(data.status || '').toLowerCase(),
      progress: progress === null ? null : Math.max(0, Math.min(1, progress)),
      bytes: finiteBridgeNumber(data.bytes !== undefined ? data.bytes : data.downloadedBytes),
      totalBytes: finiteBridgeNumber(data.totalBytes !== undefined ? data.totalBytes : data.total_bytes),
      speedBps: finiteBridgeNumber(data.speedBps !== undefined ? data.speedBps : data.bytesPerSecond),
      cancelRequested: data.cancelRequested === true
    };
  };

  /**
   * 下载桥客户端与直推 eagle 持久对象隔离：绝不修改 eagle.baseURL / X-Api-Token。
   * 请求体/响应遵循插件共享契约：
   * POST {base}/tasks (202), GET {base}/tasks/{id}, POST {base}/tasks/{id}/cancel。
   */
  // 插件 /tasks/batch 的硬上限；超长推文必须分成多批，且等前一批全部结束后才可提交下一批。
  const MAX_BRIDGE_BATCH_TASKS = 16;
  const bridge = {
    pollIntervalMs: 1000,
    requestTimeoutMs: 15000,

    getSettings() {
      const rawURL = String(config.bridgeURL || DEFAULT_CONFIG.bridgeURL).trim();
      let parsed;
      try {
        parsed = new URL(rawURL);
      } catch (err) {
        throw createBridgeError('下载桥地址格式无效，请填写完整的 http:// 或 https:// 地址（默认 http://127.0.0.1:47831）', { code: 'BRIDGE_INVALID_URL' });
      }
      if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname) {
        throw createBridgeError('下载桥地址必须以 http:// 或 https:// 开头，例如 http://127.0.0.1:47831', { code: 'BRIDGE_INVALID_URL' });
      }
      if (parsed.password || parsed.username) {
        throw createBridgeError('下载桥地址不能包含账号或密码，请改在“下载桥令牌”中填写令牌', { code: 'BRIDGE_INVALID_URL' });
      }
      return {
        baseURL: rawURL.replace(/\/+$/, ''),
        token: String(config.bridgeToken || '').trim(),
        timeoutSeconds: normalizeBridgeTimeoutSeconds(config.bridgeTimeoutSeconds)
      };
    },

    request(settings, method, path, body, context) {
      const ctx = context || {};
      if (!settings.token) {
        return Promise.reject(createBridgeError('尚未填写下载桥令牌，请在脚本设置中填写与 Eagle 下载桥插件一致的令牌', {
          code: 'BRIDGE_TOKEN_MISSING',
          taskId: ctx.taskId
        }));
      }
      const actionLabel = ctx.action || `${method} ${path}`;
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method,
          url: settings.baseURL + path,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${settings.token}`
          },
          data: body === undefined ? undefined : JSON.stringify(body),
          timeout: this.requestTimeoutMs,
          onload: (res) => {
            let parsed;
            try {
              parsed = JSON.parse(res.responseText || '{}');
            } catch (err) {
              if (res.status === 401) {
                reject(createBridgeError('下载桥令牌错误或缺失（HTTP 401）：请检查脚本设置中的下载桥令牌是否与插件一致', {
                  code: 'UNAUTHORIZED', httpStatus: 401, taskId: ctx.taskId
                }));
                return;
              }
              if (res.status >= 200 && res.status < 300) {
                reject(createBridgeError(`下载桥返回了无法解析的内容（HTTP ${res.status}）`, {
                  code: 'BRIDGE_BAD_RESPONSE', httpStatus: res.status, taskId: ctx.taskId
                }));
              } else {
                reject(createBridgeError(`下载桥请求失败（HTTP ${res.status}）`, {
                  code: `HTTP_${res.status}`, httpStatus: res.status, taskId: ctx.taskId
                }));
              }
              return;
            }
            const status = Number(res.status || 0);
            const envelopeError = parsed && parsed.ok === false && parsed.error && typeof parsed.error === 'object' ? parsed.error : null;
            if (status === 401 || (envelopeError && envelopeError.code === 'UNAUTHORIZED')) {
              const reason = envelopeError && envelopeError.message ? String(envelopeError.message) : '请检查脚本设置中的下载桥令牌是否与 Eagle 下载桥插件一致';
              reject(createBridgeError(`下载桥令牌错误或缺失（HTTP 401）：${reason}`, {
                code: (envelopeError && envelopeError.code) || 'UNAUTHORIZED', httpStatus: status || 401, taskId: ctx.taskId
              }));
              return;
            }
            if (!(status >= 200 && status < 300) || !(parsed && parsed.ok === true)) {
              const serverMessage = envelopeError && envelopeError.message ? String(envelopeError.message) : '';
              const prefix = status >= 200 && status < 300 ? '下载桥响应不符合约定' : `下载桥请求失败（HTTP ${status}）`;
              reject(createBridgeError(`${prefix}：${serverMessage || '服务未返回有效的 ok:true 响应'}`, {
                code: (envelopeError && envelopeError.code) || `HTTP_${status || 'INVALID'}`,
                httpStatus: status || undefined,
                taskId: ctx.taskId
              }));
              return;
            }
            resolve(parsed);
          },
          onerror: () => reject(createBridgeError(`无法连接下载桥（${settings.baseURL}）。请确认 Eagle 已启动、下载桥插件已启用，并检查脚本里的“下载桥地址”`, {
            code: 'BRIDGE_UNREACHABLE', taskId: ctx.taskId
          })),
          ontimeout: () => reject(createBridgeError(`下载桥${actionLabel}请求超时（${Math.round(this.requestTimeoutMs / 100) / 10} 秒）。${ctx.taskId ? `任务 ${ctx.taskId} 可能仍在处理，请先到 Eagle 下载桥确认状态` : '任务可能已进入队列，请先到 Eagle 下载桥确认后再决定是否重试'}`, {
            code: 'BRIDGE_REQUEST_TIMEOUT', taskId: ctx.taskId
          }))
        });
      });
    },

    async createTask(payload) {
      const settings = this.getSettings();
      const parsed = await this.request(settings, 'POST', '/tasks', payload, { action: '提交任务' });
      const task = parsed && parsed.task;
      if (!task || typeof task !== 'object' || !task.id) {
        throw createBridgeError('下载桥接受了提交请求，但没有返回任务 ID，无法跟踪入库状态', { code: 'BRIDGE_BAD_RESPONSE' });
      }
      return task;
    },

    async createTasks(payloads) {
      const settings = this.getSettings();
      let parsed;
      try {
        parsed = await this.request(settings, 'POST', '/tasks/batch', { tasks: payloads }, { action: '批量提交任务' });
      } catch (err) {
        // 旧版插件没有 /tasks/batch：它会把 batch 当成任务 ID 返回 405，也可能返回 404。
        // 只有明确「接口不存在」才降级串行；鉴权、网络及其他错误照常报告，避免重复提交。
        if (err && (err.httpStatus === 404 || err.httpStatus === 405 || ['NOT_FOUND', 'METHOD_NOT_ALLOWED', 'HTTP_404', 'HTTP_405'].includes(err.code))) {
          throw createBridgeError('当前下载桥插件不支持整批提交，需要升级插件', { code: 'BRIDGE_BATCH_UNSUPPORTED' });
        }
        throw err;
      }
      const tasks = parsed && parsed.tasks;
      if (!Array.isArray(tasks) || tasks.length !== payloads.length || tasks.some((task) => !task || typeof task !== 'object' || !task.id)) {
        throw createBridgeError('下载桥接受了批量提交，但没有按提交顺序返回全部任务 ID，无法安全跟踪入库状态，请升级插件并到下载桥面板核对', { code: 'BRIDGE_BAD_RESPONSE' });
      }
      if (new Set(tasks.map((task) => String(task.id))).size !== tasks.length) {
        throw createBridgeError('下载桥批量响应包含重复的任务 ID，无法安全跟踪入库状态，请到下载桥面板核对', { code: 'BRIDGE_BAD_RESPONSE' });
      }
      return tasks;
    },

    async getTask(id) {
      const settings = this.getSettings();
      const taskId = String(id || '');
      const parsed = await this.request(settings, 'GET', `/tasks/${encodeURIComponent(taskId)}`, undefined, { taskId, action: '查询任务' });
      if (!parsed || !parsed.task || typeof parsed.task !== 'object' || String(parsed.task.id || '') !== taskId) {
        throw createBridgeError('下载桥查询响应无效：任务不存在或响应中的任务 ID 不匹配', { code: 'BRIDGE_BAD_RESPONSE', taskId });
      }
      return parsed.task;
    },

    async cancelTask(id) {
      const settings = this.getSettings();
      const taskId = String(id || '');
      try {
        const parsed = await this.request(settings, 'POST', `/tasks/${encodeURIComponent(taskId)}/cancel`, undefined, { taskId, action: '取消任务' });
        return { task: parsed && parsed.task && typeof parsed.task === 'object' ? parsed.task : null };
      } catch (err) {
        if (err && (err.httpStatus === 409 || err.code === 'NOT_CANCELLABLE')) {
          return { notCancellable: true, task: null };
        }
        throw err;
      }
    }
  };

  const validateBridgeTaskUrl = (rawUrl) => {
    const value = String(rawUrl || '').trim();
    if (!value) return { code: 'INVALID_TASK_URL', message: '缺少必填的下载地址，无法提交到下载桥' };
    if (value.length > 8192 || !/^https?:\/\//i.test(value)) {
      return { code: 'INVALID_TASK_URL', message: '下载地址无效：必须是 http:// 或 https:// 开头的完整地址' };
    }
    try {
      const parsed = new URL(value);
      if (!parsed.hostname || parsed.username || parsed.password) {
        return { code: 'INVALID_TASK_URL', message: '下载地址无效：缺少主机名，或包含不应发送给下载桥的账号密码' };
      }
    } catch (err) {
      return { code: 'INVALID_TASK_URL', message: '下载地址无效：请重新解析作品后再试' };
    }
    return null;
  };

  const buildBridgeTaskPayload = (task, tags, folders) => {
    const source = task || {};
    const downloadHeaders = eagle.buildDownloadHeaders(source.url);
    const payload = {
      url: String(source.url || ''),
      name: String(source.name || ''),
      website: String(source.website || ''),
      annotation: String(source.annotation || ''),
      // 下载桥只接收 Eagle 文件夹 ID 字符串数组，不是直推 API 的文件夹名称。
      folders: (Array.isArray(folders) ? folders : []).map((id) => String(id || '').trim()).filter(Boolean),
      tags: (Array.isArray(tags) ? tags : tags ? [tags] : []).map((tag) => String(tag)).filter(Boolean),
      headers: downloadHeaders && typeof downloadHeaders === 'object' ? downloadHeaders : {}
    };
    if (source.filename !== undefined && source.filename !== null && String(source.filename).trim()) {
      payload.filename = String(source.filename);
    }
    return payload;
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 5. 样式                                                    ║
  // ╚════════════════════════════════════════════════════════════╝

  const STYLE_ID = 'x-eagle-style';
  const injectStyle = () => {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
.x-eagle-fab{position:fixed;z-index:2147483000;width:44px;height:44px;padding:0;border-radius:50%;border:none;background:#1d9bf0;color:#fff;font-size:11.5px;line-height:1;display:flex;align-items:center;justify-content:center;text-align:center;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none;box-shadow:0 4px 12px rgba(29,155,240,0.4);font-family:sans-serif;}
.x-eagle-fab:active{cursor:grabbing;}
.x-eagle-card{position:fixed;z-index:2147483000;width:372px;max-width:calc(100vw - 32px);box-sizing:border-box;overflow-y:auto;background:rgba(21,32,43,0.97);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,0.12);border-radius:16px;padding:18px;color:#fff;font-size:13.5px;font-family:sans-serif;box-shadow:0 10px 32px rgba(0,0,0,0.45);}
.x-eagle-title{margin:0 0 14px;font-size:16px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.x-eagle-sub{font-size:11px;color:rgba(255,255,255,0.5);margin:-10px 0 12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.x-eagle-box{margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.08);}
.x-eagle-box:first-of-type{margin-top:0;padding-top:0;border-top:none;}
.x-eagle-head{display:flex;justify-content:space-between;align-items:center;gap:6px;font-size:11px;color:rgba(255,255,255,0.6);margin-bottom:6px;}
.x-eagle-state{color:rgba(255,255,255,0.9);max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.x-eagle-row{display:flex;gap:8px;flex-wrap:wrap;}
.x-eagle-row + .x-eagle-row{margin-top:8px;}
.x-eagle-mini{flex:1 1 0;min-width:90px;padding:7px 10px;border:1px solid rgba(255,255,255,0.2);border-radius:20px;background:rgba(255,255,255,0.08);color:#fff;font-size:12px;cursor:pointer;text-align:center;white-space:nowrap;}
.x-eagle-mini:hover{background:rgba(255,255,255,0.14);}
.x-eagle-primary{flex:1 1 0;min-width:90px;padding:9px 12px;border:1px solid rgba(29,155,240,0.6);border-radius:20px;background:rgba(29,155,240,0.18);color:#fff;font-size:12.5px;cursor:pointer;text-align:center;}
.x-eagle-toggle{flex:1 1 0;min-width:90px;padding:7px 10px;border:1px solid rgba(255,255,255,0.2);border-radius:20px;background:rgba(255,255,255,0.06);color:rgba(255,255,255,0.85);font-size:12px;cursor:pointer;text-align:center;}
.x-eagle-toggle:hover{background:rgba(255,255,255,0.12);}
.x-eagle-toggle-on{border-color:rgba(29,155,240,0.65);background:rgba(29,155,240,0.2);color:#fff;}
.x-eagle-primary:hover{background:rgba(29,155,240,0.28);}
.x-eagle-primary:disabled,.x-eagle-mini:disabled{opacity:0.5;cursor:not-allowed;}
.x-eagle-hint{font-size:10px;color:rgba(255,255,255,0.45);margin-top:8px;line-height:1.5;}
.x-eagle-chips{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;}
.x-eagle-chip{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;background:rgba(29,155,240,0.18);border:1px solid rgba(29,155,240,0.5);font-size:11px;}
.x-eagle-chip-x{cursor:pointer;opacity:0.75;}
.x-eagle-overlay{position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:2147483200;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;}
.x-eagle-panel{width:540px;max-width:92vw;max-height:76vh;display:flex;flex-direction:column;background:rgba(25,39,52,0.98);border:1px solid rgba(255,255,255,0.12);border-radius:14px;box-shadow:0 18px 48px rgba(0,0,0,0.5);color:#fff;font-size:13px;font-family:sans-serif;overflow:hidden;}
.x-eagle-panel-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid rgba(255,255,255,0.08);flex-shrink:0;}
.x-eagle-search{flex:1;min-width:0;padding:9px 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:#fff;font-size:13px;outline:none;}
.x-eagle-panel-hint{flex-shrink:0;font-size:12px;color:rgba(255,255,255,0.5);}
.x-eagle-list{flex-grow:1;min-height:140px;overflow-y:auto;padding:10px 14px;}
.x-eagle-list-two{column-count:2;column-gap:14px;}
.x-eagle-item{display:flex;align-items:center;padding:5px 8px;margin-bottom:2px;border-radius:6px;color:rgba(255,255,255,0.85);cursor:pointer;white-space:nowrap;overflow:hidden;break-inside:avoid;}
.x-eagle-caret{flex:0 0 14px;width:14px;font-size:11px;line-height:1;text-align:center;color:rgba(255,255,255,0.42);border-radius:3px;}
.x-eagle-caret:hover{color:#fff;background:rgba(255,255,255,0.14);}
.x-eagle-caret-empty{cursor:default;}
.x-eagle-item-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;}
.x-eagle-flat{flex-shrink:0;margin-right:8px;padding:3px 8px;border:1px solid rgba(255,255,255,0.18);border-radius:5px;background:transparent;color:rgba(255,255,255,0.7);font-size:11px;cursor:pointer;}
.x-eagle-flat:hover{background:rgba(255,255,255,0.1);color:#fff;}
.x-eagle-item:hover{background:rgba(255,255,255,0.08);}
.x-eagle-item-active{background:rgba(29,155,240,0.28);color:#fff;}
.x-eagle-item-manual{color:#ffd79a;}
.x-eagle-manual{margin:0 14px 10px;padding:9px 12px;border-radius:10px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.06);color:#fff;font-size:13px;outline:none;flex-shrink:0;}
.x-eagle-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:0 14px 12px;font-size:12px;color:rgba(255,255,255,0.45);flex-shrink:0;}
.x-eagle-state-msg{padding:24px;text-align:center;color:rgba(255,255,255,0.55);font-size:12px;}
.x-eagle-modal{position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:2147483200;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;}
.x-eagle-modal-box{width:620px;max-width:94vw;max-height:86vh;display:flex;flex-direction:column;background:rgba(25,39,52,0.98);border:1px solid rgba(255,255,255,0.12);border-radius:14px;box-shadow:0 18px 48px rgba(0,0,0,0.5);color:#fff;font-size:13px;font-family:sans-serif;overflow:hidden;}
.x-eagle-modal-head{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid rgba(255,255,255,0.08);font-size:15px;font-weight:600;flex-shrink:0;}
.x-eagle-modal-body{flex-grow:1;overflow-y:auto;padding:14px 16px;}
.x-eagle-modal-foot{display:flex;justify-content:flex-end;gap:10px;padding:12px 16px;border-top:1px solid rgba(255,255,255,0.08);flex-shrink:0;}
.x-eagle-field{display:flex;align-items:center;gap:10px;margin-bottom:12px;}
.x-eagle-field-label{width:110px;flex-shrink:0;color:rgba(255,255,255,0.65);font-size:12px;}
.x-eagle-input{flex:1;min-width:0;box-sizing:border-box;padding:8px 11px;border-radius:8px;border:1px solid rgba(255,255,255,0.2);background:rgba(255,255,255,0.08);color:#fff;font-size:12.5px;outline:none;}
.x-eagle-secret{display:flex;align-items:center;gap:6px;flex:1;min-width:0;}
.x-eagle-secret-toggle{flex:none;padding:6px 9px;border:1px solid rgba(255,255,255,0.2);border-radius:7px;background:rgba(255,255,255,0.06);color:rgba(255,255,255,0.75);font-size:11px;cursor:pointer;}
.x-eagle-check{display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12.5px;color:rgba(255,255,255,0.85);}
.x-eagle-checks{display:flex;flex-direction:column;align-items:flex-start;gap:10px;margin:10px 0 14px;}
.x-eagle-panel-esc{flex-shrink:0;padding:6px 10px;border:1px solid rgba(255,255,255,0.18);border-radius:6px;background:transparent;color:rgba(255,255,255,0.7);font-size:11.5px;cursor:pointer;}
.x-eagle-panel-esc:hover{background:rgba(255,255,255,0.1);color:#fff;}
.x-eagle-panel-save{padding:4px 16px;border:none;border-radius:14px;background:#1d9bf0;color:#fff;font-size:12px;cursor:pointer;font-weight:500;}
.x-eagle-panel-save:hover{background:#3aa2f2;}
.x-eagle-btn{padding:7px 16px;border-radius:20px;border:1px solid rgba(255,255,255,0.25);background:rgba(255,255,255,0.08);color:#fff;font-size:12.5px;cursor:pointer;}
.x-eagle-btn-main{padding:7px 18px;border-radius:20px;border:none;background:#1d9bf0;color:#fff;font-size:12.5px;cursor:pointer;font-weight:500;}
.x-eagle-section{margin:16px 0 8px;padding-bottom:6px;border-bottom:1px solid rgba(255,255,255,0.12);font-size:13px;font-weight:600;color:rgba(255,255,255,0.92);}
.x-eagle-kv{display:flex;gap:10px;padding:5px 0;font-size:12.5px;line-height:1.6;border-bottom:1px solid rgba(255,255,255,0.05);}
.x-eagle-kv-label{width:112px;flex-shrink:0;color:rgba(255,255,255,0.55);}
.x-eagle-kv-value{flex:1;min-width:0;word-break:break-all;color:rgba(255,255,255,0.9);white-space:pre-wrap;}
.x-eagle-url-row{display:flex;align-items:center;gap:8px;padding:5px 0;border-bottom:1px solid rgba(255,255,255,0.05);}
.x-eagle-url-index{width:22px;flex-shrink:0;color:rgba(255,255,255,0.45);font-size:12px;}
.x-eagle-url-text{flex:1;min-width:0;font-size:11.5px;color:rgba(255,255,255,0.8);word-break:break-all;}
.x-eagle-url-size{color:#7ec8ff;}
.x-eagle-copy{padding:3px 10px;border-radius:12px;border:1px solid rgba(255,255,255,0.25);background:rgba(255,255,255,0.08);color:#fff;font-size:11px;cursor:pointer;flex-shrink:0;}
.x-eagle-copy:hover{background:rgba(255,255,255,0.16);}
.x-eagle-toast{position:fixed;left:50%;bottom:6rem;transform:translateX(-50%);max-width:80vw;padding:10px 16px;border-radius:10px;background:rgba(0,0,0,0.78);color:#fff;font-size:13.5px;line-height:1.45;z-index:2147483400;pointer-events:none;white-space:pre-wrap;text-align:center;font-family:sans-serif;opacity:0;transition:opacity 200ms ease;}
.x-eagle-toast-show{opacity:1;}
.x-eagle-inline{display:inline-flex;align-self:center;align-items:center;justify-content:center;padding:0 4px;height:34.25px;min-width:34.25px;border-radius:999px;background:transparent;border:none;color:#8b98a5;cursor:pointer;font-size:13px;line-height:1;-webkit-user-select:none;user-select:none;transition:color .15s ease,background-color .15s ease;}
.x-eagle-inline:hover{color:#1d9bf0;background:rgba(29,155,240,0.12);}
.x-eagle-inline-busy{color:#1d9bf0;opacity:0.6;pointer-events:none;}
.x-eagle-inline svg{width:20px;height:20px;fill:currentColor;pointer-events:none;}
.x-eagle-inline-pushed{color:#00ba7c;}
.x-eagle-inline-pushed:hover{color:#00ba7c;background:rgba(0,186,124,0.12);}
.x-eagle-inline-pushed::after{content:"已推";font-size:9px;line-height:1;margin-left:2px;font-family:sans-serif;}
.x-eagle-batch-inline[disabled]{opacity:0.5;cursor:default;}
.x-eagle-batch-disabled .x-eagle-pick{display:none !important;}
.x-eagle-pick{display:inline-flex;align-self:center;align-items:center;justify-content:center;width:24px;height:24px;margin-right:6px;border-radius:50%;border:1.5px solid #536471;background:transparent;color:transparent;font-size:13px;font-weight:700;line-height:1;font-family:sans-serif;cursor:pointer;-webkit-user-select:none;user-select:none;transition:background-color .15s ease,border-color .15s ease,color .15s ease;}
.x-eagle-pick:hover{border-color:#1d9bf0;color:rgba(29,155,240,0.55);}
.x-eagle-pick-on{background:#1d9bf0;border-color:#1d9bf0;color:#fff;}
.x-eagle-pick-on:hover{background:#1a8cd8;border-color:#1a8cd8;color:#fff;}
article.x-eagle-selected{box-shadow:inset 0 0 0 2px rgba(29,155,240,0.5);border-radius:12px;}
.x-eagle-card-batch{width:420px;}
.x-eagle-tabs{display:flex;gap:8px;margin:0 0 12px;}
.x-eagle-tab{flex:1 1 0;padding:6px 10px;border-radius:10px;border:1px solid rgba(255,255,255,0.16);background:rgba(255,255,255,0.05);color:rgba(255,255,255,0.7);font-size:12px;cursor:pointer;}
.x-eagle-tab-on{background:rgba(29,155,240,0.2);border-color:rgba(29,155,240,0.65);color:#fff;}
.x-eagle-tab:disabled{opacity:0.35;cursor:not-allowed;}
.x-eagle-batch-controls{display:flex;flex-direction:column;gap:8px;margin-bottom:10px;}
.x-eagle-batch-control{display:flex;align-items:center;gap:8px;font-size:12px;color:rgba(255,255,255,0.65);}
.x-eagle-batch-select{flex:1;min-width:0;padding:7px 9px;border-radius:8px;border:1px solid rgba(255,255,255,0.18);background:rgba(255,255,255,0.08);color:#fff;font-size:12px;outline:none;}
.x-eagle-batch-select:disabled{opacity:0.65;}
.x-eagle-batch-filters{display:flex;flex-wrap:wrap;gap:8px 12px;margin-bottom:10px;}
.x-eagle-batch-filter{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:rgba(255,255,255,0.78);cursor:pointer;}
.x-eagle-batch-filter input{accent-color:#1d9bf0;}
.x-eagle-batch-stats{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px 8px;font-size:11.5px;color:rgba(255,255,255,0.58);margin:0 0 8px;}
.x-eagle-batch-stats strong{color:#fff;font-weight:600;}
.x-eagle-batch-all{display:inline-flex;align-items:center;gap:5px;flex-shrink:0;font-size:11px;color:rgba(255,255,255,0.65);cursor:pointer;}
.x-eagle-batch-all input{accent-color:#1d9bf0;}
.x-eagle-batch-list{display:flex;flex-direction:column;gap:8px;max-height:320px;overflow-y:auto;padding-right:2px;margin-bottom:10px;}
.x-eagle-batch-item{display:flex;align-items:center;gap:8px;padding:8px;border:1px solid rgba(255,255,255,0.08);border-radius:10px;background:rgba(255,255,255,0.035);}
.x-eagle-batch-check{flex:0 0 auto;accent-color:#1d9bf0;cursor:pointer;}
.x-eagle-batch-thumb-wrap{flex:0 0 auto;width:56px;height:56px;border-radius:8px;overflow:hidden;background:rgba(255,255,255,0.08);display:flex;align-items:center;justify-content:center;color:rgba(255,255,255,0.4);font-size:10px;}
.x-eagle-batch-thumb{width:100%;height:100%;object-fit:cover;display:block;}
.x-eagle-batch-body{flex:1;min-width:0;}
.x-eagle-batch-text{font-size:12px;line-height:1.4;color:rgba(255,255,255,0.9);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;}
.x-eagle-batch-meta{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-top:5px;font-size:10.5px;color:rgba(255,255,255,0.48);}
.x-eagle-batch-badge{display:inline-flex;padding:1px 6px;border-radius:999px;background:rgba(255,255,255,0.08);color:rgba(255,255,255,0.6);}
  .x-eagle-batch-badge-pushed{background:rgba(0,186,124,0.16);color:#58d8a6;}
  .x-eagle-batch-badge-partial{background:rgba(255,176,32,0.16);color:#ffcc66;}
.x-eagle-batch-row-btn{flex:0 0 auto;padding:5px 8px;border-radius:14px;border:1px solid rgba(29,155,240,0.5);background:rgba(29,155,240,0.12);color:#9fd7ff;font-size:11px;cursor:pointer;white-space:nowrap;}
.x-eagle-batch-row-btn:hover{background:rgba(29,155,240,0.24);color:#fff;}
.x-eagle-batch-row-btn:disabled{opacity:0.45;cursor:not-allowed;}
.x-eagle-batch-jump-btn{border-color:rgba(255,255,255,0.18);background:rgba(255,255,255,0.06);color:#cbd5e1;}
.x-eagle-batch-jump-btn:hover{background:rgba(255,255,255,0.14);color:#fff;}
@keyframes x-eagle-jump-pulse{0%{box-shadow:0 0 0 0 rgba(29,155,240,0.65);}100%{box-shadow:0 0 0 14px rgba(29,155,240,0);}}
article.x-eagle-jump-focus{outline:2px solid rgba(29,155,240,0.9);outline-offset:2px;border-radius:12px;animation:x-eagle-jump-pulse 1.2s ease-out 2;}
  .x-eagle-batch-footer{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px;}
  .x-eagle-batch-footer .x-eagle-primary{flex:1 1 auto;}
  .x-eagle-batch-stop{flex:0 0 auto;min-width:auto;}
  .x-eagle-batch-pause{flex:0 0 auto;min-width:auto;}
.x-eagle-batch-progress{min-height:16px;margin-top:7px;font-size:10.5px;line-height:1.5;color:rgba(255,255,255,0.55);white-space:pre-wrap;}
`;
    document.head.appendChild(style);
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 6. Toast                                                   ║
  // ╚════════════════════════════════════════════════════════════╝

  let toastEl = null;
  let toastTimer = null;
  const showToast = (message, duration) => {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'x-eagle-toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    requestAnimationFrame(() => toastEl.classList.add('x-eagle-toast-show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.classList.remove('x-eagle-toast-show');
    }, duration || 5000);
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 7. 目录 / 标签选择弹层                                      ║
  // ╚════════════════════════════════════════════════════════════╝

  /**
   * 摊平成「父级 › 自身」的完整路径行，只给搜索用：搜索必须忽略折叠状态，
   * 否则用户收起来的分支里明明有目标夹却搜不到。
   */
  const flattenFoldersWithPath = (nodes, depth, parents, out) => {
    const list = out || [];
    (Array.isArray(nodes) ? nodes : []).forEach((node) => {
      const chain = (parents || []).concat(node.name || '(未命名)');
      list.push({ id: node.id, name: node.name || '(未命名)', depth: depth || 0, path: chain.join(' › ') });
      flattenFoldersWithPath(node.children, (depth || 0) + 1, chain, list);
    });
    return list;
  };

  const SPLIT_PATTERN = /[,，、;；\n\r]+/;

  /**
   * 打开 Eagle 选择弹层（暂选 + 保存两段式，与小红书 1.3.1 起一致）
   * options: { mode: 'tag' | 'folder', onChange: (patch) => void }
   */
  const openEaglePicker = (options) => {
    const settings = options || {};
    const mode = settings.mode === 'folder' ? 'folder' : 'tag';
    const isFolder = mode === 'folder';
    if (document.getElementById('x-eagle-picker-root')) return;

    const root = document.createElement('div');
    root.id = 'x-eagle-picker-root';
    const overlay = document.createElement('div');
    overlay.className = 'x-eagle-overlay';
    const panel = document.createElement('div');
    panel.className = 'x-eagle-panel';
    root.appendChild(overlay);
    overlay.appendChild(panel);
    document.body.appendChild(root);

    const close = () => {
      root.remove();
      document.removeEventListener('keydown', onKeyDown, true);
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);

    // 弹层内部的选中状态（手动新增的标签要立刻可见）
    let localTags = Array.isArray(config.tags) ? [...config.tags] : [];
    let localFolderId = String(config.folderId || '');
    let localFolderName = String(config.folderName || '');
    let keyword = '';
    // 折叠状态：存「被收起」的文件夹 id。默认只留一级，深层靠搜索直接定位。
    const collapsedFolders = new Set();
    let folders = [];
    let tags = [];
    let loading = true;
    let loadError = '';

    // 选择只改弹层内的临时状态，点「保存」才写回配置——避免手滑点一下就改了推送目标
    const emitTags = (next) => {
      localTags = next;
    };
    const emitFolder = (id, name) => {
      localFolderId = id;
      localFolderName = name;
    };
    const commitSelection = () => {
      if (typeof settings.onChange === 'function') {
        if (isFolder) {
          settings.onChange({ folder_id: localFolderId, folder_name: localFolderId ? (localFolderName || '') : '' });
        } else {
          settings.onChange({ tags: localTags.slice() });
        }
      }
      close();
    };

    const head = document.createElement('div');
    head.className = 'x-eagle-panel-head';
    const search = document.createElement('input');
    search.className = 'x-eagle-search';
    search.placeholder = isFolder ? '搜索文件夹...' : '搜索标签...';
    const escBtn = document.createElement('button');
    escBtn.type = 'button';
    escBtn.className = 'x-eagle-panel-esc';
    escBtn.textContent = 'Esc 关闭';
    escBtn.title = '关闭并放弃本次选择';
    escBtn.addEventListener('click', () => close());
    head.appendChild(search);
    let expandBtn = null;
    if (isFolder) {
      expandBtn = document.createElement('button');
      expandBtn.type = 'button';
      expandBtn.className = 'x-eagle-flat';
      expandBtn.textContent = '展开全部';
      head.appendChild(expandBtn);
    }
    head.appendChild(escBtn);
    panel.appendChild(head);

    const list = document.createElement('div');
    list.className = 'x-eagle-list' + (isFolder ? '' : ' x-eagle-list-two');
    panel.appendChild(list);

    let manualInput = null;
    if (!isFolder) {
      manualInput = document.createElement('input');
      manualInput.className = 'x-eagle-manual';
      manualInput.placeholder = '手动输入标签，逗号分隔，回车添加';
      panel.appendChild(manualInput);
    }

    const foot = document.createElement('div');
    foot.className = 'x-eagle-foot';
    const footLeft = document.createElement('span');
    footLeft.textContent = isFolder
      ? '单选：点名称选中，点 ▸/▾ 展开收起，搜索会穿透所有层级'
      : '可多选：点击切换；黄字为手动新增的标签';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'x-eagle-panel-save';
    saveBtn.textContent = '保存';
    saveBtn.addEventListener('click', () => commitSelection());
    const footRight = document.createElement('span');
    footRight.appendChild(saveBtn);
    foot.appendChild(footLeft);
    foot.appendChild(footRight);
    panel.appendChild(foot);

    const render = () => {
      list.innerHTML = '';
      if (loading) {
        const state = document.createElement('div');
        state.className = 'x-eagle-state-msg';
        state.textContent = '正在读取 Eagle...';
        list.appendChild(state);
        return;
      }
      if (loadError) {
        const state = document.createElement('div');
        state.className = 'x-eagle-state-msg';
        state.textContent = '读取失败：' + loadError;
        list.appendChild(state);
        return;
      }
      const keywordTrim = keyword.trim().toLowerCase();
      if (expandBtn) expandBtn.textContent = collapsedFolders.size > 0 ? '展开全部' : '只留一级';
      let rows = [];
      if (isFolder) {
        rows.push({ id: '', name: '（库根目录）', depth: 0 });
        if (keywordTrim) {
          flattenFoldersWithPath(folders, 0, []).forEach((row) => {
            if (`${row.name} ${row.path}`.toLowerCase().includes(keywordTrim)) rows.push(row);
          });
        } else {
          const walk = (nodes, depth) => {
            (Array.isArray(nodes) ? nodes : []).forEach((node) => {
              const hasKids = Array.isArray(node.children) && node.children.length > 0;
              const collapsed = collapsedFolders.has(node.id);
              rows.push({ id: node.id, name: node.name || '(未命名)', depth, hasKids, collapsed });
              if (hasKids && !collapsed) walk(node.children, depth + 1);
            });
          };
          walk(folders, 0);
        }
      } else {
        const manualTags = localTags.filter((name) => !tags.includes(name));
        const merged = manualTags.concat(tags);
        rows = (keywordTrim ? merged.filter((name) => name.toLowerCase().includes(keywordTrim)) : merged)
          .map((name) => ({ id: name, name, depth: 0 }));
      }
      if (rows.length === 0) {
        const state = document.createElement('div');
        state.className = 'x-eagle-state-msg';
        state.textContent = '没有匹配项';
        list.appendChild(state);
        return;
      }
      rows.forEach((row) => {
        const item = document.createElement('div');
        const active = isFolder ? localFolderId === row.id : localTags.includes(row.name);
        const manual = !isFolder && !tags.includes(row.name);
        item.className = 'x-eagle-item' + (active ? ' x-eagle-item-active' : '') + (manual ? ' x-eagle-item-manual' : '');
        if (isFolder && row.depth > 0) item.style.paddingLeft = 8 + row.depth * 14 + 'px';
        if (isFolder && row.id) {
          const caret = document.createElement('span');
          if (row.hasKids) {
            caret.className = 'x-eagle-caret';
            caret.textContent = row.collapsed ? '▸' : '▾';
            caret.title = row.collapsed ? '展开子文件夹' : '收起子文件夹';
            caret.addEventListener('click', (ev) => {
              ev.stopPropagation();
              if (collapsedFolders.has(row.id)) collapsedFolders.delete(row.id);
              else collapsedFolders.add(row.id);
              render();
            });
          } else {
            caret.className = 'x-eagle-caret x-eagle-caret-empty';
            caret.textContent = '·';
          }
          item.appendChild(caret);
        }
        const label = document.createElement('span');
        label.className = 'x-eagle-item-label';
        label.textContent = row.path || row.name;
        item.appendChild(label);
        item.addEventListener('click', () => {
          if (isFolder) {
            emitFolder(row.id, row.id ? row.name : '');
          } else {
            const next = localTags.includes(row.name)
              ? localTags.filter((name) => name !== row.name)
              : localTags.concat([row.name]);
            emitTags(next);
          }
          render();
        });
        list.appendChild(item);
      });
    };

    const resetCollapsed = () => {
      // 默认只留一级：有子级且不在根层的夹都收起来
      collapsedFolders.clear();
      const walk = (nodes, depth) => {
        (Array.isArray(nodes) ? nodes : []).forEach((node) => {
          if (depth >= 1 && Array.isArray(node.children) && node.children.length > 0) collapsedFolders.add(node.id);
          walk(node.children, depth + 1);
        });
      };
      walk(folders, 0);
    };
    if (expandBtn) {
      expandBtn.addEventListener('click', () => {
        if (collapsedFolders.size > 0) collapsedFolders.clear();
        else resetCollapsed();
        render();
      });
    }

    search.addEventListener('input', () => {
      keyword = search.value;
      render();
    });

    if (manualInput) {
      manualInput.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        const parts = String(manualInput.value || '').split(SPLIT_PATTERN).map((piece) => piece.trim()).filter(Boolean);
        if (parts.length === 0) return;
        emitTags(Array.from(new Set(localTags.concat(parts))));
        manualInput.value = '';
        render();
      });
    }

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) close();
    });

    render();
    Promise.all([eagle.getFolders(), eagle.getTags()])
      .then((result) => {
        folders = result[0];
        tags = result[1];
        loading = false;
        loadError = '';
        resetCollapsed();
        render();
      })
      .catch((err) => {
        loading = false;
        loadError = String((err && err.message) || err);
        render();
      });
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 8. 设置面板                                                ║
  // ╚════════════════════════════════════════════════════════════╝

  const syncBatchDisabledClass = () => {
    document.documentElement.classList.toggle('x-eagle-batch-disabled', config.batchPush === false);
  };

  const openSettings = () => {
    if (document.getElementById('x-eagle-settings-root')) return;
    const root = document.createElement('div');
    root.id = 'x-eagle-settings-root';
    const overlay = document.createElement('div');
    overlay.className = 'x-eagle-modal';
    const box = document.createElement('div');
    box.className = 'x-eagle-modal-box';
    overlay.appendChild(box);
    root.appendChild(overlay);
    document.body.appendChild(root);

    const close = () => {
      root.remove();
      document.removeEventListener('keydown', onKeyDown, true);
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);

    const head = document.createElement('div');
    head.className = 'x-eagle-modal-head';
    const headText = document.createElement('span');
    headText.textContent = 'X 推送eagle 设置';
    head.appendChild(headText);
    box.appendChild(head);

    const body = document.createElement('div');
    body.className = 'x-eagle-modal-body';
    box.appendChild(body);

    const tabBar = document.createElement('div');
    tabBar.className = 'x-eagle-tabs';
    body.appendChild(tabBar);
    const pageGeneral = document.createElement('div');
    const pageBatch = document.createElement('div');
    body.appendChild(pageGeneral);
    body.appendChild(pageBatch);
    let activePage = pageGeneral;
    const settingsTabs = [];
    const setSettingsTab = (tab) => {
      const isBatch = tab === 'batch';
      pageGeneral.style.display = isBatch ? 'none' : '';
      pageBatch.style.display = isBatch ? '' : 'none';
      settingsTabs.forEach(([key, btn]) => {
        btn.classList.toggle('x-eagle-tab-on', key === tab);
      });
    };
    [['general', '通用设置'], ['batch', '批量推送']].forEach(([key, label]) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'x-eagle-tab';
      btn.textContent = label;
      btn.addEventListener('click', () => setSettingsTab(key));
      tabBar.appendChild(btn);
      settingsTabs.push([key, btn]);
    });
    setSettingsTab('general');

    const addField = (labelText, node) => {
      const field = document.createElement('div');
      field.className = 'x-eagle-field';
      const label = document.createElement('span');
      label.className = 'x-eagle-field-label';
      label.textContent = labelText;
      field.appendChild(label);
      field.appendChild(node);
      activePage.appendChild(field);
      return field;
    };
    const addHint = (text) => {
      const hint = document.createElement('div');
      hint.className = 'x-eagle-hint';
      hint.textContent = text;
      activePage.appendChild(hint);
      return hint;
    };
    const makeCheck = (labelText, checked, onToggle) => {
      const wrap = document.createElement('label');
      wrap.className = 'x-eagle-check';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = checked;
      input.addEventListener('change', () => {
        onToggle(input.checked);
        // 勾选即生效并落盘。原来只改内存，关掉设置面板就丢了。
        saveConfig();
      });
      const text = document.createElement('span');
      text.textContent = labelText;
      wrap.appendChild(input);
      wrap.appendChild(text);
      return wrap;
    };
    const makeSecretInput = (value, placeholder) => {
      const wrap = document.createElement('div');
      wrap.className = 'x-eagle-secret';
      const input = document.createElement('input');
      input.className = 'x-eagle-input';
      input.type = 'password';
      input.value = value || '';
      input.placeholder = placeholder || '';
      input.autocomplete = 'new-password';
      input.spellcheck = false;
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'x-eagle-secret-toggle';
      toggle.textContent = '显示';
      toggle.setAttribute('aria-label', '显示或隐藏令牌');
      toggle.addEventListener('click', () => {
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        toggle.textContent = show ? '隐藏' : '显示';
      });
      wrap.appendChild(input);
      wrap.appendChild(toggle);
      return wrap;
    };
    let syncBridgeSettingsVisibility = null;
    let pendingDownloadBridge = config.downloadBridge === true;
    // 推送方式只在点击「保存」时落盘；仅打开面板试填地址或点取消不会切走默认直推。
    const bridgeModeWrap = document.createElement('label');
    bridgeModeWrap.className = 'x-eagle-check';
    const bridgeModeInput = document.createElement('input');
    bridgeModeInput.type = 'checkbox';
    bridgeModeInput.checked = pendingDownloadBridge;
    bridgeModeInput.addEventListener('change', () => {
      pendingDownloadBridge = bridgeModeInput.checked === true;
      if (syncBridgeSettingsVisibility) syncBridgeSettingsVisibility();
    });
    const bridgeModeText = document.createElement('span');
    bridgeModeText.textContent = '启用 Eagle 下载桥模式（实验性，需先安装并启用下载桥插件）';
    bridgeModeWrap.appendChild(bridgeModeInput);
    bridgeModeWrap.appendChild(bridgeModeText);
    addField('推送方式', bridgeModeWrap);

    const urlInput = document.createElement('input');
    urlInput.className = 'x-eagle-input';
    urlInput.value = config.eagleURL || DEFAULT_CONFIG.eagleURL;
    urlInput.placeholder = DEFAULT_CONFIG.eagleURL;
    const urlField = addField('Eagle 地址', urlInput);

    const tokenWrap = makeSecretInput(config.eagleToken || '', '本机使用留空即可');
    const tokenInput = tokenWrap.querySelector('input');
    const tokenField = addField('Eagle Token', tokenWrap);
    const directHint = addHint('当前为直推模式：点击「保存」仍使用上面的 Eagle 地址 / Token 与 41595 接口；下载桥配置不会覆盖它。');

    const bridgeURLInput = document.createElement('input');
    bridgeURLInput.className = 'x-eagle-input';
    bridgeURLInput.value = config.bridgeURL || DEFAULT_CONFIG.bridgeURL;
    bridgeURLInput.placeholder = DEFAULT_CONFIG.bridgeURL;
    bridgeURLInput.spellcheck = false;
    const bridgeURLField = addField('下载桥地址', bridgeURLInput);

    const bridgeTokenWrap = makeSecretInput(config.bridgeToken || '', '填写下载桥插件生成的访问令牌');
    const bridgeTokenInput = bridgeTokenWrap.querySelector('input');
    const bridgeTokenField = addField('下载桥令牌', bridgeTokenWrap);

    const bridgeTimeoutInput = document.createElement('input');
    bridgeTimeoutInput.className = 'x-eagle-input';
    bridgeTimeoutInput.type = 'number';
    bridgeTimeoutInput.min = '10';
    bridgeTimeoutInput.max = '3600';
    bridgeTimeoutInput.step = '1';
    bridgeTimeoutInput.value = String(normalizeBridgeTimeoutSeconds(config.bridgeTimeoutSeconds));
    const bridgeTimeoutField = addField('下载桥超时（秒）', bridgeTimeoutInput);
    const bridgeHint = addHint('当前为下载桥模式：只使用上面的下载桥地址 / 令牌，不读取或修改 Eagle 直推地址和 Token。脚本逐个提交给 Eagle 下载桥插件并轮询；只有插件确认「已入库（done）」才记成功。等待超过设定秒数（10–3600）会明确报未完成，不会误报成功。');
    const bridgeProxyHint = addHint('代理配置注意：47831 是下载桥的本地代理端口，只能在安装插件的这一套 Eagle 设置中配置一次；代理仅对插件下载生效，不会接管其他应用的网络。请勿在直推 Eagle 或浏览器中重复配置同一代理。');
    const bridgeToggle = () => {
      const enabled = pendingDownloadBridge === true;
      urlField.style.display = enabled ? 'none' : '';
      tokenField.style.display = enabled ? 'none' : '';
      directHint.style.display = enabled ? 'none' : '';
      [bridgeURLField, bridgeTokenField, bridgeTimeoutField, bridgeHint, bridgeProxyHint].forEach((node) => {
        node.style.display = enabled ? '' : 'none';
      });
    };
    syncBridgeSettingsVisibility = bridgeToggle;
    bridgeToggle();

    const fieldsInput = document.createElement('input');
    fieldsInput.className = 'x-eagle-input';
    fieldsInput.value = (config.filenameFields || []).join(',');
    addField('文件名格式', fieldsInput);
    addHint('可用字段：' + NAME_FIELDS.join('、') + '（用英文逗号分隔，按顺序拼接）');

    const pushShortcut = document.createElement('input');
    pushShortcut.className = 'x-eagle-input';
    pushShortcut.value = config.shortcutPush || 's';
    pushShortcut.placeholder = 'S / Ctrl+Shift+S';
    addField('推送快捷键', pushShortcut);

    addHint('「目录」选中的文件夹就是推送目标：不勾「作者名为文件夹」时素材直接进这个文件夹，勾了则在它下面按作者名找/建子文件夹。想按平台分开就选到对应平台的文件夹（如「图片/X」），脚本不会再自动猜测平台。');

    // 作者名文件夹用哪个名字（三选一）
    const folderNameSelect = document.createElement('select');
    folderNameSelect.className = 'x-eagle-input';
    [
      ['display', '作者昵称'],
      ['handle', '账号'],
      ['both', '昵称@账号']
    ].forEach(([value, label]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      folderNameSelect.appendChild(option);
    });
    folderNameSelect.value = ['display', 'handle', 'both'].includes(config.authorFolderName) ? config.authorFolderName : 'display';
    folderNameSelect.addEventListener('change', () => {
      config.authorFolderName = folderNameSelect.value;
      saveConfig();
    });
    addField('作者名文件夹命名', folderNameSelect);
    addHint('仅勾选「作者名为文件夹」时生效；没有昵称时自动退回账号名。');

    const switchRow = document.createElement('div');
    // 勾选项竖排一行一个（与小红书 1.3.1 起一致）
    switchRow.className = 'x-eagle-checks';
    switchRow.appendChild(makeCheck('启用快捷键', config.enableShortcuts !== false, (value) => {
      config.enableShortcuts = value;
      registerHotkeys();
    }));
    switchRow.appendChild(makeCheck('跳过已存在的素材', config.skipExisting !== false, (value) => {
      config.skipExisting = value;
    }));
    switchRow.appendChild(makeCheck('浏览器并发预取图片（按顺序入库更快）', config.prefetchImages !== false, (value) => {
      config.prefetchImages = value;
    }));
    switchRow.appendChild(makeCheck('作者名为标签（推送时带上作者 @handle）', config.authorAsTag === true, (value) => {
      config.authorAsTag = value;
    }));
    switchRow.appendChild(makeCheck('作者名为文件夹（没有则自动创建）', config.authorAsFolder === true, (value) => {
      config.authorAsFolder = value;
    }));
    switchRow.appendChild(makeCheck('已推送徽标（推过的作品按钮变绿并标「已推」）', config.pushedBadge !== false, (value) => {
      config.pushedBadge = value;
      document.querySelectorAll('.x-eagle-inline[data-xeagle-tweetid]').forEach((el) => {
        const pushed = loadPushedIds().has(String(el.dataset.xeagleTweetid));
        el.classList.toggle('x-eagle-inline-pushed', value && pushed);
      });
    }));
    activePage.appendChild(switchRow);

    const imageFormat = document.createElement('select');
    imageFormat.className = 'x-eagle-input';
    [['orig', '原格式（原图）'], ['jpeg', 'JPEG'], ['png', 'PNG'], ['webp', 'WebP']].forEach((pair) => {
      const option = document.createElement('option');
      option.value = pair[0];
      option.textContent = pair[1];
      if (String(config.imageFormat || 'orig').toLowerCase() === pair[0]) option.selected = true;
      imageFormat.appendChild(option);
    });
    addField('图片格式', imageFormat);
    addHint('X 图片走 pbs.twimg.com 的参数化取图（name=orig 恒为原图档）；GIF 恒用原格式，转码会变静图。视频走 video.twimg.com 的直链，档位取 bitrate 最高的 mp4。不选择标签时，素材不会写入任何标签。');
    addHint('「浏览器并发预取图片」默认开启：最多同时预取 4 张原图，仍按推文和媒体顺序逐张交给 Eagle 入库；某张预取失败会自动回退 Eagle 原下载。关闭后恢复由 Eagle 逐张下载。');

    activePage = pageBatch;
    const jumpUnloadedSelect = document.createElement('select');
    jumpUnloadedSelect.className = 'x-eagle-input';
    JUMP_UNLOADED_OPTIONS.forEach((optionInfo) => {
      const option = document.createElement('option');
      option.value = optionInfo.value;
      option.textContent = optionInfo.label;
      if (config.jumpUnloadedMode === optionInfo.value) option.selected = true;
      jumpUnloadedSelect.appendChild(option);
    });
    jumpUnloadedSelect.addEventListener('change', () => {
      config.jumpUnloadedMode = jumpUnloadedSelect.value === 'newTab' ? 'newTab' : 'load';
      saveConfig();
      updateBatchFooter();
    });
    addField('未在当前页面加载的推文', jumpUnloadedSelect);
    addHint('「加载到目标再跳转」（默认）：自动沿时间线滚动，等目标推文真正出现后再高亮定位，不打开详情页；若到达尽头或页面停止加载仍找不到目标，会提示失败并留在原页面。「在新标签页打开尚未加载的推文」：直接打开目标详情页，保留当前列表。已加载在页面中的推文始终直接滚动高亮。');

    const batchChecks = document.createElement('div');
    batchChecks.className = 'x-eagle-checks';
    batchChecks.appendChild(makeCheck('开启批量推送（时间线勾选圆点、推送已选中按钮、批量推送页签）', config.batchPush !== false, (value) => {
      config.batchPush = value;
      syncBatchDisabledClass();
      if (!value && panelTab === 'batch') panelTab = 'single';
      if (panelOpen) {
        renderPanel();
        applyCardPosition();
      }
      if (value) scheduleInlineScan();
    }));
    batchChecks.appendChild(makeCheck('跳转到未推送时跳过图片', config.jumpSkipImages === true, (value) => {
      config.jumpSkipImages = value;
      if (panelOpen) {
        renderPanel();
        applyCardPosition();
      }
    }));
    batchChecks.appendChild(makeCheck('跳转到未推送时跳过视频', config.jumpSkipVideos === true, (value) => {
      config.jumpSkipVideos = value;
      if (panelOpen) {
        renderPanel();
        applyCardPosition();
      }
    }));
    batchChecks.appendChild(makeCheck('跳转到未推送时不向上跳转', config.jumpNoUp === true, (value) => {
      config.jumpNoUp = value;
      if (panelOpen) {
        renderPanel();
        applyCardPosition();
      }
    }));
    activePage.appendChild(batchChecks);
    addHint('「开启批量推送」关闭后，时间线作品左侧的勾选圆点、面板的「推送已选中」按钮和「批量推送」页签都会隐藏；重新打开后自动恢复。');
    addHint('「跳转到未推送」在作者主页的批量推送页签中使用：勾选跳过图片 / 跳过视频后只定位不含对应媒体的未推送推文；勾选不向上跳转后只向当前位置下方查找，不再绕回列表上方。');

    const foot = document.createElement('div');
    foot.className = 'x-eagle-modal-foot';
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'x-eagle-btn';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', close);
    const saveBtn = document.createElement('button');
    saveBtn.className = 'x-eagle-btn-main';
    saveBtn.textContent = '保存';
    saveBtn.addEventListener('click', () => {
      const url = urlInput.value.trim() || DEFAULT_CONFIG.eagleURL;
      if (url !== eagle.baseURL) {
        eagle.baseURL = url.replace(/\/+$/, '');
        eagle.apiStyle = null;
        eagle.folderTree = null;
        eagle.tagNames = null;
      }
      config.eagleURL = url;
      config.eagleToken = tokenInput.value.trim();
      config.downloadBridge = bridgeModeInput.checked === true;
      config.bridgeURL = bridgeURLInput.value.trim() || DEFAULT_CONFIG.bridgeURL;
      config.bridgeToken = bridgeTokenInput.value.trim();
      config.bridgeTimeoutSeconds = normalizeBridgeTimeoutSeconds(bridgeTimeoutInput.value);
      config.shortcutPush = pushShortcut.value.trim() || 's';
      config.imageFormat = imageFormat.value || 'orig';
      const fields = fieldsInput.value.split(/[,，]/).map((item) => item.trim()).filter((item) => NAME_FIELDS.includes(item));
      config.filenameFields = fields.length > 0 ? fields : [...DEFAULT_CONFIG.filenameFields];
      saveConfig();
      registerHotkeys();
      renderPanel();
      showToast('设置已保存');
      close();
    });
    foot.appendChild(cancelBtn);
    foot.appendChild(saveBtn);
    box.appendChild(foot);

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) close();
    });
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 8.5 详细信息弹窗                                           ║
  // ╚════════════════════════════════════════════════════════════╝

  const copyText = (text) => {
    const value = String(text || '');
    if (!value) return;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      showToast('已复制到剪贴板', 1800);
    };
    const fallback = () => {
      if (settled) return;
      fallbackCopy(value, done);
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(done).catch(fallback);
        // 某些环境下 clipboard 的 Promise 会长时间不 resolve，超时就走 execCommand 兜底
        setTimeout(fallback, 400);
        return;
      }
    } catch (err) {
      log.debug('clipboard failed', err);
    }
    fallback();
  };

  const fallbackCopy = (value, done) => {
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      if (typeof done === 'function') done();
    } catch (err) {
      log.warn('copy failed', err);
    }
  };

  const openDetail = () => {
    if (document.getElementById('x-eagle-detail-root')) return;
    const tweet = getCurrentTweet(true);
    const root = document.createElement('div');
    root.id = 'x-eagle-detail-root';
    const overlay = document.createElement('div');
    overlay.className = 'x-eagle-modal';
    const box = document.createElement('div');
    box.className = 'x-eagle-modal-box';
    overlay.appendChild(box);
    root.appendChild(overlay);
    document.body.appendChild(root);

    const close = () => {
      root.remove();
      document.removeEventListener('keydown', onKeyDown, true);
    };
    const onKeyDown = (ev) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);

    const head = document.createElement('div');
    head.className = 'x-eagle-modal-head';
    const headText = document.createElement('span');
    headText.textContent = '作品详细信息';
    head.appendChild(headText);
    box.appendChild(head);

    const body = document.createElement('div');
    body.className = 'x-eagle-modal-body';
    box.appendChild(body);

    const addSection = (title) => {
      const el = document.createElement('div');
      el.className = 'x-eagle-section';
      el.textContent = title;
      body.appendChild(el);
    };
    const addKV = (label, value) => {
      const row = document.createElement('div');
      row.className = 'x-eagle-kv';
      const left = document.createElement('div');
      left.className = 'x-eagle-kv-label';
      left.textContent = label;
      const right = document.createElement('div');
      right.className = 'x-eagle-kv-value';
      const text = value === undefined || value === null || value === '' ? '-' : String(value);
      right.textContent = text;
      row.appendChild(left);
      row.appendChild(right);
      body.appendChild(row);
      return row;
    };

    let mediaDetails = [];
    if (!tweet) {
      const empty = document.createElement('div');
      empty.className = 'x-eagle-state-msg';
      empty.textContent = getCurrentTweetId()
        ? '没读到作品数据，请刷新页面后重试'
        : '请打开一个作品详情页（地址栏含 /status/）再查看详细信息';
      body.appendChild(empty);
    } else {
      mediaDetails = buildMediaDetails(tweet);
      const isVideo = isVideoTweet(tweet);
      const mediaCount = Array.isArray(tweet.media) ? tweet.media.length : 0;
      const counts = tweet.counts || {};
      const handle = tweetAuthor(tweet);
      const display = tweetDisplayName(tweet);

      addSection('基本信息');
      addKV('正文首行', tweetTitle(tweet));
      addKV('作品ID', getTweetId(tweet));
      addKV('类型', mediaCount === 0 ? '文字' : (isVideo ? (String(tweet.media[0]?.type) === 'animated_gif' ? 'GIF' : `视频`) : `图集（${mediaCount} 张）`));
      addKV('作者', handle ? `${display ? display + ' ' : ''}(@${handle})` : '');
      addKV('发布时间', tweet.createdAt || '');
      if (tweet.isRetweet && tweet.retweetOf) addKV('转发自', '@' + tweet.retweetOf);
      addKV('标签', tweetHashtags(tweet).length > 0 ? tweetHashtags(tweet).map((tag) => `#${tag}`).join(' ') : '');
      addKV('赞 / 收藏 / 评论 / 转推', [counts.likes, counts.bookmarks, counts.replies, counts.retweets]
        .map((value) => (value === undefined || value === null || value === '' ? '-' : value)).join(' / '));
      addKV('浏览量', counts.views);
      addKV('描述', tweetDesc(tweet));
      const sizeList = mediaDetails.map((item) => item.label || formatSize(item.width, item.height)).filter(Boolean);
      const uniqueSizes = Array.from(new Set(sizeList));
      addKV('分辨率/宽高比', uniqueSizes.length === 0
        ? (mediaDetails.length > 0 && isVideo ? '视频直链未拿到（等页面数据或刷新）' : '数据里没有宽高信息')
        : uniqueSizes.join('；'));
      if (tweet.domOnly) addKV('数据来源', 'DOM 兜底（拦截缓存里还没有这件作品的完整数据；视频直链拿不到）');

      addSection('推送信息');
      addKV('文件名预览', buildBaseName(tweet));
      addKV('来源地址', buildWebsite(tweet));
      const pushTags = Array.isArray(config.tags) ? [...config.tags] : [];
      if (config.authorAsTag && handle && !pushTags.includes(handle)) pushTags.push(handle);
      addKV('将写入标签', pushTags.length > 0 ? pushTags.join('、') : '无（素材不带标签）');
      addKV('目标文件夹', config.authorAsFolder
        ? `${sanitizeName(authorFolderLabel(tweet), 60) || '作者名'}${config.folderName ? `（在 ${config.folderName} 下）` : '（在根目录下）'}`
        : (config.folderName || '根目录'));

      addSection(`媒体直链（${mediaDetails.length} 条）`);
      if (mediaDetails.length === 0) {
        addKV('提示', '没有解析到可用的图片/视频直链（视频需要等拦截缓存命中，刷新或滚动一次再试）');
      } else {
        mediaDetails.forEach((item, index) => {
          const url = item.url;
          const row = document.createElement('div');
          row.className = 'x-eagle-url-row';
          const idx = document.createElement('div');
          idx.className = 'x-eagle-url-index';
          idx.textContent = String(index + 1);
          const text = document.createElement('div');
          text.className = 'x-eagle-url-text';
          const size = item.label || formatSize(item.width, item.height);
          if (size) {
            const sizeTag = document.createElement('span');
            sizeTag.className = 'x-eagle-url-size';
            sizeTag.textContent = `[${size}] `;
            text.appendChild(sizeTag);
          }
          const urlSpan = document.createElement('span');
          urlSpan.textContent = url;
          text.appendChild(urlSpan);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'x-eagle-copy';
          btn.textContent = '复制';
          btn.addEventListener('click', () => copyText(url));
          row.appendChild(idx);
          row.appendChild(text);
          row.appendChild(btn);
          body.appendChild(row);
        });
      }
    }

    const foot = document.createElement('div');
    foot.className = 'x-eagle-modal-foot';
    if (mediaDetails.length > 1) {
      const copyAllBtn = document.createElement('button');
      copyAllBtn.className = 'x-eagle-btn';
      copyAllBtn.textContent = '复制全部直链';
      copyAllBtn.addEventListener('click', () => copyText(mediaDetails.map((item) => item.url).join('\n')));
      foot.appendChild(copyAllBtn);
    }
    if (tweet) {
      const copyJsonBtn = document.createElement('button');
      copyJsonBtn.className = 'x-eagle-btn';
      copyJsonBtn.textContent = '复制原始JSON';
      copyJsonBtn.addEventListener('click', () => {
        try {
          copyText(JSON.stringify(tweet, null, 2));
        } catch (err) {
          showToast('复制失败：' + ((err && err.message) || err));
        }
      });
      foot.appendChild(copyJsonBtn);
    }
    const closeBtn = document.createElement('button');
    closeBtn.className = 'x-eagle-btn-main';
    closeBtn.textContent = '关闭';
    closeBtn.addEventListener('click', close);
    foot.appendChild(closeBtn);
    box.appendChild(foot);

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) close();
    });
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 9. 推送 / 下载                                             ║
  // ╚════════════════════════════════════════════════════════════╝

  const buildTasks = (tweet) => {
    const urls = buildMediaUrls(tweet);
    if (urls.length === 0) return [];
    const baseName = buildBaseName(tweet);
    const website = buildWebsite(tweet);
    const annotation = buildAnnotation(tweet);
    const video = isVideoTweet(tweet);
    return urls.map((url, index) => {
      const suffix = urls.length > 1 ? `_${String(index + 1).padStart(2, '0')}` : '';
      const name = `${baseName}${suffix}`;
      return {
        url,
        name,
        website,
        annotation,
        fileType: video ? 'video' : 'image',
        index,
        dedupeTag: `x:${getTweetId(tweet)}:${index}:${video ? 'video' : 'image'}`
      };
    });
  };

  /**
   * 下载桥模式：逐个媒体提交并轮询到插件确认 done。只有 done 才计入已入库；
   * 不复用原直推的下载与入库确认。
   */
  const pushTweetViaBridgeSerial = async (tweet, options, tasks, tags, folders, preWarning) => {
    const opts = options || {};
    const silent = opts.silent === true;
    const total = tasks.length;
    let saved = 0;
    let skipped = 0;
    let failed = 0;
    let firstError = '';
    let processed = 0;
    let stopped = false;
    const committed = [];
    const skippedTasks = [];
    const errors = [];
    const warnings = preWarning ? [String(preWarning)] : [];
    const emitProgress = (bridgeInfo) => {
      if (typeof opts.onProgress !== 'function') return;
      try {
        const progress = { done: processed, total, saved, skipped, failed, stopped: false };
        if (bridgeInfo) progress.bridge = Object.assign({}, bridgeInfo);
        opts.onProgress(progress);
      } catch (err) {
        log.debug('bridge push progress failed', err);
      }
    };
    const showBridgeProgress = (info) => {
      if (silent) return;
      showToast(`正在通过下载桥推送到 Eagle（已完成 ${processed}/${total}，当前：${formatBridgeTaskProgress(info)}）...`, 60000);
    };
    if (!silent) showToast(`正在通过下载桥推送到 Eagle（0/${total}）...`, 60000);
    for (const task of tasks) {
      if (opts.isPaused) {
        await pauseWait({ isPaused: opts.isPaused, shouldStop: opts.shouldStop });
      }
      if (opts.shouldStop && opts.shouldStop()) {
        stopped = true;
        break;
      }
      let currentTask = null;
      let currentInfo = null;
      try {
        const invalid = validateBridgeTaskUrl(task && task.url);
        if (invalid) throw createBridgeError(`下载地址校验失败：${invalid.message}`, { code: invalid.code });
        let shouldSkip = false;
        if (config.skipExisting !== false) {
          try {
            shouldSkip = await eagle.findExisting(task, { fresh: true });
          } catch (err) {
            const warning = '原生 Eagle API 查重不可用，本次下载桥模式已跳过查重并继续推送（可能重复入库）';
            if (!warnings.includes(warning)) warnings.push(warning);
            log.warn(warning, { code: err && err.code, message: String((err && err.message) || err) });
          }
        }
        if (shouldSkip) {
          skipped += 1;
          skippedTasks.push(task);
        } else {
          const payload = buildBridgeTaskPayload(task, tags, folders);
          let state = await bridge.createTask(payload);
          currentTask = state;
          let cancelSettled = false;
          let cancelError = null;
          let importingNotice = false;
          const timeoutSeconds = normalizeBridgeTimeoutSeconds(config.bridgeTimeoutSeconds);
          const deadline = Date.now() + timeoutSeconds * 1000;
          for (;;) {
            const taskId = String(state.id || currentTask.id || '');
            const status = String(state.status || '').toLowerCase();
            const info = getBridgeTaskProgress(Object.assign({}, state, { id: taskId }));
            currentInfo = info;
            emitProgress(info);
            showBridgeProgress(info);
            if (status === 'done') {
              if (!state.itemId) {
                throw createBridgeError('下载桥把任务标记为 done，但没有返回 itemId，无法确认已入库；请查看插件状态和 Eagle 素材库', {
                  code: 'BRIDGE_BAD_RESPONSE', taskId, status
                });
              }
              saved += 1;
              committed.push(task);
              // 与直推一样，已入库后清该来源的查重缓存，允许用户下次重新触发检查。
              eagle.lookupCache.delete(eagle.normalizeUrl(task.website) || task.website);
              break;
            }
            if (status === 'failed') {
              const failure = state.error && typeof state.error === 'object' ? state.error : {};
              throw createBridgeError(`下载桥任务失败：${String(failure.message || '插件未提供失败详情')}`, {
                code: String(failure.code || 'BRIDGE_TASK_FAILED'), taskId, status
              });
            }
            if (status === 'canceled') {
              throw createBridgeError('下载桥任务已取消，素材未入库', { code: 'BRIDGE_TASK_CANCELED', taskId, status });
            }
            if (!['queued', 'downloading', 'importing'].includes(status)) {
              throw createBridgeError(`下载桥返回了无法识别的任务状态：${status || '(空)'}`, {
                code: 'BRIDGE_BAD_RESPONSE', taskId, status
              });
            }
            const stopNow = Boolean(opts.shouldStop && opts.shouldStop());
            if (stopNow) stopped = true;
            // 仅 queued/downloading 可请求取消。importing 已进入 Eagle 入库，等待真实结果，绝不误报取消。
            if (stopNow && !cancelSettled && (status === 'queued' || status === 'downloading')) {
              try {
                const cancelResult = await bridge.cancelTask(taskId);
                cancelSettled = true;
                if (cancelResult.notCancellable) {
                  log.warn('下载桥任务已进入入库阶段，无法取消，继续等待最终入库结果', { taskId });
                } else if (cancelResult.task) {
                  state = Object.assign({}, state, cancelResult.task, { id: taskId });
                  continue;
                } else {
                  state = Object.assign({}, state, { cancelRequested: true });
                  continue;
                }
              } catch (err) {
                cancelError = err;
                log.warn('下载桥取消请求失败，将在下一轮重试', { taskId, code: err && err.code, message: String((err && err.message) || err) });
              }
            }
            if (status === 'importing' && stopNow && !importingNotice) {
              importingNotice = true;
              log.info('下载桥任务正在入库，停止请求将等待真实入库结果', { taskId });
            }
            if (Date.now() >= deadline) {
              const cancelNote = cancelError ? `；停止时的取消请求也失败：${formatBridgeError(cancelError, taskId)}` : '';
              throw createBridgeError(`等待下载桥任务完成超时（已等待 ${timeoutSeconds} 秒，最后状态：${bridgeStatusLabel(status)}）。任务可能仍在 Eagle 中处理，请到 Eagle 下载桥面板查看；可调大脚本设置中的“下载桥超时”再试，重试前先确认插件任务以免重复推送${cancelNote}`, {
                code: 'BRIDGE_TIMEOUT', taskId, status
              });
            }
            await sleep(bridge.pollIntervalMs);
            state = await bridge.getTask(taskId);
          }
        }
      } catch (err) {
        failed += 1;
        const failure = formatBridgeError(err, currentTask && currentTask.id);
        firstError = firstError || failure;
        errors.push(failure);
        // 诊断日志只记录任务标识、错误码与消息，不输出令牌或请求头。
        log.error('bridge push failed', {
          taskId: (err && err.taskId) || (currentTask && currentTask.id) || undefined,
          code: (err && err.code) || 'BRIDGE_ERROR',
          message: String((err && err.message) || err)
        });
      }
      processed += 1;
      // 超时/网络故障时保留最后一次插件状态供界面展示，但 failed 已计入，绝不是成功。
      emitProgress(currentTask && currentInfo ? currentInfo : null);
    }
    const doneTasks = committed.concat(skippedTasks);
    if (doneTasks.length > 0) recordPushedTasks(tweet, doneTasks);
    if (!silent) {
      const parts = [];
      if (saved > 0) parts.push(`${saved} 成功`);
      if (skipped > 0) parts.push(`${skipped} 跳过`);
      if (failed > 0) parts.push(`${failed} 失败`);
      const summary = parts.length > 0 ? parts.join('，') : '未处理任何任务';
      const warningText = warnings.length > 0 ? `；提示：${warnings.join('；')}` : '';
      if (stopped) {
        showToast(`⚠️ 下载桥推送已停止：${summary}${failed > 0 ? `；${firstError || '未知原因'}` : ''}${warningText}`, 10000);
      } else if (failed > 0 && saved === 0) {
        showToast(`❌ 下载桥推送失败：${summary}；${firstError || '未知原因'}${warningText}`, 10000);
      } else if (failed > 0) {
        showToast(`⚠️ 下载桥部分完成：${summary}；失败原因：${firstError || '未知'}${warningText}`, 10000);
      } else {
        showToast(`✅ 下载桥处理完成：${summary}${warningText}`, 4000);
      }
    }
    return {
      ok: failed === 0 && !stopped, saved, skipped, failed, unconfirmed: 0, committed, doneTasks,
      stopped, processed, total, bridge: true, firstError, errors, warnings
    };
  };

  /**
   * 下载桥模式（插件 0.3.0+）：同一推文的媒体整批提交，由插件并行下载、
   * 严格按提交顺序写入 Eagle；脚本并发轮询，所有任务均确认 done 才算成功。
   * 旧插件没有批量接口时退回原串行流程，原有直推模式不受影响。
   */
  const pushTweetViaBridge = async (tweet, options, tasks, tags, folders, preWarning) => {
    const opts = options || {};
    const silent = opts.silent === true;
    const total = tasks.length;
    const outcomes = new Array(total);
    let saved = 0;
    let skipped = 0;
    let failed = 0;
    let firstError = '';
    let processed = 0;
    let stopped = false;
    const errors = [];
    const warnings = preWarning ? [String(preWarning)] : [];
    const emitProgress = (bridgeInfo) => {
      if (typeof opts.onProgress !== 'function') return;
      try {
        const progress = { done: processed, total, saved, skipped, failed, stopped: false };
        if (bridgeInfo) progress.bridge = Object.assign({}, bridgeInfo);
        opts.onProgress(progress);
      } catch (err) {
        log.debug('bridge push progress failed', err);
      }
    };
    const showBridgeProgress = (info) => {
      if (silent) return;
      showToast(`正在通过下载桥推送到 Eagle（已完成 ${processed}/${total}，当前：${formatBridgeTaskProgress(info)}）...`, 60000);
    };
    const serializeFailure = (err, taskId) => {
      const failure = formatBridgeError(err, taskId);
      firstError = firstError || failure;
      errors.push(failure);
      log.error('bridge push failed', {
        taskId: (err && err.taskId) || taskId || undefined,
        code: (err && err.code) || 'BRIDGE_ERROR',
        message: String((err && err.message) || err)
      });
    };
    const finish = () => {
      const committed = outcomes.filter((outcome) => outcome && outcome.type === 'saved').map((outcome) => outcome.task);
      const skippedTasks = outcomes.filter((outcome) => outcome && outcome.type === 'skipped').map((outcome) => outcome.task);
      const doneTasks = committed.concat(skippedTasks);
      if (doneTasks.length > 0) recordPushedTasks(tweet, doneTasks);
      if (!silent) {
        const parts = [];
        if (saved > 0) parts.push(`${saved} 成功`);
        if (skipped > 0) parts.push(`${skipped} 跳过`);
        if (failed > 0) parts.push(`${failed} 失败`);
        const summary = parts.length > 0 ? parts.join('，') : '未处理任何任务';
        const warningText = warnings.length > 0 ? `；提示：${warnings.join('；')}` : '';
        if (stopped) {
          showToast(`⚠️ 下载桥推送已停止：${summary}${failed > 0 ? `；${firstError || '未知原因'}` : ''}${warningText}`, 10000);
        } else if (failed > 0 && saved === 0) {
          showToast(`❌ 下载桥推送失败：${summary}；${firstError || '未知原因'}${warningText}`, 10000);
        } else if (failed > 0) {
          showToast(`⚠️ 下载桥部分完成：${summary}；失败原因：${firstError || '未知'}${warningText}`, 10000);
        } else {
          showToast(`✅ 下载桥处理完成：${summary}${warningText}`, 4000);
        }
      }
      return {
        ok: failed === 0 && !stopped, saved, skipped, failed, unconfirmed: 0, committed, doneTasks,
        stopped, processed, total, bridge: true, firstError, errors, warnings
      };
    };
    // 不合法地址沿用逐条校验与失败统计，不在脚本里重复实现直推/串行的错误规则。
    if (tasks.some((task) => validateBridgeTaskUrl(task && task.url))) {
      return pushTweetViaBridgeSerial(tweet, options, tasks, tags, folders, preWarning);
    }
    if (!silent) showToast(`正在通过下载桥推送到 Eagle（0/${total}）...`, 60000);
    const entries = [];
    for (let taskIndex = 0; taskIndex < total; taskIndex++) {
      const task = tasks[taskIndex];
      if (opts.isPaused) {
        await pauseWait({ isPaused: opts.isPaused, shouldStop: opts.shouldStop });
      }
      if (opts.shouldStop && opts.shouldStop()) {
        stopped = true;
        break;
      }
      let shouldSkip = false;
      if (config.skipExisting !== false) {
        try {
          shouldSkip = await eagle.findExisting(task, { fresh: true });
        } catch (err) {
          const warning = '原生 Eagle API 查重不可用，本次下载桥模式已跳过查重并继续推送（可能重复入库）';
          if (!warnings.includes(warning)) warnings.push(warning);
          log.warn(warning, { code: err && err.code, message: String((err && err.message) || err) });
        }
      }
      if (shouldSkip) {
        skipped += 1;
        processed += 1;
        outcomes[taskIndex] = { type: 'skipped', task };
        emitProgress(null);
      } else {
        entries.push({ task, taskIndex, payload: buildBridgeTaskPayload(task, tags, folders) });
      }
    }
    if (entries.length === 0) return finish();

    let submittedAny = false;
    for (let chunkStart = 0; chunkStart < entries.length; chunkStart += MAX_BRIDGE_BATCH_TASKS) {
      if (opts.shouldStop && opts.shouldStop()) {
        stopped = true;
        break;
      }
      const chunk = entries.slice(chunkStart, chunkStart + MAX_BRIDGE_BATCH_TASKS);
      let initialStates;
      try {
        initialStates = await bridge.createTasks(chunk.map((entry) => entry.payload));
      } catch (err) {
        if (err && err.code === 'BRIDGE_BATCH_UNSUPPORTED' && !submittedAny) {
          log.warn('当前下载桥插件不支持批量提交，回落为逐张提交（无法并行下载）');
          return pushTweetViaBridgeSerial(tweet, options, tasks, tags, folders, preWarning);
        }
        for (const entry of entries.slice(chunkStart)) {
          failed += 1;
          processed += 1;
          serializeFailure(err);
          emitProgress(null);
        }
        break;
      }
      submittedAny = true;
      let chunkUncertain = false;

      await Promise.all(chunk.map(async (entry, position) => {
      const { task, taskIndex } = entry;
      let state = initialStates[position];
      let currentTask = state;
      let latestInfo = null;
      let cancelSettled = false;
      let cancelError = null;
      let importingNotice = false;
      const timeoutSeconds = normalizeBridgeTimeoutSeconds(config.bridgeTimeoutSeconds);
      const deadline = Date.now() + timeoutSeconds * 1000;
      try {
        for (;;) {
          currentTask = state;
          const taskId = String(state.id || currentTask.id || '');
          const status = String(state.status || '').toLowerCase();
          const info = getBridgeTaskProgress(Object.assign({}, state, { id: taskId }));
          latestInfo = info;
          emitProgress(info);
          showBridgeProgress(info);
          if (status === 'done') {
            if (!state.itemId) {
              throw createBridgeError('下载桥把任务标记为 done，但没有返回 itemId，无法确认已入库；请查看插件状态和 Eagle 素材库', {
                code: 'BRIDGE_BAD_RESPONSE', taskId, status
              });
            }
            saved += 1;
            outcomes[taskIndex] = { type: 'saved', task };
            eagle.lookupCache.delete(eagle.normalizeUrl(task.website) || task.website);
            processed += 1;
            emitProgress(info);
            return;
          }
          if (status === 'failed') {
            const failure = state.error && typeof state.error === 'object' ? state.error : {};
            throw createBridgeError(`下载桥任务失败：${String(failure.message || '插件未提供失败详情')}`, {
              code: String(failure.code || 'BRIDGE_TASK_FAILED'), taskId, status
            });
          }
          if (status === 'canceled') {
            throw createBridgeError('下载桥任务已取消，素材未入库', { code: 'BRIDGE_TASK_CANCELED', taskId, status });
          }
          if (!['queued', 'downloading', 'importing'].includes(status)) {
            throw createBridgeError(`下载桥返回了无法识别的任务状态：${status || '(空)'}`, {
              code: 'BRIDGE_BAD_RESPONSE', taskId, status
            });
          }
          const stopNow = Boolean(opts.shouldStop && opts.shouldStop());
          if (stopNow) stopped = true;
          // 同组后续任务下载完成但排队入库时仍是 downloading；插件支持取消并清理临时文件。
          if (stopNow && !cancelSettled && (status === 'queued' || status === 'downloading')) {
            try {
              const cancelResult = await bridge.cancelTask(taskId);
              cancelSettled = true;
              if (cancelResult.notCancellable) {
                log.warn('下载桥任务已进入入库阶段，无法取消，继续等待最终入库结果', { taskId });
              } else if (cancelResult.task) {
                state = Object.assign({}, state, cancelResult.task, { id: taskId });
                continue;
              } else {
                state = Object.assign({}, state, { cancelRequested: true });
                continue;
              }
            } catch (err) {
              cancelError = err;
              log.warn('下载桥取消请求失败，将在下一轮重试', { taskId, code: err && err.code, message: String((err && err.message) || err) });
            }
          }
          if (status === 'importing' && stopNow && !importingNotice) {
            importingNotice = true;
            log.info('下载桥任务正在入库，停止请求将等待真实入库结果', { taskId });
          }
          if (Date.now() >= deadline) {
            const cancelNote = cancelError ? `；停止时的取消请求也失败：${formatBridgeError(cancelError, taskId)}` : '';
            throw createBridgeError(`等待下载桥任务完成超时（已等待 ${timeoutSeconds} 秒，最后状态：${bridgeStatusLabel(status)}）。任务可能仍在 Eagle 中处理，请到 Eagle 下载桥面板查看；可调大脚本设置中的“下载桥超时”再试，重试前先确认插件任务以免重复推送${cancelNote}`, {
              code: 'BRIDGE_TIMEOUT', taskId, status
            });
          }
          await sleep(bridge.pollIntervalMs);
          state = await bridge.getTask(taskId);
        }
      } catch (err) {
        const terminalStatus = ['done', 'failed', 'canceled'].includes(String((currentTask && currentTask.status) || '').toLowerCase());
        if (!terminalStatus) chunkUncertain = true;
        failed += 1;
        serializeFailure(err, currentTask && currentTask.id);
        processed += 1;
        emitProgress(latestInfo);
      }
    }));

      if (chunkUncertain) {
        // 还有任务可能在实际下载或入库：继续提交后续媒体会打乱组内顺序，且可能重复入库。
        const pending = entries.slice(chunkStart + chunk.length);
        if (pending.length > 0) {
          const holdError = createBridgeError('前一批媒体尚未确认结束（超时或状态不明），为避免入库顺序错乱，已停止提交剩余媒体；请先到 Eagle 下载桥面板确认任务状态后再重试', {
            code: 'BRIDGE_PREVIOUS_UNCONFIRMED'
          });
          for (const entry of pending) {
            failed += 1;
            processed += 1;
            serializeFailure(holdError);
            emitProgress(null);
          }
        }
        break;
      }
      if (stopped || (opts.shouldStop && opts.shouldStop())) {
        stopped = true;
        break;
      }
      if (chunkStart + chunk.length < entries.length && opts.isPaused) {
        await pauseWait({ isPaused: opts.isPaused, shouldStop: opts.shouldStop });
        if (opts.shouldStop && opts.shouldStop()) {
          stopped = true;
          break;
        }
      }
    }
    return finish();
  };

  // ── 直推图片预取 ──
  // Eagle 原直推要由 Eagle 单个下载器逐张取图，还要先等上一张真正入库才提交下一张。
  // 这里用浏览器的 GM_xmlhttpRequest 提前并发取原图，并按「消费顺序」限制预取窗口：
  // 下载可以并发，但只有前一张已确认入库，下一张才拿到 data URI 提交，顺序不变。
  const MAX_PREFETCH_BYTES = 48 * 1024 * 1024;
  const PREFETCH_TIMEOUT_MS = 60000;
  const isPrefetchableImageTask = (task) => Boolean(task && /^https:\/\/pbs\.twimg\.com\/media\//i.test(String(task.url || '')));
  const prefetchTaskKey = (task) => String((task && (task.dedupeTag || task.url)) || '');

  const toUint8Array = (value) => {
    if (!value) return null;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Object.prototype.toString.call(value) === '[object ArrayBuffer]') return new Uint8Array(value);
    return null;
  };

  // 每个 0x6000 字节块长度是 3 的倍数，可分别 btoa 后直接拼接，避免超大二进制串撑爆参数栈。
  const arrayBufferToBase64 = (buffer) => {
    const bytes = toUint8Array(buffer);
    if (!bytes || bytes.byteLength === 0) return '';
    const step = 0x6000;
    let encoded = '';
    for (let offset = 0; offset < bytes.byteLength; offset += step) {
      const chunk = bytes.subarray(offset, Math.min(offset + step, bytes.byteLength));
      encoded += btoa(String.fromCharCode.apply(null, chunk));
    }
    return encoded;
  };

  const normalizePrefetchMime = (raw) => {
    const mime = String(raw || '').split(';')[0].trim().toLowerCase();
    if (mime === 'image/jpg') return 'image/jpeg';
    return /^image\/(?:jpeg|png|gif|webp|avif|bmp)$/.test(mime) ? mime : '';
  };

  const sniffPrefetchMime = (bytes) => {
    if (!bytes || bytes.byteLength < 3) return '';
    const ascii = (start, length) => String.fromCharCode.apply(null, bytes.subarray(start, start + length));
    if (bytes.byteLength >= 8 && bytes[0] === 0x89 && ascii(1, 3) === 'PNG') return 'image/png';
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.byteLength >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
    if (bytes.byteLength >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp';
    if (bytes.byteLength >= 12 && ascii(4, 4) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 4))) return 'image/avif';
    if (bytes.byteLength >= 2 && ascii(0, 2) === 'BM') return 'image/bmp';
    return '';
  };

  const fetchPrefetchedImage = (task, options) => {
    const opts = options || {};
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PREFETCH_TIMEOUT_MS;
    const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_PREFETCH_BYTES;
    return new Promise((resolve, reject) => {
      let settled = false;
      let request = null;
      let timer = null;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      const finishBytes = (raw, headers) => {
        const bytes = toUint8Array(raw);
        if (!bytes || bytes.byteLength === 0) {
          finish(new Error('浏览器预取到空图片'));
          return;
        }
        if (bytes.byteLength > maxBytes) {
          finish(new Error(`图片超过预取上限（${Math.round(bytes.byteLength / 1024 / 1024)} MB）`));
          return;
        }
        const headerMatch = String(headers || '').match(/(?:^|[\r\n])\s*content-type\s*:\s*([^\r\n]+)/i);
        const mime = normalizePrefetchMime(headerMatch && headerMatch[1]) || sniffPrefetchMime(bytes);
        if (!mime) {
          finish(new Error('浏览器预取到的不是受支持的图片内容'));
          return;
        }
        finish(null, { bytes, mime });
      };
      timer = setTimeout(() => {
        try {
          if (request && typeof request.abort === 'function') request.abort();
        } catch (err) {
          log.debug('abort prefetch timeout failed', err);
        }
        finish(new Error('浏览器预取图片超时'));
      }, timeoutMs);
      try {
        request = GM_xmlhttpRequest({
          method: 'GET',
          url: task.url,
          responseType: 'arraybuffer',
          headers: eagle.buildDownloadHeaders(task.url) || {},
          timeout: timeoutMs,
          onload: (res) => {
            if (settled) return;
            const status = Number(res && res.status);
            if (!(status >= 200 && status < 300)) {
              finish(new Error(`浏览器预取图片 HTTP ${status || 0}`));
              return;
            }
            const response = res && res.response;
            const headers = String((res && res.responseHeaders) || '');
            if (response && typeof response.arrayBuffer === 'function') {
              response.arrayBuffer().then(
                (ab) => finishBytes(ab, headers),
                (err) => finish(err instanceof Error ? err : new Error('浏览器预取图片读取失败'))
              );
              return;
            }
            finishBytes(response, headers);
          },
          onerror: () => finish(new Error('浏览器预取图片网络错误')),
          ontimeout: () => finish(new Error('浏览器预取图片超时')),
          onabort: () => finish(new Error('浏览器预取图片已取消'))
        });
      } catch (err) {
        finish(err instanceof Error ? err : new Error('浏览器预取图片失败'));
      }
      if (typeof opts.onRequest === 'function' && request) opts.onRequest(request);
    });
  };

  const createImagePrefetchSession = (options) => {
    const opts = options || {};
    const enabled = opts.enabled !== false && config.prefetchImages !== false;
    const requestedConcurrency = Number(opts.concurrency);
    const lookahead = Number.isFinite(requestedConcurrency) ? Math.max(1, Math.min(8, Math.floor(requestedConcurrency))) : 4;
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : PREFETCH_TIMEOUT_MS;
    const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_PREFETCH_BYTES;
    const pending = [];
    const entries = new Map();
    let active = 0;
    let buffered = 0;
    let closed = false;

    const pump = () => {
      while (!closed && active + buffered < lookahead && pending.length > 0) {
        const entry = pending.shift();
        if (!entry || entry.refs <= 0 || entry.status !== 'pending') continue;
        entry.status = 'fetching';
        active += 1;
        fetchPrefetchedImage(entry.task, {
          timeoutMs,
          maxBytes,
          onRequest: (handle) => { entry.handle = handle; }
        }).then((result) => {
          active -= 1;
          entry.handle = null;
          if (!closed && entry.refs > 0) {
            entry.status = 'ready';
            entry.result = result;
            buffered += 1;
          } else {
            entry.status = 'dropped';
          }
          entry.resolve();
          pump();
        }, (err) => {
          active -= 1;
          entry.handle = null;
          entry.status = closed || entry.refs <= 0 ? 'dropped' : 'failed';
          entry.error = err;
          entry.resolve();
          pump();
        });
      }
    };

    const release = (entry) => {
      if (!entry) return;
      entry.refs -= 1;
      if (entry.refs <= 0) {
        if (entry.status === 'ready') buffered = Math.max(0, buffered - 1);
        entries.delete(entry.key);
        if ((entry.status === 'pending' || entry.status === 'fetching') && entry.handle && typeof entry.handle.abort === 'function') {
          try {
            entry.handle.abort();
          } catch (err) {
            log.debug('abort discarded prefetch failed', err);
          }
        }
      }
      pump();
    };

    const schedule = (tasks) => {
      if (!enabled || closed) return;
      (Array.isArray(tasks) ? tasks : []).forEach((task) => {
        if (!isPrefetchableImageTask(task)) return;
        const key = prefetchTaskKey(task);
        if (!key) return;
        const existingEntry = entries.get(key);
        if (existingEntry) {
          existingEntry.refs += 1;
          return;
        }
        let resolve = () => {};
        const settled = new Promise((done) => { resolve = done; });
        const entry = {
          key, task, refs: 1, status: 'pending', result: null, error: null, handle: null, settled, resolve
        };
        entries.set(entry.key, entry);
        pending.push(entry);
      });
      pump();
    };

    const discard = (task) => {
      if (!enabled || !task) return;
      const entry = entries.get(prefetchTaskKey(task));
      if (entry) release(entry);
    };

    const take = async (task, waitOptions) => {
      if (!enabled || closed || !isPrefetchableImageTask(task)) return null;
      const key = prefetchTaskKey(task);
      if (!key) return null;
      let entry = entries.get(key);
      if (!entry) {
        schedule([task]);
        entry = entries.get(key);
      }
      if (!entry) return null;
      const shouldStop = waitOptions && typeof waitOptions.shouldStop === 'function' ? waitOptions.shouldStop : null;
      while (!closed && entry.refs > 0 && (entry.status === 'pending' || entry.status === 'fetching')) {
        if (shouldStop && shouldStop()) return { aborted: true };
        await Promise.race([entry.settled, sleep(80)]);
      }
      if (closed) return null;
      if (shouldStop && shouldStop()) return { aborted: true };
      if (entry.status === 'ready') {
        let dataUrl = '';
        try {
          dataUrl = `data:${entry.result.mime};base64,${arrayBufferToBase64(entry.result.bytes)}`;
        } catch (err) {
          log.warn('图片预取编码失败，回退 Eagle 原下载', String((err && err.message) || err));
        }
        const result = dataUrl ? { dataUrl, mime: entry.result.mime, byteLength: entry.result.bytes.byteLength } : null;
        release(entry);
        return result;
      }
      if (entry.status === 'failed') {
        log.warn('图片预取失败，回退 Eagle 原下载', String(task.url || ''), String((entry.error && entry.error.message) || entry.error || ''));
      }
      release(entry);
      return null;
    };

    const close = () => {
      if (closed) return;
      closed = true;
      pending.length = 0;
      entries.forEach((entry) => {
        entry.refs = 0;
        if ((entry.status === 'pending' || entry.status === 'fetching') && entry.handle && typeof entry.handle.abort === 'function') {
          try {
            entry.handle.abort();
          } catch (err) {
            log.debug('abort prefetch on close failed', err);
          }
        }
        entry.resolve();
      });
      entries.clear();
      buffered = 0;
    };

    return { enabled, lookahead, schedule, take, discard, close };
  };

  // 单条推送到 Eagle：直推逐件「提交→确认入库→下一件」，桥逐件轮询到 done；悬浮卡/快捷键/时间线内联按钮共用
  const pushTweet = async (tweet, options) => {
    const opts = options || {};
    const silent = opts.silent === true;
    if (!tweet) {
      if (!silent) showToast('❌ 没读到作品数据，请刷新页面后重试（或先打开该作品的详情页）');
      return { ok: false, saved: 0, skipped: 0, failed: 0, committed: [], doneTasks: [], stopped: false, processed: 0, total: 0 };
    }
    const tasks = buildTasks(tweet);
    if (tasks.length === 0) {
      if (!silent) {
        showToast(tweet.domOnly
          ? '❌ 只拿到图片之外的占位：视频直链需等页面数据（刷新或滚动一次再试）'
          : '❌ 没有解析到可推送的图片/视频直链');
      }
      return { ok: false, saved: 0, skipped: 0, failed: 0, committed: [], doneTasks: [], stopped: false, processed: 0, total: 0 };
    }
    const tags = Array.isArray(config.tags) ? config.tags.filter(Boolean) : [];
    if (config.authorAsTag) {
      const author = tweetAuthor(tweet);
      if (author && !tags.includes(author)) tags.push(author);
    }
    const batchId = opts.batchKey || `x:${getTweetId(tweet)}:${Date.now()}`;
    // 「目录」选什么就推到什么：不勾作者夹时直接进 A，勾了则在 A 下找/建作者夹
    let targetFolderId = config.folderId || '';
    let folderLookupWarning = '';
    if (config.authorAsFolder) {
      try {
        const folderLabel = authorFolderLabel(tweet);
        console.info(`[x-eagle] 作者名文件夹：昵称="${tweetDisplayName(tweet)}" 账号="${tweetAuthor(tweet)}" 模式=${config.authorFolderName} 文件夹="${folderLabel}"`);
        const authorFolderId = await eagle.resolveAuthorFolder(folderLabel, batchId);
        if (authorFolderId) targetFolderId = authorFolderId;
      } catch (err) {
        // 目标目录失效时不能退回根层硬推：那样素材会静默进错位置。其它临时异常
        //（例如作者夹列表接口偶发失败）仍保留原来的回退到已选目录行为。
        if (err && err.code === 'EAGLE_TARGET_FOLDER_UNAVAILABLE') {
          const message = String(err.message || err);
          log.warn('目标文件夹不可用，取消本次推送', err);
          if (!silent) showToast(`❌ 未推送：${message}`, 10000);
          return {
            ok: false, saved: 0, skipped: 0, failed: tasks.length, unconfirmed: 0,
            committed: [], doneTasks: [], stopped: false, processed: 0, total: tasks.length,
            bridge: config.downloadBridge === true, firstError: message, error: message,
            errors: [message], warnings: []
          };
        }
        log.warn('作者文件夹定位失败，回退到原目标文件夹', err);
        if (config.downloadBridge === true) {
          folderLookupWarning = '原生 Eagle API 不可用，无法定位或创建作者名文件夹，已改用设置中的「目录」文件夹继续推送';
        }
      }
    }
    const folders = targetFolderId ? [targetFolderId] : [];
    // 严格开关隔离：默认 false 时下面的原直推流程保持不变，桥的地址/令牌与 eagle 隔离。
    if (config.downloadBridge === true) {
      return pushTweetViaBridge(tweet, opts, tasks, tags, folders, folderLookupWarning);
    }
    let saved = 0;
    let skipped = 0;
    let failed = 0;
    let unconfirmed = 0;
    let firstError = '';
    let processed = 0;
    let stopped = false;
    if (!silent) showToast(`正在推送到 Eagle（0/${tasks.length}）...`, 60000);
    const sharedPrefetch = opts.prefetchSession || null;
    const localPrefetch = sharedPrefetch ? null : createImagePrefetchSession();
    const prefetchSession = sharedPrefetch || localPrefetch;
    if (localPrefetch) localPrefetch.schedule(tasks);
    // Eagle 的下载队列是并发的：addFromURL 只代表排进队列，谁先下载完谁先入库。
    // 所以直推必须逐件等真正出现在素材库后再提交下一件；只等最后一批会把多图跨推文
    // 按下载完成先后交错入库（A1、B1、A2、B2）。
    // v2 返回新条目 id；v1 不返回 id，用本次提交专属的 modificationTime 辨认新条目。
    const orderWaitMs = 120000;
    const committed = [];
    const skippedTasks = [];
    let done = 0;
    let stopIndex = tasks.length;
    try {
    for (let taskIndex = 0; taskIndex < tasks.length; taskIndex += 1) {
      stopIndex = taskIndex;
      const task = tasks[taskIndex];
      if (opts.isPaused) {
        await pauseWait({ isPaused: opts.isPaused, shouldStop: opts.shouldStop });
      }
      if (opts.shouldStop && opts.shouldStop()) {
        stopped = true;
        break;
      }
      let taskModificationTime = 0;
      try {
        if (config.skipExisting !== false && await eagle.findExisting(task, { fresh: true })) {
          skipped += 1;
          skippedTasks.push(task);
          if (prefetchSession) prefetchSession.discard(task);
        } else {
          const prefetched = prefetchSession ? await prefetchSession.take(task, { shouldStop: opts.shouldStop }) : null;
          if (prefetched && prefetched.aborted) {
            stopped = true;
            firstError = firstError || `已停止：第 ${taskIndex + 1} 个媒体尚未提交`;
            break;
          }
          taskModificationTime = Math.max(Date.now(), eagle.lastDirectModificationTime + 1);
          eagle.lastDirectModificationTime = taskModificationTime;
          const payload = {
            url: task.url,
            name: task.name,
            website: task.website,
            tags,
            folders,
            annotation: task.annotation,
            // 补 Referer / UA 是推送成功的关键（twimg 部分档位有防盗链），恒开
            headers: eagle.buildDownloadHeaders(task.url),
            modificationTime: taskModificationTime
          };
          if (prefetched && prefetched.dataUrl) payload.base64 = prefetched.dataUrl;
          let added = null;
          try {
            added = await eagle.addFromURL(payload);
          } catch (err) {
            // 签名/防盗链偶发失效时重试一次就能过；仍是失败才算真失败
            log.warn('push retry once', task, err);
            await sleep(250);
            added = await eagle.addFromURL(payload);
          }
          const addedId = added && added.data && (added.data.id || (added.data.data && added.data.data.id));
          if (!silent) showToast(`正在推送到 Eagle：第 ${taskIndex + 1} 个已提交，等待入库后继续（已确认 ${saved}/${tasks.length}）...`, orderWaitMs);
          const confirmed = await eagle.waitUntilIndexed(task, {
            timeoutMs: orderWaitMs,
            intervalMs: 900,
            readyTimeoutMs: 15000,
            expectedId: addedId,
            modificationTime: taskModificationTime,
            shouldStop: opts.shouldStop
          });
          if (!confirmed) {
            unconfirmed += 1;
            stopped = true;
            const userStopped = typeof opts.shouldStop === 'function' && opts.shouldStop();
            firstError = userStopped
              ? `已停止：第 ${taskIndex + 1} 个媒体已提交但尚未确认入库`
              : `第 ${taskIndex + 1} 个媒体等待 Eagle 入库超时（${Math.round(orderWaitMs / 1000)} 秒）；为保持顺序，已停止提交后续 ${tasks.length - taskIndex - 1} 个媒体`;
            break;
          }
          saved += 1;
          committed.push(task);
          // 刚确认入库就把这条 URL 的查重缓存清掉，否则同一件再推一次仍会入库
          eagle.lookupCache.delete(eagle.normalizeUrl(task.website) || task.website);
        }
      } catch (err) {
        if (prefetchSession) prefetchSession.discard(task);
        failed += 1;
        firstError = firstError || String((err && err.message) || err);
        log.error('push failed', task, err);
      }
      done += 1;
      processed = done;
      if (typeof opts.onProgress === 'function') {
        try {
          opts.onProgress({ done, total: tasks.length, saved, skipped, failed, stopped: false });
        } catch (err) {
          log.debug('push progress failed', err);
        }
      }
      // 每条完成都刷新进度：Eagle 侧慢/超时时用户能看到在动，而不是像「卡死」
      if (!silent) showToast(`正在推送到 Eagle（${done}/${tasks.length}）...`, 60000);
    }
    } finally {
      if (localPrefetch) localPrefetch.close();
      else if (sharedPrefetch && stopped) tasks.slice(stopIndex).forEach((task) => sharedPrefetch.discard(task));
    }
    const doneTasks = committed.concat(skippedTasks);
    if (doneTasks.length > 0) recordPushedTasks(tweet, doneTasks);
    if (!silent) {
      const parts = [];
      if (saved > 0) parts.push(`${saved} 成功`);
      if (skipped > 0) parts.push(`${skipped} 跳过`);
      if (failed > 0) parts.push(`${failed} 失败`);
      if (unconfirmed > 0) {
        showToast(`⚠️ ${firstError}${saved > 0 ? `；已确认入库：${saved} 个` : ''}`, 10000);
      } else if (failed > 0 && saved === 0) {
        showToast(`❌ 推送失败：${firstError || '未知原因'}`, 10000);
      } else if (failed > 0) {
        showToast(`⚠️ 已推送到 Eagle：${parts.join('，')}；失败原因：${firstError || '未知'}`, 10000);
      } else {
        showToast(`✅ Eagle 已确认入库：${parts.join('，')}`, 2500);
      }
    }
    return { ok: failed === 0 && unconfirmed === 0 && !stopped, saved, skipped, failed, unconfirmed, firstError, committed, doneTasks, stopped, processed, total: tasks.length };
  };

  const pushCurrentToEagle = async () => {
    if (batchBusy) {
      showToast('正在批量推送，请稍候', 2000);
      return;
    }
    const resolved = await resolveTweet(2000);
    return pushTweet(resolved.tweet);
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 10. 悬浮按钮 + 卡片                                        ║
  // ╚════════════════════════════════════════════════════════════╝

  const FAB_SIZE = 44;
  const FAB_GAP = 12;
  const CARD_W = 372;
  let fabEl = null;
  let cardEl = null;
  let panelOpen = false;
  let fabPos = GM_getValue(FAB_POS_KEY, null);
  let busy = false;
  let tweetCacheForPanel = null;
  let tweetCacheAt = 0;
  let panelTab = 'single';
  let batchBusy = false;
  let batchStopRequested = false;
  let batchItems = [];
  let batchSelected = new Set();
  let batchKnownIds = new Set();
  let batchListKey = '';
  let batchProgress = null;
  let batchPushBtnEl = null;
  let batchMasterEl = null;
  let batchProgressEl = null;
  let batchStopBtnEl = null;
  let batchRefreshBtnEl = null;
  let batchPauseBtnEl = null;
  let batchJumpBtnEl = null;
  let batchScope = 'current';
  let batchFetchMode = 'scroll';
  const batchPool = new Map();
  let batchLoading = false;
  let batchPaused = false;
  let batchPauseSupported = false;
  let batchLoadHref = '';
  let batchAllItems = [];
  let batchUnpushedCount = 0;
  let batchJumpCursorId = '';
  let batchJumpHistory = [];
  let batchJumpTimer = null;
  let batchJumpArticle = null;
  let batchJumping = false;
  const BATCH_POOL_MAX = 500;
  const BATCH_FETCH_PAGE_SLEEP = 550;
  const batchFilter = {
    ignorePushed: true,
    ignoreRetweets: false,
    mediaOnly: 'all'
  };

  const clampPos = (pos) => ({
    x: Math.min(Math.max(pos.x, 8), Math.max(8, window.innerWidth - FAB_SIZE - 8)),
    y: Math.min(Math.max(pos.y, 8), Math.max(8, window.innerHeight - FAB_SIZE - 8))
  });

  const defaultFabPos = () => clampPos({
    x: window.innerWidth - FAB_SIZE - 24,
    y: window.innerHeight - FAB_SIZE - 96
  });

  const currentFabPos = () => clampPos(fabPos && typeof fabPos.x === 'number' ? fabPos : defaultFabPos());

  const getCurrentTweet = (force) => {
    const now = Date.now();
    if (!force && tweetCacheForPanel && now - tweetCacheAt < 2000) return tweetCacheForPanel;
    const expected = getCurrentTweetId();
    tweetCacheForPanel = expected ? (tweetCache.get(expected) || extractTweetFromDom(expected)) : null;
    tweetCacheAt = now;
    return tweetCacheForPanel;
  };

  const eagleTargetLabel = () => {
    const base = config.folderName || (config.folderId ? '(已选文件夹)' : '根目录');
    const folder = config.authorAsFolder ? `${base}/作者名` : base;
    const tagCount = Array.isArray(config.tags) ? config.tags.length : 0;
    return `${folder} · ${tagCount > 0 ? `${tagCount} 个标签` : '无标签'}`;
  };

  const applyFabPosition = () => {
    if (!fabEl) return;
    const pos = currentFabPos();
    fabEl.style.left = pos.x + 'px';
    fabEl.style.top = pos.y + 'px';
  };

  const applyCardPosition = () => {
    if (!cardEl) return;
    const pos = currentFabPos();
    const cardW = panelTab === 'batch' ? 420 : CARD_W;
    const left = Math.min(Math.max(pos.x + FAB_SIZE - cardW, 8), Math.max(8, window.innerWidth - cardW - 8));
    const spaceBelow = window.innerHeight - (pos.y + FAB_SIZE + FAB_GAP + 8);
    cardEl.style.left = left + 'px';
    if (spaceBelow >= 300) {
      cardEl.style.top = pos.y + FAB_SIZE + FAB_GAP + 'px';
      cardEl.style.bottom = 'auto';
      cardEl.style.maxHeight = Math.max(200, spaceBelow) + 'px';
    } else {
      cardEl.style.top = 'auto';
      cardEl.style.bottom = window.innerHeight - pos.y + FAB_GAP + 'px';
      cardEl.style.maxHeight = Math.max(200, pos.y - 16) + 'px';
    }
  };

  const makeButton = (text, className, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = className;
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  };

  const mediaIsVideo = (item) => ['video', 'animated_gif'].includes(String(item?.type || ''));

  const findAuthorAvatar = (article, handle) => {
    if (!article) return '';
    const imgs = [...article.querySelectorAll('img[src*="profile_images"]')];
    for (const img of imgs) {
      const link = img.closest('a[href]');
      const href = link ? String(link.getAttribute('href') || '') : '';
      if (handle && (href === `/${handle}` || href.startsWith(`/${handle}?`) || href.startsWith(`/${handle}/`))) {
        return String(img.getAttribute('src') || '');
      }
    }
    return imgs.length ? String(imgs[0].getAttribute('src') || '') : '';
  };

  const batchThumbUrl = (tweet) => {
    const media = Array.isArray(tweet?.media) ? tweet.media : [];
    const item = media.find((m) => m && (m.media_url_https || m.media_url || m.preview_image_url));
    if (!item) return '';
    if (mediaIsVideo(item)) return String(item.media_url_https || item.preview_image_url || '');
    const parsed = parsePhotoUrl(String(item.media_url_https || item.media_url || ''));
    if (!parsed) return '';
    const ext = parsed.ext || ((parsed.query.match(/format=([a-z0-9]{2,5})/i) || [])[1] || 'jpg');
    return `${parsed.base}?format=${ext}&name=small`;
  };

  // ══ 批量面板 v2/v3：范围、作者资料、媒体级进度、滚动/API 获取、暂停续传 ══

  const BATCH_SCOPE_OPTIONS = [
    { value: 'current', label: '当前推文列表' },
    { value: 'recent20', label: '最近 20 条' },
    { value: 'recent50', label: '最近 50 条' },
    { value: 'recent100', label: '最近 100 条' },
    { value: 'authorAll', label: '作者全部作品（最多 500 条）' }
  ];
  const BATCH_FETCH_OPTIONS = [
    { value: 'scroll', label: '页面滚动（稳定）' },
    { value: 'api', label: '快速 API（实验）' }
  ];
  const JUMP_UNLOADED_OPTIONS = [
    { value: 'load', label: '加载到目标再跳转（默认）' },
    { value: 'newTab', label: '在新标签页打开尚未加载的推文' }
  ];
  const JUMP_LOAD_MAX_STEPS = 240;
  // 每屏拆成数帧滚动：逐帧小步前进比每秒跳一屏更快、更连贯，也不会跨过虚拟列表里的目标。
  const JUMP_LOAD_FRAMES_PER_STEP = 4;
  const JUMP_LOAD_FRAME_FALLBACK_MS = 16;
  const JUMP_LOAD_PROGRESS_EVERY_STEPS = 16;
  // 到列表边界后不空转：等 X 追加新内容，若这段时间目标出现或页面恢复增长就马上继续。
  const JUMP_LOAD_STALL_POLL_MS = 120;
  const JUMP_LOAD_STALL_MAX_MS = 3000;
  const jumpOpensNewTab = () => config.jumpUnloadedMode === 'newTab';
  const scopeToLimit = (scope) => {
    if (scope === 'authorAll') return BATCH_POOL_MAX;
    const match = String(scope || '').match(/^recent(\d+)$/);
    if (!match) return 0;
    return Math.min(Math.max(Number(match[1]) || 0, 1), BATCH_POOL_MAX);
  };
  const scopeLabel = (scope) => {
    const found = BATCH_SCOPE_OPTIONS.find((entry) => entry.value === scope);
    return found ? found.label : String(scope || '');
  };
  const fetchModeLabel = (mode) => {
    const found = BATCH_FETCH_OPTIONS.find((entry) => entry.value === mode);
    return found ? found.label : String(mode || '');
  };

  const RESERVED_HANDLES = new Set([
    'home', 'explore', 'search', 'notifications', 'messages', 'settings', 'i',
    'compose', 'bookmarks', 'communities', 'lists', 'premium', 'login', 'signup',
    'tos', 'privacy', 'intent', 'share', 'hashtag', 'jobs', 'download', 'account',
    'analytics', 'status', 'x'
  ]);
  const getProfileHandleFromLocation = () => {
    try {
      if (isStatusDetailPage()) return '';
      const first = String(location.pathname || '').split('/').filter(Boolean)[0] || '';
      if (!first || RESERVED_HANDLES.has(first.toLowerCase())) return '';
      return decodeURIComponent(first).replace(/^@/, '');
    } catch (err) {
      return '';
    }
  };

  const COMPACT_COUNT_FACTORS = { K: 1e3, M: 1e6, B: 1e9, '万': 1e4, '亿': 1e8 };
  const parseCompactCount = (text) => {
    const raw = String(text == null ? '' : text).replace(/,/g, '').trim();
    const match = raw.match(/(\d+(?:\.\d+)?)\s*([KMB万亿]?)/i);
    if (!match) return NaN;
    const num = parseFloat(match[1]);
    if (!Number.isFinite(num)) return NaN;
    const unit = String(match[2] || '').toUpperCase();
    return Math.round(num * (COMPACT_COUNT_FACTORS[unit] || 1));
  };

  const hasProfileValue = (value) => value !== undefined && value !== null && value !== ''
    && !(typeof value === 'number' && Number.isNaN(value));

  /** 只在浏览器当前确实打开该用户主页时从 DOM 读资料，避免把时间线上某位作者的推文当成他的完整资料 */
  const refreshProfileFromDom = (handleArg) => {
    try {
      const locationHandle = getProfileHandleFromLocation();
      const explicit = String(handleArg || '').replace(/^@/, '').trim();
      const handle = explicit || locationHandle;
      if (!handle) return null;
      if (!locationHandle || handle.toLowerCase() !== locationHandle.toLowerCase()) {
        return getUserProfile(handle);
      }
      const main = document.querySelector('[data-testid="primaryColumn"]') || document.querySelector('main') || document.body;
      if (!main) return null;
      const dom = { handle };

      const anchors = Array.from(main.querySelectorAll('a[href]'));
      const photoLink = anchors.find((a) => String(a.getAttribute('href') || '') === `/${handle}/photo`);
      const photoImg = photoLink && photoLink.querySelector('img[src*="profile_images"]');
      const avatarImg = photoImg || main.querySelector('img[src*="profile_images"]');
      if (avatarImg && avatarImg.src) dom.avatar = String(avatarImg.src);

      const userNameEl = main.querySelector('[data-testid="UserName"]');
      if (userNameEl) {
        const lines = String(userNameEl.innerText || userNameEl.textContent || '')
          .split('\n').map((line) => line.trim()).filter(Boolean);
        const display = lines.find((line) => line && !line.startsWith('@'));
        if (display) dom.displayName = display;
        if (userNameEl.querySelector('[data-testid="icon-verified"], svg[data-testid="icon-verified"]')) dom.verified = true;
      }
      const descriptionEl = main.querySelector('[data-testid="UserDescription"]');
      if (descriptionEl && descriptionEl.textContent) dom.description = descriptionEl.textContent.trim();
      const locationEl = main.querySelector('[data-testid="UserLocation"]');
      if (locationEl && locationEl.textContent) dom.location = locationEl.textContent.trim();
      const joinEl = main.querySelector('[data-testid="UserJoinDate"]');
      if (joinEl && joinEl.textContent) dom.joinedText = joinEl.textContent.trim();
      const websiteEl = main.querySelector('[data-testid="UserUrl"]');
      if (websiteEl) {
        const link = websiteEl.querySelector('a[href]');
        const href = link ? String(link.getAttribute('href') || '') : '';
        const text = String(websiteEl.textContent || '').trim();
        if (href && /^https?:\/\//i.test(href)) dom.website = href;
        else if (text) dom.website = text;
      }

      const findLinkCount = (suffixes) => {
        for (const anchor of anchors) {
          const href = String(anchor.getAttribute('href') || '');
          if (!suffixes.some((suffix) => href === `/${handle}${suffix}` || href.startsWith(`/${handle}${suffix}?`))) continue;
          const text = `${anchor.innerText || anchor.textContent || ''} ${anchor.getAttribute('aria-label') || ''}`;
          const parsed = parseCompactCount(text);
          if (Number.isFinite(parsed)) return parsed;
        }
        return NaN;
      };
      const followers = findLinkCount(['/followers', '/verified_followers']);
      const following = findLinkCount(['/following']);
      if (Number.isFinite(followers)) dom.followers = followers;
      if (Number.isFinite(following)) dom.following = following;

      const prev = getUserProfile(handle) || {};
      const merged = Object.assign({}, prev);
      Object.keys(dom).forEach((key) => {
        const value = dom[key];
        if (!hasProfileValue(value)) return;
        if (!hasProfileValue(merged[key]) || key === 'verified') merged[key] = value;
      });
      merged.handle = handle;
      merged.updatedAt = Date.now();
      const cacheKey = handle.toLowerCase();
      putCapped(userCache, cacheKey, merged, USER_CACHE_LIMIT);
      if (merged.restId) userIdCache.set(String(merged.restId), cacheKey);
      return merged;
    } catch (err) {
      log.debug('refreshProfileFromDom failed', err);
      return getUserProfile(handleArg);
    }
  };

  const MEDIA_PUSHED_KEY = 'xPushedMedia';
  let pushedMediaStore = null;
  const loadPushedMedia = () => {
    if (pushedMediaStore) return pushedMediaStore;
    try {
      const raw = GM_getValue(MEDIA_PUSHED_KEY, {});
      pushedMediaStore = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    } catch (err) {
      pushedMediaStore = {};
    }
    return pushedMediaStore;
  };
  const persistPushedMedia = () => {
    try {
      const store = loadPushedMedia();
      const keys = Object.keys(store);
      while (keys.length > 800) {
        const oldest = keys.shift();
        delete store[oldest];
      }
      GM_setValue(MEDIA_PUSHED_KEY, store);
    } catch (err) {
      log.debug('persistPushedMedia failed', err);
    }
  };
  const getMediaProgress = (tweet, id) => {
    const tweetId = String(id || getTweetId(tweet) || '');
    const tasks = tweet ? buildTasks(tweet) : [];
    const total = tasks.length;
    if (!tweetId || total === 0) return { total, pushed: 0, all: false, partial: false };
    if (loadPushedIds().has(tweetId)) return { total, pushed: total, all: true, partial: false };
    const rec = loadPushedMedia()[tweetId];
    const set = new Set(Array.isArray(rec) ? rec.map(Number) : []);
    let pushed = 0;
    for (const task of tasks) if (set.has(Number(task.index))) pushed += 1;
    return { total, pushed, all: pushed >= total, partial: pushed > 0 && pushed < total };
  };
  const syncItemProgress = (item) => {
    if (!item) return item;
    const progress = getMediaProgress(item.tweet, item.id);
    item.mediaProgress = progress;
    item.pushed = progress.all;
    item.pushedCount = progress.pushed;
    return item;
  };
  const recordPushedTasks = (tweet, tasks) => {
    try {
      const tweetId = String(getTweetId(tweet) || '');
      const list = Array.isArray(tasks) ? tasks.filter((task) => task && Number.isFinite(Number(task.index))) : [];
      if (!tweetId || list.length === 0) return;
      const store = loadPushedMedia();
      const set = new Set(Array.isArray(store[tweetId]) ? store[tweetId].map(Number) : []);
      for (const task of list) set.add(Number(task.index));
      store[tweetId] = Array.from(set).sort((a, b) => a - b);
      persistPushedMedia();
      const progress = getMediaProgress(tweet, tweetId);
      if (progress.all) markPushed(tweetId);
    } catch (err) {
      log.debug('recordPushedTasks failed', err);
    }
  };

  const makeBatchItemFromTweet = (tweet, options) => {
    if (!tweet) return null;
    const opts = options || {};
    const id = String(tweet.id || opts.id || '');
    if (!id) return null;
    const tasks = buildTasks(tweet);
    if (tasks.length === 0) return null;
    const media = Array.isArray(tweet.media) ? tweet.media : [];
    const images = media.filter((m) => !mediaIsVideo(m)).length;
    const videos = media.filter((m) => mediaIsVideo(m)).length;
    const handle = tweetAuthor(tweet) || opts.fallbackHandle || '';
    const profile = handle ? getUserProfile(handle) : null;
    const avatar = opts.avatar || profile?.avatar || '';
    return {
      id,
      tweet,
      article: opts.article || null,
      handle,
      isRetweet: Boolean(opts.isRetweet) || Boolean(tweet.isRetweet),
      images,
      videos,
      mediaCount: tasks.length,
      avatar,
      pushed: false
    };
  };

  const rememberBatchItems = (items, options) => {
    const opts = options || {};
    const filterHandle = String(opts.filterHandle || '').toLowerCase();
    const limit = Math.min(Number(opts.limit) || BATCH_POOL_MAX, BATCH_POOL_MAX);
    let added = 0;
    for (const item of items || []) {
      if (!item || !item.id) continue;
      if (filterHandle && String(item.handle || '').toLowerCase() !== filterHandle) continue;
      const prev = batchPool.get(item.id);
      if (prev) {
        if (!prev.avatar && item.avatar) prev.avatar = item.avatar;
        if (!prev.article && item.article) prev.article = item.article;
        let prevCount = 0;
        let newCount = 0;
        try { prevCount = buildTasks(prev.tweet).length; } catch (err) { prevCount = 0; }
        try { newCount = buildTasks(item.tweet).length; } catch (err) { newCount = 0; }
        const newIsRicher = newCount > prevCount
          || (newCount === prevCount && item.tweet && !item.tweet.domOnly && prev.tweet && prev.tweet.domOnly);
        if (newIsRicher) {
          item.avatar = item.avatar || prev.avatar;
          if (!item.article) item.article = prev.article;
          batchPool.set(item.id, item);
        }
        continue;
      }
      if (batchPool.size >= limit) break;
      batchPool.set(item.id, item);
      added += 1;
    }
    return added;
  };

  const enrichPoolItem = (item) => {
    if (!item || !item.id) return item;
    const cached = tweetCache.get(item.id);
    if (!cached) return item;
    let currentCount = 0;
    try { currentCount = buildTasks(item.tweet).length; } catch (err) { currentCount = 0; }
    let cachedCount = 0;
    try { cachedCount = buildTasks(cached).length; } catch (err) { cachedCount = 0; }
    if (cachedCount > currentCount || (cachedCount >= currentCount && item.tweet?.domOnly)) {
      const rebuilt = makeBatchItemFromTweet(cached, {
        id: item.id,
        avatar: item.avatar,
        fallbackHandle: item.handle,
        isRetweet: item.isRetweet,
        article: item.article
      });
      if (rebuilt) {
        batchPool.set(item.id, rebuilt);
        return rebuilt;
      }
    }
    return item;
  };

  const pauseWait = async (opts) => {
    const options = opts || {};
    if (typeof options.isPaused !== 'function') return;
    let waiting = false;
    while (options.isPaused()) {
      if (options.shouldStop && options.shouldStop()) return;
      if (!waiting) {
        waiting = true;
        if (typeof options.onPause === 'function') {
          try { options.onPause(); } catch (err) { /* noop */ }
        }
        if (batchProgress) {
          if (batchProgress._resumeMessage === undefined) batchProgress._resumeMessage = batchProgress.message || '';
          batchProgress.paused = true;
          batchProgress.message = '已暂停（点「继续」续传）...';
        }
        if (batchPauseBtnEl) batchPauseBtnEl.textContent = '继续';
        updateBatchProgressUi();
      }
      await sleep(200);
    }
    if (waiting) {
      if (batchProgress) {
        batchProgress.paused = false;
        if (batchProgress._resumeMessage !== undefined) {
          batchProgress.message = batchProgress._resumeMessage;
          delete batchProgress._resumeMessage;
        }
      }
      if (batchPauseBtnEl) batchPauseBtnEl.textContent = '暂停';
      updateBatchProgressUi();
      if (typeof options.onResume === 'function') {
        try { options.onResume(); } catch (err) { /* noop */ }
      }
    }
  };

  /**
   * 从时间线响应里按条目顺序取推文。
   * 旧版是 timeline.instructions/TimelineAddEntries；新版可能走别的包装，交给 collectTweets 兜底。
   */
  const collectTimelineTweets = (json) => {
    const tweets = [];
    const seen = new Set();
    const pushResult = (result) => {
      if (!result) return;
      let tweet = null;
      try { tweet = normalizeTweet(result); } catch (err) { tweet = null; }
      if (!tweet || seen.has(tweet.id)) return;
      seen.add(tweet.id);
      cacheTweet(tweet);
      tweets.push(tweet);
    };
    const visitEntry = (entry) => {
      if (!entry || typeof entry !== 'object') return;
      const content = entry.content && typeof entry.content === 'object' ? entry.content : null;
      if (content) {
        if (content.entryType === 'TimelineTimelineModule' && Array.isArray(content.items)) {
          content.items.forEach((item) => {
            const inner = item?.item || item;
            const result = inner?.itemContent?.tweet_results?.result;
            if (result) pushResult(result);
          });
          return;
        }
        const result = content.itemContent?.tweet_results?.result;
        if (result) {
          pushResult(result);
          return;
        }
      }
      const fallback = entry.item?.itemContent?.tweet_results?.result;
      if (fallback) pushResult(fallback);
    };
    const visit = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (node.type === 'TimelineAddEntries' && Array.isArray(node.entries)) {
        node.entries.forEach(visitEntry);
        return;
      }
      if (node.type === 'TimelineAddToModule' && Array.isArray(node.moduleItems)) {
        node.moduleItems.forEach(visitEntry);
        return;
      }
      for (const key of Object.keys(node)) {
        if (key === 'legacy' || key === 'tweet_results' || key === 'user_results') continue;
        visit(node[key]);
      }
    };
    try { visit(json); } catch (err) { log.debug('collectTimelineTweets failed', err); }
    if (tweets.length === 0) {
      try {
        const out = new Map();
        collectTweets(json, out, 0);
        out.forEach((tweet) => {
          if (seen.has(tweet.id)) return;
          seen.add(tweet.id);
          cacheTweet(tweet);
          tweets.push(tweet);
        });
      } catch (err) { /* noop */ }
    }
    return tweets;
  };

  const collectNextCursor = (json) => {
    let cursor = '';
    const visit = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 26) return;
      if (Array.isArray(node)) {
        node.forEach((item) => visit(item, depth + 1));
        return;
      }
      if (node.cursorType === 'Bottom' && typeof node.value === 'string' && node.value) cursor = node.value;
      for (const key of Object.keys(node)) {
        if (key === 'legacy' || key === 'user_results') continue;
        visit(node[key], depth + 1);
      }
    };
    try { visit(json, 0); } catch (err) { log.debug('collectNextCursor failed', err); }
    return cursor;
  };

  const getCookieValue = (name) => {
    try {
      const pattern = new RegExp(`(?:^|; )${String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=([^;]*)`);
      const match = document.cookie.match(pattern);
      return match ? decodeURIComponent(match[1]) : '';
    } catch (err) {
      return '';
    }
  };

  let apiCooldownUntil = 0;
  const FORBIDDEN_API_HEADERS = new Set([
    'cookie', 'host', 'content-length', 'connection', 'origin', 'referer', 'user-agent',
    'accept-encoding', 'priority', 'te', 'upgrade-insecure-requests', 'dnt',
    'if-none-match', 'if-modified-since', 'range'
  ]);
  const requestGraphqlPage = async (op, variablesPatch) => {
    if (Date.now() < apiCooldownUntil) {
      throw new Error('X 接口限流冷却中，请稍后再试或切换为滚动加载');
    }
    if (!op || !op.origin || !op.pathname || !op.queryId) throw new Error('缺少可用的 X 接口配置');
    const vars = Object.assign({}, op.variables || {}, variablesPatch || {});
    const params = new URLSearchParams();
    params.set('variables', JSON.stringify(vars));
    try {
      new URLSearchParams(op.search || '').forEach((value, key) => {
        if (key !== 'variables') params.set(key, value);
      });
    } catch (err) { /* noop */ }
    const url = `${op.origin}${op.pathname}?${params.toString()}`;
    const headers = {};
    for (const [key, value] of Object.entries(op.headers || {})) {
      const lower = key.toLowerCase();
      if (!value || FORBIDDEN_API_HEADERS.has(lower) || lower.startsWith('sec-')) continue;
      headers[lower] = String(value);
    }
    if (!headers['x-csrf-token']) {
      const ct0 = getCookieValue('ct0');
      if (ct0) headers['x-csrf-token'] = ct0;
    }
    if (!headers['x-twitter-active-user']) headers['x-twitter-active-user'] = 'yes';
    const pageWindow = getPageWindow();
    const fetcher = pageWindow && typeof pageWindow.fetch === 'function'
      ? pageWindow.fetch.bind(pageWindow)
      : fetch.bind(window);
    let response;
    try {
      pageWindow.__xEagleInternalFetch = true;
      response = await fetcher(url, {
        method: 'GET',
        headers,
        credentials: 'include',
        cache: 'no-store'
      });
    } finally {
      try { pageWindow.__xEagleInternalFetch = false; } catch (err) { /* noop */ }
    }
    if (!response || !response.ok) {
      if (response && response.status === 429) {
        apiCooldownUntil = Date.now() + 60000;
        throw new Error('X 接口限流（429），60 秒内不要用快速获取');
      }
      if (response && (response.status === 401 || response.status === 403)) {
        throw new Error(`X 接口鉴权失败（${response.status}），请刷新页面或切换为滚动加载`);
      }
      throw new Error(`X 接口请求失败（${response ? response.status : '无响应'}）`);
    }
    return response.json();
  };

  const getProfileUserId = (handle, op) => {
    const lower = String(handle || '').toLowerCase();
    if (!lower) return '';
    try {
      refreshProfileFromDom(handle);
      const profile = getUserProfile(handle);
      if (profile?.restId) return String(profile.restId);
      for (const item of batchPool.values()) {
        if (String(item?.handle || '').toLowerCase() === lower && item?.tweet?.userId) return String(item.tweet.userId);
      }
      for (const tweet of tweetCache.values()) {
        if (tweetAuthor(tweet).toLowerCase() === lower && tweet.userId) return String(tweet.userId);
      }
      if (op?.variables?.userId && op.pagePath) {
        const pathHandle = String(op.pagePath).split('/').filter(Boolean)[0] || '';
        if (pathHandle.toLowerCase() === lower) return String(op.variables.userId);
      }
    } catch (err) {
      log.debug('getProfileUserId failed', err);
    }
    return '';
  };

  const loadBatchViaApi = async ({ scope, limit }) => {
    const profileHandle = getProfileHandleFromLocation();
    const preferred = profileHandle
      ? [
          'UserOriginalsTimeline', 'UserTweets', 'UserTweetsAndReplies', 'UserMedia',
          'UserMediaTimeline', 'UserPhotoTimeline', 'UserVideoTimeline', 'UserRepliesTimeline', 'UserRepostsTimeline'
        ]
      : ['HomeTimeline', 'HomeLatestTimeline', 'HomeTimelineRelease'];
    const pathHandleOf = (entry) => {
      try {
        const first = String(entry?.pagePath || '').split('/').filter(Boolean)[0] || '';
        return decodeURIComponent(first).replace(/^@/, '').toLowerCase();
      } catch (err) {
        return '';
      }
    };
    const wantedHandle = String(profileHandle || '').toLowerCase();
    const candidates = preferred
      .map((name) => graphqlOps.get(name))
      .filter((entry) => entry && entry.queryId && entry.pathname && entry.origin)
      .sort((a, b) => (b.capturedAt || 0) - (a.capturedAt || 0));
    const matched = wantedHandle
      ? candidates.filter((entry) => !pathHandleOf(entry) || pathHandleOf(entry) === wantedHandle)
      : candidates;
    const op = (matched[0] || candidates[0]) || null;
    if (!op) {
      const captured = [...graphqlOps.keys()].slice(0, 8).join(' / ') || '无';
      throw new Error(profileHandle
        ? `尚未捕获到该主页的时间线请求（如 UserOriginalsTimeline / UserTweets；已捕获：${captured}；先刷新或滚动一下页面再试）`
        : `尚未捕获到首页时间线请求（已捕获：${captured}；先刷新或滚动一下页面再试）`);
    }
    let userId = '';
    if (profileHandle) {
      userId = getProfileUserId(profileHandle, op);
      if (!userId) throw new Error('未拿到作者 ID（快速 API 需要页面先捕获作者请求；先刷新主页或改用滚动加载）');
    }
    const target = Math.min(limit, BATCH_POOL_MAX);
    const seen = new Set();
    let cursor = '';
    let pages = 0;
    let noMediaPages = 0;
    const MAX_PAGES = 30;
    while (batchPool.size < target && pages < MAX_PAGES) {
      await pauseWait({
        isPaused: () => batchPauseSupported && batchPaused,
        shouldStop: () => batchStopRequested
      });
      if (batchStopRequested) break;
      if (Date.now() < apiCooldownUntil) {
        throw new Error('X 接口限流冷却中，请稍后再试或切换为滚动加载');
      }
      const variablesPatch = { cursor: cursor || undefined };
      if (profileHandle) variablesPatch.userId = userId;
      if (op.variables && Object.prototype.hasOwnProperty.call(op.variables, 'includePromotedContent')) {
        variablesPatch.includePromotedContent = false;
      }
      let json;
      try {
        json = await requestGraphqlPage(op, variablesPatch);
      } catch (err) {
        if (pages === 0) throw err;
        log.warn('快速 API 分页失败，保留已取到的结果', err);
        break;
      }
      pages += 1;
      const tweets = collectTimelineTweets(json);
      harvestUsersFromJson(json);
      const pageItems = [];
      for (const tweet of tweets) {
        if (seen.has(tweet.id)) continue;
        seen.add(tweet.id);
        if (profileHandle && tweetAuthor(tweet).toLowerCase() !== profileHandle.toLowerCase()) continue;
        if (buildTasks(tweet).length === 0) continue;
        const item = makeBatchItemFromTweet(tweet, {
          fallbackHandle: tweetAuthor(tweet) || profileHandle || '',
          isRetweet: Boolean(tweet.isRetweet)
        });
        if (item) pageItems.push(item);
      }
      const added = rememberBatchItems(pageItems, { filterHandle: profileHandle, limit: target });
      noMediaPages = added > 0 ? 0 : noMediaPages + 1;
      cursor = collectNextCursor(json);
      if (batchProgress) {
        batchProgress.message = `快速 API 获取中：第 ${pages} 页，已找到 ${batchPool.size} 条（目标 ${target} 条）...`;
        updateBatchProgressUi();
      }
      refreshBatchItems();
      if (panelOpen) {
        renderPanel();
        applyCardPosition();
      }
      if (!cursor || noMediaPages >= 3 || batchPool.size >= target) break;
      await sleep(BATCH_FETCH_PAGE_SLEEP);
    }
    if (batchPool.size === 0 && !batchStopRequested) {
      throw new Error('快速 API 没解析到含图片/视频的推文（可能接口结构变化，可切换为滚动加载）');
    }
  };

  const loadBatchViaScroll = async ({ scope, limit }) => {
    const profileHandle = getProfileHandleFromLocation();
    if (scope === 'authorAll' && !profileHandle) {
      throw new Error('“作者全部作品”需要先打开某个作者的主页（/作者名）');
    }
    const target = Math.min(limit || BATCH_POOL_MAX, BATCH_POOL_MAX);
    const startY = window.scrollY || 0;
    try {
      let noProgress = 0;
      let iterations = 0;
      const maxIterations = 250;
      while (batchPool.size < target && iterations < maxIterations) {
        await pauseWait({
          isPaused: () => batchPauseSupported && batchPaused,
          shouldStop: () => batchStopRequested
        });
        if (batchStopRequested) break;
        const items = collectBatchItems();
        const added = rememberBatchItems(items, { filterHandle: profileHandle, limit: target });
        if (added > 0) {
          noProgress = 0;
          refreshBatchItems();
          if (panelOpen) {
            renderPanel();
            applyCardPosition();
          }
        } else {
          noProgress += 1;
        }
        if (batchProgress) {
          batchProgress.message = `滚动加载中：已找到 ${batchPool.size} 条（目标 ${target} 条）...`;
          updateBatchProgressUi();
        }
        if (batchPool.size >= target) break;
        const beforeHeight = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
        window.scrollTo(0, beforeHeight);
        let waited = 0;
        while (waited < 2400 && !batchStopRequested && !batchPaused) {
          await sleep(200);
          waited += 200;
          const nowHeight = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight);
          if (nowHeight > beforeHeight) break;
        }
        iterations += 1;
        if (noProgress >= 6) break;
      }
    } finally {
      try { window.scrollTo(0, startY); } catch (err) { /* noop */ }
    }
    if (batchPool.size === 0 && !batchStopRequested) {
      throw new Error('滚动加载没找到含图片/视频的推文（可能需要先登录或当前页面没有更多内容）');
    }
  };

  const startBatchLoad = async (optsArg) => {
    if (batchBusy) return;
    const opts = optsArg || {};
    const scope = opts.scope || batchScope;
    const mode = opts.mode || batchFetchMode;
    const limit = scopeToLimit(scope);
    if (scope === 'current' || limit <= 0) {
      refreshBatchItems();
      if (panelOpen) renderPanel();
      return;
    }
    const profileHandle = getProfileHandleFromLocation();
    if (scope === 'authorAll' && !profileHandle) {
      showToast('“作者全部作品”需要先打开某个作者的主页（/作者名）', 3500);
      return;
    }
    batchBusy = true;
    batchLoading = true;
    batchPauseSupported = true;
    batchPaused = false;
    batchStopRequested = false;
    batchLoadHref = location.href;
    batchPool.clear();
    batchItems = [];
    batchSelected.clear();
    batchKnownIds.clear();
    batchListKey = '';
    batchProgress = {
      running: true,
      loading: true,
      paused: false,
      totalTweets: limit,
      doneTweets: 0,
      totalMedia: 0,
      doneMedia: 0,
      saved: 0,
      skipped: 0,
      failed: 0,
      message: `开始获取：${scopeLabel(scope)}（${fetchModeLabel(mode)}）...`
    };
    if (panelOpen) {
      renderPanel();
      applyCardPosition();
    } else {
      updateBatchProgressUi();
    }
    let apiError = null;
    let fallbackUsed = false;
    try {
      if (mode === 'api') {
        try {
          await loadBatchViaApi({ scope, limit });
        } catch (err) {
          apiError = err;
          log.warn('快速 API 获取失败', err);
          if (!batchStopRequested) {
            batchFetchMode = 'scroll';
            batchPaused = false;
            if (batchProgress) {
              batchProgress.message = `快速 API 不可用（${String((err && err.message) || err)}），改用滚动加载...`;
              updateBatchProgressUi();
            }
            showToast(`快速 API 失败：${String((err && err.message) || err)}，已改用滚动加载`, 4000);
            if (panelOpen) {
              renderPanel();
              applyCardPosition();
            }
            await loadBatchViaScroll({ scope, limit });
            fallbackUsed = true;
          }
        }
      } else {
        await loadBatchViaScroll({ scope, limit });
      }
    } catch (err) {
      log.warn('批量获取失败', err);
      showToast(`获取失败：${String((err && err.message) || err)}`, 4000);
    } finally {
      const stopped = batchStopRequested;
      batchBusy = false;
      batchLoading = false;
      batchPauseSupported = false;
      batchPaused = false;
      batchStopRequested = false;
      if (location.href !== batchLoadHref) {
        batchPool.clear();
        batchItems = [];
        batchSelected.clear();
        batchKnownIds.clear();
        batchListKey = '';
      }
      if (batchProgress) {
        batchProgress.running = false;
        batchProgress.loading = false;
        batchProgress.paused = false;
        batchProgress.stopped = stopped;
        batchProgress.message = stopped ? '已停止获取' : `已加载 ${batchPool.size} 条（范围：${scopeLabel(scope)}）`;
        if (fallbackUsed) batchProgress.message += ' · 快速 API 已回退滚动加载';
      }
      if (panelOpen) {
        renderPanel();
        applyCardPosition();
      } else {
        updateBatchProgressUi();
      }
      if (apiError && !fallbackUsed && !stopped && batchProgress) {
        batchProgress.message += `（快速 API 失败：${String((apiError && apiError.message) || apiError)}）`;
        updateBatchProgressUi();
      }
    }
  };

  const collectBatchItems = () => {
    const articles = collectTweetArticles();
    const seen = new Set();
    const items = [];
    articles.forEach((article) => {
      const link = readStatusLink(article);
      const id = String(link.id || '');
      if (!id || seen.has(id)) return;
      seen.add(id);
      const cached = tweetCache.get(id);
      const dom = extractTweetFromDom(id, article);
      const cachedTasks = cached ? buildTasks(cached) : [];
      const domTasks = dom ? buildTasks(dom) : [];
      let tweet = cached;
      let tasks = cachedTasks;
      if (tasks.length === 0 && dom && domTasks.length > 0) {
        tweet = dom;
        tasks = domTasks;
      }
      if (!tweet || tasks.length === 0) return;
      const handle = tweetAuthor(tweet) || link.handle || '';
      const isRetweet = Boolean(tweet.isRetweet) || Boolean(article.querySelector('[data-testid="socialContext"]'));
      const item = makeBatchItemFromTweet(tweet, {
        id,
        article,
        isRetweet,
        fallbackHandle: handle,
        avatar: findAuthorAvatar(article, handle)
      });
      if (item) {
        syncItemProgress(item);
        items.push(item);
      }
    });
    return items;
  };

  const applyBatchFilters = (items) => items.filter((item) => {
    if (batchFilter.ignorePushed && item.pushed) return false;
    if (batchFilter.ignoreRetweets && item.isRetweet) return false;
    if (batchFilter.mediaOnly === 'image' && !(item.images > 0 && item.videos === 0)) return false;
    if (batchFilter.mediaOnly === 'video' && item.videos === 0) return false;
    return true;
  });

  const isJumpEligible = (item) => {
    if (!item) return false;
    if (getMediaProgress(item.tweet, item.id).all) return false;
    if (config.jumpSkipImages === true && Number(item.images || 0) > 0) return false;
    if (config.jumpSkipVideos === true && Number(item.videos || 0) > 0) return false;
    return true;
  };

  const refreshBatchItems = () => {
    let all;
    if (batchScope === 'current') {
      all = collectBatchItems();
    } else {
      all = Array.from(batchPool.values())
        .map((item) => enrichPoolItem(item))
        .map((item) => syncItemProgress(item));
    }
    batchAllItems = all;
    batchUnpushedCount = all.reduce((count, item) => (
      isJumpEligible(item) ? count + 1 : count
    ), 0);
    const filtered = applyBatchFilters(all);
    const key = [
      location.href,
      batchScope,
      batchFilter.ignorePushed,
      batchFilter.ignoreRetweets,
      batchFilter.mediaOnly
    ].join('|');
    if (key !== batchListKey) {
      batchListKey = key;
      batchKnownIds = new Set(filtered.map((item) => item.id));
      batchSelected = new Set(filtered.map((item) => item.id));
    } else {
      const visible = new Set(filtered.map((item) => item.id));
      for (const id of Array.from(batchSelected)) if (!visible.has(id)) batchSelected.delete(id);
      for (const id of visible) {
        if (!batchKnownIds.has(id)) {
          batchKnownIds.add(id);
          batchSelected.add(id);
        }
      }
      for (const id of Array.from(batchKnownIds)) if (!visible.has(id)) batchKnownIds.delete(id);
    }
    batchItems = filtered;
    return filtered;
  };

  const getViewportTweetId = () => {
    const mid = window.innerHeight / 2;
    let bestId = '';
    let bestDistance = Infinity;
    collectTweetArticles().forEach((article) => {
      const rect = article.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      if (rect.bottom < 0 || rect.top > window.innerHeight) return;
      const distance = Math.abs((rect.top + rect.bottom) / 2 - mid);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestId = readStatusLink(article).id || '';
      }
    });
    return bestId;
  };

  const findRenderedArticle = (id) => {
    const targetId = String(id || '');
    if (!targetId) return null;
    const articles = collectTweetArticles();
    for (const article of articles) {
      if (readStatusLink(article).id === targetId) return article;
    }
    return null;
  };

  const buildItemPermalink = (item) => {
    const id = String(item?.id || getTweetId(item?.tweet) || '');
    if (!id) return '';
    const handle = String(item?.handle || tweetAuthor(item?.tweet) || getProfileHandleFromLocation() || '')
      .trim()
      .replace(/^@/, '');
    return handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/web/status/${id}`;
  };

  const collectJumpTarget = () => {
    refreshBatchItems();
    const all = batchAllItems || [];
    const unpushed = all.filter((item) => !getMediaProgress(item.tweet, item.id).all);
    const candidates = unpushed.filter(isJumpEligible);
    if (candidates.length === 0) return { all, unpushed, candidates, chosen: null, anchorIndex: -1 };
    let anchorIndex = -1;
    if (batchJumpCursorId) {
      anchorIndex = all.findIndex((item) => item.id === batchJumpCursorId);
    }
    // 滚动后 X 可能卸载了上一条推文的 DOM，此时用最近跳转记录回溯仍留在列表里的位置，
    // 避免退回「当前视口最近一条」导致反复停在同一条。
    if (anchorIndex < 0 && batchJumpHistory.length) {
      for (let i = batchJumpHistory.length - 1; i >= 0; i -= 1) {
        const idx = all.findIndex((item) => item.id === batchJumpHistory[i]);
        if (idx >= 0) {
          anchorIndex = idx;
          break;
        }
      }
    }
    if (anchorIndex < 0) {
      const viewportId = getViewportTweetId();
      if (viewportId) anchorIndex = all.findIndex((item) => item.id === viewportId);
    }
    let chosen = null;
    if (config.jumpNoUp === true) {
      const start = anchorIndex >= 0 ? anchorIndex + 1 : 0;
      for (let i = start; i < all.length; i += 1) {
        if (isJumpEligible(all[i])) {
          chosen = all[i];
          break;
        }
      }
    } else {
      for (let step = 1; step <= all.length; step += 1) {
        const item = all[(anchorIndex + step + all.length) % all.length];
        if (isJumpEligible(item)) {
          chosen = item;
          break;
        }
      }
    }
    return { all, unpushed, candidates, chosen, anchorIndex };
  };

  const getJumpScrollState = () => {
    const y = Number(window.scrollY ?? window.pageYOffset ?? 0);
    let height = 0;
    try {
      height = Math.max(Number(document.documentElement?.scrollHeight) || 0, Number(document.body?.scrollHeight) || 0);
    } catch (err) { /* noop */ }
    return { y: Number.isFinite(y) ? y : 0, height: Number.isFinite(height) ? height : 0 };
  };

  const findConnectedJumpArticle = (id, item) => {
    const found = findRenderedArticle(id);
    if (found) return found;
    if (item?.article && item.article.isConnected && readStatusLink(item.article).id === id) return item.article;
    return null;
  };

  const getBatchJumpDirection = (item, anchorIndexOverride) => {
    const list = batchAllItems.length ? batchAllItems : batchItems;
    const targetIndex = list.findIndex((entry) => entry.id === item.id);
    let anchorIndex = Number.isInteger(anchorIndexOverride) ? anchorIndexOverride : -1;
    if (anchorIndex < 0) {
      const viewportId = getViewportTweetId();
      anchorIndex = viewportId ? list.findIndex((entry) => entry.id === viewportId) : -1;
    }
    if (anchorIndex < 0 && batchJumpCursorId) anchorIndex = list.findIndex((entry) => entry.id === batchJumpCursorId);
    return targetIndex >= 0 && anchorIndex >= 0 && targetIndex < anchorIndex ? -1 : 1;
  };

  const waitForJumpFrame = () => new Promise((resolve) => {
    const raf = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
    if (raf) {
      raf(() => resolve());
      return;
    }
    setTimeout(resolve, JUMP_LOAD_FRAME_FALLBACK_MS);
  });

  // 沿时间线逐帧连续滚动，每帧都检查目标是否已渲染。
  // 列表内部有内容时不等网络；滑到边界后才等待 X 追加新内容，出现增长立刻继续。
  const scrollAndFindJumpArticle = async (item, direction, maxSteps = JUMP_LOAD_MAX_STEPS, onProgress) => {
    const id = String(item?.id || '');
    if (!id) return null;
    const dir = direction < 0 ? -1 : 1;
    const step = Math.max(320, Math.round((Number(window.innerHeight) || 800) * 0.9));
    const frameStep = Math.max(48, Math.round(step / JUMP_LOAD_FRAMES_PER_STEP));
    const limit = Math.max(1, Number(maxSteps) || JUMP_LOAD_MAX_STEPS);
    const frameBudget = limit * JUMP_LOAD_FRAMES_PER_STEP;
    const startHref = location.href;
    let completed = 0;
    let reportedSteps = 0;
    while (completed < frameBudget) {
      const found = findConnectedJumpArticle(id, item);
      if (found) return found;
      if (location.href !== startHref) return null;
      const before = getJumpScrollState();
      window.scrollBy({ top: dir * frameStep, left: 0, behavior: 'auto' });
      await waitForJumpFrame();
      if (location.href !== startHref) return null;
      completed += 1;
      const rendered = findConnectedJumpArticle(id, item);
      if (rendered) return rendered;
      const after = getJumpScrollState();
      const moved = Math.abs(after.y - before.y) > 1;
      const grew = after.height > before.height + 1;
      const screens = Math.floor(completed / JUMP_LOAD_FRAMES_PER_STEP);
      if (screens > reportedSteps) {
        reportedSteps = screens;
        if (typeof onProgress === 'function') {
          try { onProgress(screens); } catch (err) { /* noop */ }
        }
      }
      if (moved || grew) continue;
      // 已到当前内容的边界。等待期间持续检查目标与页面增长，最多等 3 秒，避免死等或过早判失败。
      let waited = 0;
      let resumed = false;
      while (waited < JUMP_LOAD_STALL_MAX_MS) {
        await sleep(JUMP_LOAD_STALL_POLL_MS);
        waited += JUMP_LOAD_STALL_POLL_MS;
        if (location.href !== startHref) return null;
        const appeared = findConnectedJumpArticle(id, item);
        if (appeared) return appeared;
        const state = getJumpScrollState();
        if (Math.abs(state.y - after.y) > 1 || state.height > after.height + 1) {
          resumed = true;
          break;
        }
      }
      if (!resumed) break;
    }
    return findConnectedJumpArticle(id, item);
  };

  const revealJumpArticle = (article) => {
    if (!article) return false;
    if (batchJumpArticle && batchJumpArticle !== article) {
      try { batchJumpArticle.classList.remove('x-eagle-jump-focus'); } catch (err) { /* noop */ }
    }
    batchJumpArticle = article;
    try {
      article.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (err) {
      article.scrollIntoView();
    }
    article.classList.remove('x-eagle-jump-focus');
    // 重新触发高亮动画
    void article.offsetWidth;
    article.classList.add('x-eagle-jump-focus');
    clearTimeout(batchJumpTimer);
    batchJumpTimer = setTimeout(() => {
      try { article.classList.remove('x-eagle-jump-focus'); } catch (err) { /* noop */ }
      if (batchJumpArticle === article) batchJumpArticle = null;
    }, 3200);
    return true;
  };

  const resolveBatchJumpTarget = (item) => {
    const targetId = String(item?.id || '');
    if (!targetId) return null;
    const article = findConnectedJumpArticle(targetId, item);
    if (article) return { article, url: '' };
    const url = buildItemPermalink(item);
    return url ? { article: null, url } : null;
  };

  // 显式选择新标签页模式时使用：不改写当前地址，保留已获取的列表、筛选与记录状态。
  const openTweetInNewTab = (url) => {
    try {
      if (typeof GM_openInTab === 'function') {
        const opened = GM_openInTab(url, { active: true });
        if (opened === null || opened === false) {
          log.warn('新标签页打开失败：浏览器拒绝了新标签页请求，当前页面保持不动', { url });
          return false;
        }
        return true;
      }
      if (typeof window.open === 'function') {
        const opened = window.open(url, '_blank');
        if (opened) {
          try { opened.opener = null; } catch (err) { /* noop */ }
          return true;
        }
      }
      log.warn('新标签页打开失败：浏览器未提供可用的新标签页接口，当前页面保持不动', { url });
      return false;
    } catch (err) {
      log.warn('新标签页打开失败，当前页面保持不动', { url, message: String((err && err.message) || err) });
      return false;
    }
  };

  const jumpToBatchItem = async (item) => {
    if (batchBusy) return;
    if (batchJumping) {
      showToast('正在定位，请稍候', 2000);
      return;
    }
    const target = resolveBatchJumpTarget(item);
    if (!target) {
      showToast('没找到这条推文在页面上的位置，请刷新页面后重试', 3000);
      return;
    }
    if (target.article) {
      revealJumpArticle(target.article);
      showToast('已定位到这条推文', 2200);
      return;
    }
    if (!jumpOpensNewTab()) {
      batchJumping = true;
      const startHref = location.href;
      showToast('正在把目标推文加载到当前页面，请稍候...', 30000);
      try {
        const loadDirection = getBatchJumpDirection(item);
        const article = await scrollAndFindJumpArticle(item, loadDirection, JUMP_LOAD_MAX_STEPS, (loadedSteps) => {
          if (loadedSteps === 1 || loadedSteps % JUMP_LOAD_PROGRESS_EVERY_STEPS === 0) {
            showToast(`正在加载目标推文（已向${loadDirection < 0 ? '上' : '下'}滚动 ${loadedSteps} 次）...`, 30000);
          }
        });
        if (article) {
          revealJumpArticle(article);
          showToast('已加载并定位到这条推文', 2400);
        } else if (location.href === startHref) {
          showToast('未能把目标推文加载到当前页面：已到列表尽头或页面停止加载。当前页面未离开，可在设置里改用「在新标签页打开尚未加载的推文」', 5500);
        }
      } catch (err) {
        log.warn('加载目标推文失败', { id: item?.id, message: String((err && err.message) || err) });
        if (location.href === startHref) showToast('加载目标推文失败，请刷新页面后重试；当前页面未离开', 3500);
      } finally {
        batchJumping = false;
      }
      return;
    }
    if (openTweetInNewTab(target.url)) {
      showToast('这条推文未在当前时间线加载，已在新标签页打开；当前页面保持不变', 3000);
    } else {
      showToast('未能打开新标签页：请允许打开新标签页后重试，当前页面未离开', 3500);
    }
  };

  const jumpToNextUnpushed = async () => {
    if (batchJumping) return;
    if (batchBusy || batchLoading) {
      showToast('正在处理中，请稍候', 2000);
      return;
    }
    if (!getProfileHandleFromLocation()) {
      showToast('请先打开某个作者的主页（/作者名）再使用「跳转到未推送」', 3500);
      return;
    }
    batchJumping = true;
    if (batchJumpBtnEl) {
      batchJumpBtnEl.disabled = true;
      batchJumpBtnEl.textContent = jumpOpensNewTab() ? '定位中...' : '加载目标中...';
    }
    try {
      let target = collectJumpTarget();
      // 当前页面的作品都在「当前列表」里：已加载的作品没有未推送时，向下滚动让 X 继续加载。
      if (!target.chosen && batchScope === 'current') {
        for (let step = 0; step < 8 && !target.chosen; step += 1) {
          window.scrollBy({ top: Math.max(320, Math.round(window.innerHeight * 0.85)), left: 0, behavior: 'auto' });
          await sleep(1100);
          target = collectJumpTarget();
        }
      }
      const { all, unpushed, candidates, chosen, anchorIndex } = target;
      if (!chosen) {
        let msg;
        if (unpushed.length > 0) {
          msg = '未推送推文都被「跳过图片 / 跳过视频」过滤掉了，请调整设置或列表';
        } else if (batchScope === 'current') {
          msg = '已向下加载更多，仍没有找到未推送的推文';
        } else if (config.jumpNoUp === true) {
          msg = '下方没有符合条件的未推送推文（已开启不向上跳转）';
        } else {
          msg = '当前列表没有符合条件的未推送推文';
        }
        showToast(msg, 3000);
        return;
      }
      batchJumpCursorId = chosen.id;
      batchJumpHistory.push(chosen.id);
      if (batchJumpHistory.length > 50) batchJumpHistory.shift();
      let article = findConnectedJumpArticle(chosen.id, chosen);
      if (!article) {
        const chosenIndex = all.findIndex((item) => item.id === chosen.id);
        const direction = anchorIndex >= 0 && chosenIndex >= 0 && chosenIndex < anchorIndex ? -1 : 1;
        if (!jumpOpensNewTab()) {
          // 默认：持续滚动让 X 将目标推文渲染出来，找到后只定位高亮；失败不离开当前列表。
          const startHref = location.href;
          showToast('正在把目标推文加载到当前页面，请稍候...', 30000);
          article = await scrollAndFindJumpArticle(chosen, direction, JUMP_LOAD_MAX_STEPS, (loadedSteps) => {
            if (loadedSteps === 1 || loadedSteps % JUMP_LOAD_PROGRESS_EVERY_STEPS === 0) {
              showToast(`正在加载目标推文（已向${direction < 0 ? '上' : '下'}滚动 ${loadedSteps} 次）...`, 30000);
            }
          });
          if (!article) {
            if (location.href === startHref) {
              showToast('未能把目标推文加载到当前页面：已到列表尽头或页面停止加载。当前列表保持不变，可在设置里改用「在新标签页打开尚未加载的推文」', 5500);
            }
            return;
          }
        }
      }
      console.info(`[x-eagle] 跳转到未推送：id=${chosen.id} 锚点索引=${anchorIndex} 总数=${all.length} 候选=${candidates.length} 跳过图片=${config.jumpSkipImages === true} 跳过视频=${config.jumpSkipVideos === true} 不向上=${config.jumpNoUp === true} 打开方式=${config.jumpUnloadedMode}`);
      if (revealJumpArticle(article)) {
        showToast(`已定位到下一条未推送推文（共 ${candidates.length} 条未推送）`, 2200);
        return;
      }
      if (!jumpOpensNewTab()) {
        showToast('目标推文已加载，但未能滚动到它的位置，请重试', 3000);
        return;
      }
      const url = buildItemPermalink(chosen);
      if (url) {
        if (openTweetInNewTab(url)) {
          showToast('该推文未在当前时间线加载，已在新标签页打开；当前列表保持不变', 3000);
        } else {
          showToast('未能打开新标签页：请允许打开新标签页后重试，当前页面未离开', 3500);
        }
      } else {
        showToast('没找到这条推文在页面上的位置，请滚动页面后重试', 3000);
      }
    } catch (err) {
      console.warn('[x-eagle] 跳转到未推送失败', err);
      showToast('跳转失败，请刷新页面后重试', 2500);
    } finally {
      batchJumping = false;
      if (batchJumpBtnEl) batchJumpBtnEl.textContent = '跳转到未推送';
      updateBatchFooter();
    }
  };

  const updateBatchFooter = () => {
    if (!batchPushBtnEl) return;
    const chosen = batchItems.filter((item) => batchSelected.has(item.id));
    const count = chosen.reduce((sum, item) => sum + item.mediaCount, 0);
    batchPushBtnEl.textContent = batchLoading
      ? '正在获取列表...'
      : batchBusy ? '推送中...' : `推送到 Eagle（${count} 个媒体文件）`;
    batchPushBtnEl.disabled = batchBusy || count === 0;
    if (batchMasterEl) {
      const total = batchItems.length;
      const selectedCount = chosen.length;
      batchMasterEl.disabled = batchBusy || total === 0;
      batchMasterEl.checked = total > 0 && selectedCount === total;
      batchMasterEl.indeterminate = selectedCount > 0 && selectedCount < total;
    }
    if (batchStopBtnEl) {
      batchStopBtnEl.style.display = batchBusy ? '' : 'none';
      batchStopBtnEl.disabled = batchBusy && batchStopRequested;
    }
    if (batchPauseBtnEl) {
      const showPause = batchBusy && batchPauseSupported;
      batchPauseBtnEl.style.display = showPause ? '' : 'none';
      batchPauseBtnEl.textContent = batchPaused ? '继续' : '暂停';
      batchPauseBtnEl.disabled = !showPause || batchStopRequested;
    }
    if (batchRefreshBtnEl) batchRefreshBtnEl.disabled = batchBusy;
    if (batchJumpBtnEl) {
      const canLoadMore = batchScope === 'current';
      if (batchJumping) {
        batchJumpBtnEl.disabled = true;
        batchJumpBtnEl.textContent = jumpOpensNewTab() ? '定位中...' : '加载目标中...';
      } else {
        batchJumpBtnEl.textContent = '跳转到未推送';
        batchJumpBtnEl.disabled = batchBusy || batchLoading || (batchUnpushedCount === 0 && !canLoadMore);
      }
      batchJumpBtnEl.title = batchJumping
        ? (jumpOpensNewTab() ? '正在定位下一条未推送推文...' : '正在把目标推文加载到当前页面并定位...')
        : batchUnpushedCount > 0
          ? `在作者主页定位到下一条未推送的推文（当前 ${batchUnpushedCount} 条符合跳转条件）`
          : canLoadMore
            ? '当前已加载列表没有可跳转的未推送推文；点击会向下加载更多再查找'
            : '当前列表没有符合跳转条件的未推送推文';
    }
    if (cardEl) {
      cardEl.querySelectorAll('.x-eagle-batch-row-btn').forEach((btn) => { btn.disabled = batchBusy; });
      cardEl.querySelectorAll('.x-eagle-batch-jump-btn').forEach((btn) => {
        btn.title = `跳转到这条推文（已加载则滚动定位；未加载时${jumpOpensNewTab() ? '在新标签页打开' : '先加载到目标再定位'}）`;
      });
      cardEl.querySelectorAll('.x-eagle-batch-check').forEach((el) => { el.disabled = batchBusy; });
    }
  };

  const updateBatchProgressUi = () => {
    if (batchProgressEl) batchProgressEl.textContent = batchProgress ? String(batchProgress.message || '') : '';
  };

  const updateBatchRowStatus = (id) => {
    if (!cardEl) return;
    const row = [...cardEl.querySelectorAll('.x-eagle-batch-item')]
      .find((el) => el.dataset.batchId === String(id));
    if (!row) return;
    const item = batchItems.find((it) => it.id === String(id));
    const badge = row.querySelector('.x-eagle-batch-badge');
    if (!badge || !item) return;
    syncItemProgress(item);
    const progress = item.mediaProgress || getMediaProgress(item.tweet, item.id);
    badge.textContent = progress.all
      ? '已推送'
      : progress.partial ? `已推 ${progress.pushed}/${progress.total}` : '未推送';
    badge.classList.toggle('x-eagle-batch-badge-pushed', Boolean(progress.all));
    badge.classList.toggle('x-eagle-batch-badge-partial', Boolean(progress.partial));
  };

  const pushSingleBatchItem = async (id) => {
    if (batchBusy) {
      showToast('正在批量推送，请稍候', 2000);
      return;
    }
    const item = batchItems.find((it) => it.id === String(id));
    if (!item) return;
    batchBusy = true;
    batchStopRequested = false;
    batchPauseSupported = true;
    batchPaused = false;
    batchProgress = {
      running: true,
      stopped: false,
      totalTweets: 1,
      doneTweets: 0,
      totalMedia: item.mediaCount,
      doneMedia: 0,
      saved: 0,
      skipped: 0,
      failed: 0,
      message: `推送中：${item.id}...`
    };
    updateBatchFooter();
    updateBatchProgressUi();
    try {
      const result = await pushTweet(item.tweet, {
        silent: false,
        isPaused: () => batchPauseSupported && batchPaused,
        shouldStop: () => batchStopRequested,
        onProgress: (p) => {
          batchProgress.doneMedia = p.done || 0;
          const bridgeSuffix = p.bridge ? ` · 下载桥：${formatBridgeTaskProgress(p.bridge)}` : '';
          batchProgress.message = `推送中：${p.done || 0}/${item.mediaCount} 个媒体...${bridgeSuffix}`;
          updateBatchProgressUi();
        }
      });
      batchProgress.doneMedia = result?.processed || item.mediaCount;
      batchProgress.doneTweets = 1;
      syncItemProgress(item);
      updateBatchRowStatus(item.id);
      if (result?.stopped) {
        batchProgress.message = `已停止：本次成功 ${result.saved || 0}，跳过 ${result.skipped || 0}，失败 ${result.failed || 0}`;
      } else if (result?.bridge) {
        const detail = result.firstError ? `；原因：${result.firstError}` : '';
        const warning = result.warnings && result.warnings[0] ? `；提示：${result.warnings[0]}` : '';
        batchProgress.message = result.ok
          ? `已完成：已入库 ${result.saved || 0}，跳过 ${result.skipped || 0}，失败 ${result.failed || 0}${warning}`
          : `未完成：已入库 ${result.saved || 0}，跳过 ${result.skipped || 0}，失败 ${result.failed || 0}${detail}${warning}`;
      } else if (result && ((result.saved || 0) > 0 || (result.skipped || 0) > 0)) {
        batchProgress.message = `已完成：成功 ${result.saved || 0}，跳过 ${result.skipped || 0}，失败 ${result.failed || 0}`;
      } else {
        const detail = result?.firstError ? `；原因：${result.firstError}` : '';
        batchProgress.message = `未完成：成功 ${result?.saved || 0}，跳过 ${result?.skipped || 0}，失败 ${result?.failed || 0}${detail}`;
      }
    } catch (err) {
      batchProgress.message = `推送失败：${String((err && err.message) || err)}`;
      log.warn('batch single push failed', err);
    } finally {
      batchBusy = false;
      batchStopRequested = false;
      batchPauseSupported = false;
      batchPaused = false;
      batchProgress.running = false;
      batchProgress.paused = false;
      updateBatchFooter();
      updateBatchProgressUi();
      if (panelOpen) renderPanel();
    }
  };

  const runBatchPanelPush = async () => {
    if (batchBusy) return;
    const items = batchItems.filter((item) => batchSelected.has(item.id));
    if (items.length === 0) {
      showToast('没有选中任何推文', 2500);
      return;
    }
    const totalMedia = items.reduce((sum, item) => sum + item.mediaCount, 0);
    batchBusy = true;
    batchStopRequested = false;
    batchPauseSupported = true;
    batchPaused = false;
    batchProgress = {
      running: true,
      stopped: false,
      paused: false,
      totalTweets: items.length,
      doneTweets: 0,
      totalMedia,
      doneMedia: 0,
      saved: 0,
      skipped: 0,
      failed: 0,
      message: `准备推送 ${items.length} 条推文（${totalMedia} 个媒体文件）...`
    };
    updateBatchFooter();
    updateBatchProgressUi();
    const batchKey = `batch:${Date.now()}`;
    let stopped = false;
    let okTweets = 0;
    let failTweets = 0;
    let firstBridgeError = '';
    let bridgeWarning = '';
    try {
      for (let i = 0; i < items.length; i += 1) {
        if (batchStopRequested) {
          stopped = true;
          break;
        }
        const item = items[i];
        const mediaBase = batchProgress.doneMedia;
        batchProgress.message = `推送中 ${i + 1}/${items.length} 条（媒体 ${mediaBase}/${totalMedia}）...`;
        updateBatchProgressUi();
        try {
          const result = await pushTweet(item.tweet, {
            silent: true,
            batchKey,
            isPaused: () => batchPauseSupported && batchPaused,
            shouldStop: () => batchStopRequested,
            onProgress: (p) => {
              batchProgress.doneMedia = mediaBase + (p.done || 0);
              const bridgeSuffix = p.bridge ? ` · 下载桥：${formatBridgeTaskProgress(p.bridge)}` : '';
              batchProgress.message = `推送中 ${i + 1}/${items.length} 条（媒体 ${batchProgress.doneMedia}/${totalMedia}）...${bridgeSuffix}`;
              updateBatchProgressUi();
            }
          });
          if (result && result.firstError && !firstBridgeError) firstBridgeError = result.firstError;
          if (result && Array.isArray(result.warnings) && result.warnings[0] && !bridgeWarning) bridgeWarning = result.warnings[0];
          batchProgress.doneMedia = mediaBase + (result.processed || 0);
          batchProgress.saved += result.saved || 0;
          batchProgress.skipped += result.skipped || 0;
          batchProgress.failed += result.failed || 0;
          syncItemProgress(item);
          updateBatchRowStatus(item.id);
          if (result.bridge && !result.stopped && result.ok !== true) {
            // 桥的 ok=false 含部分媒体失败或取消，不能把该作品算成完成推送。
            failTweets += 1;
            batchProgress.doneTweets = i + 1;
          } else if (!result.stopped && ((result.saved || 0) > 0 || (result.skipped || 0) > 0)) {
            okTweets += 1;
            batchProgress.doneTweets = i + 1;
          } else if (!result.stopped) {
            failTweets += 1;
            batchProgress.doneTweets = i + 1;
          }
          if (result.stopped) {
            stopped = true;
            batchStopRequested = true;
            break;
          }
        } catch (err) {
          failTweets += 1;
          batchProgress.failed += 1;
          batchProgress.doneTweets = i + 1;
          log.warn('batch panel push failed', err);
        }
        updateBatchProgressUi();
      }
    } finally {
      batchBusy = false;
      batchStopRequested = false;
      batchPauseSupported = false;
      batchPaused = false;
    }
    batchProgress.running = false;
    batchProgress.paused = false;
    batchProgress.stopped = stopped;
    const parts = [`成功 ${okTweets} 条`];
    if (failTweets > 0) parts.push(`失败 ${failTweets} 条`);
    if (stopped) parts.push('已停止');
    const bridgeErrorText = firstBridgeError ? `；原因：${firstBridgeError}` : '';
    const bridgeWarningText = bridgeWarning ? `；提示：${bridgeWarning}` : '';
    batchProgress.message = `批量结束：${parts.join('，')}；媒体成功 ${batchProgress.saved}，跳过 ${batchProgress.skipped}，失败 ${batchProgress.failed}${bridgeErrorText}${bridgeWarningText}`;
    showToast(batchProgress.message, 5000);
    if (panelOpen) {
      renderPanel();
      applyCardPosition();
    }
  };

  const profileFetchState = new Map();
  const fetchProfileFromApi = async (handle) => {
    const key = String(handle || '').replace(/^@/, '').trim().toLowerCase();
    if (!key) return null;
    if (Date.now() < apiCooldownUntil) return null;
    const prev = profileFetchState.get(key);
    if (prev && (prev.inFlight || Date.now() - prev.lastAttempt < 60000)) return null;
    profileFetchState.set(key, { inFlight: true, lastAttempt: Date.now() });
    try {
      const opName = USER_API_OPS.UserByScreenName;
      const captured = graphqlOps.get(opName) || graphqlOps.get('UserByScreenName');
      const op = captured || {
        name: opName,
        operationName: 'UserByScreenName',
        queryId: opName,
        origin: location.origin,
        pathname: `/i/api/graphql/${opName}/UserByScreenName`,
        search: '',
        headers: {},
        variables: { withSafetyModeUserFields: true }
      };
      const json = await requestGraphqlPage(op, { screen_name: key });
      const result = json?.data?.user?.result || json?.data?.user || null;
      if (result) cacheUser(result);
      harvestUsersFromJson(json);
      return getUserProfile(key);
    } catch (err) {
      log.debug('fetchProfileFromApi failed', err);
      return null;
    } finally {
      profileFetchState.set(key, { inFlight: false, lastAttempt: Date.now() });
    }
  };

  const renderBatchPanel = () => {
    batchPushBtnEl = null;
    batchMasterEl = null;
    batchProgressEl = null;
    batchStopBtnEl = null;
    batchRefreshBtnEl = null;
    batchPauseBtnEl = null;
    batchJumpBtnEl = null;
    const items = refreshBatchItems();
    const totalImages = items.reduce((sum, item) => sum + item.images, 0);
    const totalVideos = items.reduce((sum, item) => sum + item.videos, 0);
    const controls = document.createElement('div');
    controls.className = 'x-eagle-batch-controls';
    const addSelectField = (labelText, options, value, disabled, onChange) => {
      const row = document.createElement('label');
      row.className = 'x-eagle-batch-control';
      const label = document.createElement('span');
      label.textContent = labelText;
      const select = document.createElement('select');
      select.className = 'x-eagle-batch-select';
      select.disabled = Boolean(disabled);
      options.forEach((entry) => {
        const option = document.createElement('option');
        option.value = entry.value;
        option.textContent = entry.label;
        select.appendChild(option);
      });
      select.value = options.some((entry) => entry.value === value)
        ? value
        : (options[0] ? options[0].value : '');
      select.addEventListener('change', () => {
        if (batchBusy) {
          select.value = value;
          return;
        }
        onChange(select.value);
      });
      row.appendChild(label);
      row.appendChild(select);
      controls.appendChild(row);
    };
    addSelectField('下载范围：', BATCH_SCOPE_OPTIONS, batchScope, batchBusy, (value) => {
      if (value === 'authorAll' && !getProfileHandleFromLocation()) {
        showToast('“作者全部作品”需要先打开某个作者的主页（/作者名）', 3500);
        renderPanel();
        return;
      }
      batchScope = value;
      batchPool.clear();
      batchItems = [];
      batchSelected.clear();
      batchKnownIds.clear();
      batchListKey = '';
      batchProgress = null;
      renderPanel();
      applyCardPosition();
    });
    addSelectField('获取方式：', BATCH_FETCH_OPTIONS, batchFetchMode, batchBusy, (value) => {
      batchFetchMode = value;
      if (value === 'api') showToast('快速 API 为实验功能，失败会自动回退到页面滚动', 3000);
      renderPanel();
    });
    cardEl.appendChild(controls);

    const filters = document.createElement('div');
    filters.className = 'x-eagle-batch-filters';
    const addFilter = (labelText, checked, onChange) => {
      const label = document.createElement('label');
      label.className = 'x-eagle-batch-filter';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = checked;
      input.disabled = batchBusy;
      input.addEventListener('change', () => {
        if (batchBusy) {
          input.checked = !input.checked;
          return;
        }
        onChange(input.checked);
        batchListKey = '';
        batchKnownIds.clear();
        batchSelected.clear();
        renderPanel();
      });
      const text = document.createElement('span');
      text.textContent = labelText;
      label.appendChild(input);
      label.appendChild(text);
      filters.appendChild(label);
    };
    addFilter('忽略已推送', batchFilter.ignorePushed, (checked) => { batchFilter.ignorePushed = checked; });
    addFilter('忽略转推', batchFilter.ignoreRetweets, (checked) => { batchFilter.ignoreRetweets = checked; });
    addFilter('仅图片', batchFilter.mediaOnly === 'image', (checked) => { batchFilter.mediaOnly = checked ? 'image' : 'all'; });
    addFilter('仅视频', batchFilter.mediaOnly === 'video', (checked) => { batchFilter.mediaOnly = checked ? 'video' : 'all'; });
    cardEl.appendChild(filters);

    const stats = document.createElement('div');
    stats.className = 'x-eagle-batch-stats';
    const statsText = document.createElement('span');
    statsText.textContent = batchLoading
      ? `正在获取（已找到 ${batchPool.size} 条）...`
      : `找到 ${items.length} 条含图片/视频的推文`;
    const statsCounts = document.createElement('strong');
    statsCounts.textContent = `图片 ${totalImages} · 视频 ${totalVideos}`;
    statsText.appendChild(document.createTextNode(' '));
    statsText.appendChild(statsCounts);
    stats.appendChild(statsText);
    const allLabel = document.createElement('label');
    allLabel.className = 'x-eagle-batch-all';
    const master = document.createElement('input');
    master.type = 'checkbox';
    master.disabled = batchBusy || items.length === 0;
    master.addEventListener('change', () => {
      if (master.checked) items.forEach((item) => batchSelected.add(item.id));
      else items.forEach((item) => batchSelected.delete(item.id));
      if (cardEl) cardEl.querySelectorAll('.x-eagle-batch-check').forEach((el) => { el.checked = master.checked; });
      updateBatchFooter();
    });
    batchMasterEl = master;
    allLabel.appendChild(master);
    const allText = document.createElement('span');
    allText.textContent = '全选';
    allLabel.appendChild(allText);
    stats.appendChild(allLabel);
    const refreshBtn = makeButton(batchScope === 'current' ? '刷新列表' : '获取列表', 'x-eagle-batch-row-btn', () => {
      if (batchBusy) return;
      if (batchScope === 'current') {
        batchListKey = '';
        batchKnownIds.clear();
        batchSelected.clear();
        renderPanel();
        return;
      }
      startBatchLoad({ scope: batchScope, mode: batchFetchMode }).then();
    });
    batchRefreshBtnEl = refreshBtn;
    stats.appendChild(refreshBtn);
    const jumpBtn = makeButton('跳转到未推送', 'x-eagle-batch-row-btn', () => {
      jumpToNextUnpushed();
    });
    jumpBtn.title = '在作者主页滚动定位到下一条未推送的推文';
    batchJumpBtnEl = jumpBtn;
    stats.appendChild(jumpBtn);
    cardEl.appendChild(stats);

    const list = document.createElement('div');
    list.className = 'x-eagle-batch-list';
    if (items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'x-eagle-state-msg';
      if (batchLoading) {
        empty.textContent = `正在获取「${scopeLabel(batchScope)}」（${fetchModeLabel(batchFetchMode)}）...`;
      } else if (batchScope === 'current') {
        empty.textContent = '当前列表没有符合条件的推文。先滚动 X 页面加载更多，再点「刷新列表」；也可以取消勾选筛选条件。';
      } else if (batchPool.size === 0) {
        empty.textContent = `还没有获取「${scopeLabel(batchScope)}」。选好下载范围和获取方式后，点击上方「获取列表」；滚动加载完成后页面会回到原位置。`;
      } else {
        empty.textContent = '已获取到的列表在当前筛选条件下没有推文，取消筛选条件（如「忽略已推送」）再试试。';
      }
      list.appendChild(empty);
    }
    items.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'x-eagle-batch-item';
      row.dataset.batchId = item.id;
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'x-eagle-batch-check';
      check.checked = batchSelected.has(item.id);
      check.disabled = batchBusy;
      check.addEventListener('change', () => {
        if (check.checked) batchSelected.add(item.id);
        else batchSelected.delete(item.id);
        updateBatchFooter();
      });
      row.appendChild(check);
      const thumbWrap = document.createElement('div');
      thumbWrap.className = 'x-eagle-batch-thumb-wrap';
      const thumb = batchThumbUrl(item.tweet);
      if (thumb) {
        const img = document.createElement('img');
        img.className = 'x-eagle-batch-thumb';
        img.src = thumb;
        img.alt = '';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        thumbWrap.appendChild(img);
      } else {
        thumbWrap.textContent = item.videos > 0 ? '视频' : '图片';
      }
      row.appendChild(thumbWrap);
      const body = document.createElement('div');
      body.className = 'x-eagle-batch-body';
      const text = document.createElement('div');
      text.className = 'x-eagle-batch-text';
      text.textContent = tweetDesc(item.tweet) || tweetTitle(item.tweet) || '（无文本）';
      const meta = document.createElement('div');
      meta.className = 'x-eagle-batch-meta';
      const date = formatTime(item.tweet.createdAt);
      if (date) meta.appendChild(document.createTextNode(date));
      if (item.images > 0) meta.appendChild(document.createTextNode(`图 ${item.images}`));
      if (item.videos > 0) meta.appendChild(document.createTextNode(`视频 ${item.videos}`));
      if (item.isRetweet) meta.appendChild(document.createTextNode('转推'));
      const badge = document.createElement('span');
      const progress = item.mediaProgress || getMediaProgress(item.tweet, item.id);
      badge.className = 'x-eagle-batch-badge'
        + (progress.all ? ' x-eagle-batch-badge-pushed' : '')
        + (progress.partial ? ' x-eagle-batch-badge-partial' : '');
      badge.textContent = progress.all
        ? '已推送'
        : progress.partial ? `已推 ${progress.pushed}/${progress.total}` : '未推送';
      meta.appendChild(badge);
      body.appendChild(text);
      body.appendChild(meta);
      row.appendChild(body);
      const jumpRowBtn = makeButton('跳转', 'x-eagle-batch-row-btn x-eagle-batch-jump-btn', () => {
        jumpToBatchItem(item);
      });
      jumpRowBtn.title = `跳转到这条推文（已加载则滚动定位；未加载时${jumpOpensNewTab() ? '在新标签页打开' : '先加载到目标再定位'}）`;
      jumpRowBtn.disabled = batchBusy;
      row.appendChild(jumpRowBtn);
      const rowBtn = makeButton('推送', 'x-eagle-batch-row-btn', () => {
        if (batchBusy) return;
        pushSingleBatchItem(item.id).then();
      });
      rowBtn.disabled = batchBusy;
      row.appendChild(rowBtn);
      list.appendChild(row);
    });
    cardEl.appendChild(list);

    const footer = document.createElement('div');
    footer.className = 'x-eagle-batch-footer';
    const pushBtn = makeButton('推送到 Eagle', 'x-eagle-primary', () => { runBatchPanelPush().then(); });
    batchPushBtnEl = pushBtn;
    footer.appendChild(pushBtn);
    const pauseBtn = makeButton('暂停', 'x-eagle-mini x-eagle-batch-pause', () => {
      if (!batchBusy || !batchPauseSupported) return;
      batchPaused = !batchPaused;
      if (batchPaused) {
        if (batchProgress) {
          if (batchProgress._resumeMessage === undefined) batchProgress._resumeMessage = batchProgress.message || '';
          batchProgress.paused = true;
          batchProgress.message = '已暂停（点「继续」续传）...';
        }
      } else if (batchProgress) {
        batchProgress.paused = false;
        if (batchProgress._resumeMessage !== undefined) {
          batchProgress.message = batchProgress._resumeMessage;
          delete batchProgress._resumeMessage;
        }
      }
      pauseBtn.textContent = batchPaused ? '继续' : '暂停';
      updateBatchProgressUi();
    });
    pauseBtn.style.display = 'none';
    batchPauseBtnEl = pauseBtn;
    footer.appendChild(pauseBtn);
    const stopBtn = makeButton('停止', 'x-eagle-mini x-eagle-batch-stop', () => {
      if (!batchBusy) return;
      batchStopRequested = true;
      if (batchProgress) batchProgress.message = batchPaused ? '正在停止...' : '正在停止（当前步骤完成后停止）...';
      updateBatchProgressUi();
      batchStopBtnEl.disabled = true;
    });
    stopBtn.style.display = batchBusy ? '' : 'none';
    batchStopBtnEl = stopBtn;
    footer.appendChild(stopBtn);
    cardEl.appendChild(footer);
    const progress = document.createElement('div');
    progress.className = 'x-eagle-batch-progress';
    batchProgressEl = progress;
    cardEl.appendChild(progress);
    updateBatchFooter();
    updateBatchProgressUi();
  };

  const buildPanelTabs = () => {
    const tabs = document.createElement('div');
    tabs.className = 'x-eagle-tabs';
    const tabDefs = [['single', '当前作品']];
    if (config.batchPush !== false) tabDefs.push(['batch', '批量推送']);
    tabDefs.forEach(([tab, label]) => {
      const btn = makeButton(label, 'x-eagle-tab' + (panelTab === tab ? ' x-eagle-tab-on' : ''), () => {
        if (tab === 'batch' && isStatusDetailPage()) {
          showToast('详情页只支持单条推送', 2000);
          return;
        }
        if (panelTab === tab) return;
        panelTab = tab;
        if (tab === 'batch') {
          batchListKey = '';
          batchKnownIds.clear();
          batchSelected.clear();
        }
        renderPanel();
        applyCardPosition();
      });
      if (tab === 'batch' && isStatusDetailPage()) {
        btn.disabled = true;
        btn.title = '详情页只支持单条推送';
      }
      tabs.appendChild(btn);
    });
    return tabs;
  };

  const renderPanel = () => {
    if (!cardEl) return;
    if (panelTab === 'batch' && (config.batchPush === false || isStatusDetailPage())) panelTab = 'single';
    cardEl.classList.toggle('x-eagle-card-batch', panelTab === 'batch');
    cardEl.innerHTML = '';
    cardEl.appendChild(buildPanelTabs());
    if (panelTab === 'batch') {
      renderBatchPanel();
      return;
    }
    const tweet = getCurrentTweet(false);
    const anyBusy = busy || batchBusy;

    const title = document.createElement('h4');
    title.className = 'x-eagle-title';
    title.textContent = tweet ? (tweetTitle(tweet) || getTweetId(tweet) || '当前作品') : '当前作品';
    cardEl.appendChild(title);

    const sub = document.createElement('div');
    sub.className = 'x-eagle-sub';
    const mediaCount = tweet && Array.isArray(tweet.media) ? tweet.media.length : 0;
    sub.textContent = tweet
      ? `@${tweetAuthor(tweet) || '未知作者'} · ${mediaCount === 0 ? '无媒体' : (isVideoTweet(tweet) ? '视频/GIF' : `图集 ${mediaCount} 张`)}`
      : (getCurrentTweetId() ? '没读到作品数据，请刷新后重试' : '打开作品详情页（地址栏含 /status/）再推送');
    sub.textContent += ` · v${GM_info.script.version}`;
    cardEl.appendChild(sub);

    // Eagle 目标
    const eagleBox = document.createElement('div');
    eagleBox.className = 'x-eagle-box';
    const eagleHead = document.createElement('div');
    eagleHead.className = 'x-eagle-head';
    const eagleHeadLabel = document.createElement('span');
    eagleHeadLabel.textContent = 'Eagle 目标';
    const eagleHeadValue = document.createElement('span');
    eagleHeadValue.className = 'x-eagle-state';
    eagleHeadValue.textContent = eagleTargetLabel();
    eagleHead.appendChild(eagleHeadLabel);
    eagleHead.appendChild(eagleHeadValue);
    eagleBox.appendChild(eagleHead);

    // 第一行：目录 / 标签
    const rowTarget = document.createElement('div');
    rowTarget.className = 'x-eagle-row';
    rowTarget.appendChild(makeButton('目录', 'x-eagle-mini', () => {
      openEaglePicker({
        mode: 'folder',
        onChange: (patch) => {
          config.folderId = patch.folder_id || '';
          config.folderName = patch.folder_name || '';
          saveConfig();
          renderPanel();
        }
      });
    }));
    rowTarget.appendChild(makeButton('标签', 'x-eagle-mini', () => {
      openEaglePicker({
        mode: 'tag',
        onChange: (patch) => {
          config.tags = Array.isArray(patch.tags) ? patch.tags : [];
          saveConfig();
          renderPanel();
        }
      });
    }));
    eagleBox.appendChild(rowTarget);

    // 第二行：作者名为文件夹 / 作者名为标签
    const rowAuthor = document.createElement('div');
    rowAuthor.className = 'x-eagle-row';
    const folderToggle = makeButton(
      config.authorAsFolder ? '作者名为文件夹 ✓' : '作者名为文件夹',
      'x-eagle-toggle' + (config.authorAsFolder ? ' x-eagle-toggle-on' : ''),
      () => {
        config.authorAsFolder = !config.authorAsFolder;
        saveConfig();
        renderPanel();
      }
    );
    folderToggle.title = '开启后，推送时自动使用（没有则创建）以作者 @handle 命名的文件夹';
    rowAuthor.appendChild(folderToggle);
    const tagToggle = makeButton(
      config.authorAsTag ? '作者名为标签 ✓' : '作者名为标签',
      'x-eagle-toggle' + (config.authorAsTag ? ' x-eagle-toggle-on' : ''),
      () => {
        config.authorAsTag = !config.authorAsTag;
        saveConfig();
        renderPanel();
      }
    );
    tagToggle.title = '开启后，推送时自动把作者 @handle 也写进素材标签';
    rowAuthor.appendChild(tagToggle);
    eagleBox.appendChild(rowAuthor);

    // 第三行：存当前作品到 Eagle / 推送已选中（勾选的作品）
    const rowAction = document.createElement('div');
    rowAction.className = 'x-eagle-row';
    const pushBtn = makeButton(anyBusy ? '处理中...' : '存当前作品到 Eagle', 'x-eagle-primary', async () => {
      if (busy || batchBusy) return;
      busy = true;
      try {
        renderPanel();
        await pushCurrentToEagle();
      } catch (err) {
        showToast(`❌ 推送出错：${String((err && err.message) || err)}`, 8000);
      } finally {
        busy = false;
        renderPanel();
      }
    });
    pushBtn.disabled = anyBusy;
    rowAction.appendChild(pushBtn);
    const batchCount = selectedIds.size;
    const batchBtn = makeButton(batchCount ? `推送已选中 (${batchCount})` : '推送已选中', 'x-eagle-mini', async () => {
      if (!selectedIds.size) {
        showToast('先勾选作品：每条作品操作栏最左侧的圆点', 4000);
        return;
      }
      if (busy || batchBusy) {
        showToast('正在处理中，请稍候', 2000);
        return;
      }
      busy = true;
      try {
        renderPanel();
        await runBatchPush();
      } catch (err) {
        showToast(`❌ 批量推送出错：${String((err && err.message) || err)}`, 8000);
      } finally {
        busy = false;
        renderPanel();
      }
    });
    batchBtn.classList.add('x-eagle-batch-inline');
    batchBtn.title = '推送已勾选的作品到 Eagle';
    batchBtn.disabled = anyBusy;
    if (config.batchPush === false) batchBtn.style.display = 'none';
    rowAction.appendChild(batchBtn);
    eagleBox.appendChild(rowAction);

    // 第四行：设置 / 详细信息
    const rowSettings = document.createElement('div');
    rowSettings.className = 'x-eagle-row';
    rowSettings.appendChild(makeButton('设置', 'x-eagle-mini', () => openSettings()));
    rowSettings.appendChild(makeButton('详细信息', 'x-eagle-mini', () => openDetail()));
    eagleBox.appendChild(rowSettings);

    const hint = document.createElement('div');
    hint.className = 'x-eagle-hint';
    const tags = Array.isArray(config.tags) ? [...config.tags] : [];
    const authorName = tweet ? tweetAuthor(tweet) : '';
    if (config.authorAsTag && authorName && !tags.includes(authorName)) tags.push(authorName);
    const hintParts = [
      tags.length > 0 ? `标签：${tags.join('、')}` : '标签：无（素材不写入任何标签）',
      config.authorAsFolder
        ? `文件夹：${(tweet ? authorFolderLabel(tweet) : '') || '作者名'}${config.folderName ? `（在 ${config.folderName} 下）` : '（在根目录下）'}`
        : `文件夹：${config.folderName || '根目录'}`
    ];
    hint.textContent = hintParts.join(' ｜ ');
    eagleBox.appendChild(hint);

    cardEl.appendChild(eagleBox);
  };

  const setPanelOpen = (open) => {
    panelOpen = open;
    if (!fabEl) return;
    fabEl.textContent = open ? '✕' : '插件';
    if (open) {
      if (panelTab === 'batch' && (config.batchPush === false || isStatusDetailPage())) panelTab = 'single';
      if (!cardEl) {
        cardEl = document.createElement('div');
        cardEl.className = 'x-eagle-card';
        document.body.appendChild(cardEl);
      }
      renderPanel();
      applyCardPosition();
    } else if (cardEl) {
      cardEl.remove();
      cardEl = null;
      batchPushBtnEl = null;
      batchMasterEl = null;
      batchProgressEl = null;
      batchStopBtnEl = null;
      batchRefreshBtnEl = null;
    }
  };

  const setupFab = () => {
    fabEl = document.createElement('button');
    fabEl.type = 'button';
    fabEl.className = 'x-eagle-fab';
    fabEl.textContent = '插件';
    fabEl.title = '按住可拖动位置';
    document.body.appendChild(fabEl);
    applyFabPosition();

    let dragState = null;
    let dragged = false;

    fabEl.addEventListener('pointerdown', (ev) => {
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      const pos = currentFabPos();
      dragState = {
        id: ev.pointerId,
        startX: ev.clientX,
        startY: ev.clientY,
        baseX: pos.x,
        baseY: pos.y
      };
      dragged = false;
    });

    const onMove = (ev) => {
      if (!dragState || ev.pointerId !== dragState.id) return;
      const dx = ev.clientX - dragState.startX;
      const dy = ev.clientY - dragState.startY;
      if (!dragged && Math.abs(dx) + Math.abs(dy) < 5) return;
      dragged = true;
      fabPos = clampPos({ x: dragState.baseX + dx, y: dragState.baseY + dy });
      applyFabPosition();
      applyCardPosition();
    };

    const onUp = (ev) => {
      if (!dragState || ev.pointerId !== dragState.id) return;
      const wasDragged = dragged;
      dragState = null;
      if (wasDragged) {
        dragged = false;
        GM_setValue(FAB_POS_KEY, fabPos);
        fabEl.dataset.justDragged = '1';
        setTimeout(() => {
          if (fabEl) delete fabEl.dataset.justDragged;
        }, 0);
      }
    };

    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);

    fabEl.addEventListener('click', () => {
      if (fabEl.dataset.justDragged) return;
      setPanelOpen(!panelOpen);
    });

    window.addEventListener('resize', () => {
      fabPos = currentFabPos();
      applyFabPosition();
      applyCardPosition();
    });
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 10.5. 时间线内联推送按钮                                    ║
  // ╚════════════════════════════════════════════════════════════╝

  /**
   * 在每条 tweet 操作栏（与评论/转发/喜欢同级）注入「推送到 Eagle」按钮。
   * X 的操作栏是 React 渲染的动态 DOM，注入点用「回复按钮容器的父级」这个稳定锚点；
   * 不依赖具体 class（会随版本变），靠 data-testid 定位。MutationObserver 节流扫描，
   * 滚动加载/弹层详情页都会被覆盖到。
   */

  const INLINE_MARK = 'xEagleInline';
  const INLINE_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a1 1 0 0 1 1 1v8.586l2.293-2.293a1 1 0 1 1 1.414 1.414l-4 4a1 1 0 0 1-1.414 0l-4-4a1 1 0 1 1 1.414-1.414L11 12.586V4a1 1 0 0 1 1-1zM5 17a1 1 0 0 1 1 1v1h12v-1a1 1 0 1 1 2 0v2a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1z"/></svg>';

  let inlineObserver = null;
  let inlineScanTimer = null;
  let inlinePollTimer = null;

  /** v1.2.5：勾选式批量的选中集合，纯内存、不依赖当前可见列表，所以滚动不会丢 */
  const selectedIds = new Set();
  /** v1.2.6：勾选那一刻就把 tweet 快照下来，滚动后 tweetCache 不再命中也不会「数据已失效」 */
  const selectedTweets = new Map();
  /** 详情页是「单条作品」的上下文，下面列的全是回复，批量推没有意义 */
  const isStatusDetailPage = () => /\/status\/\d+/.test(location.pathname);

  const buildInlineButton = () => {
    const wrap = document.createElement('div');
    wrap.setAttribute('role', 'button');
    wrap.setAttribute('aria-label', '推送到 Eagle');
    wrap.title = '推送到 Eagle';
    wrap.className = 'x-eagle-inline';
    wrap.innerHTML = INLINE_SVG;
    return wrap;
  };

  /**
   * v1.2.5：每条作品一个独立勾选按钮。勾上只是「加入待推送清单」，不发请求；
   * 右下角的「批量推送 (N)」读的是 selectedIds，所以滚动把旧推文虚拟化掉也不会消失。
   */
  const buildCheckButton = (id, article) => {
    const el = document.createElement('span');
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', '选中以便批量推送');
    el.title = '选中以便批量推送';
    el.className = 'x-eagle-pick';
    el.dataset.xeaglePickId = String(id);
    el.textContent = '✓';
    const paint = () => {
      const on = selectedIds.has(String(id));
      el.classList.toggle('x-eagle-pick-on', on);
      article.classList.toggle('x-eagle-selected', on);
    };
    paint();
    el.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const key = String(id);
      if (selectedIds.has(key)) {
        selectedIds.delete(key);
        selectedTweets.delete(key);
      } else {
        selectedIds.add(key);
        // 勾的瞬间快照：此时 article 还在 DOM 里，能拿到完整图片/视频
        const snap = tweetCache.get(key) || extractTweetFromDom(key, article);
        if (snap) selectedTweets.set(key, snap);
      }
      paint();
      updateBatchButton();
    });
    return el;
  };

  /** 时间线 article → tweet 数据：优先拦截缓存（含时间/计数/视频），没有再 DOM 兜底 */
  const collectTweetFromArticle = async (article, id) => {
    const cached = tweetCache.get(id);
    if (cached) return { tweet: cached, source: 'api' };
    for (let i = 0; i < 10; i += 1) {
      await sleep(100);
      const again = tweetCache.get(id);
      if (again) return { tweet: again, source: 'api' };
    }
    const domTweet = extractTweetFromDom(id, article);
    if (domTweet) return { tweet: domTweet, source: 'dom' };
    // 详情页 SSR 只带主推文与少量回复，其余推文按 id 现取详情页 HTML
    const fetched = await harvestTweetById(id);
    if (fetched) return { tweet: fetched, source: 'html' };
    return { tweet: null, source: '' };
  };

  /**
   * 找操作栏注入点：优先整个操作栏容器（div[role="group"]），按钮追加到末尾即最右端；
   * 容器拿不到时退回「回复按钮所在单元格」。锚点仍用 data-testid，不依赖会随版本变的 class。
   */
  const findActionBarHost = (article) => {
    const anchor = article.querySelector('[data-testid="reply"]') ||
      article.querySelector('[data-testid="retweet"]') ||
      article.querySelector('[data-testid="like"]') ||
      article.querySelector('[data-engagement-action="reply"]') ||
      article.querySelector('[data-engagement-action="retweet"]') ||
      article.querySelector('[data-engagement-action="like"]');
    if (!anchor) return null;
    const bar = anchor.closest('div[role="group"]');
    if (bar) {
      const rect = bar.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return bar;
    }
    const cell = anchor.closest('[role="button"]') ? anchor.closest('[role="button"]').parentElement : anchor.parentElement;
    return cell && cell.parentElement ? cell : null;
  };

  const PUSHED_KEY = 'xPushedIds';
  const PUSHED_MAX = 3000;
  let pushedIds = null;
  const loadPushedIds = () => {
    if (pushedIds) return pushedIds;
    try {
      const raw = GM_getValue(PUSHED_KEY, []);
      pushedIds = new Set(Array.isArray(raw) ? raw.map(String) : []);
    } catch (err) {
      pushedIds = new Set();
    }
    return pushedIds;
  };
  const persistPushedIds = () => {
    try {
      GM_setValue(PUSHED_KEY, Array.from(loadPushedIds()).slice(-PUSHED_MAX));
    } catch (err) {
      log.debug('persistPushedIds failed', err);
    }
  };
  const markPushed = (id) => {
    if (!id) return;
    loadPushedIds().add(String(id));
    persistPushedIds();
    batchPool.forEach((entry) => {
      if (String(entry.tweet.id) === String(id)) syncItemProgress(entry);
    });
    try {
      document.querySelectorAll(`.x-eagle-inline[data-xeagle-tweetid="${id}"]`).forEach((el) => {
        el.dataset.xeaglePushed = '1';
        if (config.pushedBadge !== false) el.classList.add('x-eagle-inline-pushed');
      });
    } catch (err) {
      log.debug('markPushed dom failed', err);
    }
  };
  const markInlinePushed = (btn, id) => {
    if (!btn) return;
    btn.dataset.xeaglePushed = '1';
    if (config.pushedBadge !== false) btn.classList.add('x-eagle-inline-pushed');
  };

  const bindInlinePush = (btn, container, id) => {
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (btn.classList.contains('x-eagle-inline-busy')) return;
      btn.classList.add('x-eagle-inline-busy');
      pushFromArticle(container, id).finally(() => btn.classList.remove('x-eagle-inline-busy'));
    });
  };

  const attachInlineButton = (article) => {
    try {
      // X 重渲染会删掉注入的节点但可能保留 dataset，只认 mark 会永久漏注入
      if (article.dataset[INLINE_MARK] === 'on' && article.querySelector('.x-eagle-inline')) {
        // 设置里重新开启批量推送后，补回被隐藏期间没有注入的勾选圆点
        if (config.batchPush !== false && !isStatusDetailPage() && !article.querySelector('.x-eagle-pick')) {
          const host = findActionBarHost(article);
          const { id } = readStatusLink(article);
          if (host && id) host.insertBefore(buildCheckButton(id, article), host.firstElementChild);
        }
        return;
      }
      const host = findActionBarHost(article);
      if (!host) {
        console.warn('[x-eagle] 未找到操作栏，跳过注入', article);
        return;
      }
      const { handle, id } = readStatusLink(article);
      if (!id) {
        console.warn('[x-eagle] 未读到作品 id，跳过注入', article);
        return;
      }
      const btn = buildInlineButton();
      btn.dataset.xeagleTweetId = String(id);
      if (loadPushedIds().has(String(id))) {
        markInlinePushed(btn, id);
      }
      bindInlinePush(btn, article, id);
      // v1.2.5：批量改为「先勾选、再统一推」，不再依赖当前可见列表；v1.2.6 勾选框移到操作栏最左（评论键左侧）
      if (config.batchPush !== false && !isStatusDetailPage()) {
        host.insertBefore(buildCheckButton(id, article), host.firstElementChild);
      }
      host.appendChild(btn);
      article.dataset[INLINE_MARK] = 'on';
      if (handle) log.debug('inline button attached', id, handle);
    } catch (err) {
      log.debug('attachInlineButton failed', err);
    }
  };

  const pushFromArticle = async (article, id) => {
    if (batchBusy) {
      showToast('正在批量推送，请稍候', 2000);
      return;
    }
    try {
      const resolved = await collectTweetFromArticle(article, id);
      if (!resolved.tweet) {
        const cached = tweetCache.get(String(id));
        console.warn(`[x-eagle] 推送失败：id=${id} 缓存=${cached ? `有(media=${(cached.media || []).length})` : '无'} 缓存总量=${tweetCache.size}`);
        showToast('❌ 没读到这条作品的数据，滚动刷新一下再试');
        return;
      }
      const result = await pushTweet(resolved.tweet);
      if (result?.bridge) {
        // 桥模式只有在全部任务确认 done / 已跳过时才把整条作品标为已推；部分入库由 recordPushedTasks 按媒体记录。
        if (result.ok === true) {
          markPushed(id);
          markInlinePushed(article.querySelector('.x-eagle-inline'), id);
        }
      } else if (result && (result.saved > 0 || result.skipped > 0)) {
        markPushed(id);
        markInlinePushed(article.querySelector('.x-eagle-inline'), id);
      }
    } catch (err) {
      log.error('inline push failed', err);
      showToast(`❌ 推送出错：${String((err && err.message) || err)}`, 8000);
    }
  };

  const runBatchPush = async () => {
    if (batchBusy) {
      showToast('正在批量推送，请稍候', 2000);
      return;
    }
    const ids = Array.from(selectedIds);
    if (ids.length === 0) {
      showToast('先点每条作品操作栏最左侧的「✓」选中，再批量推送');
      return;
    }
    const list = [];
    const missing = [];
    for (let k = 0; k < ids.length; k += 1) {
      const id = ids[k];
      // 勾选时已快照，这里优先用快照；兜底再查一次 tweetCache
      const tweet = selectedTweets.get(String(id)) || tweetCache.get(String(id));
      if (tweet && buildTasks(tweet).length > 0) {
        list.push({ id, tweet });
        continue;
      }
      // 时间线里勾选但没进缓存的，按 id 现取一次详情页
      const fetched = await harvestTweetById(String(id));
      if (fetched && buildTasks(fetched).length > 0) list.push({ id, tweet: fetched });
      else missing.push(id);
    }
    if (list.length === 0) {
      showToast(`选中的 ${ids.length} 条没读到图/视频，滑动刷新页面后重新勾选`);
      return;
    }
    busy = true;
    let ok = 0;
    let fail = 0;
    const bridgeMode = config.downloadBridge === true;
    let bridgeSaved = 0;
    let bridgeSkipped = 0;
    let bridgeFailed = 0;
    let firstBridgeError = '';
    let bridgeWarning = '';
    const batchPrefetch = !bridgeMode && config.prefetchImages !== false ? createImagePrefetchSession() : null;
    if (batchPrefetch) batchPrefetch.schedule(list.reduce((all, entry) => all.concat(buildTasks(entry.tweet)), []));
    for (let i = 0; i < list.length; i += 1) {
      showToast(`批量推送中（${i + 1}/${list.length}）...`, 60000);
      try {
        const result = await pushTweet(list[i].tweet, batchPrefetch ? { prefetchSession: batchPrefetch } : undefined);
        if (result?.bridge) {
          bridgeSaved += result.saved || 0;
          bridgeSkipped += result.skipped || 0;
          bridgeFailed += result.failed || 0;
          if (result.firstError && !firstBridgeError) firstBridgeError = result.firstError;
          if (Array.isArray(result.warnings) && result.warnings[0] && !bridgeWarning) bridgeWarning = result.warnings[0];
          if (result.ok === true) {
            markPushed(list[i].id);
            markInlinePushed(document.querySelector(`.x-eagle-inline[data-xeagle-tweetid="${list[i].id}"]`), list[i].id);
            ok += 1;
          } else {
            fail += 1;
          }
        } else if (result && (result.saved > 0 || result.skipped > 0)) {
          markPushed(list[i].id);
          markInlinePushed(document.querySelector(`.x-eagle-inline[data-xeagle-tweetid="${list[i].id}"]`), list[i].id);
          ok += 1;
        } else {
          fail += 1;
        }
      } catch (err) {
        fail += 1;
        log.warn('batch push failed', err);
      }
    }
    if (batchPrefetch) batchPrefetch.close();
    busy = false;
    selectedIds.clear();
    selectedTweets.clear();
    document.querySelectorAll('.x-eagle-pick-on').forEach((el) => el.classList.remove('x-eagle-pick-on'));
    document.querySelectorAll('article.x-eagle-selected').forEach((el) => el.classList.remove('x-eagle-selected'));
    if (bridgeMode) {
      const errorText = firstBridgeError ? `；原因：${firstBridgeError}` : '';
      const warningText = bridgeWarning ? `；提示：${bridgeWarning}` : '';
      showToast(`批量下载桥推送完成：已入库 ${bridgeSaved}，跳过 ${bridgeSkipped}，失败 ${bridgeFailed}，完成 ${ok} 条，未完成/停止 ${fail} 条${missing.length ? `，${missing.length} 条已失效` : ''}${errorText}${warningText}`, fail > 0 ? 10000 : 4000);
    } else {
      showToast(`批量推送完成：${ok} 条成功，${fail} 条失败${missing.length ? `，${missing.length} 条已失效` : ''}`, 4000);
    }
    updateBatchButton();
  };

  // 批量推送按钮已搬进卡片面板（替代原「下载当前作品」位置），不再有右下角悬浮按钮
  const updateBatchButton = () => {
    const btn = document.querySelector('.x-eagle-batch-inline');
    if (!btn) return;
    const n = selectedIds.size;
    btn.textContent = n > 0 ? `推送已选中 (${n})` : '推送已选中';
  };

  let lastScanCount = -1;
  const collectTweetArticles = () => {
    const standard = document.querySelectorAll('article[data-testid="tweet"]');
    if (standard.length) return standard;
    const roleArticles = document.querySelectorAll('[role="article"]');
    if (roleArticles.length) return roleArticles;
    return [...document.querySelectorAll('article')].filter(
      (a) => a.querySelector('[role="group"]') && !(a.parentElement && a.parentElement.closest('article'))
    );
  };
  /**
   * 详情页顶部的焦点推文不一定在 [role="article"] 里（新版是独立大卡片），
   * 用操作栏容器反查，按 URL 里的 status id 注入。
   */
  let lastFocusGroupCount = -1;
  const injectDetailFocusTweet = () => {
    if (!isStatusDetailPage()) return;
    const id = getCurrentTweetId();
    if (!id) return;
    if (document.querySelector(`.x-eagle-inline[data-xeagle-tweetid="${id}"]`)) return;
    const bars = document.querySelectorAll('[role="group"]');
    if (!bars.length) return;
    if (bars.length !== lastFocusGroupCount) {
      lastFocusGroupCount = bars.length;
      console.info(`[x-eagle] 详情页 [role="group"] 共 ${bars.length} 个`);
    }
    for (const bar of bars) {
      if (bar.querySelector('.x-eagle-inline')) continue;
      if (!bar.querySelector('[data-engagement-action="reply"], [data-testid="reply"]')) continue;
      const rect = bar.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const btn = buildInlineButton();
      btn.dataset.xeagleTweetid = id;
      const container = bar.closest('[role="article"]') || bar.parentElement || document.body;
      bindInlinePush(btn, container, id);
      const host = findActionBarHost(bar);
      if (host) host.insertBefore(btn, host.lastElementChild);
      else bar.appendChild(btn);
      console.info('[x-eagle] 详情页焦点推文已补注入');
      return;
    }
  };

  const scanInlineButtons = () => {
    const articles = collectTweetArticles();
    articles.forEach(attachInlineButton);
    injectDetailFocusTweet();
    const injectedCount = document.querySelectorAll('.x-eagle-inline').length;
    if (articles.length !== lastScanCount) {
      lastScanCount = articles.length;
      console.info(`[x-eagle] 扫描到 ${articles.length} 条推文，已注入 ${injectedCount} 个推送键`);
    }
    updateBatchButton();
  };

  const scheduleInlineScan = () => {
    if (inlineScanTimer) return;
    inlineScanTimer = setTimeout(() => {
      inlineScanTimer = null;
      scanInlineButtons();
    }, 400);
  };

  const setupInlineButtons = () => {
    if (inlineObserver) return;
    scanInlineButtons();
    inlineObserver = new MutationObserver(scheduleInlineScan);
    inlineObserver.observe(document.body, { childList: true, subtree: true });
    console.info('[x-eagle] MutationObserver 已挂载到 body');
    if (!inlinePollTimer) {
      let pollTries = 0;
      inlinePollTimer = setInterval(() => {
        scanInlineButtons();
        pollTries += 1;
        if (pollTries >= 30) {
          clearInterval(inlinePollTimer);
          inlinePollTimer = null;
        }
      }, 1000);
    }
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 11. 快捷键                                                 ║
  // ╚════════════════════════════════════════════════════════════╝

  let hotkeyDisposers = [];

  const parseShortcut = (shortcut) => {
    const parts = String(shortcut || '').split('+').map((part) => part.trim().toLowerCase()).filter(Boolean);
    if (parts.length === 0) return null;
    const result = { key: '', ctrl: false, alt: false, shift: false, meta: false };
    for (const part of parts) {
      if (part === 'ctrl' || part === 'control') result.ctrl = true;
      else if (part === 'alt' || part === 'option') result.alt = true;
      else if (part === 'shift') result.shift = true;
      else if (part === 'meta' || part === 'cmd' || part === 'command') result.meta = true;
      else if (result.key) return null;
      else result.key = part;
    }
    return result.key ? result : null;
  };

  const matchesShortcut = (ev, shortcut) => ev.key.toLowerCase() === shortcut.key &&
    ev.ctrlKey === shortcut.ctrl && ev.altKey === shortcut.alt &&
    ev.shiftKey === shortcut.shift && ev.metaKey === shortcut.meta;

  const addHotkey = (shortcut, handler) => {
    const parsed = parseShortcut(shortcut);
    if (!parsed) return () => {};
    const listener = (ev) => {
      // 中文输入法组合过程中 key 是 'Process'，按 Esc 取消也会触发一次 keydown，
      // 不拦住的话打字打到一半就会被当成快捷键
      if (ev.isComposing || ev.keyCode === 229) return;
      if (!matchesShortcut(ev, parsed)) return;
      const active = document.activeElement;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT' || active.isContentEditable)) return;
      // 单字母快捷键会和 X 站内快捷键撞车（X 的 s/点开搜索等），捕获阶段拦下并终止传播
      ev.preventDefault();
      ev.stopPropagation();
      handler();
    };
    document.addEventListener('keydown', listener, true);
    return () => document.removeEventListener('keydown', listener, true);
  };

  const registerHotkeys = () => {
    hotkeyDisposers.forEach((dispose) => dispose());
    hotkeyDisposers = [];
    if (config.enableShortcuts === false) return;
    if (config.shortcutPush) {
      hotkeyDisposers.push(addHotkey(config.shortcutPush, () => {
        pushCurrentToEagle().then();
      }));
    }
  };

  // ╔════════════════════════════════════════════════════════════╗
  // ║ 12. 启动                                                   ║
  // ╚════════════════════════════════════════════════════════════╝

  const registerMenu = () => {
    try {
      if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('X 推送eagle：设置', openSettings);
        GM_registerMenuCommand('X 推送eagle：存当前作品到 Eagle', () => {
          pushCurrentToEagle().then();
        });
        GM_registerMenuCommand('X 推送eagle：重置按钮位置', () => {
          fabPos = defaultFabPos();
          GM_setValue(FAB_POS_KEY, fabPos);
          applyFabPosition();
          applyCardPosition();
          showToast('按钮位置已重置', 2000);
        });
      }
    } catch (err) {
      log.debug('registerMenu failed', err);
    }
  };

  const init = () => {
    console.info(`[x-eagle] v${GM_info.script.version} 已加载，开始注入内联按钮`);
    syncBatchDisabledClass();
    injectStyle();
    harvestInitialState();
    if (isStatusDetailPage()) harvestFromHtml();
    setupFab();
    setupInlineButtons();
    registerHotkeys();
    registerMenu();
    // 单页应用路由切换时刷新卡片内容。拦截 history 的 pushState/replaceState + popstate，
    // 切路由时立即响应（与小红书 1.4.0 相同，不用轮询）。
    let lastHref = location.href;
    const onRouteChange = () => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      tweetCacheForPanel = null;
      if (panelTab === 'batch' && (config.batchPush === false || isStatusDetailPage())) panelTab = 'single';
      batchPool.clear();
      batchListKey = '';
      batchKnownIds.clear();
      batchProgress = null;
      batchLoadHref = '';
      if (!batchBusy) {
        batchSelected.clear();
        batchItems = [];
      }
      if (panelOpen) {
        renderPanel();
        applyCardPosition();
      }
    };
    for (const method of ['pushState', 'replaceState']) {
      const original = history[method];
      if (typeof original !== 'function') continue;
      history[method] = function patched(...args) {
        const ret = original.apply(this, args);
        try {
          onRouteChange();
        } catch (err) {
          log.debug('route change failed', err);
        }
        return ret;
      };
    }
    window.addEventListener('popstate', onRouteChange);
    log.info('X 推送eagle 已加载', location.href);
  };

  // 仅在自动化测试显式打开开关时暴露回归入口；正式运行不挂全局。
  if (typeof globalThis !== 'undefined' && globalThis.__X_EAGLE_BRIDGE_TEST__ === true) {
    globalThis.__xEagleBridgeTest = {
      config, DEFAULT_CONFIG, JUMP_UNLOADED_OPTIONS, eagle, bridge, pushTweet, openSettings,
      buildBridgeTaskPayload, validateBridgeTaskUrl, getBridgeTaskProgress,
      formatBridgeTaskProgress, formatBridgeError, normalizeBridgeTimeoutSeconds,
      isPrefetchableImageTask, arrayBufferToBase64, createImagePrefetchSession,
      jumpToBatchItem, jumpToNextUnpushed, resolveBatchJumpTarget, revealJumpArticle, scrollAndFindJumpArticle,
      makeBatchItemFromTweet,
      seedBatchForTest({ items = [], cursorId = '' } = {}) {
        batchScope = 'authorAll';
        batchPool.clear();
        for (const item of items) batchPool.set(item.id, item);
        batchJumpCursorId = cursorId;
      }
    };
  }

  // document-start 先装 hook（错过首屏 graphql 响应就丢视频直链），UI 等 body 就绪
  installNetworkHook();
  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init, { once: true });
})();
