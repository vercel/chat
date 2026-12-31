import { afterEach, describe, expect, it, vi } from "vitest";
import { type Attachment, attachmentToFile, type FileUpload } from "./index";

describe("attachmentToFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses even an empty buffer without fetching or forwarding source metadata", async () => {
    const data = Buffer.alloc(0);
    const fetchData = vi.fn().mockResolvedValue(Buffer.from("remote"));
    const file = await attachmentToFile({
      type: "file",
      data,
      fetchData,
      fetchMetadata: { fileId: "private" },
      url: "https://example.com/private",
      name: "empty.txt",
      mimeType: "text/plain",
    });

    expect(file).toStrictEqual({
      data,
      filename: "empty.txt",
      mimeType: "text/plain",
    });
    expect(fetchData).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    "",
    "  ",
  ])("keeps a Blob and uses a fallback filename for %j", async (name) => {
    const data = new Blob(["content"]);
    const file = await attachmentToFile({ type: "file", data, name });

    expect(file.data).toBe(data);
    expect(file).toStrictEqual({ data, filename: "attachment" });
  });

  it("calls fetchData once on the attachment and uses its ArrayBuffer", async () => {
    const data = new Uint8Array([1, 2, 3]).buffer;
    const fetchData = vi.fn().mockResolvedValue(data);
    const attachment: Attachment = {
      type: "audio",
      name: "sound.ogg",
      fetchData,
    };

    const file: FileUpload = await attachmentToFile(attachment);

    expect(file).toStrictEqual({ data, filename: "sound.ogg" });
    expect(fetchData).toHaveBeenCalledOnce();
    expect(fetchData.mock.contexts[0]).toBe(attachment);
  });

  it("propagates the original fetchData error", async () => {
    const error = new Error("Download failed");
    const fetchData = vi.fn().mockRejectedValue(error);

    await expect(attachmentToFile({ type: "image", fetchData })).rejects.toBe(
      error
    );
  });

  it("rejects a URL-only attachment without requesting the URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("remote"));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      attachmentToFile({ type: "file", url: "https://example.com/file" })
    ).rejects.toThrow("Attachment must provide data or fetchData().");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
