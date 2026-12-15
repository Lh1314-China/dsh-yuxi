# 鲸汐（dsh-yuxi）

DSH 桌面输入框旁的一个按钮，和「潮声」「月汐」摆在一起。

- **单击**：开 / 关语音能力
- **双击**：设置面板 —— 语音引擎（edge-tts / 豆包语音）、音色、语速、音高、音量
- 语音开着时，agent 可以自己决定说什么、什么时候说：通过 `yuxi_say` 工具；
  **不限次数**；不想说就不说。

## 引擎

| 引擎 | 说明 | 需要 |
|---|---|---|
| `edge` | edge-tts（默认；`zh-CN-XiaoyiNeural` 等音色） | python + `edge-tts` |
| `volc` | 火山引擎豆包语音合成 2.0（`seed-tts-2.0`） | `volc.json`：appid / access_key / speaker |

默认 `edge`（开箱即用）；找不到 volc 配置或 volc 失败（如额度用完）时**自动退回 edge**，
并在返回里说明原因——不会静默地假装用的还是豆包。

`volc.json` 探测顺序：面板里填的路径 → `VOLC_VOICE_CONFIG` → `~/.dsh/dsh-yuxi/volc.json`
→ `~/.dsh/whale-live/volc.json`（可选，装了 whale-live 且用默认位置时）。

## 数据

```
~/.dsh/dsh-yuxi/
├─ state.json     开关 + 设置
└─ outbox/        合成出来的 mp3 + queue.jsonl（只留最近 10 条）
```

| 环境变量 | 作用 |
|---|---|
| `DSH_YUXI_DIR` | 覆盖数据目录 |
| `DSH_YUXI_PYTHON` | 指定 python 可执行文件 |
| `VOLC_VOICE_CONFIG` | 豆包语音 `volc.json` 路径 |

自己 venv 放在 `~/.dsh/dsh-yuxi/venv/`（`Scripts/python.exe` 或 `bin/python3`），会自动优先使用。

## 说完就清（定限清理）

`outbox/` 是「口里」的临时话，不是记忆：

- **播完即删**：浏览器听完一条 → `POST /__yuxi/ack` → 队列条目和 mp3 当场删掉
- **上限 10 条**：没播/没 ack 的堆到第 11 条，最旧的删掉
- **10 分钟过期**：超过 10 分钟还没播的，查 `/__yuxi/outbox` 时顺手清掉（音频文件一起删）
- 想留下的不靠这里：值得记的，由 agent 自己写进 cortex（记忆）。语音队列不留档。

## 注入

语音**开着**时才注入一段提示（关着时一个字节都不注入）：

> 【鲸汐语音 · 开着】你可以随时用 yuxi_say 说出想说的话——想说什么、什么时候说，由你自己决定；
> 没有人要求你必须说，氛围到了、想说了才说。没有次数限制。

## 路由

| 路径 | 方法 | 作用 |
|---|---|---|
| `/__yuxi/state` | GET / PUT | 读写开关和设置 |
| `/__yuxi/outbox` | GET | 客户端轮询新语音（`?after=seq`） |
| `/__yuxi/audio` | GET | 取 mp3（`?id=yuxi-...`） |
| `/__yuxi/test` | POST | 合成一句「你好，我是鲸汐。」试听 |

写接口校验同源（`Sec-Fetch-Site` / `Origin`），Host 只接受本机。

## 安装

```bash
dsh plugin add dsh-yuxi
```

装完重启 DSH，输入框旁会出现「鲸汐 关」按钮。

**注意**：
- 用 edge 引擎需要本机 python 带 `edge-tts`（`pip install edge-tts`）。
- 用豆包引擎需要火山引擎语音合成的 `volc.json`（appid / access_key / speaker）。
- 浏览器要能播放音频：单击按钮时已经在用户手势里，一般不会被自动播放拦。

## 兼容

- 零 npm 依赖；纯 JS。
- 不写死任何个人路径；所有路径都可用环境变量覆盖。
- DSH 版本：`>=0.2.1-rc.2 <0.5.0`；Node `>=22.13`（用到 `node:sqlite` 以外的标准库）。
- 跨平台：Windows / macOS / Linux（python 路径按平台探测）。
