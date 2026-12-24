'use strict';
/*
 * 节点状态面板 —— 本机 127.0.0.1 服务
 * 探测方式：SSH 到路由器，调用 PassWall2 自带的 url_test_node，
 *           对每个节点单独起一个临时 socks 真跑一次 HTTPS 请求（UDP 节点同样有效）。
 * 密码只通过 SSH_ASKPASS 环境变量传递，不写任何文件。
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const conf = require('./config');

// 配置在运行时可改（设置页保存后立即生效），所以这里不冻结成常量
let CONFIG = conf.load();
if (!CONFIG) {
  CONFIG = conf.save({});
  console.log('首次运行：已生成 config.json（默认 192.168.88.1 / root）');
}

const PORT = Number(process.env.PORT || CONFIG.port);
const routerHost = () => CONFIG.router.host;
const routerUser = () => CONFIG.router.user || 'root';

// ---------- 安全工具 ----------
// POSIX 单引号转义：把任意字符串包成 shell 里的一个字面量，杜绝 $() / 反引号 / ; 注入
const shq = s => "'" + String(s == null ? '' : s).replace(/'/g, "'\\''") + "'";
// UCI section 名 / 节点 ID 白名单：只允许字母数字下划线连字符
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const isSafeId = s => typeof s === 'string' && SAFE_ID.test(s);
// 安全响应头：禁止嗅探、禁止被 iframe 嵌套、限制 CSP（内联脚本/样式是单文件架构必需的）
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};
// 订阅 id 与显示名都要能对上：
// 路由器里的 group 有两种历史写法 —— 'sub_cute'（去掉前缀后是 id）和 '旧机场'（是 name）
const activeSources = () => (CONFIG.subscriptions || [])
  .filter(s => s.enabled !== false)
  .map(s => ({ url: s.url, group: s.name, id: s.id, aliases: [s.id, s.name] }));

// 节点清单以路由器为准，本地不再维护 nodes.json。
// 30 秒缓存，避免每个请求都开一次 SSH。
let NODES = [];
let NODE_MAP = new Map();
let NODES_AT = 0;
let NODES_ERR = '';
let NODES_INFLIGHT = null;

async function refreshNodes(pw, force = false) {
  if (!force && NODES.length && Date.now() - NODES_AT < 30000) return NODES;
  // 并发请求共用同一次 SSH，避免瞬时 1000 个请求把路由器 SSH 打爆
  if (NODES_INFLIGHT) return NODES_INFLIGHT;
  NODES_INFLIGHT = (async () => {
    const list = await readRouterNodes(pw);
    NODES = list;
    NODE_MAP = new Map(list.map(n => [n.id, n]));
    NODES_AT = Date.now();
    NODES_ERR = '';
    return list;
  })();
  try { return await NODES_INFLIGHT; }
  finally { NODES_INFLIGHT = null; }
}

// 本机当前 IPv4，报错时带上，方便一眼看出「坐错了网络」
function localIPv4() {
  const nis = os.networkInterfaces();
  for (const k of Object.keys(nis)) {
    for (const ni of nis[k] || []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address;
    }
  }
  return '未知';
}
function netErr() {
  return `连不上路由器 ${routerHost()}（本机 ${localIPv4()}）→ 换回路由器的 WiFi 再试`;
}

// ---------- SSH：纯 JS 实现，不依赖系统 ssh / Git ----------
const { Client: SshClient } = require('ssh2');

// 桌面版可以走本机已有的专用 SSH 密钥；密码不对时自动回退，避免“读取节点失败”。
const SSH_KEY_PATH = process.env.NODEBEACON_SSH_KEY
  || path.join(os.homedir(), '.ssh', 'jcg_q30_ed25519');

function runSshOnce(remoteCmd, pw, timeoutMs = 180000, stdinData = null, useKey = false) {
  return new Promise((resolve, reject) => {
    const conn = new SshClient();
    let done = false, out = '', err = '', timer = null;

    const finish = (fn, v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try { conn.end(); } catch (e) {}
      fn(v);
    };

    timer = setTimeout(() => finish(reject, new Error(netErr())), timeoutMs);

    conn.on('ready', () => {
      conn.exec(remoteCmd, (e, stream) => {
        if (e) return finish(reject, new Error('路由器执行失败：' + e.message));
        stream.on('data', d => { out += d; });
        stream.stderr.on('data', d => { err += d; });
        stream.on('close', code => {
          if (code === 255) {
            if (/Permission denied|Authentication failed/i.test(err)) {
              return finish(reject, new Error('路由器密码不对 —— 点右上角 ⚙ 重新填'));
            }
            return finish(reject, new Error(netErr()));
          }
          finish(resolve, { code, out, err });
        });
        stream.end(stdinData != null ? stdinData : undefined);
      });
    });

    conn.on('error', e => {
      const m = String((e && e.message) || e);
      if (/authentication|All configured authentication/i.test(m)) {
        return finish(reject, new Error('路由器密码不对 —— 点右上角 ⚙ 重新填'));
      }
      finish(reject, new Error(netErr()));
    });

    const auth = (useKey && fs.existsSync(SSH_KEY_PATH))
      ? { privateKey: fs.readFileSync(SSH_KEY_PATH) }
      : { password: pw || '' };
    conn.connect({
      host: routerHost(),
      port: CONFIG.router.port || 22,
      username: routerUser(),
      ...auth,
      readyTimeout: 10000,
    });
  });
}

// 先用页面里保存的密码；密码错/为空时，若本机有专用密钥就自动重试一次。
function runSsh(remoteCmd, pw, timeoutMs = 180000, stdinData = null) {
  return runSshOnce(remoteCmd, pw, timeoutMs, stdinData, false).catch(e => {
    const m = String((e && e.message) || e || '');
    if (fs.existsSync(SSH_KEY_PATH) && /密码不对|authentication|All configured/i.test(m)) {
      return runSshOnce(remoteCmd, pw, timeoutMs, stdinData, true);
    }
    throw e;
  });
}

// ---------- 探测 ----------
function buildProbeScript(ids) {
  return [
    'L="' + ids.join(' ') + '"',
    'one() {',
    '  r=$(sh /usr/share/passwall2/test.sh url_test_node "$1" 2>/dev/null | tail -1)',
    '  echo "R|$1|$r"',
    '}',
    'n=0',
    'for id in $L; do',
    '  [ $n -gt 0 ] && sleep 1',
    '  one "$id" &',
    '  n=$((n+1))',
    '  [ $((n % 5)) -eq 0 ] && wait',
    'done',
    'wait',
    'sleep 1',
    'echo "CUR|$(uci get passwall2.rulenode.default_node 2>/dev/null)"',
  ].join('\n');
}

function parseProbe(out) {
  const results = {};
  let current = null;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('CUR|')) { current = line.slice(4).trim() || null; continue; }
    if (!line.startsWith('R|')) continue;
    const [, id, val] = line.split('|');
    if (!id) continue;
    const [code, t] = (val || '').split(':');
    const ok = code === '204' || code === '200';
    const ms = t ? Math.round(parseFloat(t) * 1000) : null;
    results[id] = {
      ok,
      code: code || '---',
      ms: ok && Number.isFinite(ms) ? ms : null,
      state: !code ? 'unknown' : ok ? 'ok' : code === '000' ? 'fail' : 'warn',
    };
  }
  return { results, current };
}

let probeInFlight = null;
let lastProbe = null;

// 进度：全量探测时前端轮询它画进度条
let PROGRESS = { done: 0, total: 0, running: false };

async function runProbe(pw, ids) {
  // 全量探测去重；单节点探测（打开面板时用）独立执行，互不阻塞
  if (!ids && probeInFlight) return probeInFlight;
  const work = (async () => {
    const startedAt = Date.now();
    // 服务刚起时清单还是空的，先拉一次，否则 total 会算成 0
    if (!NODES.length) { try { await refreshNodes(pw); } catch (e) {} }
    const list = (ids && ids.length) ? ids : NODES.filter(n => !n.skipProbe).map(n => n.id);
    const isFull = !ids;
    if (isFull) PROGRESS = { done: 0, total: list.length, running: true, full: true };
    else PROGRESS = { done: 0, total: list.length, running: true, full: false };
    // 分批跑：单个 SSH 会话跑几十个节点会中途断掉，每批 8 个重新连一次更稳
    const BATCH = (CONFIG.probe && CONFIG.probe.batch) || 8;
    const results = {};
    let current = null;
    for (let i = 0; i < list.length; i += BATCH) {
      const chunk = list.slice(i, i + BATCH);
      try {
        const { out } = await runSsh('/bin/sh -s', pw, 300000, buildProbeScript(chunk));
        const part = parseProbe(out);
        Object.assign(results, part.results);
        if (part.current) current = part.current;
      } catch (e) {
        // 这一批失败就跳过，不影响后面的批次
        for (const id of chunk) if (!results[id]) results[id] = { ok: false, code: 'ERR', ms: null, state: 'fail' };
      }
      PROGRESS.done = Math.min(list.length, i + chunk.length);
    }
    PROGRESS.running = false;
    const payload = {
      ts: Date.now(),
      tookMs: Date.now() - startedAt,
      current,
      results,
    };
    if (!ids) lastProbe = payload;
    return payload;
  })();
  if (ids) return work;
  probeInFlight = work;
  try { return await work; }
  finally { probeInFlight = null; }
}

// ---------- 本机侧出口 / 链路 ----------
function httpsGet(url, timeout = 8000) {
  return new Promise(resolve => {
    const t0 = Date.now();
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = (url.startsWith('https:') ? https : http).get(url, { timeout, headers: { 'User-Agent': 'Mozilla/5.0 node-panel' } }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (body.length < 20000) body += c; });
        res.on('end', () => finish({ status: res.statusCode, body, ms: Date.now() - t0 }));
      });
    } catch (e) { return finish({ status: 0, body: '', ms: Date.now() - t0, error: e.message }); }
    req.on('timeout', () => { req.destroy(); finish({ status: 0, body: '', ms: Date.now() - t0, error: 'timeout' }); });
    req.on('error', e => finish({ status: 0, body: '', ms: Date.now() - t0, error: e.code || e.message }));
  });
}

// IP 纯净度：多家交叉，避免单家误判（实测 hackmyip 把机房 IP 标成住宅，ffraud 更准）
async function getIpPurity(ip) {
  if (!ip) return null;
  const out = { ip, sources: {}, consensus: null, fraud: null };
  const jobs = [
    {
      key: 'ipapi',
      url: 'http://ip-api.com/json/' + encodeURIComponent(ip)
        + '?fields=status,country,city,isp,as,asname,proxy,hosting,mobile,query',
      parse: b => {
        const j = JSON.parse(b);
        if (j.status !== 'success') return null;
        return {
          type: j.hosting ? '数据中心' : (j.mobile ? '移动网络' : (j.proxy ? '代理/VPN' : '普通网络')),
          hosting: !!j.hosting, proxy: !!j.proxy, mobile: !!j.mobile,
          isp: j.isp, asn: j.as
        };
      }
    },
    {
      key: 'ffraud',
      url: 'https://api.ffraud.com/public/ip/' + encodeURIComponent(ip),
      parse: b => {
        const j = JSON.parse(b);
        return {
          type: j.connection_type || '未知',
          score: j.fraud_score,
          abuser: !!j.is_abuser,
          hosting: !!j.hosting,
          residential: !!j.is_residential_proxy,
          firstSeen: j.first_seen, lastSeen: j.last_seen,
          confidence: j.confidence
        };
      }
    }
  ];

  const results = await Promise.all(jobs.map(async j => {
    try {
      const r = await httpsGet(j.url, 9000);
      if (r.status === 200 && r.body) return { key: j.key, data: j.parse(r.body) };
    } catch (e) {}
    return { key: j.key, data: null };
  }));
  results.forEach(r => { out.sources[r.key] = r.data; });

  const f = out.sources.ffraud, a = out.sources.ipapi;
  out.fraud = f && typeof f.score === 'number' ? f.score : null;
  // 共识：两家都判 hosting，或 ffraud 明确说 Data Center
  const hosting = !!(f && f.hosting) || !!(a && a.hosting);
  const abusive = !!(f && f.abuser);
  if (hosting && abusive) out.consensus = '机房 IP · 有滥用记录';
  else if (hosting) out.consensus = '机房 IP';
  else if (f && /residential/i.test(f.type)) out.consensus = '住宅 IP';
  else out.consensus = f ? f.type : (a ? a.type : null);
  out.risk = out.fraud === null ? (out.consensus ? '未评分' : null)
    : out.fraud >= 75 ? '高' : out.fraud >= 50 ? '中' : out.fraud >= 25 ? '低' : '很低';
  // 标记哪些源成功了，前端可提示数据完整度
  out.okSources = Object.keys(out.sources).filter(k => out.sources[k]);
  return out;
}

async function getExitInfo() {
  const sources = [
    { url: 'https://api.ip.sb/geoip', parse: b => { const j = JSON.parse(b); return { ip: j.ip, country: j.country, countryCode: j.country_code, city: j.city, isp: j.isp, timezone: j.timezone || '', offset: j.offset }; } },
    { url: 'https://ipinfo.io/json', parse: b => { const j = JSON.parse(b); return { ip: j.ip, country: j.country_name || j.country, countryCode: j.country, city: j.city, isp: j.org, timezone: j.timezone || '', offset: null }; } },
  ];
  for (const s of sources) {
    const r = await httpsGet(s.url, 8000);
    if (r.status === 200 && r.body) {
      try { const info = s.parse(r.body); return { ...info, ms: r.ms }; } catch {}
    }
  }
  return null;
}

// ---------- 环境核验：出口 / 时区 / 泄露 / AI 信任分 ----------
// 只做检测，不替用户改任何东西。所有值都来自本机实测，浏览器只补自己的时区和 WebRTC。
const CHECK_LINKS = [
  { id: 'ipnetcoffee', name: 'ip.net.coffee / Claude', url: 'https://ip.net.coffee/claude/' },
  { id: 'ippure', name: 'ippure.com / Claude', url: 'https://ippure.com/claude' },
  { id: 'ipinfocv', name: 'ipinfo.cv / Claude', url: 'https://ipinfo.cv/claude-ai-check' },
  { id: 'cleanip', name: 'cleanip.io / Claude', url: 'https://cleanip.io/claude' },
  { id: 'ipip', name: 'ipip.la / Claude', url: 'https://ipip.la/claude.html' },
];

// Cloudflare 的 /cdn-cgi/trace 是纯文本 key=value，Claude 也在 Cloudflare 后面，
// 所以同一格式可以拿到「Claude 实际看到的出口 IP」。
function parseTrace(body) {
  const m = {};
  String(body || '').split(/\r?\n/).forEach(line => {
    const i = line.indexOf('=');
    if (i > 0) m[line.slice(0, i)] = line.slice(i + 1);
  });
  return m;
}

async function traceExit(url) {
  const r = await httpsGet(url, 8000);
  if (r.status !== 200 || !r.body) return null;
  const m = parseTrace(r.body);
  if (!m.ip) return null;
  return { ip: m.ip, loc: m.loc || '', colo: m.colo || '', ms: r.ms };
}

// 解析 STUN Binding Success 里的 XOR-MAPPED-ADDRESS。
// 这是在浏览器之外再测一次「UDP 直连会暴露什么」，exe 里没有浏览器能力时也有结果。
function parseStunIp(buf) {
  if (!buf || buf.length < 20 || buf.readUInt16BE(0) !== 0x0101) return null;
  const cookie = [buf[4], buf[5], buf[6], buf[7]];
  let p = 20;
  while (p + 4 <= buf.length) {
    const type = buf.readUInt16BE(p);
    const len = buf.readUInt16BE(p + 2);
    const val = buf.slice(p + 4, p + 4 + len);
    p += 4 + len + ((4 - (len % 4)) % 4);
    if (type === 0x0020 && val.length >= 8 && val[1] === 0x01) {
      return [val[4] ^ cookie[0], val[5] ^ cookie[1], val[6] ^ cookie[2], val[7] ^ cookie[3]].join('.');
    }
    if (type === 0x0001 && val.length >= 8 && val[1] === 0x01) {
      return val.slice(4, 8).join('.');
    }
  }
  return null;
}

function nodeStunLeak(timeout = 2600) {
  return new Promise(resolve => {
    let sock;
    try { sock = require('dgram').createSocket('udp4'); }
    catch (e) { return resolve(null); }
    let finished = false, timer = null;
    const t0 = Date.now();
    const finish = v => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      try { sock.close(); } catch (e) {}
      resolve(v);
    };
    timer = setTimeout(() => finish(null), timeout);
    sock.on('message', m => {
      const ip = parseStunIp(m);
      if (ip) finish({ ip, ms: Date.now() - t0 });
    });
    sock.on('error', () => finish(null));
    const tx = crypto.randomBytes(12);
    const req = Buffer.concat([Buffer.from([0x01, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]), tx]);
    try { sock.send(req, 19302, 'stun.l.google.com', e => { if (e) finish(null); }); }
    catch (e) { finish(null); }
  });
}

const EXPECTED_LANG = {
  US: 'en-US', CA: 'en-CA', GB: 'en-GB', AU: 'en-AU', NZ: 'en-AU', IE: 'en-IE',
  JP: 'ja-JP', KR: 'ko-KR', CN: 'zh-CN', HK: 'zh-HK', TW: 'zh-TW', SG: 'en-SG',
  DE: 'de-DE', FR: 'fr-FR', ES: 'es-ES', IT: 'it-IT', NL: 'nl-NL', SE: 'sv-SE',
  NO: 'nb-NO', DK: 'da-DK', FI: 'fi-FI', PL: 'pl-PL', RU: 'ru-RU', TR: 'tr-TR',
  BR: 'pt-BR', PT: 'pt-PT', MX: 'es-MX', IN: 'en-IN', ID: 'id-ID', TH: 'th-TH',
  VN: 'vi-VN', MY: 'ms-MY', PH: 'en-PH', IL: 'he-IL', AE: 'ar-AE', SA: 'ar-SA',
};

function normIp(ip) {
  if (!ip) return '';
  return String(ip).replace(/^::ffff:/i, '').toLowerCase();
}

function localeOf(clientTz, clientLang, geo) {
  const tz = geo && geo.timezone ? geo.timezone : '';
  const cc = geo && geo.countryCode ? String(geo.countryCode).toUpperCase() : '';
  const lang = EXPECTED_LANG[cc] || '';
  const gotTz = String(clientTz || '');
  const gotLang = String(clientLang || '');
  let tzMatch = 'unknown';
  if (tz && gotTz) tzMatch = tz === gotTz ? 'ok' : (tz.split('/')[0] === gotTz.split('/')[0] ? 'warn' : 'bad');
  let langMatch = 'unknown';
  if (lang && gotLang) langMatch = gotLang.toLowerCase() === lang.toLowerCase() ? 'ok'
    : gotLang.split('-')[0].toLowerCase() === lang.split('-')[0].toLowerCase() ? 'warn' : 'bad';
  return {
    clientTz: gotTz, clientLang: gotLang,
    expectedTz: tz, expectedLang: lang,
    tzMatch: tzMatch, langMatch: langMatch,
  };
}

function aiTrust(purity, ipMatch, stun, geo, locale) {
  let score = 100;
  const factors = [];
  const add = (id, delta) => { score += delta; factors.push({ id, delta }); };

  if (ipMatch === false) add('ipMismatch', -18);
  if (ipMatch === null) add('ipUnknown', -6);

  if (purity) {
    const c = purity.consensus || '';
    if (/机房|Data Center/i.test(c)) add('hosting', -12);
    if (purity.sources && purity.sources.ipapi && purity.sources.ipapi.proxy) add('proxy', -20);
    if (purity.sources && purity.sources.ffraud && purity.sources.ffraud.abuser) add('abuser', -22);
    if (typeof purity.fraud === 'number') {
      if (purity.fraud >= 75) add('fraudHigh', -25);
      else if (purity.fraud >= 50) add('fraudMid', -14);
      else if (purity.fraud >= 25) add('fraudLow', -6);
    }
    if (!purity.okSources || purity.okSources.length < 2) add('fewSources', -6);
  } else add('noPurity', -8);

  if (stun && stun.ip && geo && geo.ip && normIp(stun.ip) !== normIp(geo.ip)) add('webrtcLeak', -16);
  if (locale.tzMatch === 'bad') add('tzMismatch', -12);
  else if (locale.tzMatch === 'warn') add('tzNear', -5);
  if (locale.langMatch === 'bad') add('langMismatch', -7);
  else if (locale.langMatch === 'warn') add('langNear', -3);

  score = Math.max(0, Math.min(100, score));
  const grade = score >= 85 ? 'excellent' : score >= 70 ? 'good' : score >= 50 ? 'fair' : 'poor';
  return { score, grade, factors };
}

// 浏览器只在本地页面里把时区/语言带过来；这里做白名单清洗，避免污染外部请求
function cleanLocaleValue(v, max) {
  const s = String(v || '');
  return s.length <= max && /^[A-Za-z0-9_/+-]+$/.test(s) ? s : '';
}
function localeFromUrl(url) {
  return {
    tz: cleanLocaleValue(url.searchParams.get('tz'), 64),
    lang: cleanLocaleValue(url.searchParams.get('lang'), 16),
  };
}
function invalidateEnvCache() { ENV_CACHE = { at: 0, value: null, tz: '', lang: '' }; }

// 缓存必须按浏览器时区/语言分开：切换语言后复用旧缓存会让「语言不符」判断留在旧结果里
let ENV_CACHE = { at: 0, value: null, tz: '', lang: '' };
let ENV_INFLIGHT = null;
async function runEnvCheck(clientTz, clientLang, force = false) {
  if (!force && ENV_CACHE.value && Date.now() - ENV_CACHE.at < 25000
      && ENV_CACHE.tz === clientTz && ENV_CACHE.lang === clientLang) return ENV_CACHE.value;
  if (ENV_INFLIGHT) return ENV_INFLIGHT;
  ENV_INFLIGHT = (async () => {
  const [geo, cloudflare, claude, stun] = await Promise.all([
    getExitInfo(),
    traceExit('https://www.cloudflare.com/cdn-cgi/trace'),
    traceExit('https://claude.ai/cdn-cgi/trace'),
    nodeStunLeak(),
  ]);

  // getExitInfo 现在会带 timezone / offset，老接口返回也可能没有
  const primaryIp = (geo && geo.ip) || (cloudflare && cloudflare.ip) || (claude && claude.ip) || null;
  const ips = [geo, cloudflare, claude].map(x => x && normIp(x.ip)).filter(Boolean);
  let ipMatch = null;
  if (ips.length >= 2) ipMatch = ips.every(ip => ip === ips[0]);

  const purity = primaryIp ? await getIpPurity(primaryIp) : null;
  const locale = localeOf(clientTz, clientLang, geo);
  const trust = aiTrust(purity, ipMatch, stun, geo, locale);

  const checks = {
    ipConsistency: ipMatch === true ? 'ok' : ipMatch === false ? 'bad' : 'unknown',
    purity: purity ? (trust.score >= 70 ? 'ok' : trust.score >= 50 ? 'warn' : 'bad') : 'unknown',
    webrtc: stun ? (geo && normIp(stun.ip) === normIp(geo.ip) ? 'ok' : 'warn') : 'unknown',
    timezone: locale.tzMatch,
    language: locale.langMatch,
  };

  const value = {
    ts: Date.now(), geo, cloudflare, claude, stun, purity, locale,
    ipMatch, ips: Array.from(new Set(ips)), checks,
    aiTrust: trust, links: CHECK_LINKS,
  };
  ENV_CACHE = { at: Date.now(), value, tz: clientTz, lang: clientLang };
  return value;
  })();
  try { return await ENV_INFLIGHT; }
  finally { ENV_INFLIGHT = null; }
}

// 链路实测的目标：每个都是从这台电脑真实发出的 HTTPS 请求
const LINK_TARGETS = [
  { id: 'google',    name: 'Google',    url: 'https://www.google.com/generate_204',   timeout: 7000 },
  { id: 'youtube',   name: 'YouTube',   url: 'https://www.youtube.com/generate_204',  timeout: 8000 },
  { id: 'chatgpt',   name: 'ChatGPT',   url: 'https://chatgpt.com/',                  timeout: 10000 },
  { id: 'github',    name: 'GitHub',    url: 'https://github.com/',                    timeout: 8000 },
  { id: 'claude',    name: 'Claude',    url: 'https://claude.ai/',                     timeout: 9000 },
  { id: 'gemini',    name: 'Gemini',    url: 'https://gemini.google.com/',             timeout: 9000 },
  { id: 'x',         name: 'X',         url: 'https://x.com/',                         timeout: 8000 },
  { id: 'reddit',    name: 'Reddit',    url: 'https://www.reddit.com/',               timeout: 8000 },
  { id: 'telegram',  name: 'Telegram',  url: 'https://telegram.org/',                  timeout: 8000 },
  { id: 'discord',   name: 'Discord',   url: 'https://discord.com/',                   timeout: 8000 },
  { id: 'tiktok',    name: 'TikTok',    url: 'https://www.tiktok.com/',                timeout: 8000 },
  { id: 'instagram', name: 'Instagram', url: 'https://www.instagram.com/',             timeout: 8000 },
  { id: 'wikipedia', name: 'Wikipedia', url: 'https://www.wikipedia.org/',             timeout: 8000 },
  { id: 'netflix',   name: 'Netflix',   url: 'https://www.netflix.com/',               timeout: 9000 },
  { id: 'disney',    name: 'Disney+',   url: 'https://www.disneyplus.com/',            timeout: 9000 },
  { id: 'spotify',   name: 'Spotify',   url: 'https://open.spotify.com/',              timeout: 8000 },
  { id: 'apple',     name: 'Apple',     url: 'https://www.apple.com/',                 timeout: 8000 },
  { id: 'microsoft', name: 'Microsoft', url: 'https://www.microsoft.com/',             timeout: 8000 },
  { id: 'amazon',    name: 'Amazon',    url: 'https://www.amazon.com/',                timeout: 9000 },
  { id: 'cloudflare',name: 'Cloudflare',url: 'https://dash.cloudflare.com/',           timeout: 8000 },
];
function activeTargets() {
  const want = (CONFIG.links && CONFIG.links.length) ? CONFIG.links : ['google', 'youtube', 'chatgpt', 'github'];
  const picked = LINK_TARGETS.filter(t => want.includes(t.id));
  return picked.length ? picked : LINK_TARGETS.slice(0, 4);
}

async function getLinkHealth() {
  const list = activeTargets();
  const rs = await Promise.all(list.map(t => httpsGet(t.url, t.timeout).catch(() => ({ status: 0, ms: null }))));
  const out = {};
  list.forEach((t, i) => {
    const r = rs[i] || {};
    out[t.id] = {
      name: t.name,
      ms: r.ms,
      ok: r.status === 200 || r.status === 204,
      status: r.status,
    };
  });
  return out;
}

// ---------- 切换 ----------
// PassWall2 的 restart 偶尔只停不启，必须显式确认 sing-box 在跑，否则同步完就断网
async function restartPasswall(pw) {
  const cmd = '/etc/init.d/passwall2 stop >/dev/null 2>&1; sleep 1; '
    + '/etc/init.d/passwall2 start >/dev/null 2>&1; sleep 4; '
    + 'pgrep -f "[s]ing-box" >/dev/null || /etc/init.d/passwall2 start >/dev/null 2>&1; echo ok';
  await runSsh(cmd, pw, 90000);
}

async function doSwitch(id, pw) {
  const node = NODE_MAP.get(id);
  if (!node) throw new Error('未知节点');
  if (!isSafeId(id)) throw new Error('节点 ID 含非法字符，拒绝切换');
  const cmd = [
    `uci set passwall2.rulenode.default_node=${shq(id)}`,
    `uci set passwall2.@global[0].node=${shq(id)}`,
    `uci set passwall2.@global[0].tcp_node=${shq(id)}`,
    `uci set passwall2.@global[0].udp_node=${shq(id)}`,
    'uci commit passwall2',
    '/etc/init.d/passwall2 restart >/dev/null 2>&1; sleep 4; pgrep -f "[s]ing-box" >/dev/null || /etc/init.d/passwall2 start >/dev/null 2>&1',
    'echo SWITCHED',
  ].join(' && ');
  let switched = false;
  try {
    const { out } = await runSsh(cmd, pw, 200000);
    switched = out.includes('SWITCHED');
  } catch (e) {
    // 重启过程中连接可能被打断，交由下面的轮询判定
    if (!/超时|timeout|ECONNRESET|socket hang up/i.test(String((e && e.message) || e))) throw e;
  }

  // 轮询验证
  let verified = null;
  const deadline = Date.now() + 100000;
  while (Date.now() < deadline) {
    const r = await httpsGet('https://www.google.com/generate_204', 5000);
    if (r.status === 204 || r.status === 200) { verified = { ok: true, ms: r.ms }; break; }
    await new Promise(res => setTimeout(res, 3000));
  }
  // 节点换了，出口 IP 和画像必须重算；否则 25 秒缓存会把旧节点的分数显示到新节点上
  invalidateEnvCache();
  return { switched, verified };
}

// ---------- 同步订阅 ----------
const cleanName = n => n.replace(/^[\u{1F1E6}-\u{1F1FF}]{2}\s*/u, '').replace(/\s*\|\s*/g, ' · ').trim();
// 订阅里夹带的通知文字不是节点，别让它们出现在列表和「其他」分组里
const isSubscriptionNotice = n => /剩余流量|距离下次重置|套餐到期|流量重置|到期时间|请使用最新代理工具|倍率提示/i.test(String(n || ''));
const normName = n => cleanName(n).replace(/^旧·/, '').trim();

