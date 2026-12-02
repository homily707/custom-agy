# Hover Model Picker

极简、低侵入的 Antigravity Desktop 模型快选插件：

- **保留原生模型按钮**：左键点击照常打开原生菜单作为兜底，不隐藏或改写原生按钮。
- **悬停弹出极简浮层**：鼠标悬停在模型按钮上 ~150ms 后，在上方弹出按模型主名去重的列表；点击模型自动继承当前 Effort 档位（无对应档位时自动降级到 High/Medium/Low）。
- **独立底部 Effort 栏**：选完模型后浮层保持打开，可直接在最底部一行点击切换 `Low / Med / High / XHigh` 等档位；鼠标移出浮层后自动关闭。
- **前置条件**：需要通过已开启本地 loopback 调试端口的方式启动 Antigravity（例如 `~/Applications/Antigravity (Dashboard).app`）。

## 安装与卸载

```bash
# 安装（软链接方式，修改源码重启/重载即生效）
ln -s /Users/lmh/code/homily707/custom-agy/hover-model-picker ~/.gemini/config/plugins/hover-model-picker

# 卸载
rm ~/.gemini/config/plugins/hover-model-picker
```
