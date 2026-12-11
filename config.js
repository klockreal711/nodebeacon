'use strict';
/*
 * 配置读写。所有和环境相关的值都在这里，代码里不再出现具体 IP / 订阅地址。
 * config.json 属于本机私有文件，已在 .gitignore 里排除。
 */
const fs = require('fs');
const path = require('path');

// 打包成 exe 后 __dirname 指向只读快照，且便携版会自解压到临时目录。
// 桌面应用主进程会注入 NODEBEACON_DATA_DIR（Electron userData），把配置持久放在用户目录。
function dataDir() {
  if (process.env.NODEBEACON_DATA_DIR) return process.env.NODEBEACON_DATA_DIR;
  if (process.pkg) return path.dirname(process.execPath);
  return __dirname;
}
const CONFIG_PATH = path.join(dataDir(), 'config.json');

const DEFAULTS = {
  port: 7788,
  router: { host: '192.168.88.1', port: 22, user: 'root' },
  subscriptions: [],
  probe: { batch: 8 },          // 每批探测节点数
  links: ['google', 'youtube', 'chatgpt', 'github'],   // 链路实测的目标
  sponsorUrl: '',                       // 可选的打赏/赞助页面，仅接受 http(s)
  // app 专属设置：仅在打包成桌面应用时由主进程应用，网页模式忽略
  app: {
    startOnBoot: false,        // 登录 Windows 时自动启动
    closeAction: 'ask',        // 关闭窗口：ask 询问 / tray 最小化到托盘 / quit 直接退出
  },
};

// 关闭窗口的行为只接受这三个值，其他一律回落到 ask
const CLOSE_ACTIONS = ['ask', 'tray', 'quit'];

function normalize(raw) {
  const c = JSON.parse(JSON.stringify(DEFAULTS));
  if (!raw || typeof raw !== 'object') return c;

  if (raw.port) c.port = Number(raw.port) || DEFAULTS.port;

  if (raw.router && typeof raw.router === 'object') {
    if (raw.router.host) c.router.host = String(raw.router.host).trim();
    if (raw.router.port) c.router.port = Number(raw.router.port) || 22;
    if (raw.router.user) c.router.user = String(raw.router.user).trim();
  }

  if (Array.isArray(raw.subscriptions)) {
    c.subscriptions = raw.subscriptions
      .filter(s => s && typeof s.url === 'string' && s.url.trim())
      .map((s, i) => ({
        id: (s.id && String(s.id).replace(/[^a-zA-Z0-9_-]/g, '')) || 'sub' + (i + 1),
        name: (s.name && String(s.name).trim()) || ('订阅 ' + (i + 1)),
        url: String(s.url).trim(),
        enabled: s.enabled !== false,
      }));
  }

  if (Array.isArray(raw.links)) {
    const ok = ['google','youtube','chatgpt','github','claude','gemini','x','reddit','telegram','discord','tiktok','instagram','wikipedia','netflix','disney','spotify','apple','microsoft','amazon','cloudflare'];
    c.links = raw.links.filter(x => ok.includes(x));
  }

  if (raw.probe && raw.probe.batch) {
    const n = Number(raw.probe.batch);
    if (n >= 1 && n <= 32) c.probe.batch = n;
  }

  if (typeof raw.sponsorUrl === 'string') {
    const u = raw.sponsorUrl.trim();
    if (/^https?:\/\//i.test(u)) c.sponsorUrl = u;
  }

  if (raw.app && typeof raw.app === 'object') {
    if (typeof raw.app.startOnBoot === 'boolean') c.app.startOnBoot = raw.app.startOnBoot;
    if (CLOSE_ACTIONS.includes(raw.app.closeAction)) c.app.closeAction = raw.app.closeAction;
  }
  return c;
}

function exists() {
  try { return fs.statSync(CONFIG_PATH).isFile(); } catch { return false; }
}

function load() {
  if (!exists()) return null;
  try {
    return normalize(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
  } catch (e) {
    throw new Error('config.json 解析失败：' + e.message);
  }
}

function save(raw) {
  const c = normalize(raw);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2) + '\n', 'utf8');
  return c;
}

module.exports = { CONFIG_PATH, DEFAULTS, exists, load, save, normalize };