// ---------- 地区识别（从节点名，不依赖本地清单） ----------
const REGION_RULES = [
  ['JP', /日本|Japan|\bJP\b/i],
  ['HK', /香港|Hong\s?Kong|\bHK\b/i],
  ['TW', /台湾|台灣|Taiwan|\bTW\b/i],
  ['SG', /新加坡|狮城|Singapore|\bSG\b/i],
  ['US', /美国|美國|United\s?States|洛杉矶|圣何塞|西雅图|达拉斯|纽约|硅谷|\bUS\b/i],
  ['KR', /韩国|韓國|Korea|首尔|\bKR\b/i],
  ['GB', /英国|英國|Britain|London|伦敦|\bUK\b|\bGB\b/i],
  ['DE', /德国|德國|Germany|法兰克福|\bDE\b/i],
  ['CA', /加拿大|Canada|Toronto|多伦多|\bCA\b/i],
  ['RU', /俄罗斯|俄羅斯|Russia|Moscow|\bRU\b/i],
  ['FR', /法国|法國|France|Paris|\bFR\b/i],
  ['NL', /荷兰|荷蘭|Netherlands|\bNL\b/i],
  ['AU', /澳大利亚|澳洲|Australia|\bAU\b/i],
  ['IN', /印度|India|\bIN\b/i],
  ['TR', /土耳其|Turkey|\bTR\b/i],
  ['BR', /巴西|Brazil|\bBR\b/i], ['ES', /西班牙|Spain|España|\bES\b/i], ['IT', /意大利|Italy|Italia|\bIT\b/i], ['VN', /越南|Vietnam|Viet Nam|\bVN\b/i], ['TH', /泰国|Thailand|\bTH\b/i], ['MY', /马来西亚|Malaysia|\bMY\b/i], ['ID', /印尼|印度尼西亚|Indonesia|\bID\b/i], ['PH', /菲律宾|Philippines|\bPH\b/i], ['AR', /阿根廷|Argentina|\bAR\b/i], ['MX', /墨西哥|Mexico|México|\bMX\b/i], ['SE', /瑞典|Sweden|Sverige|\bSE\b/i], ['CH', /瑞士|Switzerland|Schweiz|\bCH\b/i], ['PL', /波兰|Poland|Polska|\bPL\b/i], ['UA', /乌克兰|Ukraine|\bUA\b/i], ['IL', /以色列|Israel|\bIL\b/i], ['AE', /阿联酋|UAE|Emirates|\bAE\b/i], ['SA', /沙特|Saudi|\bSA\b/i], ['NZ', /新西兰|New Zealand|\bNZ\b/i], ['IE', /爱尔兰|Ireland|\bIE\b/i], ['BE', /比利时|Belgium|\bBE\b/i], ['AT', /奥地利|Austria|Österreich|\bAT\b/i], ['DK', /丹麦|Denmark|Danmark|\bDK\b/i], ['NO', /挪威|Norway|Norge|\bNO\b/i], ['FI', /芬兰|Finland|Suomi|\bFI\b/i], ['PT', /葡萄牙|Portugal|\bPT\b/i], ['GR', /希腊|Greece|\bGR\b/i], ['CZ', /捷克|Czech|Czechia|\bCZ\b/i], ['HU', /匈牙利|Hungary|Magyar|\bHU\b/i], ['RO', /罗马尼亚|Romania|\bRO\b/i], ['ZA', /南非|South Africa|\bZA\b/i]];
