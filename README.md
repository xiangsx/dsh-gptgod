# @gptgod/dsh-gptgod

DeepSeek Harness（DSH）插件：扫码或账号密码登录 GPT-GOD，登录后 GPT-GOD 的全部对话模型直接出现在 DSH 的模型选择器里，按 GPT-GOD 账号积分计费。

## 安装

**桌面端**：插件 → 添加插件 → 安装源选「npm 官方源」→ 包名填 `@gptgod/dsh-gptgod` → 安装并启用。

**网页端**：

```sh
dsh plugin --profile web add @gptgod/dsh-gptgod
dsh web
```

装好后打开 设置 → 模型，页面底部有「GPT-GOD 账号」卡片：

- **扫码登录**：用已登录 GPT-GOD 的手机扫码（或点「在浏览器中打开」），在确认页点「确认授权」。
- **账号密码**：输入 GPT-GOD 邮箱和密码。

登录后可以在卡片里切换分组（模型列表与倍率随分组变化）、立即同步、退出登录。
在 GPT-GOD 网站的「登录设备」里也能看到并移除这次登录（显示为 DeepSeek Harness）。

支持的 DSH 版本：`>=0.2.2-rc.5 <0.3.0`（`package.json` 的 `engines.dsh`）。DSH 仍在 0.2 预览期，插件接口每个 rc 都可能变，升级 DSH 前要先验证。

## 安全模型：插件只能调模型

插件落盘的凭据，权限都收窄到「调模型、读模型目录」，GPT-GOD 网关侧强制（`gpt-god-go` §57）：

| 凭据 | 存放 | 能做什么 | 不能做什么 |
|---|---|---|---|
| DSH 刷新令牌（90 天，每用一次就轮换） | 凭据记录 `gptgod/account` | 换设备令牌（`/user/dsh/token`）、注销这次登录（`/user/dsh/logout`） | 换网站会话、调任何其它接口 |
| 设备令牌 `gat-…`（12 小时，绑定一个分组） | 凭据引用 `GPTGOD_DEVICE_TOKEN` | 调模型（`/v1/*`）、读目录（`/user/dsh/catalog`） | god-agent 的推送 / 中继 / 语音 / 新手任务 / 签到档；账号设置、建 API Key 等网站功能 |

- **不留网站会话**：登录（扫码或密码）产生的网站会话只活到换刷新令牌那一刻，服务端在 `/user/dsh/refresh-token` 里就把它删掉。
- **明文密码不离开登录页面**：浏览器里算好 MD5 再交给插件（GPT-GOD 登录本来就收 MD5）。插件不保存密码。
- **凭据只发往账号接口同源**：模型请求的地址固定等于 `apiBase`，没有单独的配置项；`apiBase` 必须是 https（只有本机、内网地址允许 http，并在日志里告警）；请求禁止跟随重定向。
- **只动自己的东西**：凭据名、记录名、提供方 ID 是代码里的常量，配置改不了；设置写入只针对 `gptgod*` 四个提供方，不碰用户自己的提供方和密钥。
- **插件接口只有本机 owner 能调**：`gptgod/*` 这组 Remote 方法经 DSH 网关暴露，DSH 的 remote-access 对非 owner 连接（如 liveshare 旁观者）默认拒绝，没有任何 policy 放行它们。
  （`index.js` 里 `Remote(..., { private: false, static: false })` 的 `private` 是 JS 装饰器上下文的「是否 `#私有方法`」，不是访问控制，别改。）
- **二维码与链接**：二维码由本地零依赖库 `qrcode-generator` 生成，用 `<img>` 显示（不执行 SVG 里的任何脚本）；只渲染 http(s) 链接。
- 吊销：卡片里「退出登录」，或在网站「登录设备」里移除，刷新令牌和设备令牌都会当场作废；插件下次续期时发现失效，会清掉本地凭据和提供方。

## 工作方式

1. **登录**：扫码 `/user/qr-auth/create` → 轮询 `/user/qr-auth/poll` → `/user/app-token-login`；或密码 `/user/login`。
   拿到的会话立刻换成 DSH 刷新令牌（`/user/dsh/refresh-token`）。
2. **设备令牌**：刷新令牌换 12 小时设备令牌（`/user/dsh/token`，同时轮换刷新令牌），剩不到 1 小时自动续期，旧令牌在新令牌生效后吊销。
   网关把这类令牌的消费记到 `deepseek-harness` 来源。
3. **模型目录**：凭设备令牌读 `/user/dsh/catalog`，按网关探测出的首选协议把模型分成最多四个提供方，
   写进当前 profile 的 `llm-pi-ai` 配置（和 Models 页「自定义模型 API」写的是同一份）：

   | 提供方 ID | 显示名 | 协议 | 地址 |
   |---|---|---|---|
   | `gptgod` | GPT-GOD | OpenAI Chat Completions | `<apiBase>/v1` |
   | `gptgod-claude` | GPT-GOD · Claude | Anthropic Messages | `<apiBase>` |
   | `gptgod-gpt` | GPT-GOD · GPT | OpenAI Responses | `<apiBase>/v1` |
   | `gptgod-gemini` | GPT-GOD · Gemini | Gemini API | `<apiBase>/v1beta` |

   每 30 分钟同步一次，目录没变不写文件。所有提供方的 `apiKeyEnv` 都是 `GPTGOD_DEVICE_TOKEN`，
   DSH 每次请求都重新解析它，所以续期不用改配置。

同一个 `$DSH_HOME` 下的多个 profile（如网页端和桌面端）共用凭据：刷新令牌的兑换在 `modifyRecord` 的跨进程锁里做，
锁内先读磁盘上的最新值；记录里存当前设备令牌的指纹，别的 profile 刚续过期就直接复用。每个 profile 各自写自己的 `llm-pi-ai` 配置。

