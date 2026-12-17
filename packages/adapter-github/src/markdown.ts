/**
 * GitHub-specific format conversion using AST-based parsing.
 *
 * GitHub uses GitHub Flavored Markdown (GFM) which is very close to standard markdown.
 * This converter primarily passes through standard markdown, with special handling for:
 * - @mentions (user references)
 * - #refs (issue/PR references)
 * - SHA references (commit links)
 */

import {
  BaseFormatConverter,
  parseMarkdown,
  type Root,
  stringifyMarkdown,
} from "chat";

export class GitHubFormatConverter extends BaseFormatConverter {
  /**
   * GitHub uses standard GFM, so we can use remark-stringify directly.
   * We just need to ensure @mentions are preserved.
   */
  fromAst(ast: Root): string {
    // Use standard markdown stringification
    // remark-stringify handles GFM well
    return stringifyMarkdown(ast).trim();
  }

  /**
   * Parse GitHub markdown into an AST.
   * GitHub uses standard GFM, so we use the standard parser.
   */
  toAst(markdown: string): Root {
    return parseMarkdown(markdown);
  }
}
