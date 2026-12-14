# pi-token-speed

[![License: MIT](https://img.shields.io/github/license/ErEbusE/pi-token-speed?label=license&color=blue)](./LICENSE)

一个 Pi 扩展，用于在 TUI 底部状态栏（footer）实时显示 token 生成速度（`tok/s`）和首 token 延迟（`TTFT`）。

## 功能特性

- **实时 TTFT 计时：** 测量从触发 `before_provider_request` hook 到收到首个流式内容（`text_delta`、`thinking_delta` 或 `toolcall_delta`）之间的延迟。
- **实时速度估算：** 在流式输出过程中，结合已接收字符数（`chars / 4`）与 provider 返回的输出 token 用量（若可用）估算 `tok/s`，并通过窗口加权中位数和按模型的异常值过滤进行平滑处理。
- **最终轮次指标：** 在文本轮次完成时，优先使用 provider 返回的输出 token 用量计算最终吞吐率（不可用时回退为字符数估算），并通过 `pi.appendEntry("pi-token-speed", ...)` 静默持久化到当前会话分支（不进入 LLM 上下文）。
- **会话与分支恢复：** 在 `/resume`、`pi --session`、`/reload`、`/fork` 及 `/tree` 切换分支时，从当前分支按当前模型恢复最近单次响应和最近完成的工作循环均值。
- **适配 `pi-custom-footer`（零依赖事件总线）：** 通过 Pi 的 `pi.events` 自动向 `pi-custom-footer` 注册（`statusKey: "output-speed"`、`slot: "stats"`、`order: 100`），将 `⚡<speed>tok/s TTFT<time>` 内联显示在统计行中（尚无数据时显示空闲占位符 `⚡--tok/s TTFT--`），并支持使用 `/custom-footer` 自定义插槽、顺序与配色。
- **原生状态行自动回退：** 未安装 `pi-custom-footer` 时，自动通过 Pi 原生 `ctx.ui.setStatus` 在底部状态栏独立行显示（尚无数据时保持隐藏，不额外占用一行）。
- **切换命令：** 运行 `/token-speed` 可开关所有指标的显示，或用 `/token-speed split` 切换至四个独立显示项。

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

- `/token-speed split`：本次会话切换为四个可独立移动、排序、开关的显示项。也可用 `pi --token-speed-split` 启动（临时加载：`pi -e . --token-speed-split`）。
- `/token-speed combined`：恢复默认的单项摘要。模式切换不改变总开关，不删除已有布局。新会话或重新加载时按启动参数选择模式。

## 分项模式

四项共享同一套流式事件、采样窗口和刷新计时器，不会按显示项重复采集。默认依次放在 `stats` 区，顺序为 100、110、120、130。可在 `/custom-footer ui` 中逐项调整，也可编辑 `custom-footer.json`。使用原有四槽的示例：

```json
{
  "items": {
    "pi-token-speed:rate.live": { "slot": "stats", "order": 55 },
    "pi-token-speed:rate.avg": { "slot": "right", "order": 10 },
    "pi-token-speed:ttft": { "slot": "stats", "order": 56 },
    "pi-token-speed:ttft.avg": { "slot": "status", "order": 10, "enabled": false }
  }
}
```

支持命名行的 footer 还可将任一 `slot` 改成 `"place": { "row": "performance", "side": "right" }`。不需要为每个指标单独调用 `setStatus`。分项模式只由 `rate.live` 认领原生 `output-speed`，即使隐藏它也不会把整段摘要漏到下一行。原有按 `output-speed` 键配置的路由在分项模式下只作用于这个认领项；原有按 `pi-token-speed:output-speed` 配置的规则仍只作用于默认摘要。总开关只隐藏显示，不停止统计。

### 统计口径

- `rate.live`：流式期间为最近窗口的平滑估算，并非精确的瞬时速率。样本不足时可保留上一轮结果；结束时优先显示本轮首批之后的速率。首批计数独立保存，超过 512 个采样点也不会被滑动窗口淘汰。
- `rate.avg`：本次完整工作循环内 **Σ首批后 token 数 × 1000 / Σ对应生成毫秒数**，不是各请求速度的算术平均。token 数可能使用字符估算。无可靠正增量、正时长或被异常值过滤的请求不计入。单次速率的回退值不算作均值样本。
- `ttft`：从 `before_provider_request` 到第一个非空文本、思考或工具调用增量，**不一定是第一个可见汉字**。等待时显示已用时间和 `…`，缺少起点或首个增量时显示 `--`。
- `ttft.avg`：本次工作循环各次有效请求 TTFT 的算术平均，独立计数。一批输出的请求可以贡献 TTFT 而不贡献平均速率。

工作循环从 `before_agent_start` 到 `agent_settled`，纳入以 `toolUse`、`stop` 或 `length` 结束的有效请求，排除失败尝试、TTFT 等待和本地工具执行时间。自动重试与续跑仍是同一循环。运行中有样本后显示本循环累计值；成功结束且有样本时，才保存一条 `pi-token-speed-cycle` 记录。中断、错误或无样本时恢复上一轮已完成均值。均值需要支持这两个事件的 Pi（例如 1.10.0）；较旧版本仍可显示实时速率与 TTFT。

分支切换、恢复会话或切换模型时，只恢复相同 `provider/model` 的记录。旧记录只恢复单次响应，不计入循环均值；无模型标识的记录不归到当前模型。新记录保存加权所需的总数、总时长及 TTFT 总和与样本数，不向模型发送。支持原子显示的 footer 会保留分项的完整数值及单位，空间不足时省略；原生摘要仍是单条状态。

## 原生回退与默认摘要

本扩展通过 Pi 原生 `ctx.ui.setStatus("output-speed", text)` 输出纯文本指标：

- **配合 `pi-custom-footer` 使用默认摘要时**：扩展会在启动及 `custom-footer:ready` 时自动注册 `id: "pi-token-speed:output-speed"` 并绑定 `statusKey: "output-speed"`，默认以 `dim` 样式内联展示在 `stats` 统计区末尾（`order: 100`，位于内置项 `context(70)` 之后）；当前分支尚无数据时显示空闲占位符 `⚡--tok/s TTFT--`，运行 `/token-speed` 关闭时一并清除占位符并隐藏。你也可以通过 `/custom-footer ui` 或 `custom-footer.json` 的 `items` 调整其插槽、与内置项混排的顺序或配色。
- **未安装 `pi-custom-footer` 时**：事件总线广播为无副作用空操作，指标会自动回退到 Pi 原生页脚的扩展状态行显示，无数据时默认隐藏以避免额外占用底部行。
