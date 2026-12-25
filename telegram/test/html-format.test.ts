import { describe, expect, it } from "vitest";
import {
  TELEGRAM_MESSAGE_LIMIT,
  escapeHtml,
  renderMarkdownToTelegramHtml,
  renderOutboundTextToTelegramHtml,
  renderPlainTextToTelegramHtml,
  truncateTelegramHtml,
} from "../src/html-format.ts";

describe("telegram html-format", () => {
  it("escapes HTML-sensitive characters in plain text", () => {
    const out = renderPlainTextToTelegramHtml("a <b> & c");
    expect(out).toContain("a &lt;b&gt; &amp; c");
    expect(out).not.toContain("<b> &");
  });

  it("bolds a leading [Title] prefix from unified notifications", () => {
    const out = renderPlainTextToTelegramHtml("[GitHub] 已开工 #42 Fix login\n仓库：owner/repo");
    expect(out.startsWith("<b>[GitHub]</b> 已开工")).toBe(true);
  });

  it("bolds a short first line when there is a body", () => {
    const out = renderPlainTextToTelegramHtml("Mira 远程控制连接正常\n\n直接在此私聊发送消息");
    expect(out.startsWith("<b>Mira 远程控制连接正常</b>")).toBe(true);
  });

  it("turns bare https URLs into anchors without double-escaping", () => {
    const out = renderPlainTextToTelegramHtml("PR：https://github.com/x/y/pull/1?a=1&b=2");
    expect(out).toContain('<a href="https://github.com/x/y/pull/1?a=1&amp;b=2">');
    expect(out).toContain(">https://github.com/x/y/pull/1?a=1&amp;b=2</a>");
    expect(out).not.toContain("&amp;amp;");
  });

  it("renders a markdown subset: bold/italic/code/pre/links", () => {
    const md = "**bold** _ital_ `c<x>` ~~strike~~ [lbl](https://a.b/?x=1&y=2)\n```ts\nconst a = 1 < 2;\n```";
    const out = renderMarkdownToTelegramHtml(md);
    expect(out).toContain("<b>bold</b>");
    expect(out).toContain("<i>ital</i>");
    expect(out).toContain("<code>c&lt;x&gt;</code>");
    expect(out).toContain("<s>strike</s>");
    expect(out).toContain('<a href="https://a.b/?x=1&amp;y=2">lbl</a>');
    expect(out).toContain("<pre>const a = 1 &lt; 2;</pre>");
  });

  it("passes through malformed markdown as plain escaped text", () => {
    const out = renderMarkdownToTelegramHtml("tail **unclosed and `open");
    expect(out).not.toContain("<b>");
    expect(out).toContain("**unclosed");
  });

  it("truncates beyond the 4096 limit with balanced tags and ellipsis", () => {
    const long = "line with <b>bold</b> text padding padding padding\n".repeat(120);
    const out = truncateTelegramHtml(long);
    expect(out.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_LIMIT);
    expect(out.endsWith("…")).toBe(true);
    const opens = (out.match(/<b>/g) ?? []).length;
    const closes = (out.match(/<\/b>/g) ?? []).length;
    expect(opens).toBe(closes);
    // No unclosed inline tags
    expect(out).not.toMatch(/<b>[^<]*$/);
  });


  it("strips useless mira:// deep links from Telegram messages", () => {
    const md = "**任务出错**\n编译失败\n[在 Mira 中打开](mira://session/sess-1)";
    const out = renderOutboundTextToTelegramHtml(md, "markdown");
    expect(out).not.toContain("mira://");
    expect(out).not.toContain("在 Mira 中打开");
    expect(out).toContain("<b>任务出错</b>");
    expect(out).toContain("编译失败");
    expect(out).not.toContain("](");

    // bare deep links in plain text are dropped too
    const plain = renderOutboundTextToTelegramHtml(
      "See mira://session/abc for details", "plain");
    expect(plain).not.toContain("mira://");

    // mira-dev:// links are dropped as well
    expect(renderMarkdownToTelegramHtml("[open](mira-dev://session/x)")).not.toContain("open]");

    // http(s) links still become real anchors
    const http = renderMarkdownToTelegramHtml("[PR](https://github.com/a/b/pull/1)");
    expect(http).toContain('<a href="https://github.com/a/b/pull/1">PR</a>');
  });
  it("renderOutboundTextToTelegramHtml applies truncation and format selection", () => {
    const huge = "x".repeat(5000);
    expect(renderOutboundTextToTelegramHtml(huge).length).toBeLessThanOrEqual(
      TELEGRAM_MESSAGE_LIMIT,
    );
    expect(renderOutboundTextToTelegramHtml("**b**", "markdown")).toBe("<b>b</b>");
    expect(renderOutboundTextToTelegramHtml("**b**", "plain")).toContain("**b**");
  });

  it("escapeHtml covers &, <, >", () => {
    expect(escapeHtml(`<&>`)).toBe("&lt;&amp;&gt;");
  });
});
