# Custom AGY

极简、低侵入的 Antigravity Desktop 界面增强插件：

- **悬停模型快选 & Effort 栏**：保留原生模型按钮；鼠标悬停在模型按钮上 ~150ms 弹出按主名去重的模型列表（含 Orchestrator 子菜单）与底部独立 Effort 切换栏。
- **上下文环形指示器 & 额度浮卡**：输入框内嵌上下文占用环形指示器，悬停展示上下文详情与各额度组 5h / 周额度剩余、消耗预测及等效 USD 金额估算。
- **对话框统计热区 & 侧边栏明细**：输入框底部单热区展示 `轮次 / 步骤 · 去首响 tok/s` 与 `总 token · 命中率`；点击弹出右侧窄栏查看按轮次折叠的核心统计，支持一键展开占据整个主对话框查看完整明细表。
- **前置条件**：需要通过已开启本地 loopback 调试端口的方式启动 Antigravity（例如 `~/Applications/Antigravity (Dashboard).app`）。

## 安装与卸载

```bash
# 安装（软链接方式，修改源码重启/重载即生效）
ln -s /Users/lmh/code/homily707/custom-agy/custom-agy ~/.gemini/config/plugins/custom-agy

# 卸载
rm ~/.gemini/config/plugins/custom-agy
```
