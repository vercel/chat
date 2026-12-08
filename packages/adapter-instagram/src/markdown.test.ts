import type { Root } from "chat";
import { describe, expect, it } from "vitest";
import { InstagramFormatConverter } from "./markdown";

const converter = new InstagramFormatConverter();

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const nested of Object.values(value)) {
      deepFreeze(nested);
    }
    Object.freeze(value);
  }
  return value;
}

describe("InstagramFormatConverter", () => {
  it("round-trips text and markdown through mdast", () => {
    const ast = converter.toAst("**Available** today");
    expect(ast.type).toBe("root");
    expect(converter.fromAst(ast)).toBe("Available today");
  });

  it("renders supported postable shapes", () => {
    expect(converter.renderPostable("hello")).toBe("hello");
    expect(converter.renderPostable({ raw: "raw" })).toBe("raw");
    expect(converter.renderPostable({ markdown: "**bold**" })).toBe("bold");
    expect(converter.renderPostable({ ast: converter.toAst("from ast") })).toBe(
      "from ast"
    );
  });

  it("keeps the destination of a labeled link", () => {
    expect(
      converter.renderPostable({ markdown: "See [the docs](https://x.dev)" })
    ).toBe("See the docs (https://x.dev)");
    expect(converter.fromMarkdown("[**Bold** docs](https://x.dev)")).toBe(
      "Bold docs (https://x.dev)"
    );
    expect(
      converter.fromMarkdown("- [Guide](https://x.dev/guide)\n- Tips")
    ).toBe("Guide (https://x.dev/guide)\nTips");
  });

  it("writes a link whose text is its address once", () => {
    expect(converter.fromMarkdown("Go to https://x.dev/a now")).toBe(
      "Go to https://x.dev/a now"
    );
    expect(converter.fromMarkdown("Go to <https://x.dev>")).toBe(
      "Go to https://x.dev"
    );
    expect(converter.fromMarkdown("Go to [https://x.dev](https://x.dev)")).toBe(
      "Go to https://x.dev"
    );
    expect(converter.fromMarkdown("Go to [](https://x.dev)")).toBe(
      "Go to https://x.dev"
    );
    expect(converter.fromMarkdown("Go to www.x.dev")).toBe("Go to www.x.dev");
    expect(converter.fromMarkdown("Email help@x.dev")).toBe("Email help@x.dev");
    expect(converter.fromMarkdown("Email <help@x.dev>")).toBe(
      "Email help@x.dev"
    );
  });

  it("keeps the destination when the text only resembles the address", () => {
    expect(
      converter.fromMarkdown("[localhost:3000](http://localhost:3000)")
    ).toBe("localhost:3000 (http://localhost:3000)");
    expect(converter.fromMarkdown("[wiki](http://wiki)")).toBe(
      "wiki (http://wiki)"
    );
    expect(converter.fromMarkdown("[ftp.x.dev](http://ftp.x.dev)")).toBe(
      "ftp.x.dev (http://ftp.x.dev)"
    );
    expect(converter.fromMarkdown("[support](mailto:support)")).toBe(
      "support (mailto:support)"
    );
    expect(converter.fromMarkdown("[www.x.dev](https://www.x.dev)")).toBe(
      "www.x.dev (https://www.x.dev)"
    );
  });

  it("writes an uppercase www. or email address once", () => {
    expect(converter.fromMarkdown("Go to WWW.X.dev")).toBe("Go to WWW.X.dev");
    expect(converter.fromMarkdown("Email Help@X.dev")).toBe("Email Help@X.dev");
  });

  it("trims the link text before joining it with the destination", () => {
    expect(converter.fromMarkdown("[  spaced  ](https://x.dev)")).toBe(
      "spaced (https://x.dev)"
    );
    expect(converter.fromMarkdown("Go to [ ](https://x.dev) now")).toBe(
      "Go to https://x.dev now"
    );
  });

  it("keeps the destination of a reference-style link", () => {
    expect(
      converter.fromMarkdown("See [the docs][1] now\n\n[1]: https://x.dev")
    ).toBe("See the docs (https://x.dev) now");
    expect(
      converter.fromMarkdown("See [Docs][] now\n\n[docs]: https://x.dev")
    ).toBe("See Docs (https://x.dev) now");
    expect(
      converter.fromMarkdown(
        "See [the docs] now\n\n[The Docs]: https://x.dev 'Title'"
      )
    ).toBe("See the docs (https://x.dev) now");
    expect(
      converter.fromMarkdown("[1]: https://x.dev\n\nSee [the docs][1] now")
    ).toBe("See the docs (https://x.dev) now");
  });

  it("resolves a reference to its own definition", () => {
    expect(
      converter.fromMarkdown(
        "[a][one] and [b][two]\n\n[one]: https://one.dev\n[two]: https://two.dev"
      )
    ).toBe("a (https://one.dev) and b (https://two.dev)");
    expect(
      converter.fromMarkdown(
        "[a][1]\n\n[1]: https://first.dev\n[1]: https://second.dev"
      )
    ).toBe("a (https://first.dev)");
    expect(
      converter.fromMarkdown(
        "> [a][q]\n>\n> [q]: https://q.dev\n\nafter [b][q]"
      )
    ).toBe("a (https://q.dev)\n\nafter b (https://q.dev)");
  });

  it("writes a reference with no definition as its text", () => {
    const ast: Root = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "See " },
            {
              type: "linkReference",
              identifier: "missing",
              referenceType: "full",
              children: [{ type: "text", value: "the docs" }],
            },
            { type: "text", value: " and " },
            {
              type: "imageReference",
              identifier: "missing",
              referenceType: "full",
              alt: "logo",
            },
          ],
        },
      ],
    };
    expect(converter.fromAst(ast)).toBe("See the docs and logo");
  });

  it("keeps the address of an image", () => {
    expect(converter.fromMarkdown("![logo](https://x.dev/a.png)")).toBe(
      "logo (https://x.dev/a.png)"
    );
    expect(converter.fromMarkdown("Look: ![](https://x.dev/a.png)")).toBe(
      "Look: https://x.dev/a.png"
    );
    expect(
      converter.fromMarkdown("![logo][img]\n\n[img]: https://x.dev/a.png")
    ).toBe("logo (https://x.dev/a.png)");
  });

  it("writes an image with no alt text as its address", () => {
    const ast: Root = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "Look: " },
            { type: "image", url: "https://x.dev/a.png" },
            { type: "text", value: " and " },
            { type: "image", url: "https://x.dev/b.png", alt: null },
          ],
        },
      ],
    };
    expect(converter.fromAst(ast)).toBe(
      "Look: https://x.dev/a.png and https://x.dev/b.png"
    );
  });

  it("writes a linked image as its alt text and the link destination", () => {
    expect(
      converter.fromMarkdown("[![logo](https://x.dev/a.png)](https://x.dev)")
    ).toBe("logo (https://x.dev)");
  });

  it("leaves out a destination that can't be opened from a message", () => {
    expect(converter.fromMarkdown("[see below](#section)")).toBe("see below");
    expect(converter.fromMarkdown("[the guide](/docs/guide)")).toBe(
      "the guide"
    );
    expect(converter.fromMarkdown("[the guide](docs/guide.md)")).toBe(
      "the guide"
    );
    expect(converter.fromMarkdown("![chart](/img/chart.png)")).toBe("chart");
    expect(
      converter.fromMarkdown("![dot](data:image/png;base64,iVBORw0KGgo=)")
    ).toBe("dot");
    expect(converter.fromMarkdown("Back to top [](#top)")).toBe("Back to top");
    expect(
      converter.fromMarkdown("![dot](DATA:image/png;base64,iVBORw0KGgo=)")
    ).toBe("dot");
  });

  it("keeps a destination with a scheme other than http", () => {
    expect(converter.fromMarkdown("[call us](tel:+15550100)")).toBe(
      "call us (tel:+15550100)"
    );
    expect(converter.fromMarkdown("[write us](mailto:help@x.dev)")).toBe(
      "write us (mailto:help@x.dev)"
    );
    expect(converter.fromMarkdown("[cdn](//cdn.x.dev/a.js)")).toBe(
      "cdn (//cdn.x.dev/a.js)"
    );
    expect(converter.fromMarkdown("[shout](HTTPS://X.DEV/A)")).toBe(
      "shout (HTTPS://X.DEV/A)"
    );
  });

  it("does not change the input AST", () => {
    const markdown = [
      "See [the docs](https://x.dev) and ![logo](https://x.dev/a.png)",
      "- [Guide][g]\n- **Bold** tip",
      "[g]: https://x.dev/guide",
    ].join("\n\n");
    const ast = converter.toAst(markdown);
    const before = JSON.stringify(ast);
    // Module code is strict, so a write to the frozen AST throws.
    expect(converter.fromAst(deepFreeze(ast))).toBe(
      [
        "See the docs (https://x.dev) and logo (https://x.dev/a.png)",
        "Guide (https://x.dev/guide)\nBold tip",
      ].join("\n\n")
    );
    expect(JSON.stringify(ast)).toBe(before);
  });

  it("renders an AST that holds values that can't be cloned", () => {
    const ast = converter.toAst("See [the docs](https://x.dev) now");
    const paragraph = ast.children[0];
    if (paragraph?.type !== "paragraph") {
      throw new Error("Expected a paragraph");
    }
    const data = { render: () => "rendered" };
    paragraph.data = data;
    for (const child of paragraph.children) {
      child.data = data;
    }
    expect(converter.fromAst(ast)).toBe("See the docs (https://x.dev) now");
    expect(paragraph.data).toBe(data);
  });

  it("extracts plain text", () => {
    expect(converter.extractPlainText("**bold** text")).toBe("bold text");
  });
});
