# dsh-inner-browser-agent

让 **DeepSeek Harness Desktop** 的 Agent 直接驱动右侧侧边栏内置浏览器。零运行时依赖，适配 DSH `0.3.0-rc.1`。

> 社区插件，非 DeepSeek 官方项目。基于本地回环桥（默认 `127.0.0.1:8795`）与侧栏 `<webview>` 通信，仅限本机可信环境使用，请勿在未审核的敏感页面运行自动化操作。不要与同类注册 `browser_*` 工具的插件同时启用。

## 执行策略

默认按速度优先逐级升级（可通过 `browser_viewport {driver}` 或单次 `engine` 覆盖）：

```text
JS 直接操作（Tier 1，默认首选，速度最快）
        ↓ 不适用时（isTrusted / Canvas / DOM 写入被拒 / Tab 切焦点）
CDP 原生操作（Tier 2，真实浏览器事件）
        ↓ 不适用时（文件选择框 / 跨域 iframe / 复杂界面 / 未开 CDP）
官方 Computer Use（Tier 3，返回 DSH 窗口坐标交由 cua_run_code / cua 接力）
```

## 展示与速度模式

通过 `browser_viewport {mode}` 切换（默认 `standard`）：

| 模式 | 展开侧栏 | 鼠标动画 | 输入方式 | 说明 |
|---|---|---|---|---|
| `fast` | ✅ | 无 | 瞬间输入 | 可见且极快 |
| `standard`（默认） | ✅ | 轻量光标 + 描边 | 瞬间输入 | 兼顾可见性与速度 |
| `demo` | ✅ | 完整轨迹波纹 + 停顿 | 逐字输入 | 演示操作过程 |
| `background` | ❌ 不主动展开 | 无 | 瞬间输入 | 后台极速 |

## 安装与使用

环境要求：DeepSeek Harness Desktop `0.3.0-rc.1`、Node.js >= 20。本插件为纯 JS 且零依赖，无需构建步骤。

### 方式一：DSH 图形界面直接安装（推荐）

1. 打开 DSH 左侧栏 **插件** → **添加插件**。
2. 直接输入包名（npm）：
   ```text
   dsh-inner-browser-agent
   ```
   或输入 GitHub 仓库地址：
   ```text
   github:shaobo0123/dsh-inner-browser-agent
   ```
3. 点击 **安装**，再选择 **立即启用**。
4. **新开一个会话**即可使用（插件通过 `ToolDefinition.guidance` 自动告知模型可用工具与操作策略）。

### 方式二：命令行安装

```bash
dsh plugin --profile desktop add dsh-inner-browser-agent
# 或从 GitHub 安装：
dsh plugin --profile desktop add github:shaobo0123/dsh-inner-browser-agent
```

### 方式三：下载源码后本地目录安装

若网络直连 GitHub 遇到代理/证书问题，可在 GitHub 点击 **Code → Download ZIP** 解压（或 `git clone` 到本地），然后在 DSH **插件 → 添加插件** 中选择包含 `package.json` 的目录，安装并启用（本地链接安装时请保留该目录）。

> 若此前安装过其他 `browser_*` 浏览器插件，请先在插件管理中停用或卸载，避免工具名冲突。

### 可选：开启 CDP（Tier 2）

常规读写与交互无需额外配置。若需要原生 CDP 输入、整页截图或 `browser_cdp`，启动 DSH 时附加：

```text
--remote-debugging-port=9222
```

### 可选：配合官方 Computer Use（Tier 3）

在 DSH **插件** 中启用官方 **Computer use** 后，当 `browser_click` / `browser_type` / `browser_scroll` / `browser_press` 遇到文件选择框、`<canvas>` 等 JS/CDP 不适用场景时，会自动返回目标元素在 DSH 窗口中的参考坐标供官方插件接力。

## 工具清单（13）

| 工具 | 说明 |
|---|---|
| `browser_status` | 连接状态、当前页面、模式、CDP 与 Computer Use 可用性 |
| `browser_open` | 在右侧内置浏览器打开 URL（复用已有标签页） |
| `browser_read` | 读取页面：`ax`（无障碍语义树 + 稳定 `ref`，推荐）/ `text` / `html` / `links` / `dom` |
| `browser_click` | 点击元素（`ref` / `selector` / `text`，三级策略） |
| `browser_type` | 输入文本（兼容受控组件与 `contenteditable`，带回读校验，三级策略） |
| `browser_scroll` | 页面滚动（含内层可滚容器）或滚到指定元素 |
| `browser_press` | 发送按键（三级策略） |
| `browser_history` | `back` / `forward` / `reload` |
| `browser_tabs` | `list` / `activate` / `close` |
| `browser_viewport` | 切换 `mode` / `driver` 或页面 `zoom` |
| `browser_screenshot` | 截图落盘 PNG（CDP 原生优先，失败回退 SVG） |
| `browser_eval` | 页面内执行 JS 兜底 |
| `browser_cdp` | 透传 CDP 命令（含外壳页面防误操作护栏） |

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DSH_INNER_BROWSER_PORT` | `8795` | 宿主与渲染进程本地桥接端口 |
| `DSH_CDP_PORT` | `9222` | DSH 远程调试端口 |
| `DSH_INNER_BROWSER_MODE` | `standard` | 默认展示模式：`fast` / `standard` / `demo` / `background` |
| `DSH_INNER_BROWSER_DRIVER` | `auto` | 默认驱动策略：`auto` / `js` / `cdp` / `cua` |

## 测试

```bash
npm test
```

## 许可

[MIT](LICENSE)