function emojiToCC(s) {
  const m = String(s).match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
  if (!m) return '';
  const cps = [...m[0]].map(c => c.codePointAt(0) - 0x1F1E6 + 65);
  return String.fromCharCode(...cps);
}
function detectRegion(name) {
  const cc = emojiToCC(name);
  if (/^[A-Z]{2}$/.test(cc)) return cc;
  for (const [code, re] of REGION_RULES) if (re.test(name)) return code;
  return 'XX';
}

// ---------- 从路由器读回真实节点清单（取代手工维护的 nodes.json） ----------
async function readRouterNodes(pw) {
  const sh = [
    'for s in $(uci show passwall2 2>/dev/null | grep "=nodes$" | cut -d. -f2 | cut -d= -f1); do',
    '  printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$s" \\',
    '    "$(uci get passwall2.$s.remarks 2>/dev/null)" \\',
    '    "$(uci get passwall2.$s.protocol 2>/dev/null)" \\',
    '    "$(uci get passwall2.$s.address 2>/dev/null)" \\',
    '    "$(uci get passwall2.$s.port 2>/dev/null)" \\',
    '    "$(uci get passwall2.$s.group 2>/dev/null)"',
    'done',
  ].join('\n') + '\n';

  // 用 base64 把脚本内联进命令，避免 ssh2 的 stdin 写入在某些版本抛底层异常
  const shB64 = Buffer.from(sh, 'utf8').toString('base64');
  const { out } = await runSsh(`echo ${shB64} | base64 -d | /bin/sh`, pw, 30000);
  const list = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const p = line.split('\t');
    if (p.length < 6) continue;
    const id = (p[0] || '').trim();
    const rawName = (p[1] || '').trim();
    const proto = (p[2] || '').trim();
    const addr = (p[3] || '').trim();
    const port = (p[4] || '').trim();
    const group = (p[5] || '').trim();
    // 过滤 PassWall2 自带的占位节点与规则节点
    if (!id || id === 'rulenode' || id === 'examplenode') continue;
    if (proto === '_shunt' || !addr || !/^\d+$/.test(port)) continue;
    const name = cleanName(rawName) || id;
    if (isSubscriptionNotice(name)) continue;
    list.push({
      id,
      name,
      proto,
      addr,
      port: Number(port),
      group: group.replace(/^sub_/, ''),
      region: detectRegion(rawName),
    });
  }
  return list;
}

