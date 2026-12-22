import type { Attachment, FileUpload } from "./types";

/**
 * Convert an incoming attachment to a file for `thread.post()`.
 * Uses `data` when present and calls `fetchData()` otherwise. The helper
 * never requests `attachment.url` directly. Missing or blank filenames
 * default to `"attachment"`.
 */
export async function attachmentToFile(
  attachment: Attachment
): Promise<FileUpload> {
  const data = attachment.data ?? (await attachment.fetchData?.());
  if (data === undefined) {
    throw new Error("Attachment must provide data or fetchData().");
  }

  const { name, mimeType } = attachment;
  return {
    data,
    filename: name?.trim() ? name : "attachment",
    ...(mimeType !== undefined ? { mimeType } : {}),
  };
}
