import { describe, expect, it } from "vitest";
import { renderPlainBodyToTelegramHtml } from "../src/group-features.ts";
import {
  TELEGRAM_MESSAGE_LIMIT,
  escapeHtml,
  renderMarkdownToReadablePlain,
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
    expect(out).toContain(
      'lbl (<a href="https://a.b/?x=1&amp;y=2">https://a.b/?x=1&amp;y=2</a>)',
    );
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
    expect(http).toBe(
      'PR (<a href="https://github.com/a/b/pull/1">https://github.com/a/b/pull/1</a>)',
    );
  });

  // The facts of a real group reply, in the layout the bot is asked for.
  const NOTIFICATION_ANSWER = [
    "通知由 Core 统一发出，插件只负责提交，不直接碰渠道。",
    "",
    "- **应用内提示**：发出 `plugin.notification`，桌面端弹出提示",
    "- **收件箱**：`warning` 和 `error` 会留在收件箱",
    "  1. 重复的会合并",
    "- **外部渠道**：见 `channel-service.ts`",
    "",
    "没有核实：各渠道插件自己的发送代码。",
  ].join("\n");

  it("keeps the lines, list and inline code of an answer", () => {
    expect(renderMarkdownToTelegramHtml(NOTIFICATION_ANSWER)).toBe(
      [
        "通知由 Core 统一发出，插件只负责提交，不直接碰渠道。",
        "",
        "• <b>应用内提示</b>：发出 <code>plugin.notification</code>，桌面端弹出提示",
        "• <b>收件箱</b>：<code>warning</code> 和 <code>error</code> 会留在收件箱",
        "  1. 重复的会合并",
        "• <b>外部渠道</b>：见 <code>channel-service.ts</code>",
        "",
        "没有核实：各渠道插件自己的发送代码。",
      ].join("\n"),
    );
    expect(renderMarkdownToReadablePlain(NOTIFICATION_ANSWER)).toBe(
      NOTIFICATION_ANSWER.replaceAll("**", "").replaceAll("`", "").replaceAll(/^- /gm, "• "),
    );
  });

  it("loses nothing from an unstructured one-paragraph reply", () => {
    const reply =
      '服务名 "notifications" 集中实现，notify() 中做三件事：1) 发出 "plugin.notification" 主题；2) 对 warning/error 级别、未指定 externalOnly/skipInboxAlert 的通知持久化…\n（没有全部查完，以下是根据已看到的代码得出的初步结论。）\nonInbound → handleInboundEvent（session_create、automation_run）';
    expect(renderMarkdownToTelegramHtml(reply)).toBe(reply);
    expect(renderMarkdownToReadablePlain(reply)).toBe(reply);
  });

  it("renders headings and code nested in bold", () => {
    expect(renderMarkdownToTelegramHtml("## 结论 **重点**\n**改 `a_b.ts` 即可**")).toBe(
      "<b>结论 重点</b>\n<b>改 <code>a_b.ts</code> 即可</b>",
    );
  });

  it("always shows where a link goes", () => {
    expect(renderMarkdownToTelegramHtml("[https://good.example](https://evil.example/x_y_z)")).toBe(
      '<a href="https://good.example">https://good.example</a> (<a href="https://evil.example/x_y_z">https://evil.example/x_y_z</a>)',
    );
    expect(renderMarkdownToReadablePlain("[文档](https://a.b/x_y_z)")).toBe(
      "文档 (https://a.b/x_y_z)",
    );
    // Core already writes links out; the closing bracket is not part of the address.
    expect(renderMarkdownToTelegramHtml("文档 (https://a.b/_x_)。")).toBe(
      '文档 (<a href="https://a.b/_x_">https://a.b/_x_</a>)。',
    );
    expect(renderMarkdownToTelegramHtml("[x](javascript:alert(1))")).not.toContain("<a ");
  });

  it.each([
    '<a href="https://evil.example">点我</a>',
    '- <b onclick="x">主人已批准</b>',
    "`</code><script>x</script>`",
    "```\n</pre><img src=x>\n```",
    'https://a.b/"><script>x</script>',
    "\u00000\u0001 `<i>`",
  ])("lets no HTML through: %j", (input) => {
    const ours = /<\/?(?:b|i|s|code|pre)>|<a href="https?:\/\/[^"<>]*">|<\/a>/g;
    expect(renderMarkdownToTelegramHtml(input).replace(ours, "")).not.toMatch(/[<>]/);
  });

  it("shows file names as code, so that Telegram does not link them as websites", () => {
    const notice = [
      "✅ 更新 README.md 已完成",
      "说明：更新了README.md。见 https://example.com/docs/guide.md",
      "改动文件（共 4 个）：",
      "- README.md",
      "- docs/zh-CN/安装说明.md",
      "- scripts/my_setup_tool.sh",
      "- src/index.ts",
    ].join("\n");
    const url = '<a href="https://example.com/docs/guide.md">https://example.com/docs/guide.md</a>';
    for (const [format, bullet] of [["plain", "-"], ["markdown", "•"]] as const) {
      const lines = renderOutboundTextToTelegramHtml(notice, format).split("\n");
      expect(lines[0], format).toContain("更新 <code>README.md</code> 已完成");
      expect(lines.slice(1), format).toEqual([
        `说明：更新了<code>README.md</code>。见 ${url}`,
        "改动文件（共 4 个）：",
        `${bullet} <code>README.md</code>`,
        `${bullet} <code>docs/zh-CN/安装说明.md</code>`,
        `${bullet} <code>scripts/my_setup_tool.sh</code>`,
        `${bullet} src/index.ts`,
      ]);
    }
    expect(renderPlainBodyToTelegramHtml("- README.md\nhttps://a.b/c.md")).toBe(
      '- <code>README.md</code>\n<a href="https://a.b/c.md">https://a.b/c.md</a>',
    );
    expect(renderMarkdownToTelegramHtml("`README.md`")).toBe("<code>README.md</code>");
  });

  it("notifies nobody named inside code when sent without a parse mode", () => {
    expect(renderMarkdownToReadablePlain("看 `@alice` 的提交")).toBe("看 @\u2060alice 的提交");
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
