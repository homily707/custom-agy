# Custom AGY

极简、低侵入的 Antigravity Desktop 界面增强插件：

- **悬停模型快选 & Effort 栏**：保留原生模型按钮；鼠标悬停在模型按钮上 ~150ms 弹出按主名去重的模型列表（含 Orchestrator 子菜单）与底部独立 Effort 切换栏；点击 Effort 选项后悬浮框自动收起。
- **上下文环形指示器 & 额度浮卡**：输入框内嵌上下文占用环形指示器，悬停展示上下文详情与各额度组 5h / 周额度剩余、消耗预测及等效 USD 金额估算。
- **对话框统计热区 & 侧边栏明细**：输入框底部单热区展示 `轮次 / 步骤 · 去首响 tok/s` 与 `总 token · 命中率`；点击弹出右侧窄栏查看按轮次折叠的核心统计，支持一键展开占据整个主对话框查看完整明细表。
- **全消息会话标题（可选，自定义 Provider）**：当存在 `~/.gemini/config/custom-agy.json` 且开启 `sessionTitle.enabled` 时，后台根据全部历史用户消息异步生成/更新会话标题，自动防抖并取消过期请求，且不覆盖用户手动重命名的标题。
- **前置条件**：需要通过已开启本地 loopback 调试端口的方式启动 Antigravity（例如 `~/Applications/Antigravity (Dashboard).app`）。

## 可选配置（支持 App 内 UI 修改或编辑 `~/.gemini/config/custom-agy.json`）

点击输入框底部统计热区打开右侧统计栏后，点击右上角齿轮按钮（**会话标题设置**）即可在 Antigravity App 内直接开关、配置 Provider / Base URL / Model / API Key（前端不回传完整明文密钥，留空保存可保留原 Key），并支持一键**重生成当前标题**。

也可以直接编辑 `~/.gemini/config/custom-agy.json`：

```json
{
  "sessionTitle": {
    "enabled": true,
    "provider": "openai",
    "baseUrl": "https://api.deepseek.com/v1",
    "apiKey": "sk-...",
    "model": "deepseek-chat"
  }
}
```

支持 `provider` 为 `"openai"`（OpenAI-compatible `/chat/completions`）或 `"anthropic"`（`/messages`）；修改配置后无需重启 sidecar，约 5 秒内自动热加载生效。

## 安装与卸载

```bash
# 安装（软链接方式，修改源码重启/重载即生效）
ln -s /Users/lmh/code/homily707/custom-agy/custom-agy ~/.gemini/config/plugins/custom-agy

# 卸载
rm ~/.gemini/config/plugins/custom-agy
```
