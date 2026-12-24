# 变更日志

[English](CHANGELOG.md) | 简体中文

本文件记录本项目所有值得注意的变更。

格式基于 [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/)，
并且本项目遵循 [语义化版本](https://semver.org/spec/v2.0.0.html)。

## Unreleased

## 0.1.20 - 2026-12-24

### 性能（Performance）

- 远端主机切换现在会在隐藏 iframe 中保留最近使用的两台远端 DSH 页面。
  A↔B 来回切换会复用各自已加载的页面，而不是重新启动远端 UI；加入第三台
  主机时淘汰最久未使用的页面；portal 能力令牌变化仍会强制重载。隐藏页面
  不能覆盖当前可见页面的会话或侧栏布局状态；各页面的侧栏布局会在切回时
  恢复，缓存页面的会话导航会重试到远端 shell 报告就绪。
- 远程主机冷加载现在会在 portal 打开时即以 8 路并发预取资源清单中的不可变
  资源，浏览器请求会合并到进行中的预取，不再重复下载；portal 首次文档请求直接
  复用清单获取时的 HTML，且 daemon cookie 预热与清单获取并行。预取受候选数量
  与 portal 流上限约束，计入 `activeStreams`，并在 portal 关闭或单资源超时时
  中止。本地冷加载从 661 ms 降到 455 ms（约三分之一），已接近 406 ms 的热缓存加载。

### 修复（Fixed）

- 获取或清理 state lock 时遇到 Windows 临时的 `EPERM`/`EACCES` 会按锁竞争重试，
  避免并发 store opener 因 `operation not permitted` 失败。持续权限错误现在会在
  锁超时内返回原始错误，而不会热循环。

### 文档（Documentation）

- GitHub release notes 现在像 DeepSeek Harness 一样支持中英文：顶部的语言跳转
  链接与 `cn-v...` / `en-v...` 锚点、安装说明、已测试平台矩阵、变更日志和已知
  限制都提供中英双语，并从两份 changelog 与两份 release 清单生成。
- 已使用每个 tag 当时的 changelog、release 清单、平台状态与原始 tarball 校验和，
  回填 v0.1.0 到 v0.1.18 的全部旧 release；tag 与 release 资产均未修改。
- Release note 的跳转链接改为 GitHub 实际渲染的 `user-content-…` 锚点；生成器
  会校验参数、要求校验和，并在任一 known-limitations 小节缺失时于 tag 检查阶段
  提前失败。

## 0.1.19 - 2026-12-24

### 安全（Security）

- WebKitGTK 浏览器现在可以打开配对后的 portal。它无法从明文 HTTP
  `127.0.0.1` 保存 `Secure` cookie，导致 token 兑换后的文档请求返回 HTTP 403；
  现在额外签发 `SameSite=Lax` 的 `HttpOnly` 回环 cookie。缺少
  `Sec-Fetch-Site` 的浏览器使用同源脚本化 bootstrap，并且只接受精确同源
  `Origin` 或仅含 origin 的 `/` `Referer` 证明；显式 `same-site`/`cross-site`
  元数据或缺少证明仍被拒绝。
- 收紧端点上限：配对票据与 `routes.list` 最多接受 32 个端点；legacy 浏览器
  bootstrap 改用 HTML 导航的 `Accept` 头识别，而不是 User-Agent 启发式。

### 测试（Tests）

- 在 Chrome、Firefox 和 WebKit 上验证配对后的 portal UI、远端文本帧和设备状态
  读取。CI 与发布工作流都会运行这三种引擎。
- 通过可注入的单调时钟让 RTT 迟滞测试变成确定性测试，修复 Windows CI 偶发时序
  抖动。

### 依赖（Dependencies）

- 升级 npm minor/patch 依赖组：`@noble/ciphers` 2.5.0、`ws` 8.23.4、
  `playwright-core` 1.66.1、`typescript` 7.1.2、`oxlint` 1.98.0、
  `oxlint-tsgolint` 7.1.2000、`tsx` 4.23.16、`@types/node` 26.6.12。

### 修复（Fixed）

- active 路由达到失败阈值但没有可用候选时，会按有上限的指数退避继续快速重试
  （最长 60 秒），不再静默等待常规探测周期。
- 中继路由身份现在包含 relay `serverId` 与协议版本，避免 relay 密钥轮换后被
  同 URL 的陈旧缓存项遮蔽。
- 客户端本地延迟不再计入非 JSON 404 的重试等待，拒绝负 RTT，主机行提供可读的
  `aria-label`，并把失效的 DSH 阴影 token 替换为实际存在的 `--dsw-shadow-lv*`。
- 发布说明现在会嵌入 `RELEASE.md` 的已知限制列表，而不再只放链接。

### 文档（Documentation）

- 在开发指南中补充 Windows 冒烟测试步骤、已知差异与未测试的运行范围，并更新
  README/RELEASE/DESIGN 平台矩阵，区分 Windows 的 CI 构建/单测覆盖与完整测试的
  运行时矩阵（#9、#15）。
- 将浏览器矩阵更新为 CI 实际使用的 Playwright 1.66.1 / Firefox 162.0.1 /
  WebKit 27.2 / Chrome 159.0.8154.58，修正过期的 DESIGN §8.3 链接，并同步
  0.1.19 的版本引用。

## 0.1.18 - 2026-12-24

### 新增（Added）

- 控制端现在会周期性探测所有已缓存链路的应用层 RTT（包括只有一条缓存的
  主机）：用 EWMA 平滑后比较直连与中继，当备用链路连续两轮至少快 20% 且
  10 ms 时自动切换。当前链路单次超时只快速重试，连续两次失败后才切到可达
  备选；探测失败只让该候选退避，不会影响活动会话。为避免打断正在进行的远程
  控制，基于延迟的主动切换在 portal 有活跃 HTTP 流或 WebSocket 时暂缓，空闲
  后需重新连续胜出；故障切换仍以恢复连接优先，可能中断当前 portal 流。中继
  v1 不参与备选探测，探测会话的 daemon 审计与 lastSeen 写入被抑制，胜出后
  另建普通会话接管流量。设备卡片新增当前链路与平滑延迟显示，诊断信息新增
  每条链路的 RTT/失败统计；对外路由 URL 会去掉 query token。
- 新增 daemon `routes.list` RPC：控制端探测前会询问被控端当前公布的直连与中继
  端点并更新缓存，因此**配对后才开启**的直连/Tailscale 监听也能在约 1–2 秒内
  被发现并自动切换，无需重新配对。旧版 daemon 不实现该 RPC，仍保留缓存端点；
  需要更新被控端插件或重新配对才能获得新的直连地址。
- 侧栏主机选择列表现在按平台显示设备图标，右侧显示本机或远端延迟，第二行显示
  网络类型与地址（本地、Tailscale、局域网、直连或中继）。控制端在会话连上后
  约 0.5 秒先测一次 RTT，并保留默认 30 秒的周期探测与自动选路。

### 修复（Fixed）

- 修复 DSH 快速重启后 device-mesh Host 插件加载失败、页面持续报
  `Host API returned a non-JSON response (404)` 且“重试”无效的问题。根因是上一个
  DSH 进程异常退出留下的 `.state.lock`：锁内 PID 已死亡，但原逻辑要等
  `staleLockMs`（15 秒）后才检查 owner，而插件激活超时只有 5 秒。现在只要锁中
  PID 对应本地进程已不存在，就会校验 inode/mtime 后立即安全清理并继续启动；
  清理过程由短时 breaker 互斥，并发等待者不会互相删掉刚创建的新锁，释放时也会
  确认路径仍指向自己创建的 inode。
- 修复本地插件刚启动或 HMR 重新装载、`/api/device-mesh` 路由短暂返回非 JSON 404 时，
  设备面板立即显示“Host API returned a non-JSON response (404)”的问题。客户端现在
  对这类瞬时 404 做有限退避重试；真正的 JSON 错误响应不会重试。
- 修复只有一条缓存链路（例如只缓存了中继）的主机永远不显示延迟的问题：
  当前链路也会被周期探测，连接后约 0.5 秒即可看到 RTT。
- 修复主机选择浮层左边缘与主机行内容不对齐的问题；现在弹层对齐到展开状态的
  主机图标/名称，而不是按钮的透明内边距。
- 修复主机列表和其它侧栏条目在鼠标悬浮时没有选中态的问题：原样式使用了当前
  DSH 主题中不存在的 `--dsw-alias-bg-l3`，背景会解析为透明。现在改用实际存在的
  `--dsw-alias-bg-layer-1`（悬浮）与 `--dsw-alias-bg-layer-2`（当前主机/激活项），
  并为键盘焦点增加可见描边。

## 0.1.17 - 2026-12-21

### 修复（Fixed）

- 修复笔记本休眠唤醒后远程主机一直卡在“连接中”的问题。远端 UI 的 WebSocket
  仍连接时，portal 不会再因为页面静默而被空闲超时关闭；如果 portal 仍因空闲
  关闭或 Host 重启而丢失，控制端会为当前可见的远端面板自动重新打开 portal
  并重新加载，而不是让 iframe 一直重试已经失效的回环地址。重新打开失败时会按
  退避重试；即使系统复用了同一个 portal 端口，新能力令牌也会让 iframe 重新加载。

## 0.1.16 - 2026-12-17

### 修复（Fixed）

- 主机选择器现在跟随 DSH 的侧栏和右侧栏布局：远端侧栏收成 rail 后，它在预留的
  76px 空位显示一枚带主机状态点的地球图标，点击打开同一个主机菜单，不再是一块空白；
  展开的主机选择器也在状态点和主机名之前显示同一枚地球图标。远端右侧栏的**全屏
  面板**（例如 bash 终端）覆盖窗口时隐藏，退出全屏后恢复；本地侧栏收成 rail 时用
  显式 `display: none` 隐藏。
- 从「本机」回到同一远端主机时，复用 iframe 的侧栏收起/展开状态会保留；DSH 为后台
  会话保留的隐藏右侧栏面板不会再被当成全屏；布局消息只接受来自嵌入的远端文档。

## 0.1.15 - 2026-12-17

### 修复（Fixed）

- 嵌入的远端主机里的**添加工作区**不再弹出远端主机显示器上的系统目录选择框——控制端
  从来看不到、也无法操作它。嵌入页面现在使用 DSH 的应用内目录浏览器；当 DSH 启动时
  选了原生选择器时，daemon 的 host 插件用文件系统实现来回答它的目录列表和创建子目录
  RPC。本机页面保留原有的原生选择器行为。

## 0.1.14 - 2026-12-17

### 变更（Changed）

- 主机选择器改为应用级上下文切换，位置移到**新会话**正上方。选中在线的远端主机后，
  整个 DSH 界面在全窗口 portal iframe 中使用该主机自己的原生 UI（侧栏、工作区标题栏
  操作、设置、会话与插件）；本机壳隐藏并设为 inert，但保持挂载。选择**本机**恢复。
  正常路径不再使用控制端工作区镜像及添加工作区 / 远程设置消息桥；镜像只在 portal
  iframe 无法嵌入时作为回退保留。

## 0.1.13 - 2026-12-17

### 修复（Fixed）

- 远程工作区列表回到控制端左栏：嵌入的远端 shell 原生左侧栏重新隐藏，只保留控制端的
  远程镜像。左栏主机栏现在提供**添加工作区**和**远程设置**按钮，通过面板消息桥执行
  远端 shell 自己的控件，因此无需显示第二份侧栏也能使用这些操作。

## 0.1.12 - 2026-12-17

### 修复（Fixed）

- 为当前主机打开远程控制面板时，不再同时显示两份工作区列表：面板可见期间，控制端的
  远程工作区镜像及其视图选项按钮让位给面板内的原生侧栏；关闭面板后镜像恢复。0.1.11
  曾让两侧栏同时显示。

## 0.1.11 - 2026-12-16

### 修复（Fixed）

- 嵌入的远程控制视图不再隐藏被控端 DSH shell 的原生左侧栏。原生工作区浏览器和设置
  入口保持可用，因此在控制端面板里也能为远程主机添加工作区、打开设置；嵌入时只隐藏
  本插件重复的主机切换器与工作区镜像。

### 变更（Changed）

- 支持 DSH `0.3.0-rc.2`。bundle 现在要求 DSH `>=0.3.0-rc.2 <0.4.0` 与
  Node.js `>=26.13.1`，CI 与发布门禁固定使用 DSH `0.3.0-rc.2`。
- 要求 Node.js `>=26.13.1`，不再支持 Node.js 24。host bundle 目标改为
  `node26`，CI 只运行 Node 26，覆盖率门槛始终使用完整的
  `--test-coverage-include-all` 阈值，不再保留 Node 24 的已加载文件回退门槛。
- macOS CI 检查改用 `macos-26-intel`。GitHub 的 arm64 macOS runner 容量不足，
  macOS job 在超时前未能被 runner 获取。
- 冷 Session 的标题与最近活动时间改为通过
  `ctx.sessionProjections.getProjectionsFromCache(header, keys, options)` 读取，
  并在格式版本较低时回退读取 `title`，替代 DSH 0.3 移除的投影缓存读取门面。

## 0.1.10 - 2026-12-15

### 修复（Fixed）

- 远程控制偶发断开后不再需要重启 DSH 才能恢复：controller 连续三次应用层心跳
  失败会关闭该会话（复用的多路复用器卡死时不会产生 transport close），每次心跳
  都跑的巡检会在「没有会话、没有连接中、没有重连定时器」时重新连接已配对设备；
  建立后几秒内就断开的会话不再把重连退避清零，中继抖动不会退化成每秒一次的重连
  风暴。`session.closed` 审计条目现在带上结束会话的载体 close code，中继 daemon
  也会在 relay 一直不发 `sync`、或数据通道反复附着失败时重新注册控制连接。
- 上述恢复能力的后续修正：relay 返回的关闭原因在写日志前先脱敏（relay 知道
  bearer `serverId`）；中继一直挂着一条无法附着的数据路由时，控制连接的重连
  退避会逐次增大，而不是永远从最小值重新注册。已配对设备的一次「重新配对」被
  拒绝或超时后，旧记录会恢复但保持离线，直到用户显式连接、重新配对或重启 DSH
  （启动时会自动连接已配对设备），巡检不会自动重试。心跳触发的强制关闭会先走完
  正常的会话关闭流程再进入巡检，因此有 `heartbeat-timeout` 审计、首配也会正常回滚；
  单次心跳丢失仍不致命。终态清理的巡检护栏 30s 后自动解除，避免一次卡死的清理
  永久挡住恢复；心跳强关会清掉过期的载体 close code。diagnostics 里最后一次真实
  载体关闭带时间戳，relay 的断开原因在 v1/v2 都会先脱敏。
- portal 不再丢失本机 DSH 在 WebSocket 握手后立即发送的第一帧。daemon 侧在 `open` 之后
  隔了几个微任务才挂上 `message` 监听；当第一帧与 101 响应在同一次读取中到达时，`ws`
  会在监听挂上之前把它发出去。现在 socket 在 `open` 时暂停，监听就绪后再恢复。

## 0.1.9 - 2026-11-25

### 修复（Fixed）

- 在支持范围内的任何 Host 上，远程 portal 重新能登录本机 DSH Web 服务。DSH
  0.2.2-rc.2 把浏览器 launch token 从 `connection.authenticatedUrl` 移到了 token
  认证插件，于是 `portal.prepare` 报 “DSH connection.authenticatedUrl is
  unavailable”。daemon 现在以 WebServer 为 `this` 采集 DSH 同步的
  `webserver/entry-url` 公告，取与本地 origin、挂载路径和唯一 `token` 参数都匹配
  的条目；只有在仍提供旧服务方法的 Host 上才回退。两者都不可用时，错误信息指向该
  采集事件，而不是已移除的方法。

- 未完成 Noise 握手的入站连接现在会在认证前预占会话名额；direct 监听器限制未升级的
  原始 TCP 连接数，relay 同时最多跟踪 64 条数据 socket，突发连接不再能耗尽文件描述符
  或 CPU。所有失败路径都会清零握手密钥与传输 cipher，app-auth 期间到达的封包会先排队，
  会话建立后再投递。

- portal 代理会拒绝畸形目标、以 `//` 开头的协议相对路径、非法头部名/值，以及 stream
  id 不匹配的请求（返回 400 或失败关闭），不再把它们转发出去或变成开放重定向；缓存的
  资源头部在使用前会校验。流式响应与 WebSocket 拨号现在全程跟随请求中止，HEAD 响应
  不再 gzip，portal 在升级过程中关闭时返回 503，而不是让请求一直挂着。

- 首次配对在所有端点都失败时，会回滚临时固定的 peer 记录，不再留下一个假的
  “connecting” 设备；迟到的回滚也不会复活已撤销或已遗忘的设备。配对调用、portal
  打开、撤销/遗忘以及 direct/relay 重配现在串行执行；撤销或遗忘会关闭对应会话与
  portal；心跳 `lastSeenAt` 最多每五分钟写一次磁盘，relay 连接状态取自实时控制
  socket。

- 两个 Host 同时从同一个空状态目录启动时不再会各自生成身份：启动过程在跨进程锁内
  加载状态，陈旧锁只有在确认持有者 PID 已退出后才会被清理，非 ENOENT 的读错误会
  失败关闭而不是把 peers 清空。身份私钥的 DER 会清零，设备名中的控制字符会被拒绝。

- `info` 现在报告真实的插件版本（此前固定为 0.0.1），版本在构建时取自
  `package.json`。

- 远程面板与深链辅助函数在插件销毁时会释放 DOM 监听器、observer 与定时器，校验
  `postMessage` 的来源，并在外部打开时去掉仅用于嵌入的参数。设备面板会合并变更后的
  轮询、立即反映 portal 开关、按设备跟踪并发操作、复用未过期的配对票据，并使用可访问
  的确认对话框；首次配对回滚现在会显示配对失败，而不是一直等待。

### 变更（Changed）

- client bundle 现在单独按 DOM 库做类型检查，共享的 base64 辅助函数不再依赖 Node 的
  `Buffer` 类型。

## 0.1.8 - 2026-11-23

### 修复（Fixed）

- 本地 DSH 在上传过程中中断的远程响应，不再被控制端浏览器当作完整响应接受。守护端此前
  用 `Readable.from(...).pipe(createGzip())` 重新流式发送文本资源，而该链在源出错后会
  平稳地结束 gzip 一侧，于是被截断的插件 bundle 或 JSON 响应以正常结束的形式到达远程
  页面（远程界面白屏，或被截断的回答被报成成功）。现在改为逐块 gzip 并把源错误继续
  抛出，从而中止 Mesh 流。
- 可重放的 portal 请求（页面/资源 GET 以及远程页面的 WebSocket 升级）会等待中继链路
  断开后发起的重连：首次尝试前等 2 秒，每次重试等 8 秒，且只重试会话丢失类错误。重连
  未能及时恢复时，对尚未开始的响应返回 `503` 并带 `retry-after: 1`（原先为 `502`），
  浏览器会重试同一请求而不是渲染出失效页面。
- 流式响应传输途中 Mesh 会话中断时，现在直接销毁浏览器连接，而不是干净地结束响应，
  让半截资源显式失败，而不是被当作完整内容接受。

## 0.1.7 - 2026-11-18

### 修复（Fixed）

- 远程面板不再挡住侧栏的“打开”按钮。macOS 桌面端收起侧栏后会完全隐藏左栏，并把
  「打开侧边栏」按钮移到覆盖中间列的窗口标题控件区；远程面板原本画在该控件区之上，
  于是收起侧栏后界面里再也看不到打开侧栏的入口。现在远程面板位于窗口标题控件区
  之下，标题栏也会给这些控件让位。

## 0.1.6 - 2026-11-15

### 变更（Changed）

- 当配对票据宣传非回环主机的明文 `ws://` relay 时，不再以
  “pairing ticket relay endpoint must use wss:// for non-loopback hosts” 失败。
  controller 会先通过新增的 `pair.inspect` 预检链接，并弹出二次确认，列出受影响的
  relay URL；只有确认后 `pair.complete` 才会带上 `confirmInsecure: true`。回环
  `ws://` 与 `wss://` 票据的配对流程保持不变；编程调用方在确认前仍会以
  `mesh/insecure-transport` 失败关闭。

### 修复（Fixed）

- 仅作为本机控制方（controller）配对的设备，不再出现在左栏的主机切换器中。
  选中它原本会调用 `workspaces.refresh`，而 Host 因为没有对应的 daemon 记录会拒绝
  （“device is not paired as a controllable daemon”），界面于是显示“加载远程工作区
  失败”。现在每个设备视图都带有明确的 `controllable` 与 `controlsMe` 能力（双向配对
  时两者都为 true），切换器只列出可控制且未撤销的主机；设备面板会把纯控制方标为
  “控制本机”、隐藏对它的远程控制操作，并用与实际影响一致的文案确认撤销。
- 嵌入的远程 DSH 界面不再出现“点了没反应”的侧栏按钮。原先的嵌入样式把布局强制成
  单列、并把右侧栏和左侧栏一起隐藏，导致界面上可见的「打开右侧栏」按钮毫无作用。
  现在仍然隐藏远程左栏并由主控端自己的主机镜像替代，但中间列改为跨过左栏的网格
  轨道，远程右侧栏（文件预览、面板）可以正常打开。

## 0.1.5 - 2026-11-13

### 修复（Fixed）

- 传输拨号被取消时不再导致整个 DSH 宿主崩溃。当握手尚未完成时中止
  WebSocket，`ws` 会在连接器已经移除监听器之后异步抛出
  `error`（“WebSocket was closed before the connection was established”），
  Node 于是把它当作未捕获异常并退出进程。现在每个 socket 在彻底消失前都保留
  一个 error 接收器：由配对/连接超时、心跳触发的重连或关停取消的拨号只会让该次
  尝试被拒绝。该约定集中在 `terminateQuietly()` 中，direct 与 relay 两条传输链
  的所有放弃路径都已改用它。

## 0.1.4 - 2026-11-13

### 新增（Added）

- 远程工作区行新增**新建会话**（`+`）。controller 通过 portal 请求内嵌的远端 shell
  在对应工作区打开原生的空白会话，然后选中它；每个请求带唯一 id，URL 与
  postMessage 重试两条投递路径保持幂等。

## 0.1.3 - 2026-11-13

### 新增（Added）

- 远程工作区镜像新增**视图选项**：可按工作区分组或合并为单列表、按最近更新或
  标题排序，以及隐藏 / 显示 / 仅显示已归档会话；选项按远程设备分别记忆。
- 远程会话行新增**归档 / 取消归档**。归档正在运行的会话前会先确认；已归档行会
  变暗且不可打开，取消归档后恢复。操作直接使用 daemon 自己的注册表，因此被控端
  本地用户会立即看到变化。

### 修复（Fixed）

- 远程归档 / 取消归档现在真正生效：controller 侧的工作区清洗器会保留
  `archived` 字段，归档后的行会从默认视图中消失、筛选可用，也能恢复回来。
- 载入较大的远程会话历史时，不再把整个 `/api/remote.mux` WebSocket payload
  未经压缩地穿过网格。现在超过 1 KiB 的 portal WebSocket 消息会按连接协商、
  端到端 gzip；多 MB 的 JSON 历史快照在局域网/中继上通常能缩小数倍。旧版本对端
  继续使用原来的未压缩封包。

## 0.1.2 - 2026-11-12

### 修复（Fixed）

- 侧边栏远程镜像在选中远程主机期间每 5 秒重新请求该设备的工作区列表，running /
  awaiting / unread 会话状态会跟随 daemon 更新，不再停在首次拉取的快照上。
- 运行中的远程会话会显示与原生树一致的小转圈指示（带 `Running` tooltip 与可访问
  标签），克隆原生行和回退行都覆盖；此前运行中的会话没有实时指示。

## 0.1.1 - 2026-11-12

### 新增（Added）

- client 半边的直接单测：API normalizers、host 选择 store、中英文词典、QR 编码、
  deep-link 处理，以及 sidebar host bar/switcher 的 happy-dom 测试。按
  `--test-coverage-include-all` 统计，源码整体行覆盖率从约 69% 提升到约 84%，
  client 半边不再只靠 bundle 静态断言覆盖。
- `npm run test:coverage` 强制源码行/分支/函数覆盖率门槛（80/72/77），并已纳入
  `npm run release:check`。Node 26 使用 `--test-coverage-include-all`；Node 24 回退到
  已加载文件门槛（89/72/77），CI 同时运行两种模式。统计范围是 `src/**/*.ts`；
  `src/client/index.tsx` 这个 bundle 入口刻意不在范围内，因为它负责 client 插件的
  接线，契约由 bundle 测试覆盖。
- 针对 Noise 握手解析、channel/session 帧解析和 WebSocket 消息 envelope 的确定性
  fuzz 测试，以及由 `DSH_MESH_SOAK=1` 控制的短时 soak 套件（普通运行会 skip）。

### 变更（Changed）

- 工具链与依赖升级到最新版本：TypeScript 7（原生编译器）、`@types/node` 26、
  Oxlint 1.93 与 `oxlint-tsgolint` 7.0.2006、tsx 4.23、`ws` 8.22、
  `@types/ws` 8.18。CI 与发布工作流改用 `actions/checkout@v7`、
  `actions/setup-node@v7`、`pnpm/action-setup@v6`、
  `actions/upload-artifact@v7`、`github/codeql-action@v4` 与
  `softprops/action-gh-release@v3`。
- 新增 npm `overrides`，把 `minimatch` 固定到已修复的 11.x 分支，Oxlint
  `@stylistic` 插件加载的开发期 ESLint 依赖链不再报告 glob 拒绝服务公告。
- CI 现在是 Ubuntu/macOS 上的 Node.js 24 和 26，加上独立的 Windows/Node 24 job，因此
  Windows 单独失败不再阻塞 E2E。覆盖率在 Ubuntu 上同时覆盖 Node 24（已加载文件回退门槛）
  与 Node 26（完整 include-all 门槛）；两个 E2E job 与发布门禁都使用 Node 26。新增独立的
  真实 paseo-relay E2E job（构建固定 `v0.1.2` 二进制），夜间定时任务还会运行 soak 套件；
  定时任务使用独立的 concurrency group，不会与 push/PR 运行互相取消。
- 仓库卫生：新增 `.gitattributes`（LF 行尾）与 `.nvmrc`（Node 26）；CHANGELOG 增加
  各版本的链接。

### 修复（Fixed）

- relay E2E job 的 cargo 缓存按实际 Rust 版本做 key，并升级到 `actions/cache@v6`，
  工具链升级不会复用陈旧的构建产物。
- `npm run check:scripts` 对构建/发布脚本执行 `node --check`，并纳入 CI 与
  `npm run release:check`；Oxlint 忽略 `.mjs`，这能在 workflow 执行前发现脚本语法错误。
- 发布工作流在早期的 tag 校验阶段就检查 `CHANGELOG.md` 是否存在对应版本小节，缺失或未
  改名时会在构建前失败，而不是打包之后才失败。
- sidebar host 的 DOM 测试用 `finally` 清理挂载，断言失败时不会残留轮询 interval 和 store
  订阅。
- 修正开发指南与 changelog 中的 CI/Node 与 `.nvmrc` 描述（Windows 仅 Node 24；覆盖率在
  Node 24 和 26 上运行；两个 E2E job 与发布门禁使用 Node 26）。

## 0.1.0 - 2026-11-12

### 新增（Added）

- 新增 Paseo 风格的主机切换器，放在左栏「工作区」正上方：直接显示当前主机名，下拉列出
  本机、已配对主机及实时状态。选中远程主机时，工作区区域切换为**只读远程镜像**（加载/
  空/离线/连接中状态，刷新/管理/打开远程控制，会话点击打开远端 portal）；切回本机恢复
  原生列表。「添加主机」提供直接连接、粘贴配对链接、远程 SSH（标注计划中）。由于侧栏
  没有插件 slot，主机栏与远程镜像通过 ui-workspace 的区块头锚点插入（兼容发布版的
  `sectionHeader` class 回退）。
- 修复远程镜像在切主机约 1 秒后消失：rail 判断错误地测量了被隐藏的原生工作区头
  （0px），改为测量原生根节点；选中离线主机会先自动重连再加载工作区。
- 切换主机时主区域同步到 Devices 上下文：当前主机卡片显示状态、重连、刷新与打开
  远程控制，并提示是否已有远程控制 portal；远程镜像增加本地过滤、外链标识与
  “打开远程控制”说明。移除重复的底部入口，添加主机合并为一个扫码/粘贴对话框。
- 中继地址只需填写 IP 或域名（可带端口），自动规范化为 `wss://<host>/ws`；
  「使用 TLS」开关可显式关闭 TLS，用于连接只有明文 ws 的 paseo-relay（界面会警告，
  Host 记录该选择）。
- Devices 面板回归纯管理：移除重复的工作区区域，工作区只在左栏主机切换器下展示。
- 最终兜底改为直接 `window.open(portalUrl, '_blank', 'noopener,noreferrer')`：DSH
  桌面主窗口会把 `http:`/`https:` 交给 `shell.openExternal`；空窗口再改 location 会被拒绝。
- 桌面端在没有右侧栏 surface 且 `window.open` 被拒绝时，改由 Host 调用系统浏览器
  （`open`/`xdg-open`/`start`）打开；URL 必须与已打开的 portal 完全匹配。
- portal 在发送响应头前缓冲 HTML/JS/CSS/JSON 文本资源（`/plugins/`、`/assets/`），
  首屏资源传输中途遇到会话重连时整包重放，而不是把插件 bundle 截断（"Failed to
  load plugins" 的原因）。
- 中继配置拆成两层：中继地址用于出站控制，即使关闭「允许经中继控制本机」也生效；
  旧版保存中继总是启动本机 relay daemon，在共享 paseo-relay 上可能与远端 daemon
  互相顶掉，造成循环重连。
- portal 代理请求在会话重连时会等待新会话接管，并对幂等的 GET/HEAD/OPTIONS
  （以及 WebSocket upgrade）重试一次；首屏资源不再因正处于重连而报 `session closed`。
- 主控端在返回 portal URL 前先调用 `portal.prepare` 预热被控端 DSH 登录 cookie，
  避免首次加载的并行资源请求撞上冷 cookie 而出现"加载插件异常"（刷新才好）；
  E2E 增加冷加载无 4xx/5xx 断言。
- 修复中间栏 iframe 中的 `portal capability cookie is missing or invalid`：iframe
  仅在 Web 版启用（`dsh-app:` 父页面无法携带回环 cookie），桌面版改用系统浏览器；
  iframe 鉴权失败会向父页面 postMessage `auth-failed` 并回退到顶层窗口。
- daemon 在跨 Mesh/中继传输前对文本资源做 gzip 压缩，插件 bundle 约 7MB 降到约 2MB；
  portal 缓存压缩后的字节并转发 `Content-Encoding: gzip`。
- 不可变 GUI 资源（带 hash 的 `/assets`、`/locales`、`/fonts`，以及带 `rev=` 的
  `/plugins/` bundle）缓存到 `$DSH_HOME/device-mesh/portal-cache`。打开 portal 时先
  拉取远端 HTML 的资源清单并计算 build manifest hash；缓存 key = manifest hash + 资源
  URL。远端版本更新会改变清单 hash，整批旧缓存自动失效，不会混用两个版本。
- 应用层心跳改为非致命：RPC ping 丢失不再直接断开健康的中继隧道，transport close
  才是存活信号。此前的 ping-close 循环会截断 portal 资源并让远端 SPA 白屏；首屏慢时
  加载遮罩会给出提示，不再永久转圈。
- 进入远程主机时先清空本地工作区搜索再渲染远程列表；残留的搜索词会隐藏标题不匹配
  的远程工作区。
- 进入远程主机时绕过 60 秒 inventory 缓存并强制刷新工作区/会话列表，切走期间
  远端新建的会话不会在回来时缺失。
- 远程树高度现在按自身顶部到 shell footer 的实际可用空间计算，而不是用容器查询估算；
  最后几行不会再渲染到视口下方导致滚动也看不到。
- 远程树改用有明确高度上限的滚动容器并恢复原生 wheel 处理，长工作区列表现在可以
  完整滚动到底，不再只显示可视区域内的几行。
- 切换主机不再强制打开远程设备页：每个主机恢复上次的远程会话（按设备记忆），
  工作区行尾箭头打开该工作区最新的会话而不是远端首页；iframe 首次加载会用重试的
  postMessage 补发待打开会话，因此即使远端 shell 清掉 URL query，第一次点击也能
  落到目标会话。
- 远程主机侧栏现在按设备持久化工作区展开状态，高亮内嵌远端 shell 当前显示的会话
  （通过 postMessage 同步），把等待/运行/未读映射到行首状态点，并在远程模式下
  隐藏仅作用于本地注册表的「添加工作区/视图选项」。
- 远程主机侧栏改为复用官方 Workspaces 区块头和搜索，并用 shell 自己的行 class、
  文件夹/箭头图标和行操作渲染远程工作区/会话；切换主机后与本地列表观感一致，
  只有外部 ↗ 操作是远程专属。会话按工作区展开/收起。
- 再次打开同一远程工作区/会话会复用已打开的 portal 和 iframe；第二次点击只通过
  postMessage 切换远端会话，不再新开窗口、也不会重新加载 7MB 的远端 SPA。首次冷
  加载增加加载提示；远程工作区行补上与本地一致的文件夹图标。
- 远程控制在 Web 和桌面版都改为嵌入本地中间栏：portal cookie 使用
  SameSite=None/Secure，注入 embed 样式折叠远端侧栏，并通过 `?dm-session=`
  让远端插件选中点击的会话，视觉上等同本地对话栏。
- 桌面版远程控制会先挂载一个本地 Session surface，再在 DSH 右侧栏 Browser tab
  中打开 portal（webview guest 是顶层上下文，cookie 正常）；没有本地 Session/右侧栏
  时回退系统浏览器。
- 远程控制改为在**中间栏上方以 iframe** 打开被控端 GUI（参考 dsh-remote-workspace
  的设备工作区联邦模式），本地左栏保持可用；右侧栏/系统浏览器/弹窗作为回退。
- 修复点击远程工作区/会话无法打开远程控制：窗口在点击手势内预打开，跨站弹窗改为返回
  同源 bootstrap 页面（避免 303 + SameSite=Strict cookie 被浏览器丢弃）；现在点击会
  真正打开远端 DSH UI。
- 网格短暂断开后，已打开的 portal 会存活并把新会话交给原 portal，同一个远程控制
  标签页可自动恢复。
- 远程控制优先复用右侧栏；否则复用一个浏览器窗口。portal WebSocket 增加服务端
  keepalive ping，避免空闲的远程控制页被断开。
- 侧栏更容易找到远程工作区：「远程设备」面板把「远程工作区」区放到最上方并显示总数；
  面板图标与底部入口显示在线远程设备数。
- 文档全量双语化：所有文档都提供简体中文版本和语言切换，中文文档中的链接指向对应中文版本。
- 公开文档集：一份英文用户 README、一份结构相同的中文 README、一个文档索引、贡献指南、安全政策和本变更日志。
- 维护者文档：一份开发指南（[`docs/zh/development.zh.md`](docs/zh/development.zh.md)），涵盖打包、本地回路、DSH 集成与发布；以及关于远程控制架构的 [ADR 0001](docs/zh/adr/0001-remote-control-in-dsh.zh.md)。它们取代了开发阶段的研究笔记。

### 安全（Security）

- 配对票据在控制器拨号前会校验每个端点 URL：只允许 `ws://`/`wss://`、拒绝内嵌凭据、
  限制长度，且非回环 relay 必须使用 `wss://`。恶意配对链接不能再把控制器指向任意本机
  或明文端点。
- 回环 portal 限制并发连接数与慢客户端/慢请求头超时；直连监听器的每地址限速表设置了
  上限，IPv6 地址轮换无法让表无限增长。
- 记录了威胁模型、密钥与配对码处理、漏洞报告流程以及部署加固清单。
- 最小权限落地：`view` 授权只读、workspace 白名单会过滤 `workspaces.list`、portal
  只允许不受限的 `control` 授权；受限 scope 在批准时直接拒绝，不再被静默放大。
- 撤销、忘记与授权过期现在会关闭已建立的入站会话及其 portal WebSocket（30 秒授权
  清扫周期内）；首次配对被拒绝或超时会移除刚钉扎的 peer，且不再自动重连。
- portal 加固：精确 `Host`、同源/顶层导航检查、WebSocket 升级必须携带 portal
  `Origin`，能力令牌从所有转发 path 中剥离；本机其他回环端口无法借用已打开 portal
  的 cookie。
- portal WebSocket 保留 text/binary opcode，DSH 只接受 text 的 Remote stream 可正常
  工作；超过 64 KiB 的控制结果返回 `mesh/busy` 而不是超时；WS 分片组装有 8 MiB
  上限。
- 公网 relay 必须使用 `wss://`；入站会话上限 64（每 controller 8）；配对竞态
  （批准/拒绝、并发连接、forget/revoke 期间的在途连接）具有确定终态。
- 配对令牌存储改为跨进程锁内的读-改-写：两个共享 `$DSH_HOME` 的 DSH 进程不会再
  复活已消费的令牌，也不会删除对方的票据。
- 静默对端在 10 秒内（首帧超时）被关闭，不再占用完整的 60 秒认证窗口。
- 加固直连监听与审计：单 IP 每分钟最多 60 次 upgrade 尝试（超出 429），入站认证失败
  会写入只含原因码的 `auth.failed` 审计；远程侧栏镜像在 2.5 秒状态轮询间保持滚动位置，
  并在折叠 rail 中隐藏。
- 配对时每个端点有 8 秒拨号预算，不可达的地址不会耗尽整个审批窗口；Linux 热点/
  AP 网卡（`ap0`）等虚拟接口会从配对码中过滤。

### 测试（Tests）

- 新增 Oxlint（与 DSH 上游同族）与项目配置；`npm run lint` 已纳入 CI 与发布门槛，
  并启用 DSH 的 `@stylistic` 格式规则（2 空格缩进、无分号、单引号、多行尾逗号、
  140 列），可通过 `npm run lint:fix` 自动修复。import 卫生也已启用：顶层
  `import type`、不重复导入同一模块（声明排序不属于 DSH lint 契约）。

- 新增真实浏览器 UI E2E：无头 Chrome 打开 portal 并启动被控端真实 DSH UI，包括其要求
  text 帧的 Remote stream WebSocket（`npm run test:ui`；无 Chrome 时 skip）。
- 新增 `RELEASE.md` / `RELEASE.zh.md` 与 `npm run release:check` 发布门槛：自动化检查
  加人工验证矩阵。

### 修复（Fixed）

- 第三轮 Review 完善：明确 Fetch Metadata 浏览器支持矩阵（Chromium 88+ / Firefox 90+ /
  Safari 16.4+）；单端点配对连接预算覆盖 60 秒认证窗口；relay TLS 开关根据已保存
  endpoint 初始化；缓存软上限与内联 embed 注入的 CSP 限制写入文档。
- 低优先级完善：Devices 面板也会提示远程工作区列表被截断；身份重新生成写入
  `identity.regenerated` 审计；显式 relay scheme 会同步 TLS 开关；资源清单取消等待
  有上限；配对连接与审批等待拆成独立常量。
- portal 的 cookie 认证 HTTP 请求现在必须提供 `Sec-Fetch-Site`（`same-origin` 或
  `none`）；缺少该头一律拒绝，堵住没有 Fetch Metadata 的浏览器/iframe 缺口。portal
  缓存淘汰改为批量扫描而非每次写入扫描；远端主动关闭 WebSocket 的路径补充回归测试。
- portal WebSocket 在正常关闭时回收两侧 stream 记录，不再每次关标签页泄漏一条流、
  也不会在 32 条流后触发 `mesh/busy`（H1）。
- 工作区列表限制为 100 个工作区 / 200 个会话 / 60 KiB，并在裁剪时携带 `truncated`，
  大用量用户不再因 `RPC result too large` 失败（H2）。
- 配对票据只在本机开启 relay 服务时广播 relay 端点；没有缓存端点的 peer 必须重新
  配对，不再用本机自己的 relay `serverId` 兜底（H3）。
- controller 会话关闭时自动拒绝其待批准配对请求；controller 的等待窗口长于 daemon
  的请求 TTL（S4）。
- portal 加固：`?dm-session=` 做 HTML/script 转义，资源清单读取限制 4 MiB / 5 秒，
  代理响应加 `nosniff`，daemon 剥离整个 DSH 自有的 `x-dsh-*` 头命名空间；paired
  认证拒绝 pair-token 消息，relay 连接错误对 `serverId` 脱敏。
- 正确性与卫生：store 复用 `crypto.ts` 并校验身份密钥对；客户端归一化 `sas`；侧栏
  镜像 signature 跟踪 session 状态；relay 输入框不再破坏 `https://`；去除重复的
  `portal.closed` 审计；portal 资源缓存增加磁盘预算；清理死代码与未用字段。
- 文档与实现对齐（中英文）：`SameSite=None; Secure` portal cookie、应用层心跳为
  advisory、已实现尽力而为深链、Devices 面板仅负责管理、`view` 预留、relay 票据
  规则、工作区上限与配对等待窗口。

## 0.0.1 - 2026-11-09

首个 MVP 版本，已针对 DSH `0.2.2-rc.1` 验证。

### 新增（Added）

- 对称的 DSH 设备网格插件：每次安装都同时包含 host 插件和 Web client 插件，每台设备都可以充当 daemon 或主控端。
- 设备面板，包含本地/远程分区、配对二维码和 `dsh-mesh://pair?d=…` 链接、主控端的添加/扫码/粘贴流程、带 6 位 SAS 的待批准配对请求、已配对设备状态、带**远程**徽标的远程工作区分组，以及 portal 打开/关闭操作。
- 局域网和 Tailscale 网络上的 WebSocket 直连传输，包含插件自己的监听器（默认 TCP `45871`）以及嵌入配对凭证的可达端点。
- 通过 paseo-relay v2 的公网传输（一条 control socket，每个主控端一条 data socket），并为旧版 relay 提供 v1 回退。
- `Noise_NK_25519_ChaChaPoly_SHA256` 端到端加密网格会话（prologue 为 `dsh-mesh/1`），包含设备公钥钉扎和应用层认证。
- 一次性配对凭证，TTL 为 10 分钟，由 daemon 身份密钥签名。令牌在首次出示时即预留并从磁盘移除，发生在本地批准之前；请求被拒绝或弹窗丢失时需要重新生成链接。
- 逐设备授权与撤销，以及配对、连接、撤销和 portal 事件的审计日志。
- 主控端一侧的回环 portal，经加密网格反向代理 daemon 的完整 DSH Web UI；以及 daemon 一侧的代理，把 DSH 浏览器 cookie 保留在内存中。
- DSH Connection 服务上的本地 `POST /api/device-mesh` 路由。
- 英文和中文 client 字典。

### 安全（Security）

- 直连和中继传输均启用端到端加密；中继只转发不透明帧。
- 配对需要一次性令牌、显式本机批准和匹配的 SAS；默认关闭静默配对。
- 设备身份密钥保存在 `$DSH_HOME/device-mesh/identity.json`，权限为 `0600`；私钥、令牌和会话哈希永不写入日志。
- portal 在操作系统分配的端口上绑定 `127.0.0.1`，并要求用 32 字节能力令牌换取 `HttpOnly; SameSite=None; Secure` cookie。
- 撤销会断开活动会话并拒绝后续握手。

### 测试（Tests）

- Core 套件覆盖 Noise NK/NKpsk0 官方测试向量、握手与认证失败路径、RPC/流多路复用、存储损坏恢复、配对签名/过期/重放规则，以及 portal 认证与转发。
- Transport 套件覆盖直连往返、限制和 Origin 检查，以及针对真实 relay 二进制和 mock relay 的 paseo-relay v1/v2 行为。
- 端到端套件使用真实 `dsh web` 实例：插件加载与 client bundle 出现在启动图中、两台设备通过 SAS 批准和 portal 完成直连配对，以及在关闭直连监听的情况下完成仅中继的配对/portal 运行。

[Unreleased]: https://github.com/kfxhjz/dsh-device-mesh/compare/v0.1.4...HEAD
[0.1.4]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.4
[0.1.3]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.3
[0.1.2]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.2
[0.1.1]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.1
[0.1.0]: https://github.com/kfxhjz/dsh-device-mesh/releases/tag/v0.1.0
