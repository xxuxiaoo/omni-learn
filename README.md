# Omni-Learn

> 一个轻松上头、集百家之长的通用 AI 可视化深度学习与评审答辩 Agent Skill（零强制第三方依赖，适配 Antigravity / Claude Code / Codex CLI / Cursor）。

**Omni-Learn** 将 **Vibe Learning 轻巧分步白板图**、**大白话直觉与费曼检验**、**苏格拉底单问驱动**、**科目级专属设定档（`profile.md`）**、**立足原件防幻觉**与 **0–5 级错题间隔重复**融为单一按需触发的 Skill，覆盖从“1 分钟看懂一个概念”到“精读原著、消化长篇技术课、吃透本地论文/代码并完成评委模拟答辩、持续间隔复习”的完整学习闭环。

---

## 核心特性

### 1. 轻快、不累、越学越上头的教学内核
- **轻巧分步白板图（Vibe-Learning 级）**：遵循 [visual-whiteboard.md](./references/visual-whiteboard.md)，用 3–6 个核心元素和 `data-step` 逐步翻页 SVG + 黄色聚焦环（支持 `← / →` 键盘切换）或单滑块动态模拟器一眼讲清机制，拒绝“20 节点高压蜘蛛网”和“文字灰框假图表”。
- **先看懂一个抓手，拒绝文字墙与免责官腔**：遇到宏大新学科直接用生动例子 + 1 张清爽白板讲透第 1 个核心视角，绝不先倒 1500 字百科综述，也不乱堆免责声明。
- **科目专属设定档（`profile.md`）**：每个科目目录支持可选的 `profile.md`（自定义该科目的理论口径、流派划界、必读原著与个人教学偏好），开课前由 `review_tracker.py` 自动检测并最高优先级加载，通用 Skill 与个人定制彻底解耦。
- **苏格拉底单问 + 费曼双图纠偏**：每轮只抛 **1 个**具体好答的小问题；复述检验时可并排对比“你当前理解的模型”与“修正后的完整模型”。
- **立足原件防幻觉**：内置零依赖提取脚本，直接解析本地 `.docx` / `.pptx` / `.md` / 源码目录（有 PyMuPDF/pypdf 时支持 `.pdf`）。
- **0–5 级掌握度与轻量间隔重复**：按掌握度自动排期（`0 / 1 / 1 / 3 / 7 / 14–30` 天），自动维护 `00-map.md`、`01-plan.md`、`02-mistakes.md` 并支持导出零 CDN 可打印 HTML 讲义。

### 2. 五种通用学习模式（按需加载，不占多余上下文）

| 模式 | 适用场景 | 对应手册 |
| --- | --- | --- |
| **A. 速问与分步白板** | 1 分钟搞懂单个概念、原理、差异对比 | [SKILL.md](./SKILL.md) + [visual-whiteboard.md](./references/visual-whiteboard.md) |
| **B. 经典原典与理论精读** | 哲学、社科、历史、经管、法学等理论体系与原著 | [mode-theory.md](./references/mode-theory.md) |
| **C. 技术课程与实战消化** | 系统原理、编程框架、网络协议、课程笔记、长篇技术文章与代码排错 | [mode-tech-practice.md](./references/mode-tech-practice.md) |
| **D. 项目/论文反向吃透与答辩压测** | 吃透本地论文/PPT/源码，三向对照定位盲区，三轮评委模拟追问与 30 秒话术打磨 | [mode-project-defense.md](./references/mode-project-defense.md) |
| **E. 计划、进度与间隔复习** | 轻量里程碑、0–5 级掌握度、到期复习队列与可打印讲义导出 | [study-memory.md](./references/study-memory.md) |

### 3. 零强制依赖脚本工具箱（Python 3.9+ 标准库）
- `scripts/extract_doc.py`：纯标准库解析 `.docx`（标题/正文/表格，自动去重 TOC）、`.pptx`（按页码数值排序 + 演讲者备注）、`.md` / `.tex` / 常见语言源码符号大纲与目录清单；若环境安装了 `pymupdf`（`fitz`）或 `pypdf` 则自动支持 `.pdf`。
- `scripts/review_tracker.py`：原子写入 `state.json`，自动检测各科目 `profile.md` 并同步生成 `00-map.md`、`01-plan.md`、`02-mistakes.md`，支持一键导出零外部 CDN、可直接 `Ctrl+P` 打印为 PDF 的 `<slug>-study-pack.html`。

