[ [English](README.md) | 中文 ]

<div align="center">
  <img src="app/resources/logo.svg" alt="Super Simple Chat logo" width="96" height="96">

# Super Simple Chat
</div>

超轻量级极简纯静态网页聊天工具：无构建、无依赖、无后端、无云端，纯本地运行。与任意 OpenAI 兼容格式 LLM API 通信；一切数据（对话、会话、配置）仅存于浏览器本地存储，绝不离开你的设备。

> 本项目由 AI 生成。

## 特点

- **零构建**：纯静态 HTML/CSS/JS，无构建步骤、无 npm 包，代码即源码，上传即可用
- **零依赖**：无任何外部库与框架（连 Markdown 渲染器都是零依赖手写的），也没有后端
- **数据仅存于浏览器**：对话、会话、模型配置全部存在浏览器本地存储（`IndexedDB`），绝不离开你的设备
- **会话级加密**：可为任意会话设置密码上锁（浏览器内置 Web Crypto 的 AES-256-GCM，密钥经 PBKDF2 派生）；上锁后该会话的全部数据（标题、消息、图片等）以加密形式存储，锁定期间界面上只能看到你设置的暗号，只有输入密码才能再次打开；密码本身不落盘、不可找回，可随时更换或移除
- **会话导入 / 导出**：可把任意会话（包括未解锁的加密会话，导出无需解密）导出为单个可携带的 `.json` 文件——文件只包含对话本身与与平台实例无关的临时 ID，不含模型 / API 配置等本地数据；侧边栏可从此类文件导入会话；加密会话导出的是密文，导入时需输入其密码（导入后以新密钥、新本地 ID 重新加密）

## 快速开始

### 方式一：在线直接使用