### 为什么写配置，而不是自己注册模型路由

DSH 内部的 `PiAiAdapter` / `ResolvedPiAiProviderProfile` 在 rc 之间改过签名（rc.5 新增了必填的 `auth` 注入），
自己构造会每个版本都坏。`llm-pi-ai` 的提供方配置是面向用户的公开格式，有文档、有校验，稳定得多；
代价是插件的提供方会出现在 Models 页里、用户能手动编辑——下次同步会改回来。

### 能力数据怎么映射

网关的能力探测（`cap`）是三态：1 支持、-1 拒收、缺省未知。插件只在有证据时声明能力：

- **图片输入**：该协议下 `vision = 1`，或未探测但网页端允许上传图片。
- **推理档位**（off / low / medium / high）：`reasoning = 1`；Chat Completions 还要求 `reasoning_param = 1`（网关收 `reasoning_effort`）。
- **Claude**：`reasoning_shape = adaptive` → `compat.forceAdaptiveThinking`（4.6 以后与 5 系拒收 `budget_tokens`）；
  `temperature = -1` → `compat.supportsTemperature: false`（新一代 Claude 对 `temperature` 回 400）。
- **Chat Completions**：`max_tokens_param` → `compat.maxTokensField`；整条路由 `supportsDeveloperRole: false`（很多中转拒收 `developer` 角色）。
- **容量**：上下文窗口与最大输出取网关下发值；缺失时用 128k / 16k（pi-ai 自己的默认是 1M / 128k，多数上游会拒）。
- 排除：带 `kind` 的模型（图片、视频、音乐、向量、语音）、`hiddenInSelect`、探测结论为 `failed` 的、ID 含空白或控制字符的。

## 配置

都可省，默认指向生产。改 profile 的 `cordis.patch.yml` 或用 `--patch`：

```yaml
- id: gptgod
  config:
    site: https://gptgod.online          # 扫码确认页所在站点；apiBase 默认 <site>/api
    apiBase: https://gptgod.online/api   # 账号接口与模型接口（同一个地址）
    defaultGroup: default
    syncIntervalMs: 1800000
    displayName: GPT-GOD
```

## 开发

```sh
pnpm install
pnpm test        # node:test：目录映射、登录 / 续期 / 吊销 / 切分组 / 退出、配置校验、只写自己的提供方
```

本机联调（不碰真实的 DSH 配置）：

```sh
npm i @deepseek-ai/dsh@0.2.2-rc.5       # 在一个临时目录
export DSH_HOME=/tmp/dsh-home
npx dsh plugin --profile web add -w /path/to/dsh-gptgod   # pnpm 9 需要 -w
npx dsh --profile web --no-open --port 3099
```

文件结构：

- `index.js`：宿主插件入口，挂账号控制器与 Remote 接口（`gptgod/status|qrStart|qrPoll|passwordLogin|selectGroup|syncNow|logout`）。
  Remote 元数据在构造器里手动套，不需要 Typert 构建步骤；方法返回 `{ ok, error }` 而不是抛错，因为网关会把未分类的异常折成通用错误、丢掉文案。
- `lib/account.js`：登录、续期、同步、退出的状态机，所有改状态的操作串行执行。
- `lib/catalog.js`：网关模型行 → `llm-pi-ai` 提供方配置（纯函数）。
- `lib/api.js`：GPT-GOD 接口客户端，只包含插件需要的接口。
- `lib/config.js`：配置校验与固定名字。
- `client.js`：Models 页 `settings.models.footer` 扩展位里的卡片（浏览器端，`window.__ModuleLoader__` 格式，无构建）。

## 验证记录

2026-12-02，GPT-GOD 生产（网关 v1.11.46）+ 测试账号：

- **DSH 网页端 0.2.2-rc.5**：账号密码登录（浏览器内 MD5）、切分组、立即同步、退出登录、重启后自动恢复、另一 profile 退出后清理残留提供方。
- **DSH 官方桌面端 0.2.2-rc.5**（DeepSeek 签名并经 Apple 公证）：「添加插件」装包 → 启用 → 账号密码登录 → 对话 → 退出 → 扫码登录（模拟手机批准）；卡片与二维码在 Electron 窗口里正常显示。
- **四种协议、最新模型**：`gpt-6.2-sol`（Responses）、`claude-fable-5-2`（含 High 档）/ `claude-opus-5-5` / `claude-sonnet-5-5`（Anthropic Messages）、
  `gemini-4-argon`（Gemini）、`glm-5.4` / `deepseek-v4.1-flash`（Chat Completions），积分流水全部记 `source=deepseek-harness`。
- **权限收窄**：插件刷新令牌换不出网站会话；设备令牌调推送 401、语音 403、`/user/info` 只得匿名形状；退出后两种令牌立即失效。

实测中修掉的两处（已带测试）：

- 只认 `preferred_format` 会选到探测失败的协议（默认分组 Claude 走 `/v1/messages` 404）→ 改为只用探测 ok 的协议，否则回落 Chat Completions。
- 声明 `off` 档会让「不选档位」发 `thinking: disabled`，新一代 Claude 拒收 → adaptive 形态的 Claude 不再声明 `off`。

已知问题：

- 桌面端用「本地目录」装插件时不会装依赖（`qrcode-generator`），要么先在该目录 `npm install --omit=dev --omit=peer`，要么从 npm 装。
- `think_tag` 类模型（如 `glm-5.4`）的 `<think>…</think>` 在 DSH 里原样显示。
- 部分渠道流式不回 usage，DSH 显示「用量 0 tok」。
