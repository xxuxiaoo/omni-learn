# Omni-Learn

> 一个集百家之长的通用 AI 深度学习与评审答辩提效 Agent Skill（零强制第三方依赖，适配 Antigravity / Claude Code / Codex CLI / Cursor）。

**Omni-Learn** 将六种经实战验证的高效学习方法融为单一按需触发的 Skill，覆盖从“随口问懂一个概念”到“精读理论原著、消化长篇技术课、吃透本地论文/代码并完成评委模拟答辩、持续间隔复习”的完整学习闭环。

---

## 核心特性

### 1. 六法融合的教学内核
- **边讲边画（Visual Mental Model）**：涉及流程、架构、因果、推导或对比时优先用交互式可视化（如 Antigravity `generative_ui`）或 Mermaid/ASCII 图建立心智模型，拒绝纯文字墙。
- **费曼第一性原理（Mechanism Before Jargon）**：先用一句人话/日常类比建立底层直觉，再映射精确术语、公式或原文。
- **苏格拉底单问驱动（Single-Question Tutoring）**：每讲完 1 个最小认知单元，一次只抛 **1 个**高价值追问或 30 秒反向费曼复述，绝不题海轰炸。
- **立足原件防幻觉（Grounded Source Audit）**：内置零依赖提取脚本，直接解析本地 `.docx` / `.pptx` / `.md` / 源码目录（有 PyMuPDF/pypdf 时支持 `.pdf`），严禁凭印象编造细节。
- **0–5 级掌握度与错题本（Structured Mastery & Traps）**：客观区分“听懂”与“能脱稿复述/抗追问”，自动记录概念混淆、边界遗漏、推导断层、实操踩坑与答辩卡壳。
- **轻量间隔重复复习（Spaced Repetition）**：按掌握度自动排期（`0 / 1 / 1 / 3 / 7 / 14–30` 天），新开一轮前先快速抽查到期项与未攻克卡点。

### 2. 五种通用学习模式（按需加载，不占多余上下文）

| 模式 | 适用场景 | 对应手册 |
| --- | --- | --- |
| **A. 速问与直觉图解** | 随口搞懂单个概念、原理、差异对比 | `SKILL.md` |
| **B. 经典原典与理论精读** | 哲学、社科、历史、经管、法学等高概念密度理论著作 | [mode-theory.md](./references/mode-theory.md) |
| **C. 技术课程与实战消化** | 系统原理、编程框架、网络协议、课程笔记、长篇技术文章与代码排错 | [mode-tech-practice.md](./references/mode-tech-practice.md) |
| **D. 项目/论文反向吃透与答辩压测** | 吃透本地论文/PPT/源码，三向对照定位盲区，三轮评委模拟追问与 30 秒话术打磨 | [mode-project-defense.md](./references/mode-project-defense.md) |
| **E. 结构化路线与间隔复习** | 倒排里程碑、每日 20–40 分钟微课、到期复习队列与可打印讲义导出 | [study-memory.md](./references/study-memory.md) |

### 3. 零强制依赖脚本工具箱（Python 3.9+ 标准库）
- `scripts/extract_doc.py`：纯标准库解析 `.docx`（标题/正文/表格，自动去重 TOC）、`.pptx`（按页码数值排序 + 演讲者备注）、`.md` / `.tex` / 常见语言源码符号大纲与目录清单；若环境安装了 `pymupdf`（`fitz`）或 `pypdf` 则自动支持 `.pdf`。
- `scripts/review_tracker.py`：原子写入 `state.json`，自动同步生成人类可读的 `00-map.md`、`01-plan.md`、`02-mistakes.md`，支持一键导出零外部 CDN、可直接 `Ctrl+P` 打印为 PDF 的 `<slug>-study-pack.html`。

---

## 目录结构

```text
omni-learn/
├── SKILL.md                          # 核心入口、教学铁律与五模式路由
├── references/
│   ├── mode-theory.md                # 经典原典与理论精读手册
│   ├── mode-tech-practice.md         # 技术课程与实战消化手册
│   ├── mode-project-defense.md       # 项目/论文吃透与三轮答辩压测手册
│   └── study-memory.md               # 档案结构、0–5 级掌握度与复习规范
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
将本仓库复制或克隆到全局技能目录即可按需激活：

```bash
git clone https://github.com/xxuxiaoo/omni-learn.git ~/.gemini/config/skills/omni-learn
```

> Windows PowerShell 对应路径为 `%USERPROFILE%\.gemini\config\skills\omni-learn`。

### Claude Code / Codex CLI / Cursor
将本仓库放到对应宿主约定的 `skills/omni-learn/` 目录（例如 `~/.claude/skills/omni-learn` 或项目的 `.agents/skills/omni-learn`）。

---

## 本地学习档案与 CLI 用法

默认学习档案存放在 `~/.omni-learn/<slug>/`，可通过环境变量 `OMNI_LEARN_HOME` 或 `--home` 自定义（推荐将该纯文本目录接入你自己的私有 Git 仓库备份）。

```bash
# 1. 解剖本地论文、PPT 或项目目录（先看结构大纲）
python scripts/extract_doc.py ./my-paper-dir --outline-only
python scripts/extract_doc.py ./slides.pptx --max-chars 16000

# 2. 初始化学习科目
python scripts/review_tracker.py init distributed-systems \
  --title "分布式系统原理" \
  --mode tech \
  --goal "吃透共识算法与容错边界" \
  --deadline 2026-12-31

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
