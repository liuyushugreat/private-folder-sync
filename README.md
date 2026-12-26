# private-folder-sync · 私有同步

基于 **Tailscale** 的 Windows 与 macOS 私有文件夹双向同步客户端。两台电脑各自选择本地目录，之后正常在资源管理器、访达或编辑器里工作即可；两端同时在线时自动补齐差异，不依赖云盘、不需要公网 IP、不使用公共中继或全局发现。

- 桌面端：Electron 45 + TypeScript + Vue 3 + Vite
- 同步引擎：随应用分发的官方 **Syncthing v2.2.0**（MPL-2.0）
- 网络：复用本机已安装的 Tailscale（WireGuard 加密网络）
- 平台：Windows 11 x64 / macOS 11+（Intel 与 Apple Silicon）
- 当前版本：`1.5.0`，更新内容见 [CHANGELOG.md](./CHANGELOG.md)

## 特性

- **双向同步**：递归处理普通文件、空文件、空文件夹、多层子目录、中文与带空格的文件名；重命名、移动、删除会同步到另一端。
- **最新修改优先**：收到覆盖更新时先比较 SHA-256，再比较文件自带的 **UTC 修改时间**，不依赖本机时区或本地时间显示。
- **近似时间冲突兜底**：两端修改时间非常接近但内容不同时保留主文件并另存 `.sync-conflict-` 冲突副本，避免盲目覆盖。
- **单向模式可选**：每个任务可设为「双向 · 最新修改优先」「固定本机为主（只发送）」或「仅接收（从机）」。
- **时钟偏差告警**：可选通过 NTP 检查本机时钟偏差，偏差过大时仅提示，**不会修改系统时钟或文件修改时间**。
- **历史版本与恢复**：覆盖或删除前自动把旧文件归档到同步目录旁的 `.cloudsync-versions` 目录，可在界面里另存副本或恢复历史版本。
- **主机识别码配对**：一台电脑生成 7 组 4 位一次性识别码，另一台输入即可完成配对，无需手动复制私钥或设备信息。
- **仅走 Tailscale**：同步监听限定为 Tailscale 地址，管理接口只监听 `127.0.0.1`；关闭全局/局域网发现、公共中继、NAT 穿透与自动升级。
- **中文桌面界面**：系统托盘（Windows）/ 菜单栏（macOS）、活动记录、冲突列表、脱敏诊断导出。

## 工作原理

```text
Windows / macOS 本地目录
        ↕
私有同步桌面端（Electron）
  ├─ 同步引擎：Syncthing v2.2.0（独立进程，仅监听 Tailscale 地址）
  ├─ 本机控制层：进程管理、路径校验、状态存储、同步判定、NTP 告警
  └─ 界面：Vue 3（任务、共享邀请、冲突与恢复、活动记录、设置）
        ↕ Tailscale 加密网络（100.64.0.0/10）
另一台电脑的私有同步桌面端 + Syncthing
```

- 每台电脑只保存自己的目录映射、偏好与日志；Syncthing 负责文件监听、块级校验、加密连接与分块传输。
- 应用为每个同步目录生成稳定的 `folderId`，两端相同；本地路径只保存在本机。
- 同步目录内不会写入应用索引或密钥；用户数据位于系统应用数据目录（见下文）。

## 同步判定规则

| 规则 | 说明 |
| --- | --- |
| 1. 哈希优先 | 收到覆盖更新后，计算被替换旧版本（来自历史版本归档）与新文件的 SHA-256。哈希一致视为同一文件，不判定为冲突、不生成副本。 |
| 2. UTC 修改时间 | 哈希不同才比较文件的 UTC 修改时间（`LastWriteTimeUtc` / `mtime`）；较新的版本保留为主文件，目标文件保持来源的 UTC 修改时间。 |
| 3. 近似时间冲突 | 旧版本在最近确认同步后被本机修改过，且两端 UTC 时间相差不超过阈值（默认 2 秒，设置页可调 0–60 秒）时，保留主文件并另存 `<原名>.sync-conflict-<UTC时间>-<设备短ID>.<扩展名>` 冲突副本。 |
| 4. 较早版本不覆盖 | 收到的版本 UTC 时间反而早于被替换的本机版本时，同样保留旧版本为冲突副本并写入活动记录。 |
| 5. 覆盖前备份 | 被替换或删除的旧文件由分阶段历史版本归档到 `<根目录>.cloudsync-versions`（默认保留 30 天），可在「冲突与恢复 → 历史版本」中找回。 |
| 6. 并发冲突 | 两端离线各自修改同一文件时，Syncthing 也会生成 `.sync-conflict-` 副本；主文件与副本都保留并同步，任务标记为「有冲突待处理」。 |
| 7. NTP 时钟检查 | 定时查询 `ntp.aliyun.com` / `pool.ntp.org`：偏差 ≤ 30 秒正常，30 秒–5 分钟提醒，≥ 5 分钟告警并写入活动记录；仅告警，不修改系统时钟或文件时间，可在设置中关闭。 |
| 8. 同步模式 | 双向（默认）两端对等；固定本机为主（`sendonly`）只发送不接收；仅接收（`receiveonly`）只接收不发送。固定 A → B 单向覆盖：在 A 选「固定本机为主」，在 B 选「仅接收」。 |