main 分支的最新版本部署在 [https://kuwii.xyz/super-simple-chat/](https://kuwii.xyz/super-simple-chat/) ，打开即可使用。

### 方式二：静态托管

把 `app/` 目录的内容上传到任意静态托管服务，通过浏览器访问即可。例如 GitHub Pages：

```
git push → 在仓库设置中开启 Pages → 指定 app/ 目录
```

### 方式三：本地静态服务器

最简单的方式：在项目根目录下运行自带的启动脚本。它会自动探测可用的后端（优先 Python `http.server`，否则改用 `npx`），在 9998 端口上托管 `app/` 目录（可用 `--port` 修改，如 `./bin/super-simple-chat --port 3000`），端口被占用时拒绝启动；从任意工作目录调用均可（例如软链接到 `~/.local/bin` 之后）：

```bash
./bin/super-simple-chat
```

然后在浏览器中访问 `http://localhost:9998`。

也可以手动在项目根目录下，将 `app/` 作为静态站点根：

```powershell
python -m http.server 9998 --directory app
# 或
npx serve app
```

然后在浏览器中访问 `http://localhost:9998`（`npx serve` 默认为 `http://localhost:3000`）。

### 方式四：Nix 包

本仓库是一个 Nix flake：静态站点与启动脚本打包在一起，并预先接好了 Nix 自带的 Python 3，在没有 Python 的系统上也能直接运行。在你的 flake 中引用：

```nix
# flake.nix
inputs.super-simple-chat.url = "github:kuwii/super-simple-chat"; # 本地开发可用 "path:./super-simple-chat"

# NixOS（environment.systemPackages）或 home-manager（home.packages）：
home.packages = [ inputs.super-simple-chat.packages.${system}.default ];
```

然后运行 `super-simple-chat`（可用 `--port` 修改端口）并访问 `http://localhost:9998`。不安装、一次性运行：`nix run github:kuwii/super-simple-chat`。

### 方式五：NixOS systemd 服务

在 NixOS 上，flake 另提供一个模块，可把服务器注册为常驻系统服务：

```nix
# flake.nix
inputs.super-simple-chat.url = "github:kuwii/super-simple-chat";

# configuration.nix
{
  imports = [ inputs.super-simple-chat.nixosModules.super-simple-chat ];

  services.super-simple-chat = {
    enable = true;
    port = 9998; # 可选，默认 9998
  };
}
```

服务固定绑定 `127.0.0.1`（仅本机访问）；用 `systemctl status|start|stop super-simple-chat` 管理。

## 使用

1. **首次引导**：打开页面后填写 API Endpoint、模型名称与 API Key（本地端点无 key 时可留空）；标签可选（默认用模型名）。上下文窗口大小（纯数字，留空 = 缺省 131072 = 128K）与「支持图片输入」位于「高级选项」（默认折叠——直接保留缺省值即可），点击「保存并开始」
2. **发送消息**：在输入框输入，按 Enter 或点击「发送」；Shift+Enter 换行
3. **添加图片**：在输入框中粘贴一张或多张图片（Ctrl+V）；缩略图按粘贴顺序排列在输入框上方——点击缩略图在新标签页查看原图，悬停显示 ✕ 可移除；每条消息最多 10 张。图片在任意模型下都可粘贴添加，但只有当前模型启用了「支持图片输入」才能**发送**——请求会携带完整历史，历史消息中已有图片同样算；未启用时点击发送会弹提示并拒绝（图片保留在附件条，输入区也会显示提示）
4. **停止生成**：流式输出过程中点击「停止」，已接收内容保留
5. **编辑消息与管理版本**：悬停用户消息并点击铅笔图标即可编辑——发送后会生成该消息的新版本（旧版本保留）并重新回复；拥有多个版本的消息会显示「n 个版本」栏，点编号按钮即可切换版本。点击「n 个版本」文字打开版本面板，其中以一行内容预览列出每个版本——可删除除当前显示版本以外的任意版本（删除会移除该版本及其之后的所有消息，且无法撤销）
6. **会话管理**：左侧边栏「+ 新建会话」；点击会话切换；悬停出现「⋯」，点击后弹出菜单，显示可执行的操作（删除会话，以及加密 / 解锁 / 管理加密 / 恢复加密）
7. **多模型**：顶部「管理模型」按钮打开模型管理弹窗，可添加/编辑/删除（启用图片输入的模型带「图片」徽标）；顶部下拉框随时切换当前模型
8. **切换语言**：点击右上角语言按钮（`EN` / `中`）在中英文界面间切换，设置页与主界面均可用；切换即时生效（不打断进行中的生成），偏好保存在 `localStorage`——首次运行（未保存偏好）时按浏览器语言检测（中文用中文，否则缺省英文）
9. **加密会话**：侧边栏每个会话都带一个锁按钮（未加密会话悬停时显示）。点击后设置密码（至少 4 位，输入两次）与可选的「暗号」（替代缺省的「已加密会话」显示在侧边栏），并会提示没有找回密码机制。已上锁的会话在侧边栏只显示暗号与锁图标（会话标题在锁定期间不可读），打开时需在主区锁屏输入密码；锁定的会话也可以不输密码直接删除。页面打开期间密码仅驻留内存：解锁后的会话可完全正常使用（发送/编辑/分叉），标题重新显示在侧边栏，新增写入自动以加密形式落盘；刷新页面后需重新输入密码。对已解锁的会话点锁图标可立即重新锁定——释放内存中的密码、回到解密前的锁定状态，无需刷新页面；其「⋯」菜单另提供「恢复加密」（与点锁图标效果相同）与「管理加密」：更换密码（重新加密）、修改暗号、或移除密码（数据恢复明文存储）。加密依赖安全上下文（HTTPS 或 localhost），普通 http 页面上锁按钮会提示不可用

### Endpoint 填写说明

- 支持 `http://host:port`、`http://host:port/v1` 等写法，末尾缺 `/chat/completions` 时自动补全
- 缺省协议时默认按 `http://` 处理
- 请求体为标准 OpenAI Chat Completions 格式（`model` + `messages` + `stream: true` + `stream_options.include_usage`，请求流式 token 用量）；API Key 非空时携带 `Authorization: Bearer` 头

## 数据与隐私

- 数据仅存于当前浏览器：会话与消息树（粘贴的图片以 base64 data URL 形式存在用户消息记录中）、模型配置存在 `IndexedDB`（数据库 `super-simple-chat`，表：`sessions` / `messages` / `message-cache` / `models`）；主题偏好、界面语言偏好与活动会话/模型指针存在 `localStorage`
- 加密会话：该会话的每一条消息 / checkpoint 记录都以逐条加密封套存储（AES-256-GCM；密钥由密码 + 每会话随机盐经 PBKDF2-SHA256 派生，仅在本次页面打开期间驻留内存）。会话标题同样以该密钥封套存储——加密会话落盘的 title 字段恒为空，锁定期间无任何可读明文残留。会话记录中保存盐与校验密文（用于验证密码），但密码本身绝不落盘、不可找回——忘记密码即永久丢失该会话
- 刷新页面、重启浏览器数据不丢失；清除浏览器数据会丢失全部记录
- 无账户、无上传、无第三方服务；你的对话只发往你自己配置的 API Endpoint
- 导出文件（`.json`）只包含对话内容与与平台实例无关的临时 ID——绝不包含模型 / API 配置、endpoint 与密钥；导出下载是数据离开本设备的唯一途径，且仅在你显式导出时发生
- 已知限制：浏览器本地存储配额（`IndexedDB`）远大于传统 `localStorage`，但仍有限额，大量长对话后请及时删除旧会话

## 前提

- 目标 API 需允许浏览器跨域访问（CORS）——Ollama / LM Studio 默认允许；自建网关请自行确认
- 支持 OpenAI 兼容格式的 API（含本地部署模型）

## 明确不做

- 账户 / 登录 / 后端服务

## 开发

仓库附带一个零依赖的 mock OpenAI 兼容 LLM API（`dev/mock-llm/`），用于在不接入真实 LLM 后端的情况下做端到端测试；用法见 [dev/mock-llm/README.md](dev/mock-llm/README.md)

## License

见 [LICENSE](LICENSE)。