---

## 目录结构

```text
omni-learn/
├── SKILL.md                          # 核心入口、教学规则与五模式路由
├── references/
│   ├── visual-whiteboard.md          # 轻巧分步白板 SVG、单滑块模拟与双图纠偏规范
│   ├── mode-theory.md                # 经典原典与理论精读手册
│   ├── mode-tech-practice.md         # 技术课程与实战消化手册
│   ├── mode-project-defense.md       # 项目/论文吃透与三轮答辩压测手册
│   └── study-memory.md               # 档案结构（含 profile.md）、掌握度与复习规范
├── scripts/
│   ├── extract_doc.py                # 零依赖本地文档/PPT/代码/目录提取器
│   └── review_tracker.py             # 掌握度、错题本、间隔复习与 HTML 讲义导出
├── tests/
│   └── test_omni_learn.py            # 自动化单元测试（Python unittest）
├── LICENSE
└── README.md
```

---

## 快速安装

### Antigravity
将本仓库克隆到全局技能目录即可自动按需激活（无需在对话中点名技能名）：

```bash
git clone https://github.com/xxuxiaoo/omni-learn.git ~/.gemini/config/skills/omni-learn
```

> Windows PowerShell 对应路径为 `%USERPROFILE%\.gemini\config\skills\omni-learn`。

### Claude Code / Codex CLI / Cursor
将本仓库放到对应宿主约定的 `skills/omni-learn/` 目录（例如 `~/.claude/skills/omni-learn` 或项目的 `.agents/skills/omni-learn`）。

---

## 本地学习档案与 CLI 用法

默认学习档案存放在 `~/.omni-learn/<slug>/`，可通过环境变量 `OMNI_LEARN_HOME` 或 `--home` 自定义（推荐将该纯文本目录接入你自己的私有 Git 仓库自动备份）。

> **自定义某科目的专属口径/风格**：只需在 `<OMNI_LEARN_HOME>/<slug>/profile.md` 写下你希望本科目遵循的分析框架、流派边界、必读原著或节奏偏好，开课前会自动读取并优先遵守。

```bash
# 1. 解剖本地论文、PPT 或项目目录（先看结构大纲）
python scripts/extract_doc.py ./my-paper-dir --outline-only
python scripts/extract_doc.py ./slides.pptx --max-chars 16000

# 2. 初始化学习科目 / 查看已建档科目（含 profile.md 检测）
python scripts/review_tracker.py init distributed-systems \
  --title "分布式系统原理" \
  --mode tech \
  --goal "吃透共识算法与容错边界" \
  --deadline 2026-12-31
python scripts/review_tracker.py list

# 3. 更新知识点掌握度（0–5 级，自动计算下次复习日期）
python scripts/review_tracker.py upsert-topic distributed-systems \
  --module "共识算法" \
  --topic "Raft 领导者选举" \
  --level 3 \
  --notes "需区分任期号单调性与日志完整性限制"

# 4. 登记错题 / 答辩防雷点
python scripts/review_tracker.py add-mistake distributed-systems \
  --topic "Raft 日志提交" \
  --kind boundary \
  --gap "误以为旧任期日志只要复制到多数节点就能直接提交" \
  --fix "领导者只能通过提交当前任期日志间接提交旧任期日志（图 8 安全性）"

# 5. 查看今日到期复习项与未解决卡点
python scripts/review_tracker.py due

# 6. 导出零依赖可打印讲义/错题本 HTML（浏览器 Ctrl+P 即可存为 PDF）
python scripts/review_tracker.py export-html distributed-systems
```

---

## 运行自测

```bash
python -m unittest discover -s tests -v
```

---

## License

[MIT](./LICENSE)