判定明细逐条写入 `logs/sync-decisions.jsonl`，包含旧/新版本 UTC 时间、旧/新 SHA-256、时间差、阈值、判定结果（`identical` / `newer-wins` / `near-time-conflict` / `older-overwritten`）与冲突副本文件名。

## 快速开始（开发运行）

需要 **Node.js ≥ 22** 与 npm。同步引擎二进制体积较大，不提交到 Git 仓库，需要本地下载并校验：

```bash
git clone git@github.com:liuyushugreat/private-folder-sync.git
cd private-folder-sync
npm ci
npm run engine:fetch -- --platform all   # 下载并 SHA-256 校验 Syncthing v2.2.0（win + mac universal）
npm run dev
```

也可以只准备当前平台：`npm run engine:fetch -- --platform win` 或 `--platform mac`。

其他常用命令：

```bash
npm run typecheck                        # TypeScript + vue-tsc 类型检查
npm run build                            # 构建主进程、预加载与渲染进程
npm test                                 # Vitest（含真实 Syncthing 双实例回环集成测试）
npm run test:e2e                         # Playwright 驱动 Electron 的界面测试
```

## 使用流程

1. 两台电脑都安装并登录同一个 Tailscale 网络，确认 `tailscale ip -4` 能看到 `100.x.x.x` 地址。
2. **配对**：任意一台点击「生成主机识别码」，把 `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` 发给另一台；另一台在「设备配对」输入并点击「连接主机」。成功后两端显示电脑名称与 Tailscale IP，并自动建立加密连接。
3. **共享文件夹**：在 A 电脑点击「添加文件夹」，选择一个或多个本地目录；程序会先做路径、命名与冲突检查，再共享给已配对设备。
4. **接收**：B 电脑在「收到的共享」中点击「接受并选择位置…」，选择父目录（自动创建同名子文件夹）或一个空文件夹。
5. 此后正常编辑文件即可。默认双向同步；要固定 A → B 单向覆盖，在两端任务详情中分别选择「固定本机为主（只发送）」与「仅接收（从机）」。
6. 设置页的「同步判定与时钟」可以调整哈希优先开关、近似时间冲突阈值、NTP 时钟偏差检查，并查看覆盖前备份状态。

> 关闭主窗口只会隐藏到托盘/菜单栏，同步继续运行；托盘菜单或设置页的「完全退出」才会停止同步。两台电脑必须同时在线（未休眠且 Tailscale 互通）才能交换更新，一端关机期间的改动会在下次同时在线时补齐。

## 时钟偏差检查（NTP）

- 使用 UDP 查询公共 NTP 服务器（默认 `ntp.aliyun.com`、`pool.ntp.org`，依次尝试），只计算本机时钟相对标准时间的偏差。
- 偏差在 30 秒以内显示正常；超过 30 秒提醒；超过 5 分钟告警。设置页可手动「立即检测」或关闭检查。
- **不会修改 Windows/macOS 系统时间，也不会用 NTP 时间覆盖文件修改时间**；是否校准系统时钟由用户自行决定。
- 关闭检查或离线时不会影响文件同步。

## 数据目录与日志

安装目录（程序文件）与用户数据严格分离：

| 系统 | 用户数据目录（默认） |
| --- | --- |
| Windows | `%APPDATA%\CloudSync`（可用环境变量 `CLOUDSYNC_DATA_DIR` 覆盖） |
| macOS | `~/Library/Application Support/CloudSync`（可用环境变量 `CLOUDSYNC_DATA_DIR` 覆盖） |

用户数据目录内容：

- `state.json` / `state.backup.json`：设备偏好、已配对设备、任务、同步模式、最近同步时间、版本更新记录等（原子写入，主文件损坏时自动从备份恢复）。
- `engine/`：Syncthing 设备身份密钥、证书与受限配置。
- `logs/activity.jsonl`：活动记录（自动轮转）。
- `logs/sync-decisions.jsonl`：同步判定日志（超过 4 MB 自动轮转）。
- `logs/engine.log`：同步引擎日志。

同步目录旁的 `<根目录>.cloudsync-versions` 为历史版本归档目录；它在同步根目录之外，不会同步到另一端。

## 安全与隐私

