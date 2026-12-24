# DSH Device Mesh —— 架构与安全设计

[English](../DESIGN.md) | 简体中文

状态：**开发者预览**（插件 `0.1.19`，面向 DSH `0.3.0-rc.2`）。线路契约以
[PROTOCOL.zh.md](PROTOCOL.zh.md) 为准；本文解释为什么这样设计、边界在哪里、后续
怎么走。

## 目录

1. [目标与非目标](#1-目标与非目标)
2. [总体架构](#2-总体架构)
3. [传输矩阵](#3-传输矩阵)
4. [配对流程](#4-配对流程)
5. [portal 原理](#5-portal-原理)
6. [数据与持久化](#6-数据与持久化)
7. [安全模型与威胁](#7-安全模型与威胁)
8. [DSH 集成点](#8-dsh-集成点)
9. [平台矩阵](#9-平台矩阵)
10. [测试策略](#10-测试策略)
11. [路线图与风险](#11-路线图与风险)

## 1. 目标与非目标

把多台运行 DeepSeek Harness 的设备连成一个**设备网格**：配对一次之后，任何一台
已配对设备都可以作为**主控端（controller）**，远程查看并操作另一台设备（**被控端
daemon**）的 DSH。

| 目标 | 设计回应 |
|---|---|
| A/B/C/D 之间任意授权方向 | 同一个对称插件包；角色由「谁发起连接」决定，不绑定平台。 |
| 内网/Tailscale 与公网 | direct 与 relay 两种可替换传输，之上是同一套端到端加密会话。 |
| 扫码配对 | 带签名的一次性二维码/链接，加本机确认与六位 SAS。 |
| 安全性对齐 Paseo 远程控制 | Noise NK、公钥钉扎、一次性令牌、逐设备授权、撤销与审计。 |
| 本地/远程清晰区分 | 在原生「新会话」正上方注入主机选择器，显示当前主机名，点击列出本机与已配对主机及添加主机。切换远端主机后整个 DSH 界面使用该主机的原生 UI；Devices 面板仍负责本机的配对与管理。添加主机是一个扫码/粘贴配对对话框。 |

v1 的非目标：文件/剪贴板同步、屏幕串流、多跳中继、与 Paseo 原生协议互通，以及
原生移动端 App。远程控制止于 portal 中的远端 DSH Web UI，而不是在 controller
里再挂一棵 DSH client 树。

## 2. 总体架构

每台设备安装同一个插件包，包内两半：**host 插件**作为受信任的同进程 Node 代码运行
在 DSH 宿主内；**client 插件**运行在浏览器中，只通过同源本地 API 与自己的 host
通信。

```
                         ┌──────────── DSH 宿主进程（A/B/C）────────────┐
  浏览器（本机 DSH UI）  │ host 插件 dsh-device-mesh                   │
  ┌──────────────────┐   │ ├─ identity / peers / audit（$DSH_HOME）     │
  │ client 插件       │──▶│ ├─ broker（连接管理/配对/状态）              │
  │ • 设备面板        │API│ ├─ direct listener ws://0.0.0.0:45871/mesh  │
  │ • 配对二维码      │   │ ├─ relay daemon     wss://relay（出站）      │
  │ • 远程工作区分组  │   │ ├─ controller sessions（Noise）             │
  │ • 打开远程控制    │   │ ├─ portal-controller 127.0.0.1:<随机端口>    │
  └──────────────────┘   │ └─ portal-daemon → 本机 DSH Web（127.0.0.1） │
                         └─────────────────────────────────────────────┘
                                         ▲
                         Noise NK + 应用层认证（端到端）
                                         ▼
                          另一台设备上的同一插件（对称）
```

组件职责：

- **Store/Pairing**：管理 `identity.json`、`peers.json`、`settings.json`、哈希后的
  一次性令牌、审计记录，以及本机批准队列与 SAS。
- **Broker**：组合根——启动监听与 relay daemon，接受入站通道，拨号 controller，
  维护设备状态，提供本地 API，并管理 portal 生命周期。
- **Channel/Session**：Noise、应用认证、RPC 与流多路复用；**Transport** 在 direct
  或 paseo-relay v2/v1 socket 上实现同一 `MeshTransport` 接缝。
- **Portal daemon/controller**：反向代理的两半；**Web API** 暴露
  `POST /api/device-mesh`，**client 插件**渲染左栏主机切换器、设备面板、配对 UI 与按主机的远程工作区分组。

三个关键事实：

1. DSH 客户端是**单 host** 模型：`ctx.connection`、`ctx.sessions`、`ctx.workspaces`
   都是单例，前端没有多 host 或深链能力。插件不试图在浏览器里装第二棵 DSH client
   树；它通过 Mesh RPC 拉取**元数据**（工作区/会话/状态）在自己的面板渲染，**完整
   远程操作**则由 portal 反向代理远端 DSH Web UI 提供。
2. host 插件是受信任的同进程 Node 代码：可以监听端口、出站 WebSocket、读写
   `$DSH_HOME`，并使用 `ctx.webServer`/`ctx.connection`。桌面版 DSH 只绑
   `127.0.0.1`，所以 daemon 必须由插件自己开监听/出站。
3. client 插件不是网络对端：它看不到 peer 私钥或令牌，只调用本机经过 cookie 认证的
   本地 API。

## 3. 传输矩阵

| 场景 | 传输 | 说明 |
|---|---|---|
| 同内网 / Tailscale | direct：插件自己的 `ws://<ip>:45871/mesh` | 不依赖 DSH Web 端口；票据优先写内网地址，然后 `100.64/10`，再全局 IPv4/IPv6；拒绝浏览器 `Origin`；端口可配、可禁用。 |
| 公网 | relay：paseo-relay v2 | daemon 出站 control socket + 每 controller 一条 data socket；controller 出站一条 client socket；relay 只转发不透明密文。 |
| 旧版 relay | relay v1 | 一个 `serverId` 只服务一个 client；同角色新连接替换旧连接。仅当票据声明 v1 时使用。 |

两种传输都在同一 Noise 通道之下，因此会话层、RPC、工作区元数据与 portal 完全与
传输无关。relay 模式下 daemon 不需要任何公网入站端口。

controller 按票据顺序选择端点，成功后把该端点提升到缓存首位。direct 心跳 20 秒，
relay 心跳 10 秒；controller 会话每 30 秒做一次应用层健康检查，错过 pong 只记录
日志——真正的存活信号是传输层 close 事件（direct/relay 的 WebSocket 心跳会先终止
死连接）。重连退避 1 秒到 30 秒。票据只在本机开启 relay 服务时广播 relay 端点；
仅用于出站控制的端点不会进入票据，缺少缓存端点的 daemon 必须重新配对，绝不用本机
自己的 `serverId` 兜底。

## 4. 配对流程

```
被控端 A                                      主控端 C / D
Devices 面板 → 生成配对码                     Devices 面板 → 添加设备
┌──────────────────────┐   二维码/链接       ┌──────────────────────┐
│ dsh-mesh://pair?d=…  │ ─────────────────▶ │ 扫码或粘贴链接        │
│ 一次性 token，10 分钟 │   带外信道          │ 验签 + 钉扎公钥      │
└──────────────────────┘                     └──────────┬───────────┘
        ▲                                                │ Noise + token
        │        本机弹窗：C 请求配对                    ▼
        │        SAS 123-456   允许/拒绝 ◀── Mesh 会话
        └────────────────────────────────────────────────┘
```

1. daemon 生成并签名票据，内容包含 Ed25519/X25519 公钥、可达端点、一次性令牌与
   过期时间，以及仅在本机开启 relay 服务时才有的 relay 路由；磁盘只保存令牌哈希，并在弹出确认前预留/移除。
2. controller 扫码或粘贴链接，用票据中的 `signPk` 验签，校验 `deviceId` 与过期
   时间，并钉扎 daemon 公钥。
3. controller 依次尝试端点，完成 Noise NK，在加密通道内发送携带一次性令牌的
   `client_auth`。
4. daemon 校验令牌，弹出本机确认（显示 controller 名称、平台与 SAS），回复
   `approval: "pending"`；用户决定前 controller 只能轮询 `pair.status`。
5. 批准后 daemon 持久化 controller 公钥与 scope；拒绝或超时则关闭会话。后续连接
   使用 Ed25519 `paired` 认证，不再需要令牌。
6. 对端公钥变化视为身份变化，必须先 forget 再重新配对；撤销对在线会话和新握手立即
   生效。controller 会话在本机决定前关闭时，待批准请求会被拒绝；controller 的等待
   窗口长于 daemon 的 5 分钟请求 TTL，避免 daemon 仍可批准时 controller 已回滚。

SAS 由 Noise 握手哈希与双方 Ed25519 公钥派生，两端一致且与角色无关。它认证的是
「人做的决定」，而不是网络路径。

## 5. portal 原理

portal 回答的是「不重写 DSH，如何获得完整远程控制」：controller 浏览器通过 Mesh
承载的回环反向代理，直接加载**远端 DSH Web UI**，而不是在本地重做聊天、审批、终端
与文件界面。

```
controller 浏览器 ── HTTP/WS ──▶ 127.0.0.1:<portalPort>（controller 插件）
                                       │ Mesh 会话（Noise）
                                       ▼
                              daemon 插件 ── HTTP/WS ──▶ 127.0.0.1:<dshWebPort>
```

controller 侧：

- 只绑 `127.0.0.1`，端口由 OS 分配；URL 中带 32 字节能力令牌。首次导航用令牌换
  `HttpOnly; SameSite=None; Secure`、按 portal 实例命名的 cookie（回环是安全上下文，
  桌面版 iframe 是跨站）。另发一个 `SameSite=Lax`、不带 `Secure` 的 `HttpOnly`
  cookie，供无法从明文 HTTP 回环保存 `Secure` cookie 的旧版 WebKitGTK 使用。
- 只转发普通 HTTP 方法与 WebSocket 升级；限制 body/流/空闲时间；剥离浏览器请求中的
  凭据、hop-by-hop 与转发头。
- 剥离远端响应的 `Set-Cookie`、`X-Frame-Options` 与 CSP `frame-ancestors`，让本机
  页面可以 iframe 嵌入；同源绝对重定向改写为路径相对地址。带 cookie 的 HTTP 请求
  必须提供 `Sec-Fetch-Site: same-origin` 或 `none`；缺少该头的旧版 WebKitGTK
  只有在提供精确同源 `Origin` 或由同源 bootstrap 产生的仅含 origin 的 `Referer`
  时才接受。显式 `same-site`/`cross-site` 或缺少证明一律拒绝。

daemon 侧：

- 通过 `ctx.webServer.getOrigin()` 取本机 DSH origin，从 DSH 的
  `webserver/entry-url` 启动 URL 取浏览器会话（旧版 Host 回退到
  `ctx.connection.authenticatedUrl(origin)`）；手动跟随 `303`，以看到
  `dsh-auth-*` cookie。
- cookie 只在内存中，接近过期或遇到 `401` 时刷新，永不跨 Mesh 传输；controller
  浏览器只持有 portal 自己的 cookie。
- 向本机 origin 代理 HTTP/WS 时，把 `Host`、`Origin`、`Referer`、`Sec-Fetch-Site`
  归一化到本地 authority，以满足 DSH 的同源 `/api` 围栏；响应丢弃
  `Content-Encoding`/`Content-Length`，因为 body 已解码后重新流式发送。

portal 在算出资源清单 digest 后，就会并行（最多 8 路、最多 64 个候选、计入
portal 流上限和 `activeStreams`）预取清单中的不可变资源；浏览器请求同一资源时会等待那笔进行中的传输，
而不会重复下载。用于生成清单的 HTML 会保留给该 portal 的第一次文档导航，
因此约 50 KB 的 shell 文档不会被取两次；daemon cookie 的预热也与清单获取并行，
而不是串行在前。这样冷缓存首次加载不再受浏览器同源并发连接数限制，耗时接近
热缓存加载。portal 关闭或单个资源超时会中止预取；重连换新 manifest 后会重新启动。

HTTP 的文本资源（JSON/JS/CSS）由 daemon 在过网格前 gzip；但会话历史和流式输出走
DSH 的 `/api/remote.mux` WebSocket，HTTP gzip 覆盖不到。`ws` 的
per-message deflate 是逐跳的：在 daemon 的回环连接上启用只会在进入网格前解压，
不会减少 LAN/中继传输。因此 portal 增加一个可选的按连接封包：controller 在
`portal.ws.open` 中带上 `compress`，daemon 回复 `compressed` 后，双方把每条完整的
WebSocket 消息（≥1 KiB）先 gzip，再交给 32 KiB 网格分块；接收端解压。多 MB 的 JSON
历史快照通常能缩小数倍；新旧版本混连时继续使用原来的 `0x00`/`0x01` 封包。

portal 属于 `control` scope；`view` 预留且审批时拒绝。iframe 携带
`?dm-session=<id>&dm-embed=1`：portal 保存 id，远端这份插件在 shell 就绪后通过
`uiWorkspace.openSession` 打开对应会话。`dm-embed=1` 隐藏远端页面里本插件自己的
主机选择器和工作区镜像（避免嵌套切换器），并在远端「新会话」上方预留 76px 给控制端
拥有的主机选择器覆盖条。远端原生侧栏、工作区标题栏按钮和设置保持可见，整个壳都由
远端自己渲染。DSH UI 变化时这是尽力而为，回退到远端首页。

## 6. 数据与持久化

`$DSH_HOME/device-mesh/`：

| 文件 | 内容 |
|---|---|
| `identity.json`（0600） | 设备 id、名称、平台、Ed25519/X25519 密钥对。 |
| `peers.json`（0600） | 已配对 controllers/daemons、scope、撤销时间、端点缓存与 relay `serverId`。 |
| `settings.json`（0600） | direct 开关/端口、relay endpoint/TLS/开关、portal 空闲超时、自动批准（默认 false）。 |
| `pairing.json`（0600） | 仅未使用的一次性令牌哈希与过期时间。 |
| `audit.jsonl`（0600） | 追加配对、连接、撤销、portal 事件；8 MiB 轮转为 `audit.jsonl.1`。 |
| `.state.lock`（0600） | 跨进程写锁，支持陈旧锁恢复。 |

所有写入都是原子的：同目录临时文件、请求 `fsync`、以 `0600` rename 到位；目录为
`0700`。损坏或非法的 JSON 会改名为 `<file>.corrupt-<timestamp>` 并用默认值重建，
不会阻塞启动。多个共享同一 `$DSH_HOME` 的 DSH 进程通过锁串行化写入，并在修改前
重新读取磁盘状态。

运行态包括待批准配对请求、在线 controller 会话、portal 实例与能力令牌、远程工作区
缓存，以及 daemon 的 DSH 浏览器 cookie。除重启需要的一次性令牌哈希外，这些都不落盘。

## 7. 安全模型与威胁

信任边界：

- DSH 宿主进程及其插件是受信任的；宿主被攻破即可读 `$DSH_HOME` 并冒充设备。
- relay 与网络不可信。relay 能看到路由元数据（`serverId`、connection id）、帧时序
  与大小，但看不到明文。
- controller 浏览器只被信任持有自己的 portal cookie；它看不到 peer 私钥或 daemon
  的 DSH cookie。
- 已配对 controller 对 daemon 的 DSH 是 **owner 级**的，因为 portal 就是 daemon
  自己的 owner UI。只与信任的设备和人员配对。

| 威胁 | 对策 |
|---|---|
| 公网中间人 | Noise NK + 钉扎 daemon X25519 公钥；Ed25519 应用层签名；relay 只转发密文。 |
| 二维码泄露 | 一次性令牌、10 分钟 TTL、只存哈希、本机确认、SAS；首次使用后令牌失效。 |
| 重放/乱序/篡改 | Noise CipherState 单调 nonce；AEAD 失败立即关闭；client nonce 10 分钟重放缓存。 |
| 伪装的 controller | 只接受已钉扎 controller 签名；首次配对必须本机显式批准。 |
| 设备丢失/撤销 | `revokedAt` 拒绝新握手，每次 RPC 复检，撤销/忘记会立即关闭在线会话；授权在工作区会话存续期间过期的，由 30 秒清扫关闭；可轮换密钥与 `serverId`。 |
| 本机其它进程访问 portal | 仅回环绑定、随机端口、32 字节能力令牌、`HttpOnly` portal cookie（`SameSite=None; Secure` 加 `SameSite=Lax` 回环回退）、精确 `Host`/`Origin` 围栏和同源 Fetch Metadata 或仅含 origin 的 Referer 证明；显式 `same-site`/`cross-site` 元数据被拒绝。不记录 token/cookie。用户访问的其他本机 HTTP 服务仍可在服务端读到按 host 共享的 cookie。 |
| 凭据外泄 | DSH cookie 只在内存；私钥、令牌、nonce、握手哈希不写日志/审计；状态文件 `0600`。 |
| 资源滥用 | 连接/流/body/头上限、64 条入站会话（每 controller 8 条）、待批准队列上限、心跳与空闲超时、审计轮转。 |
| relay 运营方或 `serverId` 窃取者 | 加密阻止读取与伪造；残余风险是拒绝服务与会话替换，协议层无法在 relay 侧消除。 |

残余风险：relay 的流量分析；恶意已配对 controller 拥有 owner 级 portal 权限；远端 UI
运行在 portal 的回环源中，可访问其他回环服务（DSH 的 `/api` Origin 围栏会阻止 DSH
API，其他本地服务未必有同等防护）；用户访问的本机 HTTP 服务可以读到按 host 共享的
portal cookie；任一端的本机恶意软件不在威胁模型内；DSH 升级可能改变 cookie/认证
行为，需要逐版本复验。
本设计不试图隐藏「两台设备正在通过 relay 通信」这一事实。授权过期在每次 RPC 和每
30 秒一次的授权清扫中生效，因此已打开的会话最多可在 `expiresAt` 之后继续存在 30 秒；
需要立即终止时请撤销或忘记设备。

## 8. DSH 集成点

### 8.1 Cordis host 插件

插件是标准 DSH 第三方 bundle。`cordis.patch.yml` 只插入一个 Loader row；
`package.json` 声明 `dsh.bundle.patch`、`dsh.client.platform: "web"` 与
`exports["./client"]`。host 入口为 `apply(ctx, rawConfig)`，注入
`['webServer', 'connection']`，并通过 `ctx.effect` 注册清理，使监听、会话、portal
与定时器随插件停止。

两个关键 DSH 接缝：

- **本地浏览器 API**：`ctx.connection.fetch.register({ path:
  '/api/device-mesh', methods: ['POST'], requestBody: 'buffered', fetch })` 把
  handler 挂到 DSH 经 cookie 认证的同源 `/api` 通道；没有 DSH owner 会话就到不了
  handler。
- **本机 Web 认证**：`ctx.webServer.getOrigin()` 给出本机 DSH origin；DSH 的
  `webserver/entry-url` 采集返回会设置 `dsh-auth-*` cookie 的启动 URL（旧版 Host
  回退到 `ctx.connection.authenticatedUrl`）。portal daemon 手动跟随重定向并只在
  内存保存 cookie。

工作区元数据来自 `ctx.workspaceRegistry`、`ctx.sessions`、`ctx.sessionTitle`、
`ctx.agents`，全部防御式访问：服务缺失时返回保守结果，而不是让插件激活失败。若
`ctx.connection.fetch` 不存在，Mesh 运行时仍启动，但浏览器 API 关闭。

### 8.2 client 插件与 UI

浏览器 bundle 以 `window.__ModuleLoader__.load({ id: 'dsh-device-mesh', factory })`
包装，只拿到 DSH client 上下文。它注册：

- keyed `main` 设备主面板；
- 带待批准角标的 `sidebar.panellist` 入口；
- 用于待批准配对的 `shell.overlay`；
- 注入原生「新会话」上方的纯 DOM **主机选择器**（锚定哈希类名 `_newSessionRow`）。DSH 没有
  对应 slot，React 替换这一行后会重新插入；56px rail 下它会隐藏，sidebar 面板入口仍可用。

面板在可见时每 2.5 秒轮询 `POST /api/device-mesh`，只承担本机管理职责：本机、配对
二维码/链接、已配对设备状态与待批准请求。正常路径下不镜像远程工作区：选中在线远端后
自动打开它的 portal，整个 DSH 壳让位给该主机。portal iframe
（`data-device-mesh-remote-pane`）覆盖窗口；控制端壳（`#root`）保持挂载但隐藏并设为
inert，所以本地草稿与订阅不会丢失。远端 pane 可见时，控制端主机选择器移到
`document.body`，位于远端侧栏「新会话」上方；选择「本机」会隐藏 pane 并恢复本地壳。
远端 A 切到远端 B 时，新 pane 可见前上下文保持展示。无法嵌入全窗口 portal 时仍回退到
旧版只读镜像，但它在远端上下文激活时不会显示。

### 8.3 主机级上下文

选择主机是切换整个 DSH 上下文，而不是过滤本地工作区列表。主机选择器位于
「新会话」上方，列出本机和可控制的已配对远端及实时状态；**添加主机**仍在此菜单。

- 选中在线的远端主机时，会自动打开它的 portal。portal iframe 覆盖整个窗口，渲染该
  主机自己的 DSH 界面：原生侧栏、工作区标题栏（搜索、视图选项、添加工作区）、设置、
  会话和插件。这条正常路径不再显示控制端镜像，所以没有重复侧栏，也不需要维护消息桥。
  控制端壳（`#root`）只是隐藏并设为 inert，仍保持挂载，本地草稿与订阅不会丢失；选择
  **本机**会隐藏 pane 并恢复本地壳。
- 控制端拥有的主机选择器在远端 pane 可见时移到 `document.body`，夹在远端 logo 行与
  「新会话」之间；embed 样式精确预留 76px 高的条带。远端 A 切到远端 B 时，新 pane
  加载完成前上下文保持展示。
- **回退**：如果全窗口 portal 无法嵌入，仍可使用旧版只读镜像；上下文激活时隐藏其
  添加工作区/设置按钮。离线或连接中的主机保持本地壳，并显示镜像的状态/重连卡片。
- 这条正常路径不需要改 `ui-workspace`。镜像回退仍通过原生 Workspaces 区块附近的
  注入实现；将来 DSH 改变这些哈希类名时回退会自动隐藏，Devices 面板仍是管理入口。

远端 pane 会保留最近使用过的两台设备的页面文档。A→B 时 B 使用自己的 iframe，
A 只是隐藏（WebSocket 保持连接），不会被卸载；切回 A 会复用其已加载的文档、内存
UI 状态和会话。加入第三台设备时淘汰最久未使用的缓存 iframe。同一设备的 portal
origin 或能力令牌变化会重新加载对应条目；隐藏缓存页面发来的消息不能改变当前可见
页面的会话或侧栏布局。远端侧栏的展开/rail 与全屏状态也按设备记忆，并在切回时恢复。
每台设备最后活跃的 Session、工作区展开状态和镜像视图选项仍
保存在控制端 localStorage 中，因此完整重开 portal 后也能通过 Session 深链恢复。

## 9. 平台矩阵

| 能力 | A：Linux 桌面 | B：Linux 服务端（`dsh web --no-open`） | C：macOS 桌面 | D：移动端（未来：Android / iOS / 鸿蒙） |
|---|---|---|---|---|
| host 插件 / daemon | ✅ | ✅ | ✅ | 计划中 / 未实现。协议已平台无关，但目前没有移动端构建。 |
| controller | ✅ | ✅ | ✅ | 计划中 / 未实现。目标是 Web UI/WebView；相机权限与粘贴链接兜底尚未验证。 |
| 直连监听 | ✅（插件端口，可能需防火墙放行） | ✅ | ✅ | 计划中 / 未实现。 |
| relay | ✅ | ✅ | ✅ | 计划中 / 未实现。 |
| 展示配对二维码（daemon） | ✅ | ✅ | ✅ | 计划中 / 未实现。 |
| 扫码（controller） | Chromium 的 `BarcodeDetector` | 同左 | 同左 | 计划中 / 未实现；`BarcodeDetector`/WebView 行为未验证。 |
| 生产建议 | 仅内网/Tailscale，或开 relay 后关直连 | 常用 relay | 同 A | 不适用（没有移动端构建）。 |

Windows 尚未纳入运行时矩阵：它的 `check-windows` CI job 只覆盖 build、
typecheck、lint、单元/集成测试与打包；直连、relay、portal E2E 和人工验证仍只在
Linux/macOS 上运行。见 [Windows 冒烟测试说明](development.zh.md#windows-冒烟测试说明)。

portal 的 cookie 认证在浏览器发送 Fetch Metadata（`Sec-Fetch-Site`）时使用它；
缺少该头的旧版 WebKitGTK 则通过同源 bootstrap 与仅含 origin 的 Referer 证明兼容。
[发布检查清单](../../RELEASE.zh.md)记录了实际测试的 Chrome、Firefox 与 WebKit
版本；Safari 与最低版本仍未验证。

配对按**设备身份**而不是设备类别：任意两台设备都可以双向配对，包括同类设备之间
（B ↔ B′、C ↔ C′）。桌面版 A/C 仍需手动目视验证 Electron 窗口内的
`window.open`/右侧栏 Browser 行为；协议与 host 行为本身与平台无关。

## 10. 测试策略

- **核心密码学/通道**：与官方 noise-c `NK`/`NKpsk0` 测试向量逐字节比对；负向测试
  覆盖篡改、重放、乱序、截断、超大帧、错误钉扎公钥、重复 nonce、错误应用签名与
  认证超时。
- **会话与流**：RPC 关联/超时、流多路复用、背压、并发流上限、abort/end 语义、
  WebSocket 消息边界与协议违规。
- **传输**：direct 的 Origin 拒绝、连接限制、URL 枚举与心跳；relay 使用 mock 与
  真实 paseo-relay 二进制，覆盖 v2 control/data、多 client、v1 替换语义与关闭码。
- **host 状态与策略**：store 原子写、损坏恢复、跨进程锁、配对验签/一次性/过期、
  撤销、工作区映射、portal 头处理与认证。
- **client**：静态检查 bundle 是否注册预期 slot，以及在无真实 host 时能否渲染。
- **端到端**：三个场景运行在真实隔离的 `dsh web` 实例上——插件加载与
  `/api/device-mesh`；双设备配对、SAS 批准、远程工作区与 portal 返回远端 DSH
  shell；以及禁用 direct、强制走真实 paseo-relay 的同一流程（二进制缺失时 skip）。
  MVP 提交时 `npm test` 覆盖 170 项，三个 E2E 全部通过。

已知空白：桌面窗口/真机扫码需人工验证，移动端（Android / iOS / 鸿蒙）构建与 portal 深链未覆盖。E2E 证明的是
协议路径，不是 DSH 的每一个 UI 表面。

## 11. 路线图与风险

1. **原生 RPC 控制（Phase 2）**：在本地 UI 内列远端会话、发 prompt、停止运行、中继
   审批、attach 终端，方案见 [ADR 0001](adr/0001-remote-control-in-dsh.zh.md)。日常
   操作不再必须开 portal，但完整保真仍保留 portal。
2. **上游工作区徽标**：在 `ui-workspace` 增加 `sidebar.workspace.row.trailing` 槽，
   在原生行上渲染设备/「远程」徽标，不替换整棵树。
3. **移动端**：官方插件模型确定后，在 Android / iOS / 鸿蒙上复用协议与 client bundle；
   相机权限、后台保活与移动布局单独适配。
4. **portal 保真**：上游支持 DSH 深链后接入；继续按 DSH 版本复验 cookie/认证行为。
5. **运维加固**：轮换密钥与 `serverId`，增加显式准入限速，在不破坏不透明帧的前提下
   改善 relay 侧可观测性。

风险：DSH 的 slot/服务契约会演进（基线 `0.3.0-rc.2`）；portal 认证需随 DSH
版本复验；relay 仍是元数据/拒绝服务的信任点。若 portal 认证不可用，远程控制即不可用；
MVP 没有仅原生 RPC 的降级路径，原生 RPC 控制属于第二阶段。

已知限制：授权在工作区会话存续期间过期时，已打开的会话会继续可用，直到下一次 30 秒
授权清扫。需要立即终止时请撤销或忘记设备。

## 相关文档（Related docs）

- [README](../../README.zh.md) —— 安装、配对与使用。
- [CONTRIBUTING](../../CONTRIBUTING.zh.md) —— 贡献流程与评审约定。
- [SECURITY](../../SECURITY.zh.md) —— 漏洞报告与披露政策。
- [协议文档](PROTOCOL.zh.md) —— 线路格式、RPC 与 portal 规则。
- [开发指南](development.zh.md) —— 构建、打包、DSH 集成点、测试与发布。
- [ADR 0001](adr/0001-remote-control-in-dsh.zh.md) —— 为何完整远程控制采用 host 侧 Mesh 加本机 loopback portal。
- [文档索引](../README.zh.md) —— 完整文档地图。
