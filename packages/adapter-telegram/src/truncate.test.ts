import { describe, expect, it } from "vitest";
import { truncateText } from "./truncate";

describe("truncateText", () => {
  it("returns text that fits unchanged", () => {
    const text = "See the docs (https://x.dev/guide)";
    expect(text).toHaveLength(34);
    expect(truncateText(text, 34, "...")).toBe(text);
  });

  it("cuts plain text on a character boundary and adds ...", () => {
    expect(truncateText("abcdefghij", 8, "...")).toBe("abcde...");
    // Each 🌎 is two UTF-16 code units, so a pair is never split.
    const cut = truncateText("🌎".repeat(5), 8, "...");
    expect(cut).toBe("🌎🌎...");
    expect(cut).toHaveLength(7);
  });

  it("never returns more than maxLength code units", () => {
    expect(truncateText("abcdef", 0, "...")).toBe("");
    expect(truncateText("abcdef", -1, "...")).toBe("");
    expect(truncateText("abcdef", 1, "...")).toBe(".");
    expect(truncateText("abcdef", 2, "...")).toBe("..");
    expect(truncateText("abcdef", 3, "...")).toBe("...");
    // A suffix character that doesn't fit whole is left out.
    expect(truncateText("abcdef", 1, "🌎")).toBe("");
  });

  it("ends an unclosed parenthesized URL at whitespace", () => {
    const text = "See (https://x.dev/guide/getting-started and more";
    expect(truncateText(text, 30, "...")).toBe("See...");
    expect(truncateText(text, 43, "...")).toBe(
      "See (https://x.dev/guide/getting-started..."
    );
    expect(truncateText(text, 47, "...")).toBe(
      "See (https://x.dev/guide/getting-started and..."
    );
  });

  it("splits an ordinary word that holds no URL", () => {
    expect(truncateText("An extraordinarily long word", 12, "...")).toBe(
      "An extrao..."
    );
  });

  it("drops a parenthesized URL that the cut would split and keeps its label", () => {
    const text = "Read the docs (https://x.dev/guide/getting-started) today";
    expect(truncateText(text, 40, "...")).toBe("Read the docs...");
  });

  it("drops a bare URL that the cut would split", () => {
    expect(
      truncateText("Go to https://x.dev/guide/getting-started today", 30, "...")
    ).toBe("Go to...");
    expect(
      truncateText("Go to www.x.dev/guide/getting-started", 30, "...")
    ).toBe("Go to...");
  });

  it("drops a URL when the cut lands inside its scheme", () => {
    expect(truncateText("Go to https://x.dev/guide today", 11, "...")).toBe(
      "Go to..."
    );
  });

  it("drops a split destination that has no // after its scheme", () => {
    expect(
      truncateText("Write us (mailto:a-long-address@x.dev) soon", 30, "...")
    ).toBe("Write us...");
    expect(truncateText("Call us (tel:+15550100) today", 20, "...")).toBe(
      "Call us..."
    );
    expect(
      truncateText("Text (sms:+15550100?body=hello-there) now", 20, "...")
    ).toBe("Text...");
    expect(
      truncateText("Get it (//cdn.x.dev/assets/app.js) now", 20, "...")
    ).toBe("Get it...");
  });

  it("recognizes an uppercase URL", () => {
    expect(
      truncateText("Go to HTTPS://X.DEV/GUIDE/GETTING-STARTED today", 30, "...")
    ).toBe("Go to...");
    expect(
      truncateText("Go to WWW.X.DEV/GUIDE/GETTING-STARTED", 30, "...")
    ).toBe("Go to...");
    expect(
      truncateText("Write us (MAILTO:A-LONG-ADDRESS@X.DEV) soon", 30, "...")
    ).toBe("Write us...");
  });

  it("keeps a whole URL when the cut lands after it", () => {
    const text = "Go to https://x.dev/guide and then read every page of it";
    expect(truncateText(text, 40, "...")).toBe(
      "Go to https://x.dev/guide and then re..."
    );
    expect(truncateText(text, 28, "...")).toBe("Go to https://x.dev/guide...");
  });

  it("keeps a whole URL when the cut lands in the punctuation after it", () => {
    const text = "Read the docs (https://x.dev/guide), then continue reading";
    const cut = truncateText(text, 38, "...");
    expect(cut).toBe("Read the docs (https://x.dev/guide)...");
    expect(cut).toHaveLength(38);
    expect(truncateText(text, 37, "...")).toBe(
      "Read the docs (https://x.dev/guide..."
    );
  });

  it("treats a closing parenthesis that the URL opened as part of the URL", () => {
    const text = "See https://x.dev/wiki/Foo_(bar) for more";
    expect(truncateText(text, 34, "...")).toBe("See...");
    expect(truncateText(text, 35, "...")).toBe(
      "See https://x.dev/wiki/Foo_(bar)..."
    );
  });

  it("keeps unspaced text around a whole URL", () => {
    const afterUrl = `文档 (https://x.dev/guide)请看${"文".repeat(20)}`;
    const cutAfterUrl = truncateText(afterUrl, 33, "...");
    expect(cutAfterUrl).toBe("文档 (https://x.dev/guide)请看文文文文...");
    expect(cutAfterUrl).toHaveLength(33);

    const beforeUrl = `文档\n${"文".repeat(20)}https://x.dev/guide`;
    const cutBeforeUrl = truncateText(beforeUrl, 30, "...");
    expect(cutBeforeUrl).toBe(`文档\n${"文".repeat(20)}...`);
    expect(cutBeforeUrl).toHaveLength(26);
  });

  it("drops only the URL when unspaced text comes right before it", () => {
    expect(
      truncateText(
        `${"文".repeat(5)}https://x.dev/guide/getting-started`,
        30,
        "..."
      )
    ).toBe(`${"文".repeat(5)}...`);
  });

  it("keeps the text around a URL inside a longer unspaced word", () => {
    const text = 'Config: {"items":[1,2,3],"url":"https://x.dev/a/b/c"}';
    expect(truncateText(text, 30, "...")).toBe(
      'Config: {"items":[1,2,3],"u...'
    );
    expect(truncateText(text, 45, "...")).toBe(
      'Config: {"items":[1,2,3],"url":"...'
    );
  });

  it("recognizes a URL that follows punctuation or a digit with no space", () => {
    expect(
      truncateText(
        "Step 1.https://x.dev/guide/getting-started today",
        30,
        "..."
      )
    ).toBe("Step 1....");
    expect(
      truncateText("文档.www.x.dev/guide/getting-started", 20, "...")
    ).toBe("文档....");
    expect(truncateText("文档mailto:a-long-address@x.dev", 20, "...")).toBe(
      "文档..."
    );
    expect(
      truncateText("Go to mailto:a-long-address@x.dev now", 20, "...")
    ).toBe("Go to...");
  });

  it("drops a parenthesized URL that holds characters outside ASCII", () => {
    const text = "the wiki (https://zh.wikipedia.org/wiki/文文文文/page) tail";
    expect(text).toHaveLength(55);
    expect(truncateText(text, 45, "...")).toBe("the wiki...");
    expect(truncateText(text, 55, "...")).toBe(text);
  });

  it("keeps a whole parenthesized URL that more text follows with no space", () => {
    expect(
      truncateText(
        "macOS (https://x.dev/mac)/Linux (https://x.dev/linux) tail",
        30,
        "..."
      )
    ).toBe("macOS (https://x.dev/mac)/L...");
  });

  it.each([
    ".",
    ",",
    ";",
    ":",
    "!",
    "?",
    "'",
    ")",
    "]",
    "}",
  ])("keeps a whole URL when the cut lands before a closing %s", (mark) => {
    expect(
      truncateText(`Go to https://x.dev/guide${mark} Next step`, 28, "...")
    ).toBe("Go to https://x.dev/guide...");
  });

  it("treats a closing bracket that the URL opened as part of the URL", () => {
    const text = "Go to https://x.dev/items[12] and more";
    expect(truncateText(text, 31, "...")).toBe("Go to...");
    expect(truncateText(text, 32, "...")).toBe(
      "Go to https://x.dev/items[12]..."
    );
    expect(
      truncateText("Go to https://x.dev/users/{id} and more", 32, "...")
    ).toBe("Go to...");
  });

  it("ends a URL at a quote or an angle bracket", () => {
    expect(
      truncateText(
        'Config: {"url":"https://x.dev/a","items":[1,1,1,1,1,1]}',
        34,
        "..."
      )
    ).toBe('Config: {"url":"https://x.dev/a...');
    expect(
      truncateText("Hi https://x.dev/guide<b>bold</b> end", 25, "...")
    ).toBe("Hi https://x.dev/guide...");
    expect(truncateText("Go to <https://x.dev/guide> now", 29, "...")).toBe(
      "Go to <https://x.dev/guide..."
    );
  });

  it("removes the opening parenthesis when the cut lands right before the URL", () => {
    expect(
      truncateText(
        "Read the docs (https://x.dev/guide/getting-started) today",
        18,
        "..."
      )
    ).toBe("Read the docs...");
    expect(truncateText("Go to https://x.dev/guide today", 9, "...")).toBe(
      "Go to ..."
    );
  });

  it("drops a split parenthesized destination with any scheme", () => {
    expect(
      truncateText("Meet (geo:37.7749,-122.4194,more-detail) there", 20, "...")
    ).toBe("Meet...");
  });

  it("ends a parenthesized URL at its own closing parenthesis", () => {
    const text = "the page (https://x.dev/wiki/Foo_(bar)) tail";
    expect(truncateText(text, 40, "...")).toBe("the page...");
    expect(truncateText(text, 41, "...")).toBe(
      "the page (https://x.dev/wiki/Foo_(bar)..."
    );
  });

  it("does not take part of a word or a spaced label for a URL", () => {
    expect(
      truncateText("Stay at hotel:grand-plaza-downtown tonight", 20, "...")
    ).toBe("Stay at hotel:gra...");
    expect(truncateText("See (Note: some long text)", 10, "...")).toBe(
      "See (No..."
    );
  });

  it("splits a word that has a colon but is not a URL", () => {
    expect(
      truncateText("Run npm:install-everything-now please", 20, "...")
    ).toBe("Run npm:install-e...");
    const list = `Summary ${"k:1,".repeat(300)}`;
    expect(truncateText(list, 1000, "...")).toBe(`${list.slice(0, 997)}...`);
  });

  it.each([
    ["one long word", "a".repeat(200_000)],
    ["dotted letters", "a.".repeat(100_000)],
    ["letters and colons", "a:".repeat(100_000)],
    ["a repeated scheme name", "http".repeat(50_000)],
    ["a repeated www. prefix", "www.".repeat(50_000)],
    ["unclosed parenthesized schemes", "(a:".repeat(66_667)],
    ["letters that end in ://", `${"a".repeat(200_000)}://`],
  ])("truncates 200,000 characters of %s within the test timeout", (_name, text) => {
    expect(truncateText(text, 1000, "...")).toBe(`${text.slice(0, 997)}...`);
  });

  it("counts UTF-16 code units, not bytes", () => {
    const text = `${"é".repeat(10)} docs (https://x.dev/guide)`;
    expect(text).toHaveLength(37);
    expect(truncateText(text, 37, "...")).toBe(text);
    expect(truncateText(text, 36, "...")).toBe(`${"é".repeat(10)} docs...`);
  });

  it("cuts a URL that has nothing in front of it", () => {
    const cut = truncateText(`https://x.dev/${"a".repeat(40)}`, 20, "...");
    expect(cut).toBe("https://x.dev/aaa...");
    expect(cut).toHaveLength(20);
  });
});
