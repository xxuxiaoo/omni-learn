# Omni-Learn

> 一个「控宽不阉深」、集百家之长的通用 AI 可视化深度学习与评审答辩 Agent Skill（零强制第三方依赖，适配 Antigravity / Claude Code / Codex CLI / Cursor）。

**Omni-Learn** 将 **控宽不阉深三阶脚手架**、**卡壳三态精准诊断**、**Vibe Learning 轻巧分步白板**、**科目专属设定档（`profile.md`）**、**高密度细节卡片（`notes/*.md`）** 与 **0–5 级错题间隔重复**融为单一按需触发的 Skill——既做到轻松起步不累眼，更确保学懂真细节、留住真本事。

---

## 核心特性

### 1. 控宽不阉深的教学内核
- **控宽度，绝不阉深度**：每轮严格只啃 **1 个**核心知识点（绝不一次连砸 5–7 个陌生高阶术语），但对这 1 个点必须走完 **「一阶直觉破冰 → 二阶强制回挂真术语/公式/原著/源码细节 → 三阶脱稿实战验收」**，严禁停在浅显大白话故事就收摊。
- **卡壳三态精准诊断**：遇到学习者卡壳时先列 2–4 个前置零件精准定位，再分态施策——**不会（缺前置）**就记 `level 0` 暂停主线逐颗补透；**记不太清（遗忘）**就给提示促主动回忆再照细节卡片补漏；**不够透彻（停表层）**就反向升维深挖完整推导与极端反例，绝不一喊不懂就把真知识全删掉。
- **轻巧分步白板图（Vibe-Learning 级）**：遵循 [visual-whiteboard.md](./references/visual-whiteboard.md)，用 3–6 个核心元素和 `data-step` 逐步翻页 SVG + 黄色聚焦环（支持 `← / →` 键盘切换）或单滑块动态模拟器一眼讲清机制，拒绝“20 节点高压蜘蛛网”和“文字灰框假图表”。
- **科目专属设定档（`profile.md`）**：每个科目目录支持可选的 `profile.md`（自定义理论口径、流派划界、必读原著与个人偏好），开课前自动检测并优先遵守，通用 Skill 与个人定制彻底解耦。
- **高密度细节卡片（`notes/*.md`）+ 0–5 级间隔重复**：每吃透 1 个核心点自动调用 `save-note` 沉淀“一句话本质 + 精确定义/公式 + 关键推导 + 原著/源码锚点 + 易混边界”，链接到 `00-map.md`，彻底解决“学过就忘、细节留不住”。
- **立足原件防幻觉**：内置零依赖提取脚本，直接解析本地 `.docx` / `.pptx` / `.md` / 源码目录（有 PyMuPDF/pypdf 时支持 `.pdf`）。

### 2. 五种通用学习模式（按需加载，不占多余上下文）

| 模式 | 适用场景 | 对应手册 |
| --- | --- | --- |
| **A. 单点三阶速通** | 既快懂直觉又落回真定义/边界的单个概念或原理 | [SKILL.md](./SKILL.md) + [visual-whiteboard.md](./references/visual-whiteboard.md) |
| **B. 经典原典与理论精读** | 哲学、社科、历史、经管、法学等理论体系与原著 | [mode-theory.md](./references/mode-theory.md) |
| **C. 技术课程与实战消化** | 系统原理、编程框架、网络协议、课程笔记、长篇技术文章与代码排错 | [mode-tech-practice.md](./references/mode-tech-practice.md) |
| **D. 项目/论文反向吃透与答辩压测** | 吃透本地论文/PPT/源码，三向对照定位盲区，三轮评委模拟追问与 30 秒话术打磨 | [mode-project-defense.md](./references/mode-project-defense.md) |
| **E. 计划、细节沉淀与间隔复习** | 细节卡片沉淀、`level 0` 待补前置队列、0–5 级严格判分与可打印讲义导出 | [study-memory.md](./references/study-memory.md) |

### 3. 零强制依赖脚本工具箱（Python 3.9+ 标准库）
- `scripts/extract_doc.py`：纯标准库解析 `.docx`（标题/正文/表格，自动去重 TOC）、`.pptx`（按页码数值排序 + 演讲者备注）、`.md` / `.tex` / 常见语言源码符号大纲与目录清单；若环境安装了 `pymupdf`（`fitz`）或 `pypdf` 则自动支持 `.pdf`。
- `scripts/review_tracker.py`：原子写入 `state.json`，自动检测各科目 `profile.md`，支持 `save-note` / `read-note` 沉淀与读取高密度细节卡片，自动生成 `00-map.md`、`01-plan.md`、`02-mistakes.md` 及零外部 CDN 可打印 HTML 讲义。

---

## 目录结构

```text
omni-learn/
├── SKILL.md                          # 核心入口、控宽不阉深规则与五模式路由
├── references/
│   ├── visual-whiteboard.md          # 轻巧分步白板 SVG、单滑块模拟与双图纠偏规范
│   ├── mode-theory.md                # 经典原典与理论精读手册
│   ├── mode-tech-practice.md         # 技术课程与实战消化手册
│   ├── mode-project-defense.md       # 项目/论文吃透与三轮答辩压测手册
│   └── study-memory.md               # 档案结构（含 profile.md 与 notes/）、掌握度与复习规范
├── scripts/
│   ├── extract_doc.py                # 零依赖本地文档/PPT/代码/目录提取器
│   └── review_tracker.py             # 掌握度、细节卡片、错题本、间隔复习与 HTML 讲义导出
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

# 3. 更新知识点掌握度（0–5 级，0 = 待补前置；自动计算下次复习日期）
python scripts/review_tracker.py upsert-topic distributed-systems \
  --module "共识算法" \
  --topic "Raft 领导者选举" \
  --level 3 \
  --notes "需区分任期号单调性与日志完整性限制"

# 4. 沉淀与读取高密度细节卡片（notes/<note-slug>.md，自动链接到 00-map.md）
python scripts/review_tracker.py save-note distributed-systems \
  --topic "Raft 领导者选举" \
  --note-slug "raft-leader-election" \
  --essence "通过随机超时和日志新旧比较，保证每任最多选出 1 位包含全部已提交日志的领导者。" \
  --definition "Term（任期号单调递增）；RequestVote RPC（携带 lastLogTerm 与 lastLogIndex）。" \
  --derivation "1) Follower 超时变 Candidate 且 term+1；2) 多数派投票；3) 候选人日志必须至少与投票者一样新。" \
  --source "Ongaro & Ousterhout, Raft Paper Sec. 5.2 & 5.4.1" \
  --boundary "仅凭任期号高不能当选，日志不够新会被拒绝投票。"
python scripts/review_tracker.py read-note distributed-systems "Raft 领导者选举"

# 5. 登记错题 / 答辩防雷点 & 查看今日到期复习项
python scripts/review_tracker.py add-mistake distributed-systems \
  --topic "Raft 日志提交" \
  --kind boundary \
  --gap "误以为旧任期日志只要复制到多数节点就能直接提交" \
  --fix "领导者只能通过提交当前任期日志间接提交旧任期日志（图 8 安全性）"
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
