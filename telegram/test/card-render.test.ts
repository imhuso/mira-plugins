import { describe, expect, it } from "vitest";
import { buildTerminalCardText, renderCardToTelegramHtml } from "../src/index.ts";
import { TELEGRAM_MESSAGE_LIMIT } from "../src/html-format.ts";

describe("Telegram action card rendering", () => {
  it("drops custom-scheme deepLinks and adds nothing when the card has buttons", () => {
    const html = renderCardToTelegramHtml({
      id: "card-1",
      title: "硬闸待决 B1",
      body: "项目：demo · ID 01020304\n是否放行操作？",
      actions: [
        { id: "deny", label: "维持禁止" },
        { id: "allow", label: "放行一次" },
      ],
      deepLink: "mira://page/core.unattended.ledger?item=B1&tab=blockers",
    });
    expect(html).not.toContain("mira://");
    expect(html).not.toContain("Handle this in Mira");
    expect(html).toContain("ID 01020304");
  });

  it("keeps only a one-line hint when the card has no buttons", () => {
    const html = renderCardToTelegramHtml({
      id: "card-2",
      title: "需要处理",
      body: "高风险操作",
      actions: [],
      deepLink: "mira-dev://session/s-123",
    });
    expect(html).not.toContain("mira-dev://");
    expect(html.trimEnd().endsWith("Handle this in Mira.")).toBe(true);
  });
});

describe("Telegram pressed-card terminal text", () => {
  it("appends the status line and keeps a short body untouched", () => {
    expect(buildTerminalCardText("待审批 · edit", "✓ 已选择：批准 · 09:05")).toBe(
      "待审批 · edit\n\n✓ 已选择：批准 · 09:05",
    );
    expect(buildTerminalCardText(undefined, "✓ 已选择：批准 · 09:05")).toBe(
      "✓ 已选择：批准 · 09:05",
    );
  });

  it("trims an over-long body by UTF-16 units, keeps the title and never splits a surrogate pair", () => {
    const statusLine = "✓ 已选择：批准 · 09:05";
    const body = `标题\n${"😀".repeat(3000)}`;
    const text = buildTerminalCardText(body, statusLine);
    // Telegram caps a message at 4096 UTF-16 code units; the status line must survive intact.
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    expect(text.endsWith(statusLine)).toBe(true);
    expect(text.startsWith("标题")).toBe(true);
    expect(text.includes("\uFFFD")).toBe(false);
    // No lone surrogate left at the truncation point.
    const head = text.slice(0, text.indexOf("\n\n"));
    expect(/[\uD800-\uDBFF]$/.test(head)).toBe(false);
  });
});
