# Omni-Learn (v3.1.0)

**白盒扎实、顺人性的全能深度学习工作台插件（Antigravity Plugin + MCP App + Skill）**

告别「看懂即忘」「术语空降看不懂」「纯聊天追问几轮就迷路」「传统背卡堆满逾期让人弃坑」——Omni-Learn 把**完整多父知识依赖网（ELK DAG）**、**统一概念身份与四态记忆账本**、**平实说明书级白盒教学与图文双编码**、**划词多引用调用栈（速解 / 深挖 / 批量引用并自动补图）**、**全视图 `Ctrl+F` 悬浮搜索**与**温和遗忘曲线及离线讲义导出**整合进一个清爽克制的双栏工作台。

---

## 核心特性（v3.1.0）

1. **多父原子知识依赖网（ELK DAG + 零碰撞走廊路由）**
   * 支持自顶向下构建完整多父原子依赖图，自动复用共享底层概念 `conceptId`；
   * 服务端 ELK 分层布局配合零碰撞走廊与平滑三次贝塞尔连线，保留全部跨层真实依赖边；
   * 原生 SVG `viewBox` 矢量无限画布（25%–400% 锐利缩放、悬停双向聚光灯、单链隔离、横/竖排切换、隐稳固桥接、缩略导航小地图与全屏模式）。
2. **统一概念身份与四态实时判定 + AI 全量画像规划**
   * 四态实时着色（⚪ 未学 / 🟡 浅学 / 🔴 待复习 / 🟢 稳固），支持在图上直接校准状态（原地无闪烁更新）；
   * 点击「问问 AI 推荐怎么学」触发冻结快照分页诊断，在图上点亮可执行学习路径。
3. **全视图 `Ctrl+F`（`Cmd+F`）悬浮搜索条**
   * 无常驻搜索框遮挡画布；在学习页、依赖图（含全屏）、清单视图与复习题库任意处按 `Ctrl+F` 即可唤起悬浮搜索条，支持 `k / N` 计数、`Enter / Shift+Enter / ↑ / ↓` 循环跳转、复习题库命中折叠答案自动展开、`Esc` 无损还原。
4. **先正文讲透、再配清晰结构图 + 易混概念对照表**
   * 先行词表交代首次出现的基础词汇；正文推导拆分为清晰步骤卡片，配合分步 `<svg>` 结构图与多维对照表（`contrastTable`）；
   * 划词支持单处旁白速解、独立白盒深挖与多处批量引用，并在学习中自动发现漏列前置补入依赖图。
5. **30 秒微输出通关 + 真实题库复习 + 离线讲义导出**
   * 仅收录成对编写的真实闪卡与真实错题（绝不合成模板假题）；四个复习标签实时显示准确计数，只读清单与单卡重测分离；
   * 支持悬浮学习记录抽屉、本地 `.pdf` / `.docx` / `.pptx` / `.md` / 代码目录精读，以及精简速查 / 完整图解双版式可打印 HTML/PDF 讲义导出。

---

## 目录结构

```text
omni-learn/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # MCP App 服务配置（默认数据落盘到 ~/.omni-learn）
├── package.json                # Node 依赖与构建/测试脚本
├── mcp-server/                 # v3 事务持久化、MCP Server、ELK DAG 布局、讲义导出与单测
│   ├── server.mjs
│   ├── store.mjs
│   ├── dag-layout.mjs
│   ├── exporter.mjs
│   ├── doc-bridge.mjs
│   └── tests/
├── ui/                         # 单文件自包含 MCP App 前端工作台与 SVG 矢量画布引擎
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
   * 「我想系统搞懂分布式共识算法，请先拆出完整原子知识依赖网」
   * 「打开 Omni-Learn 工作台，结合我的档案推荐下一步怎么学」
   * 「用原件精读模式带我吃透这篇本地论文，然后做模拟答辩压测」

### 方式二：仅使用 Skill（任意支持 Agent Skills 的客户端）

将 `skills/omni-learn/` 复制到客户端的 skills 目录即可使用全部教学流程与 `scripts/review_tracker.py` / `scripts/extract_doc.py` 命令行工具。

### 自定义科目设定档（可选 `profile.md`）

在任意科目目录（例如 `~/.omni-learn/my-subject/profile.md`）中写入该学科专属的理论视角、原著范围、零比喻禁令或分析框架，每次开课时工作台都会自动读取并最高优先级遵守。

---

## 本地开发与验证

```bash
# 重新打包单文件 MCP App UI
npm run build:ui

# 运行 Node 单元测试（事务持久化、遗忘曲线、ELK 零碰撞 DAG、画布引擎与 MCP 协议）
npm test

# 运行 Python 文档提取与档案跟踪测试
python -m unittest discover -s skills/omni-learn/tests -p "test_*.py" -v
```

## License

MIT
