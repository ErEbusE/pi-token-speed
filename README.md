# pi-token-speed

[![License: MIT](https://img.shields.io/github/license/ErEbusE/pi-token-speed?label=license&color=blue)](./LICENSE)

面向 Pi Coding Agent 的扩展，在底部状态栏（footer）实时显示输出速率（`tok/s`）、首 token 延迟（`TTFT`）以及单轮完整工作循环的均值指标。

```text
# 默认摘要模式（单项）
⚡64.2tok/s TTFT320ms

# 分项模式（--token-speed-split 或 /token-speed split，配合 pi-custom-footer 可分别排版）
⚡64.2tok/s  Avg58.0tok/s  TTFT320ms  AvgTTFT410ms
```

---

## 核心特性

- **实时 TTFT 与平滑速率**：从 `before_provider_request` 计时至首个流式增量；流式期间结合 `chars / 4` 与 provider 用量，经窗口加权中位数与按模型异常值门限平滑估算 `tok/s`。
- **长响应准确统计**：独立保留首批 token 计数，超过 512 个采样点滚动窗口后仍准确计算最终与平均速率。
- **单轮工作循环均值**：统计从 `before_agent_start` 到 `agent_settled` 完整工作循环内的加权平均速率与平均 TTFT（包含工具调用与重试轮次，排除本地工具执行与等待耗时）。
- **默认摘要 & 四项独立模式**：默认输出单项摘要；可选开启分项模式，4 项共享一次采集与快照，可逐项移动、排序与开关。
- **按模型会话恢复**：通过 `pi.appendEntry` 静默持久化到当前会话分支（不进入 LLM 上下文），在 `/resume`、`pi --session`、`/reload`、`/fork`、`/tree` 及切换模型时按 `provider/model` 精准恢复。
- **零依赖兼容**：安装 [pi-custom-footer](https://github.com/ErEbusE/pi-custom-footer) 时通过 `pi.events` 自动内联到页脚；未安装时自动回退至 Pi 原生 `ctx.ui.setStatus` 状态行（无数据时隐藏，不额外占位）。

---

## 安装与环境要求

- **Node.js**：`>= 22.19.0`
- **Pi Coding Agent**：`@earendil-works/pi-coding-agent`（推荐 `>= 1.10.0` 以启用工作循环均值；较旧版本仍正常显示实时速率与 TTFT）
- **可选**：[pi-custom-footer](https://github.com/ErEbusE/pi-custom-footer)（内联展示与分项独立排版）

```sh
# 从 GitHub 安装（推荐）
pi install https://github.com/ErEbusE/pi-token-speed

# 或在本地克隆后试用 / 安装
pi -e .
pi install .

# 启动时直接开启分项模式
pi --token-speed-split
```

在运行中的 Pi 会话安装或更新后，执行 `/reload` 立即生效。

---

## 命令与启动参数

`/token-speed` 支持子命令自动补全（`split` / `combined`）：

| 命令 / 参数 | 说明 |
| :--- | :--- |
| `/token-speed` | 开关所有指标显示（仅隐藏显示，不停止后台统计） |
| `/token-speed split` | 当前会话切换为 4 个独立显示项 |
| `/token-speed combined` | 当前会话恢复为默认的单项摘要 |
| `pi --token-speed-split` | 启动参数：默认以分项模式运行（新会话或 `/reload` 按此参数决定初始模式） |

模式切换不改变总开关状态，也不会清除已有页脚布局配置。

---

## 与 `pi-custom-footer` 配合及分项模式

### 默认摘要模式

自动注册 `id: "pi-token-speed:output-speed"`（绑定 `statusKey: "output-speed"`、`slot: "stats"`、`order: 100`），尚无数据时在 `pi-custom-footer` 中显示 `⚡--tok/s TTFT--`，在原生回退模式下保持隐藏。

### 分项模式指标速查

四项共享同一套事件监听、采样窗口、刷新计时器与快照，均默认设置 `truncate: false`（窄屏放不下时整体省略，不截断数值与单位），默认位于 `stats` 槽：

| 注册 ID | 默认 `order` | 示例输出 | 绑定 `statusKey` | 说明 |
| :--- | :---: | :--- | :---: | :--- |
| `pi-token-speed:rate.live` | `100` | `⚡64.2tok/s` | `output-speed` | 流式实时平滑估算；结束时优先显示本轮首批后速率 |
| `pi-token-speed:rate.avg` | `110` | `Avg58.0tok/s` | — | 本次完整工作循环加权平均速率 |
| `pi-token-speed:ttft` | `120` | `TTFT320ms` | — | 最近请求首 token 延迟（等待时显示 `…`，缺失时显示 `--`） |
| `pi-token-speed:ttft.avg` | `130` | `AvgTTFT410ms` | — | 本次完整工作循环平均 TTFT |

> 仅 `rate.live` 认领原生 `output-speed`，即使隐藏它也不会把默认摘要漏到原生状态行。原有针对 `output-speed` 的配置在分项模式下仅作用于 `rate.live`；针对 `pi-token-speed:output-speed` 的配置仍仅作用于默认摘要模式。

在 `custom-footer.json` 中自定义布局（若使用支持命名行的 `pi-custom-footer`，可将任意 `slot` 换为 `"place": { "row": "performance", "side": "right" }`）：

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

---

## 统计口径与持久化

- **`rate.live`**：流式阶段为最近窗口平滑估算，样本不足时可暂留上一轮速率；轮次结束时优先使用本轮首批之后的真实生成速率，首批计数独立保存，不受 512 点滑动窗口影响。
- **`rate.avg`**：单轮完整工作循环内的加权平均，公式为 **Σ首批后 token 数 × 1000 / Σ对应生成毫秒数**（非各次请求速率的算术平均）。无可靠正增量/正时长、异常值过滤或回退估算的请求不计入均值样本。
- **`ttft` / `ttft.avg`**：测量 `before_provider_request` 到首个非空 `text_delta`、`thinking_delta` 或 `toolcall_delta` 的耗时（**未必是第一个可见正文字符**）。`ttft.avg` 独立按有效请求数取算术平均，单批输出的请求可贡献 TTFT 而不影响 `rate.avg`。
- **完整工作循环范围**：覆盖 `before_agent_start` 至 `agent_settled` 之间所有以 `toolUse`、`stop`、`length` 结束的有效 LLM 请求（含自动重试与续跑），使用统一单调时钟计时至 `message_end`，排除失败尝试、TTFT 等待及本地工具执行时间。
- **持久化与恢复**：
  - 单次完成文本响应写入 `pi-token-speed`；工作循环仅在成功结束（`completed` 且未中断）且存在有效样本时写入 `pi-token-speed-cycle`，中断或报错时自动恢复上一轮已完成均值。
  - 恢复会话、切换分支或切换模型时严格按 `provider/model` 匹配；旧版 v1 记录仅恢复单次响应而不伪造循环均值，无模型标识的记录不归属给当前模型。

---

## 开发与测试

使用 Node.js 内置测试运行器，无需安装额外依赖：

```sh
npm test       # 运行单元测试（覆盖估算算法、分项模式、长响应、工作循环均值、按模型恢复与回退逻辑）
npm run check  # 检查语法
```