// 订阅正文可能是明文节点链接，也可能是整段 base64（服务商两种都有），统一在这里还原
function decodeMaybe(body) {
  const t = String(body || '').trim();
  if (!t) return '';
  const isLinks = s => /^(trojan|vless|vmess|anytls|hysteria2?|ss):\/\//im.test(s);
  if (isLinks(t)) return t;
  try {
    const d = Buffer.from(t.replace(/\s+/g, ''), 'base64').toString('utf8');
    if (isLinks(d)) return d;
  } catch (e) {}
  return t;
}

function parseSub(plain) {
  const map = {};
  for (const line of plain.split(/\r?\n/)) {
    if (!/^(trojan|vless|vmess|anytls|hysteria2?|ss):\/\//i.test(line)) continue;
    let u;
    try { u = new URL(line); } catch { continue; }
    const name = decodeURIComponent(u.hash.slice(1));
    if (/剩余流量|套餐到期|请使用最新|倍率提示/.test(name)) continue;
    map[normName(name)] = {
      proto: u.protocol.replace(':', '').toLowerCase(),
      host: u.hostname,
      port: u.port,
      user: decodeURIComponent(u.username),
      q: Object.fromEntries(u.searchParams),
    };
  }
  return map;
}

function uciForNode(id, f) {
  // id 必须来自 NODE_MAP（白名单），否则拒绝——防止拼进 uci section 名注入
  if (!isSafeId(id)) throw new Error('节点 ID 含非法字符，拒绝同步');
  const P = 'passwall2.' + id;
  const set = (key, val) => `uci set ${P}.${key}=${shq(val)}`; // 值一律单引号转义
  const out = [
    set('address', f.host),
    set('port', f.port),
  ];
  const sni = f.q.sni || f.q.peer || f.q.servername || '';
  if (f.proto === 'hysteria2' || f.proto === 'hy2') {
    out.push(set('hysteria2_auth_password', f.user));
    if (f.q.obfs) out.push(set('hysteria2_obfs_type', f.q.obfs));
    if (f.q['obfs-password']) out.push(set('hysteria2_obfs_password', f.q['obfs-password']));
  } else if (f.proto === 'vless' || f.proto === 'vmess') {
    out.push(set('uuid', f.user));
    if (f.q.pbk) out.push(set('reality_publicKey', f.q.pbk));
    if (f.q.sid) out.push(set('reality_shortId', f.q.sid));
    if (f.q.flow) out.push(set('flow', f.q.flow));
  } else {
    out.push(set('password', f.user));
  }
  if (sni) out.push(set('tls_serverName', sni));
  return out;
}

// 同步进度：按阶段上报，前端显示在按钮上
let SYNC_PROGRESS = { done: 0, total: 5, running: false, label: '' };
let syncInFlight = null;
async function doSync(pw) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    const step = (n, label) => { SYNC_PROGRESS = { done: n, total: 5, running: true, label }; };
    step(0, '读取路由器');
    await refreshNodes(pw, true);   // 以路由器当前配置为准，不用本地缓存
    const cmds = [];
    const moved = [], missing = [], applied = [], perGroup = [];
    let matched = 0, total = 0, firstErr = null;
    const sources = activeSources();
    step(1, '拉取订阅');

    for (const src of sources) {
      let raw = '';
      let httpCode = 0;
      let fetchErr = '';
      try {
        // 把 HTTP 状态码拼在正文末尾带回来，才能区分「订阅挂了」和「节点名对不上」
        const { out } = await runSsh(
          `curl -4 -s -m 25 -A "v2rayN/6.31" -w "\\n__HTTP%{http_code}" ${shq(src.url)}`,
          pw, 60000
        );
        const s = String(out || '');
        const m = s.match(/__HTTP(\d+)\s*$/);
        httpCode = m ? Number(m[1]) : 0;
        const body = m ? s.slice(0, m.index) : s;
        raw = decodeMaybe(body);
        if (!httpCode) fetchErr = '订阅没响应';
        else if (httpCode === 403) fetchErr = 'HTTP 403（订阅 token 失效/过期，请更换订阅链接）';
        else if (httpCode !== 200) fetchErr = 'HTTP ' + httpCode;
      } catch (e) {
        if (!firstErr) firstErr = e;
        raw = '';
        fetchErr = String(e.message || e);
      }

      const fresh = parseSub(raw);
      const cnt = Object.keys(fresh).length;
      perGroup.push({ group: src.group, id: src.id, aliases: src.aliases, nodes: cnt, code: httpCode, err: cnt ? '' : fetchErr });
      step(1 + perGroup.length, '拉取订阅 ' + perGroup.length + '/' + sources.length);
      if (!cnt) continue;
      total += cnt;

      for (const n of NODES) {
        if (!src.aliases.includes(n.group)) continue;
        const f = fresh[normName(n.name)];
        if (!f) { missing.push(n.name); continue; }
        matched++;
        applied.push({ n, f });
        if (f.host !== n.addr || String(f.port) !== String(n.port)) {
          moved.push({ name: n.name, from: `${n.addr}:${n.port}`, to: `${f.host}:${f.port}` });
        }
        cmds.push(...uciForNode(n.id, f));
      }
    }

    if (!matched) {
      // 一个都没拉到：把每个订阅各自的失败原因带出来，别笼统说「对不上」
      if (firstErr) throw firstErr;
      const detail = perGroup.filter(g => !g.nodes)
        .map(g => g.group + '：' + (g.err || '内容为空'))
        .join('；');
      throw new Error('订阅没拉到节点 —— ' + (detail || '订阅已过期'));
    }
    const notSynced = perGroup.filter(g => !g.nodes)
      .map(g => ({ group: g.group, count: NODES.filter(n => (g.aliases || []).includes(n.group)).length, err: g.err || '', code: g.code || 0 }));

    // 地址没变就不折腾，避免无谓断网
    if (!moved.length && !missing.length) {
      SYNC_PROGRESS.running = false;
      return { total, matched, missing, moved, perGroup, notSynced, restarted: false, verified: null };
    }

    cmds.push('uci commit passwall2');
    await runSsh('sh -s', pw, 120000, cmds.join('\n') + '\n');

    for (const { n, f } of applied) { n.addr = f.host; n.port = Number(f.port); }
    NODES_AT = 0;   // 让下次读清单时重新从路由器取

    step(5, '重启代理');
    await restartPasswall(pw);

    let verified = null;
    const deadline = Date.now() + 100000;
    while (Date.now() < deadline) {
      const r = await httpsGet('https://www.google.com/generate_204', 6000);
      if (r.status === 204 || r.status === 200) { verified = { ok: true, ms: r.ms }; break; }
      await new Promise(res => setTimeout(res, 3000));
    }
    SYNC_PROGRESS.running = false;
    return { total, matched, missing, moved, perGroup, notSynced, restarted: true, verified };
  })();
  try { return await syncInFlight; }
  finally { syncInFlight = null; SYNC_PROGRESS.running = false; }
}

