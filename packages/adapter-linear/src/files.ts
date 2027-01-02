import { AdapterError, NetworkError, toBuffer } from "@chat-adapter/shared";
import type { LinearClient } from "@linear/sdk";
import {
  type Attachment,
  type Content,
  type FileUpload,
  type Root,
  stringifyMarkdown,
  toPlainText,
  walkAst,
} from "chat";

const UPLOAD_TIMEOUT_MS = 120_000;
const WHITESPACE_PATTERN = /\s+/g;

const MIME_TYPES = new Map(
  Object.entries({
    csv: "text/csv",
    gif: "image/gif",
    html: "text/html",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    json: "application/json",
    log: "text/plain",
    md: "text/markdown",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    mp4: "video/mp4",
    pdf: "application/pdf",
    png: "image/png",
    svg: "image/svg+xml",
    txt: "text/plain",
    wav: "audio/wav",
    webm: "video/webm",
    webp: "image/webp",
    xml: "application/xml",
    zip: "application/zip",
  })
);

function inferMimeType(filename: string): string | undefined {
  return MIME_TYPES.get(filename.split(".").pop()?.toLowerCase() ?? "");
}

/** Whether `url` is a file in Linear's private storage, which needs the bot's credentials. */
export function isLinearUpload(url: string): boolean {
  try {
    const { origin, password, pathname, username } = new URL(url);
    return (
      origin === "https://uploads.linear.app" &&
      pathname.length > 1 &&
      !(username || password)
    );
  } catch {
    return false;
  }
}

export interface LinearUpload {
  attachment: Attachment & { url: string };
  markdown: string;
}

/** Linear has no list of files on a comment. Uploads are images and links in its Markdown. */
export function findUploads(ast: Root): LinearUpload[] {
  const uploads = new Map<string, LinearUpload>();
  walkAst(ast, (node) => {
    if (
      (node.type !== "image" && node.type !== "link") ||
      !isLinearUpload(node.url) ||
      uploads.has(node.url) ||
      // An image that links to itself is one file, and the image names it.
      (node.type === "link" &&
        node.children.some(
          (child) => child.type === "image" && child.url === node.url
        ))
    ) {
      return node;
    }
    const label =
      node.type === "image"
        ? node.alt
        : toPlainText({ type: "root", children: [node] });
    const segment = new URL(node.url).pathname.split("/").pop() ?? "";
    // A bare URL is its own label.
    const name =
      (label === node.url ? "" : label?.trim()) ||
      (segment.includes(".") ? segment : "attachment");
    const mimeType = inferMimeType(name);
    const kind = node.type === "image" ? "image" : mimeType?.split("/")[0];
    uploads.set(node.url, {
      attachment: {
        type:
          kind === "image" || kind === "video" || kind === "audio"
            ? kind
            : "file",
        name,
        url: node.url,
        ...(mimeType ? { mimeType } : {}),
      },
      markdown: toMarkdown(node),
    });
    return node;
  });
  return [...uploads.values()];
}

function toMarkdown(node: Content): string {
  return stringifyMarkdown({
    type: "root",
    children: [{ type: "paragraph", children: [node] } as Content],
  } as Root).trim();
}

/**
 * Upload files to Linear in order and return the Markdown that shows each one.
 * Throws on the first failure, before anything refers to the files.
 */
export async function uploadFiles(
  client: LinearClient,
  files: FileUpload[],
  checkStop?: () => Promise<void>
): Promise<string[]> {
  const markdown: string[] = [];
  for (const file of files) {
    const name =
      file.filename.replace(WHITESPACE_PATTERN, " ").trim() || "file";
    const mimeType =
      file.mimeType ?? inferMimeType(name) ?? "application/octet-stream";
    const data = await toBuffer(file.data, { platform: "linear" });
    await checkStop?.();
    const { success, uploadFile } = await client.fileUpload(
      mimeType,
      name,
      data.length
    );
    if (!(success && uploadFile)) {
      throw new AdapterError(`Linear did not accept "${name}"`, "linear");
    }
    await checkStop?.();
    await putFile(uploadFile, data, mimeType, name);
    markdown.push(
      toMarkdown(
        mimeType.startsWith("image/")
          ? { type: "image", alt: name, url: uploadFile.assetUrl }
          : {
              type: "link",
              children: [{ type: "text", value: name }],
              url: uploadFile.assetUrl,
            }
      )
    );
  }
  return markdown;
}

async function putFile(
  target: { headers: { key: string; value: string }[]; uploadUrl: string },
  data: Buffer,
  mimeType: string,
  name: string
): Promise<void> {
  const headers = new Headers({
    "cache-control": "public, max-age=31536000",
    "content-type": mimeType,
  });
  for (const { key, value } of target.headers) {
    headers.set(key, value);
  }
  let status: string;
  try {
    const response = await fetch(target.uploadUrl, {
      method: "PUT",
      headers,
      body: new Uint8Array(data),
      redirect: "error",
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (response.ok) {
      return;
    }
    status = String(response.status);
  } catch (error) {
    status = error instanceof Error ? error.name : "request failed";
  }
  // The upload URL is signed, so neither it nor the cause goes in the error.
  throw new NetworkError("linear", `Failed to upload "${name}": ${status}`);
}
