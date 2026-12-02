# pi-token-speed

<p align="center">
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/ErEbusE/pi-token-speed?label=license&color=blue"></a>
  <img alt="Node >= 22.19.0" src="https://img.shields.io/badge/node-%3E%3D22.19.0-brightgreen">
</p>

一个 Pi 扩展，用于在 TUI 底部状态栏（footer）实时显示 token 生成速度（`tok/s`）和首 token 延迟（`TTFT`）。

## 功能特性

- **实时 TTFT 计时：** 测量从触发 `before_provider_request` hook 到收到首个流式内容（`text_delta`、`thinking_delta` 或 `toolcall_delta`）之间的延迟。
- **实时速度估算：** 在流式输出过程中，结合已接收字符数（`chars / 4`）与 provider 返回的输出 token 用量（若可用）估算 `tok/s`，并通过窗口加权中位数和按模型的异常值过滤进行平滑处理。
- **最终轮次指标：** 在文本轮次完成时，优先使用 provider 返回的输出 token 用量计算最终吞吐率（不可用时回退为字符数估算），并通过 `pi.appendEntry("pi-token-speed", ...)` 静默持久化到当前会话分支（不进入 LLM 上下文）。
- **会话与分支恢复：** 在 `/resume`、`pi --session`、`/reload`、`/fork` 及 `/tree` 切换分支时，自动从当前分支恢复最近一轮的速度与 TTFT。
- **适配 `pi-custom-footer`（零依赖事件总线）：** 通过 Pi 的 `pi.events` 自动向 `pi-custom-footer` 注册（`statusKey: "output-speed"`、`slot: "stats"`、`order: 100`），将 `⚡<speed>tok/s TTFT<time>` 内联显示在统计行中（尚无数据时显示空闲占位符 `⚡--tok/s TTFT--`），并支持使用 `/custom-footer` 自定义插槽、顺序与配色。
- **原生状态行自动回退：** 未安装 `pi-custom-footer` 时，自动通过 Pi 原生 `ctx.ui.setStatus` 在底部状态栏独立行显示（尚无数据时保持隐藏，不额外占用一行）。
- **切换命令：** 运行 `/token-speed` 可开关输出速度与 TTFT 的状态显示。

## 环境要求

- Node.js `>=22.19.0`
- Pi coding agent（`@earendil-works/pi-coding-agent`）
- 可选：`pi-custom-footer`（安装后自动内联到统计行）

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
npm test       # 运行 test 目录中的单元测试
npm run check  # 检查扩展语法
```

测试覆盖核心速度估算算法、与 `pi-custom-footer` 的事件总线集成、原生状态行回退行为及命令开关逻辑。

## 命令

- `/token-speed` — 开启或关闭底部状态栏中的输出速度与 TTFT 显示。

## 说明

本扩展通过 Pi 原生 `ctx.ui.setStatus("output-speed", text)` 输出纯文本指标：

- **配合 `pi-custom-footer` 使用时**：扩展会在启动及 `custom-footer:ready` 时自动注册 `id: "pi-token-speed:output-speed"` 并绑定 `statusKey: "output-speed"`，默认以 `dim` 样式内联展示在 `stats` 统计区末尾（`order: 100`，位于内置项 `context(70)` 之后）；当前分支尚无数据时显示空闲占位符 `⚡--tok/s TTFT--`，运行 `/token-speed` 关闭时一并清除占位符并隐藏。你也可以通过 `/custom-footer ui` 或 `custom-footer.json` 的 `items` 调整其插槽、与内置项混排的顺序或配色。
- **未安装 `pi-custom-footer` 时**：事件总线广播为无副作用空操作，指标会自动回退到 Pi 原生页脚的扩展状态行显示，无数据时默认隐藏以避免额外占用底部行。
