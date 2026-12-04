# Omni-Learn (v1.5.0)

**白盒扎实、顺人性的全能深度学习工作台插件（Antigravity Plugin + MCP App + Skill）**

告别「看懂即忘」「术语空降看不懂」「纯聊天追问几轮就迷路」「传统背卡堆满逾期让人弃坑」——Omni-Learn 把**严谨平实的说明书级白盒教学**、**图文双编码记忆**、**划词调用栈（速解 / 深挖）**与**低阻力防偷懒输出和温和遗忘曲线**整合进一个清爽的双栏工作台。

---

## 核心特性（v1.5.0）

1. **先列学习阶梯（`roadmap`），由你选起点**
   * 新开复杂大主题时，先按依赖关系由底层到顶层列出完整学习阶梯，自动标绿本地档案中已掌握的层级，点选「从这层开始学」直达最需要补的那一步。
2. **先行词表 + 平实说明书语风（零空降生词）**
   * 每节开篇用 `prereqTerms` 一句话先交代本节首次用到的底层词汇；正文采用平实、精准、无跳步的说明书推导（严禁爽文腔、电报缩写与替代性比喻），支持在科目专属 `profile.md` 中自定义理论立场、分析方法与**严格零比喻模式**。
3. **先正文讲透、再配清晰结构图 + 易混概念对照表**
   * 默认先顺畅读懂文字机制，再通过可分步演进的 `<svg>` 结构图锁死记忆（一键可切换「置顶对照」）；遇到相近概念或流派区分时自动呈现多维对照表（`contrastTable`）。
4. **长段划词调用栈：原地「旁白速解」与「追根深挖」**
   * 支持划选任意短词或整段文字（最多 1200 字），气泡精准贴在首行正上方、不跳滚动条：
     * **💬 旁白速解**：不打断主线，原地弹出紧凑小卡片 3–5 句大白话讲透；
     * **🔎 追根深挖**：单开一节完整白盒深挖页并挂载顶部面包屑，学透一键弹回上一层；
     * **本地 0 Token 自动同步**：AI 落盘新深挖页或新旁白后，右侧工作台自动秒级刷新切入，无需手动重开。
5. **治懒双闭环：30 秒微输出通关 + 开课前 60 秒轻热身**
   * **30 秒微输出通关关**：每课底部内嵌 1 道极低启动阻力的小输出（一句话拆解 / 抓虫挑错 / 条件变式），通过才升熟练度；提供诚实的「先记欠账，稍后再补」退路（不升熟练度并标为待验证）。
   * **开课前 60 秒轻热身 + 今日轻刷 3 张 + 温和遗忘曲线**：把复习无缝嵌进开课前 2–3 张关联热身卡；采用无上限动态稳定度与 Orbit 温和回退算法，老熟卡遗忘不再暴力清零。
6. **XMind 级多级思维导图 & 知识大纲**
   * 支持任意深度的多级学科知识树；独立无限画布引擎支持左键防选字拖拽、鼠标指针中心滚轮缩放（30%–250%）、分支折叠/展开保持视角、点击节点原地浮卡与 **真 100% 视口全屏交互**。
7. **原著 / 论文 / PPT / 源码划词精读 & 离线讲义导出**
   * 顶栏「📄 精读」入口支持直接粘贴段落或载入本地 `.pdf` / `.docx` / `.pptx` / `.md` / 代码目录切片精读；复习区支持 0 耗额离线刷卡、错题隔离与双版式（精简速查 / 完整图解）可打印 HTML/PDF 讲义导出。

---

## 目录结构

```text
omni-learn/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # MCP App 服务配置（默认数据落盘到 ~/.omni-learn）
├── package.json                # Node 依赖与构建/测试脚本
├── mcp-server/                 # 零耗额持久化引擎、MCP Server、导图生成、讲义导出与单测
│   ├── server.mjs
│   ├── store.mjs
│   ├── summary-map.mjs
│   ├── exporter.mjs
│   ├── doc-bridge.mjs
│   └── tests/
├── ui/                         # 单文件自包含 MCP App 前端工作台与无限画布引擎
│   ├── src/
│   ├── build.mjs
│   └── dist/app.html
└── skills/omni-learn/          # 通用白盒学习教练 Skill、分场景手册与 Python 工具脚本
    ├── SKILL.md
    ├── references/
    ├── scripts/
    └── tests/
```

---

## 快速安装与使用

### 方式一：作为 Antigravity 完整插件安装（推荐，含右侧工作台）

1. 将本仓库克隆到你的 Antigravity 插件目录（例如 `~/.gemini/config/plugins/omni-learn`）：
   ```bash
   git clone https://github.com/xxuxiaoo/omni-learn.git ~/.gemini/config/plugins/omni-learn
   cd ~/.gemini/config/plugins/omni-learn
   npm install
   npm run build:ui
   ```
2. 默认学习档案存放在 `~/.omni-learn/<subject-slug>/`。如需自定义目录，可在环境变量或 `mcp_config.json` 的 `env` 中设置 `OMNI_LEARN_HOME`。
3. 启用插件后，直接在对话中说：
   * 「我想系统学习分布式共识算法，先给我列一条学习阶梯」
   * 「教教我 HTTP/2 多路复用的底层机制」
   * 「帮我用精读模式吃透这篇本地论文，然后做模拟答辩压测」

### 方式二：仅使用 Skill（任意支持 Agent Skills 的客户端）

将 `skills/omni-learn/` 复制到客户端的 skills 目录即可使用全部教学流程与 `scripts/review_tracker.py` / `scripts/extract_doc.py` 命令行工具。

### 自定义科目设定档（可选 `profile.md`）

在任意科目目录（例如 `~/.omni-learn/my-subject/profile.md`）中写入该学科专属的理论视角、原著范围、零比喻禁令或分析框架，每次开课时工作台都会自动读取并最高优先级遵守。

---

## 本地开发与验证

```bash
# 重新打包单文件 MCP App UI
npm run build:ui

# 运行 Node 单元测试（持久化、遗忘曲线、学习阶梯、微输出、画布数学与 MCP 协议）
npm test

# 运行 Python 文档提取与档案跟踪测试
python -m unittest discover -s skills/omni-learn/tests -p "test_*.py" -v

# 运行真实无头 Chrome 端到端 UI 交互测试（需本机安装 Google Chrome）
node mcp-server/tests/browser-ui-check.mjs
```

---

## License

MIT License — 详见 [LICENSE](./LICENSE)。
