/**
 * CSS 完整性守卫（DECISIONS I79）：
 * 一次未闭合的注释/花括号会让后续整段规则被解析器吞掉（表现为“样式完全不生效”）。
 * 本测试在 CI 中静态校验 styles.css 的结构与关键选择器的顶层可见性。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const styles = readFileSync(resolve(here, "../src/styles.css"), "utf8");

/** 去掉注释后的 CSS */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("styles.css 完整性", () => {
  it("注释成对闭合", () => {
    const opens = (styles.match(/\/\*/g) ?? []).length;
    const closes = (styles.match(/\*\//g) ?? []).length;
    expect(opens).toBe(closes);
  });

  it("花括号平衡（否则后续规则被静默吞掉）", () => {
    const body = stripComments(styles);
    expect((body.match(/\{/g) ?? []).length).toBe((body.match(/\}/g) ?? []).length);
  });

  it("每个 @media 块都正确闭合", () => {
    const lines = styles.split("\n");
    let depth = 0;
    for (const l of lines) {
      depth += l.split("{").length - 1 - (l.split("}").length - 1);
      expect(depth, `CSS 结构在行附近失衡: ${l.slice(0, 60)}`).toBeGreaterThanOrEqual(0);
    }
    expect(depth).toBe(0);
  });

  it("状态栏为浮动定位（absolute），不再占据文档流高度", () => {
    const topbar = styles.match(/^\.topbar\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(topbar.replace(/\s+/g, " ")).toContain("position: absolute");
    expect(topbar).not.toContain("flex:0 0");
  });

  it("状态栏与对家同一行：牌桌不为其预留顶部空白、对家行与状态栏同高", () => {
    const table = styles.match(/^\.table\s*\{[^}]*\}/m)?.[0] ?? "";
    // 不再为浮动状态栏预留 44px 顶部空白
    expect(table).not.toContain("padding-top: 44px");
    expect(table).not.toMatch(/padding:\s*44px/);
    const partner = styles.match(/^\.zone-partner\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(partner.replace(/\s+/g, " ")).toContain("min-height: 44px");
    // 牌桌内状态栏透明叠放（对家卡片透出），且容器不拦截点击
    const inGame = styles.match(/^\.topbar\.in-game\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(inGame.replace(/\s+/g, " ")).toContain("background: transparent");
    expect(inGame.replace(/\s+/g, " ")).toContain("pointer-events: none");
  });

  it("牌桌网格为三行（对家/出牌区/本机牌面），底部不留空行", () => {
    const table = styles.match(/^\.table\s*\{[^}]*\}/m)?.[0] ?? "";
    const rows = (table.match(/minmax\([^)]*\)|auto/g) ?? []).length;
    expect(rows, "table 网格应为三行").toBe(3);
    // 中间行（出牌区）最小高度 ≥150px
    expect(table).toContain("minmax(150px");
  });

  it("理牌图标气泡右对齐展开（避免超出容器产生水平滚动条）", () => {
    const tip = styles.match(/\.tool-btn:hover::after\s*\{[^}]*\}/)?.[0] ?? "";
    expect(tip).toContain("right:");
    expect(tip).not.toContain("left:50%");
  });

  it("本机功能区：操作按钮右上(top)、理牌图标右侧竖排(column)", () => {
    const actions = styles.match(/^\.hand-actions\s*\{[^}]*\}/m)?.[0] ?? "";
    // 取**顶层**那条（缩进为 0），排除媒体查询内的覆盖
    const tools = styles.match(/^\.hand \.tools\s*\{[^}]*\}/m)?.[0] ?? "";
    expect(actions).toContain("top:");
    expect(actions).toContain("right:");
    // 理牌快捷图标：右侧、竖向排列
    expect(tools).toContain("right:");
    // 注释中带空格，样式声明形如 "flex-direction: column"
    expect(tools.replace(/\s+/g, " ")).toContain("flex-direction: column");
  });

  it("关键选择器位于顶层（不被嵌套进 media 块）", () => {
    const lines = styles.split("\n");
    /** 返回该选择器**顶层**（缩进为 0）出现的深度；找不到返回 -1 */
    const depthAt = (needle: string): number => {
      let depth = 0;
      for (const l of lines) {
        // 顶层规则：行首无缩进且以选择器开头
        if (l.startsWith(needle)) return depth;
        depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
      }
      return -1;
    };
    // 这些规则必须在任何媒体查询之外，才能在所有屏幕生效
    for (const sel of [".play-slot {", ".icon-btn {", ".hand-actions {", ".tool-btn {", ".topbar-me {", ".hand .tools {"]) {
      const d = depthAt(sel);
      expect(d, `${sel} 不在顶层（被嵌套进 media 块会导致非对应屏幕下失效）；实际 depth=${d}`).toBe(0);
    }
  });
});
