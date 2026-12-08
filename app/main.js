'use strict';
/*
 * NodeBeacon 桌面壳（Electron 主进程）
 *
 * 职责：
 *  - 起本地 HTTP 服务（直接 require server.js，复用全部 API，零改造）
 *  - 开一个内置 Chromium 窗口加载 http://127.0.0.1:<port>，不依赖系统 Edge
 *  - 托盘图标 + 右键菜单（打开面板 / 退出）
 *  - 开机自启、关闭窗口行为（询问 / 最小化到托盘 / 直接退出）
 *  - 退出时干净地关掉托盘和服务，绝不留僵尸图标
 *
 * 安全：窗口只加载我们自己的 127.0.0.1 地址，禁止导航到外部站点。
 */
const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, shell, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

// config.js 通过这两个环境变量决定配置落盘位置，以及页面是否显示「应用设置」。
// 便携版 exe 每次运行都会自解压到临时目录，不能用 exe 同级目录存配置，
// 否则订阅和关闭窗口设置一重启就丢，必须用 Electron 的 userData（持久目录）。
const DATA_DIR = app.getPath('userData');
process.env.NODEBEACON_DATA_DIR = DATA_DIR;
process.env.NODEBEACON_DESKTOP = '1';

const conf = require('../config');
let CONFIG = conf.load() || conf.save({});
let PORT = Number(process.env.PORT || CONFIG.port) || 7788;
process.env.PORT = String(PORT);

let mainWindow = null;
let tray = null;
let quitting = false;
let serverStarted = false;

const ICO = path.join(__dirname, '..', 'panel.ico');
const TRAY_PNG = path.join(__dirname, '..', 'tray-icon.png');
const URL = `http://127.0.0.1:${PORT}/`;

function log(...a) { console.log('[NodeBeacon]', ...a); }

// ---------- 本地服务 ----------
function startServer() {
  if (serverStarted) return;
  serverStarted = true;
  try {
    // server.js 自行 listen；端口占用时它内部 process.exit(1)，这里兜底告知
    require('../server.js');
    log('本地服务已启动', URL);
  } catch (e) {
    dialog.showErrorBox('服务启动失败', String(e && e.stack || e));
    app.quit();
  }
}

// ---------- 窗口 ----------
function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'NodeBeacon · 节点面板',
    icon: ICO,
    show: false,
    backgroundColor: '#0e1116',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  // 独立软件不该顶着 Electron 默认的 File/Edit/View/Window/Help 菜单条
  mainWindow.setMenu(null);
  mainWindow.loadURL(URL);
  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });

  // 禁止跳到外部站点：只允许我们自己的 127.0.0.1 面板。
  // 关键点：本地地址（含本应用的 reload）一律留在窗口内，绝不能交给系统浏览器，
  // 否则保存配置后的刷新会被误认成“跳出软件”。
  mainWindow.webContents.on('will-navigate', (e, target) => {
    if (isOwnUrl(target)) return;          // 自己的页面（含 reload）：放行，留在窗口里
    if (isLocalUrl(target)) {              // 其它本地地址也不外跳，直接拦掉
      e.preventDefault();
      return;
    }
    e.preventDefault();
    if (/^https?:/i.test(target)) shell.openExternal(target).catch(() => {});
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // 面板自身的地址在窗口内打开，不丢给系统浏览器
    if (isOwnUrl(url) || isLocalUrl(url)) {
      mainWindow.loadURL(url);
      return { action: 'deny' };
    }
    if (/^https?:/i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

  // 关闭窗口：按用户设置处理
  mainWindow.on('close', (e) => {
    if (quitting) return; // 真正退出时不要再拦截
    const action = currentCloseAction();
    if (action === 'quit') {
      // 不能只放行窗口：Electron 在只挂了 window-all-closed 监听时
      // 未必自动退出，会出现「窗口关了但进程还在、托盘也没了」的假死。
      quitting = true;
      app.quit();
      return;
    }
    e.preventDefault();
    if (action === 'tray') {
      mainWindow.hide();
      return;
    }
    // ask：弹确认，并记住本次选择
    const answer = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: ['最小化到托盘', '直接退出', '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      title: '关闭 NodeBeacon',
      message: '关闭窗口时要怎么做？',
      detail: '最小化到托盘：程序继续在后台运行，点托盘图标可重新打开。',
      checkboxLabel: '以后不再询问，按本次选择执行',
      checkboxChecked: false,
    });
    const choice = answer.response;
    if (choice === 2) return;
    if (choice === 0) {
      mainWindow.hide();
      if (answer.checkboxChecked) setAppSettings({ closeAction: 'tray' });
    } else if (choice === 1) {
      if (answer.checkboxChecked) setAppSettings({ closeAction: 'quit' });
      quitting = true;
      app.quit();
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

function isOwnUrl(u) {
  try {
    const x = new URL(u);
    return (x.hostname === '127.0.0.1' || x.hostname === 'localhost')
      && (x.port === String(PORT) || x.port === '');
  } catch { return false; }
}

// 任何本机地址都算“内部”，不允许丢给系统浏览器
function isLocalUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol === 'file:' || x.protocol === 'data:') return true;
    return x.hostname === '127.0.0.1' || x.hostname === 'localhost' || x.hostname === '::1';
  } catch { return false; }
}

function currentCloseAction() {
  try {
    const c = conf.load() || CONFIG;
    return ['ask', 'tray', 'quit'].includes(c.app && c.app.closeAction) ? c.app.closeAction : 'ask';
  } catch { return 'ask'; }
}

function setAppSettings(patch) {
  try {
    const c = conf.load() || CONFIG;
    c.app = Object.assign({}, c.app || {}, patch);
    CONFIG = conf.save(c);
    applyStartup(CONFIG.app && CONFIG.app.startOnBoot);
    return true;
  } catch (e) { log('保存应用设置失败', e); return false; }
}

function applyStartup(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      path: app.getPath('exe'),
      args: ['--startup'],
    });
  } catch (e) { log('设置开机自启失败', e); }
}