- **仅 Tailscale**：启动引擎前改写配置，监听地址只允许 Tailscale IPv4（`100.64.0.0/10`）加显式端口；Tailscale 未连接时只监听临时回环端口，界面显示等待联网，不回退到局域网或公网。
- **最小网络暴露**：关闭全局发现、局域网发现、公共中继、NAT 端口映射、STUN、浏览器启动、崩溃上报与自动升级；远端设备只允许其 Tailscale `/32` 来源地址。
- **管理接口**：Syncthing 管理界面只监听 `127.0.0.1` 随机端口，使用每次启动随机生成的 API Key；前端只通过受白名单约束的 IPC 获取必要状态。
- **配对安全**：识别码只包含协议版本、主机 Tailscale IPv4、配对端口、一次性随机令牌与 CRC-16，不包含私钥或设备密钥；默认 10 分钟有效、只能成功使用一次；配对服务只接受 Tailscale 私网地址并限制失败尝试频率。所有收到的共享都需要人工确认，不自动接受。
- **目录安全**：拒绝系统目录、磁盘根目录、用户主目录、应用数据目录、重叠/嵌套同步目录、符号链接、跨平台非法文件名、大小写/Unicode 冲突以及已有 `.stfolder` 的目录；根目录丢失时停止任务，不自动重建空目录。
- **本地优先**：应用不收集遥测，不上传文件列表、设备信息或使用记录；文件只在已配对设备之间通过 Tailscale 传输（没有直连路径时 Tailscale 可能使用其加密中继转发流量，但不会为离线设备暂存文件）。
- **外部请求**：除 Tailscale 网络外，仅在开启 NTP 检查时向公共 NTP 服务器发送标准时间查询；可在设置中关闭。

## 构建与打包

```bash
npm run build
npm run pack:win             # Windows NSIS 安装包（在 Windows 上运行）
npm run pack:dir             # 当前平台未压缩目录
npm run pack:mac             # macOS x64 + arm64（在 macOS 上运行）
npm run pack:mac:universal   # macOS universal 包（在 macOS 上运行）
```

- 打包前需执行 `npm run engine:fetch -- --platform all` 准备对应平台的 Syncthing 引擎。
- `electron-builder.yml` 中 macOS 使用 ad-hoc 签名（`identity: "-"`）以便个人自用，无需付费开发者账号；公开分发时建议改为自己的 Developer ID 并完成公证。
- 本项目未配置代码签名证书，Windows SmartScreen 或 macOS Gatekeeper 可能提示“未知发布者”；自用时可选择“仍要运行”或在“系统设置 → 隐私与安全性”中放行。
- 生成的安装包位于 `release/`，该目录不提交到 Git。

## 目录结构

```text
.
├─ src/
│  ├─ main/              Electron 主进程：服务编排、引擎管理、状态存储、路径安全、配对服务、同步判定、NTP 检查
│  ├─ preload/           contextBridge 白名单 API
│  ├─ renderer/          Vue 3 界面
│  └─ shared/            主进程与界面共享类型、内置更新记录
├─ tests/                Vitest 单元/集成测试与 Playwright E2E
├─ scripts/              引擎下载校验、构建、开发运行、E2E、打包钩子、图标生成、macOS 安装脚本
├─ vendor/engine/        Syncthing v2.2.0 许可证、作者与下载清单（二进制由 engine:fetch 获取）
├─ assets/ build/        应用与托盘图标
├─ electron-builder.yml  打包配置
├─ CHANGELOG.md          更新日志
└─ README.md
```

## 已知限制

- 两端必须同时在线才能同步；应用不包含常驻系统服务，完全退出后不会在后台同步（可开启登录自启并关闭窗口到托盘）。
- **同步不是备份**：历史版本只归档因远端变更而被替换或删除的本地旧文件，建议对重要资料保留独立的离线备份。
- 不跟随符号链接、目录联接或指向根目录外的重解析点；不同步 NTFS 权限、macOS 扩展属性、资源叉或可执行权限。
- 不把运行中的数据库、虚拟机磁盘、正在写入的 Git 仓库或 Office 临时文件当作并发编辑场景支持；跨机切换前请先关闭相关应用并等待同步完成。
- 近似时间冲突兜底依赖「旧版本修改时间晚于本机最近确认同步时间」判断旧版本是否在同步后被本机修改；若两端时钟偏差较大（NTP 检查会告警），可能多保留一条冲突副本，但不会丢弃任一版本。
- 文件被删除时删除会传播到另一端（旧文件按保留策略归档）；无法在传输前逐项审批批量删除，请先确认两端都有独立备份。
- 仅支持 Windows 与 macOS；Linux 端未做界面适配与验证。

## 更新日志

查看 [CHANGELOG.md](./CHANGELOG.md)，或在应用内打开「设置 → 版本与更新记录」。每次升级只替换程序文件，用户数据目录中的配对、任务、历史版本与活动记录会保留。

## 许可证

- 本项目代码采用 [MIT License](./LICENSE)。
- 随程序分发的 Syncthing 引擎采用 MPL-2.0，许可证与作者信息见 `vendor/engine/LICENSE.txt`、`vendor/engine/AUTHORS.txt` 与 `vendor/engine/SYNCTHING-README.txt`。
- Tailscale 为独立产品，本项目只调用本机已安装的 Tailscale 网络能力，不包含其客户端或登录凭据。
