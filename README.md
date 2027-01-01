# 用量状态栏（opencode-usage-statusbar）

为 **OpenCode Desktop** 底部状态栏添加一组 Codex++ 风格的用量胶囊，点击即可查看明细。纯 GUI 插件，不申请任何特权能力，不向外部发送数据。

## 功能

**底部状态栏（`window.bottom`）**

| 胶囊 | 显示 | 点击弹窗 |
| --- | --- | --- |
| 速度 | 当前速度 `tok/s` | 「会话统计」：可切换「实时 / 本轮对话」，查看请求耗时、首字延迟、模型调用速度、输出量等 |
| Token | 总 token · 缓存命中率 | 「最近请求」：可切换「最近请求 / 本轮对话 / 整个会话」，查看缓存命中、未缓存输入、缓存读取、输出 |
| 总耗时 | 本对话总耗时 | 「本对话总耗时」：已计时轮次、请求次数 |
| 上下文 | 占用百分比 · 窗口上限 | 「上下文占用」：已用、窗口、剩余 token |

**输入区上方（`composer.before`）**

- 模型状态胶囊：`正在生成 <模型> · Ns` / `空闲`，点击查看「模型状态」（供应商名称、模型名称、接入端点、分组倍率、当前余额；其中接入端点、分组倍率、当前余额暂显示 `--`）。

### 外观

- 胶囊图标按类别使用主题语义色：速度（强调色）、Token（信息色）、总耗时（警示色）；上下文按占用率变色：正常为绿色、≥70% 为橙色、≥90% 为红色，上下文文字同步变色。
- 弹窗标题图标与对应胶囊同色；上下文弹窗带有占用进度条（颜色随阈值变化）；弹窗内的切换条等宽铺满整行。
- 生成中的状态与实时数字约每秒刷新一次。

### 口径说明

- 状态栏上的速度胶囊跟随「会话统计」里选中的标签；Token 胶囊跟随「最近请求」里选中的标签。
- 总耗时按轮统计：从该轮用户/合成消息开始，到该轮最后一条助手消息结束；每轮取整到秒后相加，不含轮次之间的空闲时间。进行中的轮次按当前时间实时计时，完成后定格。
- 已计时轮次：纳入总耗时统计的完成轮次；进行中的轮次在计时期间也计入 1 轮。
- 请求次数：整个会话中带 token 用量的助手消息数，随新请求实时增加。
- 上下文占用：已用 = 输入 + 缓存 + 输出 + 推理 token；窗口上限取自模型目录；剩余 = max(0, 窗口 − 已用)。

## 安装

要求 **OpenCode Desktop 2.6+**（插件目标 contract `1.22`，已在 2.6.7 与 2.7.0 上验证；插件界面为简体中文）。

### 方式一：从 npm 安装（推荐）

```sh
opencode plugin add opencode-usage-statusbar@latest
```

### 方式二：从 GitHub 安装（跟随 main 分支自动更新）

```sh
opencode plugin add github:zhuabaobao123/opencode-usage-statusbar#main
```

或在全局 `opencode.json(c)` 的 `plugins` 里加入：

```jsonc
{
  "plugins": [
    "github:zhuabaobao123/opencode-usage-statusbar#main"
  ]
}
```

### 方式三：本地目录

把 `gui/` 里的 `plugin.toml`、`init.js`、`icons/` 复制到 OpenCode 全局插件目录下的任意文件夹，例如：

```text
~/.config/opencode/plugins/usage-statusbar/
├── plugin.toml
├── init.js
└── icons/
```

（Windows 上默认是 `%USERPROFILE%\.config\opencode\plugins\usage-statusbar\`；若设置了 `XDG_CONFIG_HOME`，则在 `%XDG_CONFIG_HOME%\opencode\plugins\usage-statusbar\`。）

### 启用与更新

- 首次加载时 OpenCode Desktop 会弹出启用确认（列出来源与权限），确认启用即可；也可在 **设置 → 扩展 → 插件（Settings > Extensions > Plugins）** 中查看开关与 **Reload** 按钮。
- 更新：`opencode plugin update`（或指定 `opencode plugin update opencode-usage-statusbar`）；GitHub `#main` 方式会自动跟随主分支更新。
- 卸载：`opencode plugin remove <安装时使用的包名或条目>`，并删除全局 `opencode.json(c)` 中对应的 `plugins` 项。

## 权限与隐私

- `plugin.toml` 不声明任何特权 `capabilities`。
- 只读取本地会话状态以及当前 OpenCode 服务器的会话消息，用于计算速度、Token、耗时和上下文占用；不向外部发送数据。

## 目录结构

```text
gui/
├── plugin.toml     # 插件清单（id = usage-statusbar）
├── init.js         # Window half，全部界面与统计逻辑
└── icons/          # 插件内 SVG 图标
```

## English

`opencode-usage-statusbar` is a GUI plugin for OpenCode Desktop 2.6+ that adds Codex++-style usage pills to the bottom status bar (speed, tokens/cache hit, total duration, context usage) with click-to-open detail popovers, plus a model status pill above the composer. The UI text is Simplified Chinese. Pills and popover titles use theme-aware status colors, the context popover shows a usage bar with warning/danger thresholds, and the popover tabs fill the full width.

Install from npm:

```sh
opencode plugin add opencode-usage-statusbar@latest
```

Or install from GitHub:

```sh
opencode plugin add github:zhuabaobao123/opencode-usage-statusbar#main
```

## License

MIT