// ---------- 托盘 ----------
function buildTray() {
  if (tray) return;
  let icon;
  if (fs.existsSync(TRAY_PNG)) {
    icon = nativeImage.createFromPath(TRAY_PNG);
    if (icon.isEmpty()) icon = nativeImage.createFromPath(ICO);
  } else {
    icon = nativeImage.createFromPath(ICO);
  }
  // Windows 托盘图标 needs update 一次，部分主题下首次不显示
  tray = new Tray(icon);
  tray.setToolTip('NodeBeacon · 节点面板');
  refreshTrayMenu();
  tray.on('double-click', () => showPanel());
}

function refreshTrayMenu() {
  if (!tray) return;
  const boot = !!(CONFIG.app && CONFIG.app.startOnBoot);
  const menu = Menu.buildFromTemplate([
    { label: '打开面板', click: () => showPanel() },
    { type: 'separator' },
    { label: '开机自启', type: 'checkbox', checked: boot, click: (item) => setAppSettings({ startOnBoot: item.checked }) },
    { type: 'separator' },
    { label: '退出', click: () => quitApp() },
  ]);
  tray.setContextMenu(menu);
}

function showPanel() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  else { mainWindow.show(); mainWindow.focus(); }
}

function quitApp() {
  quitting = true;
  app.quit();
}

// ---------- IPC ----------
function setupIpc() {
  ipcMain.handle('app:getSettings', () => {
    const c = conf.load() || CONFIG;
    return {
      isDesktop: true,
      startOnBoot: !!(c.app && c.app.startOnBoot),
      closeAction: currentCloseAction(),
      loginStatus: app.getLoginItemSettings ? app.getLoginItemSettings({ args: ['--startup'] }) : null,
    };
  });
  ipcMain.handle('app:setSettings', (e, patch) => {
    const c = conf.load() || CONFIG;
    if (patch && typeof patch === 'object') {
      if (typeof patch.startOnBoot === 'boolean') c.app.startOnBoot = patch.startOnBoot;
      if (['ask', 'tray', 'quit'].includes(patch.closeAction)) c.app.closeAction = patch.closeAction;
    }
    CONFIG = conf.save(c);
    applyStartup(CONFIG.app.startOnBoot);
    refreshTrayMenu();
    return { ok: true, settings: c.app };
  });
  // 页面请求用系统默认程序打开链接：只允许 mailto 与 http(s)，防止被滥用
  ipcMain.handle('app:openExternal', async (e, url) => {
    try {
      const u = new URL(url);
      if (u.protocol === 'mailto:' || u.protocol === 'http:' || u.protocol === 'https:') {
        await shell.openExternal(url);
        return true;
      }
    } catch (err) {}
    return false;
  });
  ipcMain.handle('app:quit', () => { quitApp(); return true; });
  ipcMain.handle('app:minimize', () => { if (mainWindow) mainWindow.hide(); return true; });
  ipcMain.handle('app:version', () => app.getVersion());
}

// ---------- 生命周期 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // 已有实例在跑：把它的窗口唤出来，然后本实例直接退出（绝不抢端口）
  app.whenReady().then(() => app.quit());
} else {
  app.on('second-instance', () => { showPanel(); });

  app.whenReady().then(() => {
    setupIpc();
    startServer();
    buildTray();
    createWindow();
    // 开机自启时以 --startup 进来，默认隐藏窗口，只驻留托盘
    if (process.argv.includes('--startup')) {
      if (mainWindow) mainWindow.hide();
    }
  });

  // 真正退出前：标记 quitting，让窗口 close 钩子放行，并销毁托盘
  app.on('before-quit', () => {
    quitting = true;
    if (tray) { try { tray.destroy(); } catch (e) {} tray = null; }
  });

  app.on('window-all-closed', () => {
    // 托盘只在「最小化到托盘」时保留；窗口真的关掉就彻底退出。
    if (!quitting) quitApp();
  });

  app.on('activate', () => { showPanel(); });
}
