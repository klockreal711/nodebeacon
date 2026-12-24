# Nodebeacon

<p align="left">
  <img src="https://avatars.githubusercontent.com/u/351370544?v=4" alt="创作者头像" width="72" height="72" style="border-radius:50%;object-fit:cover">
</p>

**创作者：klockreal711** · [GitHub](https://github.com/klockreal711)

装在**电脑上**的 PassWall2 节点面板。通过 SSH 读取路由器节点，实测真实延迟，按地区分组，一键切换。

**路由器上不装任何东西**，不改固件，不动 LuCI。

---

## 快速开始

1. 从 [Releases](https://github.com/klockreal711/nodebeacon/releases) 下载 `Nodebeacon-Setup.exe`（安装包）或 `Nodebeacon.exe`（免安装便携版）
2. 打开软件，在 **设置** 里填路由器地址、SSH 密码和至少一条订阅链接
3. 点 **同步订阅** 导入节点，再点 **立即检测**

首次使用自带图文教程，右下角「新手教程」可随时打开。

## 它能做什么

| 功能 | 说明 |
|---|---|
| 真实延迟 | 每个节点临时起单节点 socks 通道，实际请求 `generate_204`，不是只测 TCP 握手 |
| 按地区分组 | 从节点名识别国家/地区，显示每个地区最快节点 |
| 一键切换 | 同步写入 PassWall2 全局 / TCP / UDP 节点，面板与实际出口一致 |
| 环境核验 | 出口 IP 一致性、AI 信任分、WebRTC 泄露、时区与语言核验 |
| 链路实测 | 从本机实际访问 Google、YouTube、ChatGPT、GitHub 等 20 个目标 |
| 中英双语 | 界面、教程、提示均可切换，默认跟随系统语言 |
| 桌面体验 | 内置窗口不依赖 Edge/Chrome，支持托盘常驻、开机自启 |

节点清单每次从 `uci show passwall2` 读取，没有本地节点列表文件；在 LuCI 里改了什么，这里立刻同步。

## 运行要求

- OpenWrt 路由器，已装好 **PassWall2**，开启 SSH（root 密码登录）
- 桌面版：Windows 10/11，无需 Node.js
- 源码运行：Node.js 18+
- 不需要 Git，不需要系统 ssh 命令（SSH 由 `ssh2` 实现）

## 配置与数据

配置文件保存在 **`%APPDATA%\nodebeacon\config.json`**。便携版每次运行会自解压到临时目录，放在 exe 旁边的配置会丢失；备份时带上这个文件。

路由器密码不写进 `config.json`，只存在浏览器 localStorage，每次请求通过本机 `X-Router-PW` 头传递。

## 源码运行与打包

```bash
npm install
npm start          # 打开 http://127.0.0.1:7788
npm run app        # 调试桌面壳
npm run dist       # 打包，产物在 dist/
```

## 常见问题

**提示「连不上路由器，本机 172.20.10.x」**  
电脑连的是手机热点，需要和路由器在同一局域网。

**提示「路由器密码不对」**  
检查密码，或确认路由器已开启 SSH。OpenWrt 的 SSH 与 LuCI 密码相同。

**同步报「订阅没拉到节点」**  
会附带具体原因（HTTP 403 / 超时 / 空内容）。403 不一定是过期：部分服务商客户端会自动换 token，需先在官方客户端同步一次，再用它当前使用的订阅地址更新面板。

**支持哪些订阅格式**  
v2ray 系分享链接（trojan / vless / vmess / ss / hysteria2 / anytls）。Clash YAML 需先在服务商处切到「通用」格式。

**支持 OpenClash 吗**  
不支持，仅支持 PassWall2。

## 隐私与安全

- 面板只监听 `127.0.0.1`，带 Host / Origin 白名单、CSP 与请求体大小限制
- 桌面窗口只允许加载本地面板地址，外部链接交由系统浏览器，页面拿不到 Node / Electron 本体
- 路由器密码不写入配置文件，不发往第三方
- 环境核验只把本机时区/语言传给本地服务，用于和出口地区比对；不上传账号或订阅内容
- 修改系统时区/语言需要单独确认并拉起提权组件，主服务始终保持普通权限

## 支持作者

如果项目帮你省了时间，可以[前往打赏页](DONATE.md)用支付宝或微信自愿打赏。

![支付宝收款码](donate-alipay.png)

不打赏不影响任何功能。收款码属于作者个人账号，公开在 GitHub 上任何人都能看到；二维码只用于收款，不读取设备信息。

## License

MIT
