export class BodyTooLargeError extends Error {}

// Enforce the actual byte count even for chunked and compressed responses.
export async function readJson(
  input: Request | Response,
  maxBytes: number
): Promise<unknown> {
  const reader = input.body?.getReader();
  if (!reader) {
    throw new Error("Missing JSON body");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        const bytes = Buffer.concat(chunks, size);
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        );
      }
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new BodyTooLargeError("JSON body exceeds the size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}
