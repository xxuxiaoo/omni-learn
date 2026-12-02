# 交互式白板可视化规范（轻巧、秒出、Vibe-Learning 级）

目标：在支持 HTML/SVG 可视化画布的宿主（如 Antigravity 的 `generative_ui`）中快速画出**一眼看懂、越点越上头**的交互白板，**绝对避免花 5 分钟写上千行前端代码、画出密密麻麻 20 个方框的高压蜘蛛网**！

---

## 一、画布与体量铁律

1. **优先独立 Artifact 全屏渲染（避免塞进矮内嵌框被裁切）**：使用宿主独立 HTML 工件在侧栏大屏展开；若宿主不支持 HTML 可视化，则退回清晰的 Mermaid / 精简 ASCII 流程图。
2. **严格瘦身，15–30 秒秒出**：
   - **单张白板只画 3–6 个核心图形元素**（严禁一口气画 15–25 节点的密密麻麻大网！信息太多就拆到下一轮讲）；
   - **HTML 总行数控制在约 150–300 行以内**，轻巧克制，绝不写复杂的抽屉系统、剪贴板降级、多列路由算法等重型前端工程代码；
   - 图文分工：白板展示空间关系与分步变化，聊天区只写简练核心结论和 1 个小问题，绝不把同一段话写两遍。
3. **主题规范**：使用宿主语义 CSS 变量（如 `--background`、`--card`、`--border`、`--foreground`、`--muted-foreground`、`--primary`、`--warning`、`--error`、`--success`、`--chart-1`..`--chart-6`），禁止写死暗色/亮色，文字与 SVG `<text>` 字号 ≥ `13px`。

---

## 二、真图解 vs 假卡片

- **严禁做“3 个 Tab + 4 个塞满大段文字的灰白方块”**——那是换皮文字墙；
- **每个 SVG 节点只放短词（≤10 字）**，依靠**位置、大小、包含关系、粗细箭头、颜色变化**讲清机理；当前步的 1–2 句白话解说放在画布下方的清爽解说条里，不挤在图形里压线。

---

## 三、三大轻巧交互范式（按需选 1 种，绝不贪大求全）

### 范式 1：分步翻页白板 SVG（最常用 — 因果/概念/流程首选）
- 只画 **1 张干净的 SVG**（`viewBox="0 0 760 360"`，3–5 个大块元素），给各步元素标 `data-step="1"` / `data-step="2"`，给当前步新增元素加一圈只在当步显示的聚焦高亮（`data-step="2-2"`，黄色/主色描边）；
- 顶部/底部只放最干净的 `上一步` / `下一步` 按钮、进度指示点，支持键盘 `← / →`，下方配 2 句当前步白话机理说明（不塞长文！）。

### 范式 2：单滑块动态模拟器（量化关系/算法/协议首选）
- 放 **1–2 个直观滑块**（如供需弹性/边际收益、队列长度、并发数、丢包率），拖动时 SVG 里的比例柱/箭头流量/状态指示实时跟着变，下方 1 句话实时展示因果结论。

### 范式 3：费曼复述双图纠偏（检验理解专用）
- 左右两张极简 SVG（各 3–5 个节点）：左边按学习者复述画（错处标 `--error` 红色，漏项画虚线空框），右边画修正后的完整结构（高亮改动点），一眼看出盲区。

---

## 四、极简 `data-step` 翻页 JS（约 20 行直接复用）

```javascript
let step = 1;
function renderStep(n) {
  step = Math.max(1, Math.min(STEPS.length, n));
  document.querySelectorAll('[data-step]').forEach((el) => {
    const raw = el.getAttribute('data-step').trim();
    const [a, b] = raw.includes('-') ? raw.split('-').map(Number) : [Number(raw), Infinity];
    const show = step >= a && step <= b;
    el.style.opacity = show ? '1' : '0';
    el.style.transition = 'opacity 240ms ease';
  });
  document.getElementById('step-caption').textContent = STEPS[step - 1];
  document.getElementById('step-indicator').textContent = `${step} / ${STEPS.length}`;
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight') renderStep(step + 1);
  if (e.key === 'ArrowLeft') renderStep(step - 1);
});
```
