# pi-token-speed

一个 Pi 扩展，用于在 TUI 底部状态栏（footer）实时显示 token 生成速度（`tok/s`）和首 token 延迟（`TTFT`）。

## 功能特性

- **实时 TTFT 计时：** 测量从触发 `before_provider_request` hook 到收到首个流式内容（`text_delta`、`thinking_delta` 或 `toolcall_delta`）之间的延迟。
- **实时速度估算：** 在流式输出过程中，结合已接收字符数（`chars / 4`）与 provider 返回的输出 token 用量（若可用）估算 `tok/s`，并通过窗口加权中位数和按模型的异常值过滤进行平滑处理。
- **最终轮次指标：** 在文本轮次完成时，优先使用 provider 返回的输出 token 用量计算最终吞吐率（不可用时回退为字符数估算）。
- **内联底部状态栏集成：** 替换默认的 Pi footer，将 `⚡<speed>tok/s TTFT<time>` 合并到标准统计信息中；速度和 TTFT 沿用统计项样式，并使用统一的项目间距。统计信息超出终端宽度时按原顺序换行，尽量完整保留；模型名和思考等级显示在最后一行右侧。
- **切换命令：** 运行 `/speed-footer` 可在内联速度 footer 与 Pi 内置 footer 之间切换。

## 环境要求

- Node.js `>=22.19.0`
- Pi coding agent（`@earendil-works/pi-coding-agent`、`@earendil-works/pi-ai`、`@earendil-works/pi-tui`）

## 使用方法

在仓库根目录下执行：

- **单次加载：**
  ```sh
  pi -e .
  ```
- **持久化安装：**
  ```sh
  pi install .
  ```

如果在 Pi 会话运行期间安装或更新了此扩展，请在 Pi 中运行 `/reload` 重新加载扩展。

## 测试与检查

项目使用 Node.js 内置测试运行器，不需要额外安装测试依赖：

```sh
npm test       # 运行测试目录中的单元测试
npm run check  # 检查扩展和速度计算模块的语法
```

当前测试集中在独立的速度计算逻辑；Pi 运行时依赖由宿主 Pi 提供。

## 命令

- `/speed-footer` — 在 Pi 底部统计行中切换输出速度和 TTFT 的显示，或恢复为 Pi 内置的 footer。

## 说明

由于 Pi 的标准统计行由 footer 组件管理，本扩展通过 `ctx.ui.setFooter` 安装自定义 footer，并复现内置统计布局。统计项超宽时会换行，保持原有顺序；模型名和思考等级靠右显示在最后一行。若终端窄到无法同时容纳最后一项统计和模型信息，会优先保留统计，模型信息可能被截短。其他扩展状态仍显示在独立行。