// ---------- HTTP ----------
// 单文件页面 1.8MB（教程截图是内嵌 base64），预压缩一次，避免每个请求重复读盘/传输原始体积
const zlib = require('zlib');
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const INDEX_GZIP = zlib.gzipSync(INDEX_HTML, { level: 6 });
// ETag 基于内容哈希而非长度，避免长度相同但内容变化（如换图标/改文案）时命中旧缓存
const INDEX_ETAG = '"nb-' + crypto.createHash('sha256').update(INDEX_HTML).digest('hex').slice(0, 16) + '"';
const PANEL_ICO = fs.readFileSync(path.join(__dirname, 'panel.ico'));

function send(res, code, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SEC_HEADERS,
    ...headers,
  });
  res.end(data);
}

// 只接受本机页面：防止 DNS rebinding 让别的网站借浏览器读到 127.0.0.1 的配置
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, '127.0.0.1', 'localhost']);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
function originOk(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  return ALLOWED_ORIGINS.has(String(origin));
}

// 统一限制 POST 体积，避免配置/订阅正文无限增长
function readJsonBody(req, max = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, tooBig = false;
    req.on('data', c => {
      if (tooBig) return;
      size += c.length;
      if (size > max) { tooBig = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) {
        const e = new Error('请求体过大'); e.status = 413;
        return reject(e);
      }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { const err = new Error('请求体不是合法 JSON'); err.status = 400; reject(err); }
    });
    req.on('error', () => {});
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pw = req.headers['x-router-pw'] || process.env.ROUTER_PW || '';
  if (!originOk(req)) return send(res, 403, { error: '拒绝非本机页面访问' });

  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (req.headers['if-none-match'] === INDEX_ETAG) {
        res.writeHead(304, { 'Cache-Control': 'no-cache', ETag: INDEX_ETAG, ...SEC_HEADERS });
        return res.end();
      }
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        Vary: 'Accept-Encoding',
        ETag: INDEX_ETAG,
        ...SEC_HEADERS,
      };
      if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
        headers['Content-Encoding'] = 'gzip';
        res.writeHead(200, headers);
        return res.end(INDEX_GZIP);
      }
      res.writeHead(200, headers);
      return res.end(INDEX_HTML);
    }

    if (url.pathname === '/panel.ico') {
      // 不缓存：换图标后要能立刻看到，否则 Edge 会抱着旧图一天不放；内容启动时预读一次
      res.writeHead(200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'no-store', ...SEC_HEADERS });
      return res.end(PANEL_ICO);
    }

    if (url.pathname === '/api/meta') {
      let nodeErr = '';
      if (pw) {
        try { await refreshNodes(pw); } catch (e) {
          const raw = String((e && e.message) || e || '');
          // ssh2 在密码错/SSH 服务异常时会抛出底层 TypeError，别把这种黑话丢给用户
          nodeErr = /is not iterable|undefined|null/i.test(raw)
            ? 'SSH 返回异常，请检查路由器地址、SSH 服务和密码'
            : raw;
          NODES_ERR = nodeErr;
        }
      }
      return send(res, 200, {
        nodes: NODES,
        router: routerHost(),
        hasPw: Boolean(pw),
        lastProbe,
        nodeErr,
        configured: (CONFIG.subscriptions || []).length > 0,
        linkTargets: activeTargets().map(t => ({ id: t.id, name: t.name })),
        // 页面据此判断是否显示「应用设置」（开机自启 / 关闭行为等只有桌面版才有）
        isDesktop: process.env.NODEBEACON_DESKTOP === '1',
      });
    }

    // 环境核验：不依赖路由器密码，也不需要 SSH；浏览器只把自己的时区/语言传过来
    if (url.pathname === '/api/envcheck') {
      const loc = localeFromUrl(url);
      const force = url.searchParams.get('refresh') === '1';
      const data = await runEnvCheck(loc.tz, loc.lang, force);
      return send(res, 200, data);
    }

    // 一键改系统时区/语言：这里只做白名单校验并拉起独立提权 helper，
    // 主服务始终普通权限，UAC 只在用户主动点按钮时弹。
    if (url.pathname === '/api/env/apply' && req.method === 'POST') {
      const payload = await readJsonBody(req, 2048);
      const action = String(payload.action || '');
      const value = String(payload.value || '');
      if (!['tz', 'lang', 'revert'].includes(action)) return send(res, 400, { error: '不支持的操作' });
      if (action === 'tz' && !/^[A-Za-z0-9_+/-]{1,64}$/.test(value)) return send(res, 400, { error: '时区值不合法' });
      if (action === 'lang' && !/^[A-Za-z]{2,4}(-[A-Za-z0-9]{2,8})?$/.test(value)) return send(res, 400, { error: '语言值不合法' });
      // 桌面版把 helper 放在 exe 旁边的 resources 里（asar 内无法执行），
      // 源码运行时它就在 __dirname。两处都找一遍。
      let helper = path.join(__dirname, 'env-apply.ps1');
      if (!fs.existsSync(helper)) {
        const candidates = [];
        if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'env-apply.ps1'));
        if (process.env.NODEBEACON_DATA_DIR) candidates.push(path.join(process.env.NODEBEACON_DATA_DIR, 'resources', 'env-apply.ps1'));
        for (const c of candidates) { if (fs.existsSync(c)) { helper = c; break; } }
      }
      if (!fs.existsSync(helper)) return send(res, 500, { error: '提权组件缺失' });
      const args = [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helper,
        '-Action', action, '-Value', value,
      ];
      try {
        const child = spawn('powershell.exe', args, { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', () => {});
        child.unref();
      } catch (e) {
        return send(res, 500, { error: '无法启动提权组件：' + e.message });
      }
      return send(res, 200, { ok: true, message: '已请求系统授权，请在弹出的窗口里确认' });
    }

    if (url.pathname === '/api/probe') {
      if (!pw) return send(res, 401, { error: '需要路由器密码' });
      // only=<id> 测单个；only=<id,id,...> 测一组；only=auto 测当前节点（打开面板时用，秒回）
      const only = url.searchParams.get('only');
      // warm=1：切换节点后的探测。passwall2 刚重启，第一次请求会掺进
      // DNS/TCP/TLS 冷启动和规则重建的耗时（200ms 会被测成 1800ms），
      // 所以先空跑一轮丢弃，再正式测，避免虚高值覆盖稳定延迟。
      const warm = url.searchParams.get('warm') === '1';
      let ids = null;
      if (only) {
        let target = only;
        if (only === 'auto') {
          const { out } = await runSsh('uci get passwall2.rulenode.default_node', pw, 15000);
          target = out.trim();
        }
        if (!NODES.length) { try { await refreshNodes(pw); } catch (e) {} }
        const picked = target.split(',').map(s => s.trim()).filter(s => NODE_MAP.has(s));
        if (picked.length) ids = picked;
        else if (only === 'auto') return send(res, 200, { ts: Date.now(), tookMs: 0, current: null, results: {}, skipped: true });
      }
      if (warm && ids && ids.length) {
        try { await runProbe(pw, ids); } catch (e) {}
      }
      const probe = await runProbe(pw, ids);
      const loc = localeFromUrl(url);
      // 画像和环境核验共用同一次计算，侧栏不再是另一个分数体系
      const [env, link] = await Promise.all([
        runEnvCheck(loc.tz, loc.lang, warm || url.searchParams.get('envRefresh') === '1'),
        getLinkHealth(),
      ]);
      return send(res, 200, {
        ...probe, exitInfo: env.geo, link,
        purity: env.purity, env,
      });
    }

    if (url.pathname === '/api/links' && req.method === 'POST') {
      const loc = localeFromUrl(url);
      const [env, link] = await Promise.all([
        runEnvCheck(loc.tz, loc.lang, url.searchParams.get('envRefresh') === '1'),
        getLinkHealth(),
      ]);
      return send(res, 200, { link, exitInfo: env.geo, purity: env.purity, env });
    }

    if (url.pathname === '/api/sync' && req.method === 'POST') {
      if (!pw) return send(res, 401, { error: '需要路由器密码' });
      const r = await doSync(pw);
      return send(res, 200, r);
    }

    // 直接从路由器读节点清单（不依赖本地 nodes.json）
    if (url.pathname === '/api/nodes') {
      if (!pw) return send(res, 401, { error: '需要路由器密码' });
      try {
        const list = await readRouterNodes(pw);
        return send(res, 200, { count: list.length, nodes: list });
      } catch (e) {
        return send(res, 500, { error: e.message });
      }
    }

    if (url.pathname === '/api/progress') {
      return send(res, 200, Object.assign({}, PROGRESS, { sync: SYNC_PROGRESS }));
    }

    if (url.pathname === '/api/config') {
      if (req.method === 'GET') {
        // 订阅链接带 token，只在本地 127.0.0.1 上返回
        return send(res, 200, {
          config: CONFIG,
          path: conf.CONFIG_PATH,
          defaults: conf.DEFAULTS,
        });
      }
      if (req.method === 'POST') {
        const payload = await readJsonBody(req);
        try {
          const prevPort = CONFIG.port;
          CONFIG = conf.save(payload);
          return send(res, 200, {
            ok: true,
            config: CONFIG,
            needRestart: CONFIG.port !== prevPort,
          });
        } catch (e) {
          return send(res, 500, { error: '保存失败：' + e.message });
        }
      }
      return send(res, 405, { error: 'method not allowed' });
    }

    // 一键直连 / 代理：直接改 PassWall2 的全局开关并重启代理
    if (url.pathname === '/api/direct') {
      if (!pw) return send(res, 401, { error: '需要路由器密码' });
      if (req.method === 'GET') {
        try {
          const { out } = await runSsh('uci get passwall2.@global[0].enabled 2>/dev/null', pw, 15000);
          return send(res, 200, { direct: String(out || '').trim() === '0' });
        } catch (e) {
          return send(res, 500, { error: e.message || String(e) });
        }
      }
      if (req.method === 'POST') {
        const payload = await readJsonBody(req);
        const direct = !!payload.direct;
        await runSsh('uci set passwall2.@global[0].enabled=' + (direct ? '0' : '1')
          + '; uci commit passwall2', pw, 30000);
        if (!direct) await restartPasswall(pw);
        return send(res, 200, { direct, ok: true });
      }
      return send(res, 405, { error: 'method not allowed' });
    }

    if (url.pathname === '/api/switch' && req.method === 'POST') {
      if (!pw) return send(res, 401, { error: '需要路由器密码' });
      const payload = await readJsonBody(req);
      if (!payload.id || !NODE_MAP.has(payload.id)) return send(res, 400, { error: '节点 ID 无效' });
      const result = await doSwitch(payload.id, pw);
      return send(res, 200, { ...result, id: payload.id });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    const code = e && e.status ? e.status : 500;
    return send(res, code, { error: e.message || String(e) });
  }
});

server.on('error', e => {
  console.error('[fatal]', e.code === 'EADDRINUSE' ? `端口 ${PORT} 被占用` : e.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`节点面板已启动: http://127.0.0.1:${PORT}`);
  console.log(`路由器: ${routerHost()}  节点数: ${NODES.length}`);
});
