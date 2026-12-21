# pi-freehand

[English](README.md) · **简体中文**

在 [Pi](https://github.com/earendil-works/pi) 中复刻微软的 [Freehand](https://github.com/microsoft/FreeHand)（[论文](https://arxiv.org/abs/2612.02442)）模式。

只给模型约 120 词的通用极简系统提示、Pi 原生 `bash` 工具、可追加编辑的 `transcript.jsonl`，以及直接附在工具结果末尾、拆分缓存读写的极简 `[m]` 状态行，默认关闭自动压缩。

> 适合前沿大模型。用小模型时可以随时按 `Ctrl+Alt+F` 或输入 `/freehand off` 切回普通 Pi 模式。

## 安装

```bash
pi install npm:pi-freehand
```

临时试用一次：

```bash
pi -e ./pi-freehand
```

## 使用

### 启动参数与快捷键

```bash
pi --freehand      # 启动时开启 Freehand 模式
pi --no-freehand   # 启动时保持普通 Pi 模式
```

- `Ctrl+Alt+F` — 切换 Freehand 模式开关

### 命令

| 命令 | 说明 |
|---|---|
| `/freehand` | 切换 Freehand 模式开关 |
| `/freehand on` / `off` | 开启或关闭 Freehand 模式 |
| `/freehand status` | 查看模式、工具、transcript 路径、当前 `[m]` Meter、缓存命中率与费用 |
| `/freehand inspect` | 查看 `transcript.jsonl` 当前生效的上下文条目 |
| `/freehand edit` | 在编辑器里手动修改 `transcript.jsonl` |
| `/freehand revert` | 回滚到上一次被 API 接受的上下文快照 |
| `/freehand reset` | 重置 `transcript.jsonl` 为 Pi 当前分支原始记录 |
| `/freehand compact [off\|overflow\|on]` | 设置自动压缩策略 |
| `/freehand bar [on\|off]` | 开关底部 Freehand 状态栏 |
| `/freehand prompt` | 查看当前生效的系统提示词 |

### 本地图片

Freehand 接受通过路径添加的图片后，会在会话的 `.state/images/` 目录中保存副本。`transcript.jsonl` 的图片块中仅增加 `snapshot` 引用，不写入图片数据。编辑其他文字时请保留此引用。要查看更新后的图片，请用相同路径追加新条目。

从模型上下文中移除图片不会删除磁盘上的副本。副本随会话保留，供恢复会话和回滚时使用。删除对应的 Freehand 会话目录即可删除这些副本。Freehand 不会打开已移除的图片。如果旧会话中的图片在保存副本前就已被隐藏，撤销该编辑时会显示占位符，不会加载同一路径下的新文件。

## 配置

在 `~/.pi/agent/settings.json`（或受信任项目的 `.pi/settings.json`）里添加 `"pi-freehand"`：

```json
{
  "pi-freehand": {
    "enabledByDefault": true,
    "bashTimeoutSeconds": 120,
    "statusLine": true,
    "autoCompaction": "off",
    "showBar": true,
    "includeProjectContext": false,
    "extraTools": []
  }
}
```

- `enabledByDefault`：新会话默认开启 Freehand（`true`）
- `bashTimeoutSeconds`：模型未传 `timeout` 时的默认秒数（`120`，`0` 用 Pi 默认）
- `statusLine`：每轮是否追加极简 `[m]` Meter（`true`）
- `autoCompaction`：`"off"` | `"overflow"` | `"on"`（默认 `"off"`）
- `showBar`：开启时用 Freehand 英文底部栏替换原有底部栏（`true`，兼容旧键 `showWidget`）
- `includeProjectContext`：是否把 `AGENTS.md` 等项目上下文拼进提示词（`false`）
- `extraTools`：除 `bash` 外额外保留的工具名列表（`[]`）

## 开发

```bash
npm install
npm run check
```

## License

[MIT](LICENSE)
