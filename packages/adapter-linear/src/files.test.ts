import { createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { createMockChatInstance, createMockState } from "@chat-adapter/tests";
import { type Attachment, attachmentToFile, Chat, type Message } from "chat";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import commentFiles from "../fixtures/comment-files.json";
import { createLinearAdapter, type LinearAdapter } from "./index";

const ISSUE = "issue-1";
const THREAD = `linear:${ISSUE}:c:root`;
const SESSION = `linear:${ISSUE}:s:session-1`;
const PNG = Buffer.from("png bytes");
const PDF = Buffer.from("pdf bytes");
const CHART = "https://uploads.linear.app/org/chart";
const REPORT = "https://uploads.linear.app/org/report";
const BODY = `Results\n\n![chart.png](${CHART})\n\n[report.pdf](${REPORT})`;
const files = () => [
  { data: PNG, filename: "chart.png" },
  { data: PDF, filename: "report.pdf" },
];

// The real downloader runs on top of this transport.
const download = vi.hoisted(() => vi.fn());
vi.mock("@chat-adapter/shared", async (importOriginal) => {
  const shared = await importOriginal<typeof import("@chat-adapter/shared")>();
  return {
    ...shared,
    downloadAttachment: (
      url: string,
      options: Parameters<typeof shared.downloadAttachment>[1]
    ) => shared.downloadAttachment(url, { ...options, transport: download }),
  };
});

function respond(
  body: Buffer,
  headers: Record<string, string> = {},
  statusCode = 200
) {
  return Object.assign(Readable.from([body]), {
    headers,
    statusCode,
  }) as unknown as IncomingMessage;
}

const put = vi.fn<typeof fetch>();
beforeEach(() => {
  put.mockReset().mockResolvedValue(new Response());
  vi.stubGlobal("fetch", put);
  download.mockReset().mockImplementation(async () => respond(PNG));
});

interface StoredComment {
  body: string;
  createdAt: Date;
  id: string;
  issueId: string;
  parentId?: string;
  updatedAt: Date;
  url: string;
}

/** Linear's API, holding one comment and recording writes. */
function mockLinear(adapter: LinearAdapter, body = "") {
  const comment: StoredComment = {
    id: "root",
    body,
    issueId: ISSUE,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    url: "https://linear.app/c",
  };
  const write = (input: { body: string }) => {
    comment.body = input.body;
    return { comment: Promise.resolve({ ...comment }) };
  };
  const targets = [CHART, REPORT];
  const client = {
    comment: vi.fn(async () => ({ ...comment })),
    createAgentActivity: vi.fn(async ({ content }) => ({
      success: true,
      agentActivity: Promise.resolve({
        id: "activity-1",
        content,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      }),
    })),
    createComment: vi.fn(async (input) => write(input)),
    fileUpload: vi.fn(async () => {
      const assetUrl = targets.shift() ?? `${REPORT}-next`;
      return {
        success: true,
        uploadFile: {
          assetUrl,
          uploadUrl: `${assetUrl.replace("uploads", "storage")}?signature=secret`,
          headers: [{ key: "x-goog-required", value: "yes" }],
        },
      };
    }),
    updateComment: vi.fn(async (_id, input) => write(input)),
  };
  Object.assign(adapter, {
    defaultClient: client,
    defaultOrganizationId: "org-1",
    defaultBotUserId: "bot",
  });
  return client;
}

function setup(body?: string) {
  const adapter = createLinearAdapter({
    apiKey: "lin_api_key",
    webhookSecret: "secret",
  });
  return { adapter, client: mockLinear(adapter, body) };
}

const summary = (attachments: Attachment[]) =>
  attachments.map(({ mimeType, name, type, url }) => [
    type,
    name,
    mimeType,
    url,
  ]);
const BOTH = [
  ["image", "chart.png", "image/png", CHART],
  ["file", "report.pdf", "application/pdf", REPORT],
];

function parse(adapter: LinearAdapter, body: string, organizationId = "org-1") {
  return adapter.parseMessage({
    kind: "comment",
    organizationId,
    comment: {
      id: "c",
      body,
      issueId: ISSUE,
      createdAt: "2025-01-01",
      updatedAt: "2025-01-01",
      user: { type: "user", id: "u", displayName: "u", fullName: "U" },
    } as never,
  });
}

describe("sending files", () => {
  it("uploads in order, then writes one comment with both files", async () => {
    const { adapter, client } = setup();
    let finish!: (response: Response) => void;
    put.mockResolvedValueOnce(new Response()).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const posting = adapter.postMessage(THREAD, {
      markdown: "Results",
      files: files(),
    });
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(client.createComment).not.toHaveBeenCalled();
    finish(new Response());
    const sent = await posting;

    expect(client.fileUpload.mock.calls).toEqual([
      ["image/png", "chart.png", PNG.length],
      ["application/pdf", "report.pdf", PDF.length],
    ]);
    expect(
      put.mock.calls.map(([, init]) => Buffer.from(init?.body as Uint8Array))
    ).toEqual([PNG, PDF]);
    const headers = put.mock.calls[0][1]?.headers as Headers;
    expect(headers.get("content-type")).toBe("image/png");
    expect(headers.get("x-goog-required")).toBe("yes");
    expect(headers.has("authorization")).toBe(false);
    expect(client.createComment).toHaveBeenCalledExactlyOnceWith({
      issueId: ISSUE,
      parentId: "root",
      body: BODY,
    });
    expect(summary(sent.attachments ?? [])).toEqual(BOTH);
  });

  it("posts only files to an agent session", async () => {
    const { adapter, client } = setup();
    const sent = await adapter.postMessage(SESSION, {
      markdown: "",
      files: [files()[0]],
    });
    expect(client.createAgentActivity).toHaveBeenCalledExactlyOnceWith({
      agentSessionId: "session-1",
      content: { type: "response", body: `![chart.png](${CHART})` },
    });
    expect(sent.id).toBe("activity-1");
    expect(summary(sent.attachments ?? [])).toEqual([BOTH[0]]);
  });

  it("leaves messages without files unchanged", async () => {
    const { adapter, client } = setup();
    await adapter.postMessage(THREAD, { raw: "a\n\n\nb", files: [] });
    expect(client.fileUpload).not.toHaveBeenCalled();
    expect(client.createComment.mock.calls[0][0].body).toBe("a\n\n\nb");
  });

  it.each([
    ["a Buffer slice", Buffer.from("xxpng bytesxx").subarray(2, 11)],
    ["an ArrayBuffer", new Uint8Array(PNG).buffer],
    ["a Blob", new Blob([new Uint8Array(PNG)])],
  ])("sends the exact bytes of %s", async (_, data) => {
    const { adapter, client } = setup();
    await adapter.postMessage(THREAD, {
      markdown: "",
      files: [{ data, filename: "data.bin" }],
    });
    expect(client.fileUpload).toHaveBeenCalledWith(
      "application/octet-stream",
      "data.bin",
      PNG.length
    );
    expect(Buffer.from(put.mock.calls[0][1]?.body as Uint8Array)).toEqual(PNG);
  });

  it("keeps awkward filenames in one Markdown node", async () => {
    const { adapter, client } = setup();
    await adapter.postMessage(THREAD, {
      markdown: "",
      files: [
        { data: PNG, filename: "a](https://evil.test) [b\n# c.png" },
        { data: PDF, filename: "no-type", mimeType: "image/webp" },
      ],
    });
    const { body } = client.createComment.mock.calls[0][0];
    expect(summary(parse(adapter, body).attachments)).toEqual([
      ["image", "a](https://evil.test) [b # c.png", "image/png", CHART],
      ["image", "no-type", undefined, REPORT],
    ]);
    expect(body).not.toContain("\n#");
  });

  it.each([
    ["Linear refuses it", { success: false }, undefined],
    ["Linear gives no target", { success: true, uploadFile: null }, undefined],
    ["storage rejects it", undefined, () => new Response("", { status: 403 })],
    [
      "the connection fails",
      undefined,
      () => Promise.reject(new Error("https://storage?signature=secret")),
    ],
  ])("writes nothing when %s for the second file", async (_, reservation, stored) => {
    const { adapter, client } = setup();
    const accept = client.fileUpload.getMockImplementation();
    client.fileUpload.mockImplementationOnce(accept as never);
    if (reservation) {
      client.fileUpload.mockResolvedValueOnce(reservation as never);
    }
    put.mockResolvedValueOnce(new Response());
    if (stored) {
      put.mockImplementationOnce(async () => stored());
    }
    const error = await adapter
      .postMessage(THREAD, { markdown: "Results", files: files() })
      .catch((reason) => reason);
    expect(error.message).toContain("report.pdf");
    expect(JSON.stringify([error.message, error.cause])).not.toContain(
      "secret"
    );
    expect(client.createComment).not.toHaveBeenCalled();
    expect(put).toHaveBeenCalledTimes(reservation ? 1 : 2);
  });
});

describe("editing messages with files", () => {
  it("keeps files across text edits", async () => {
    const { adapter, client } = setup(BODY);
    await adapter.editMessage(THREAD, "root", "One");
    const sent = await adapter.editMessage(THREAD, "root", "Two");
    expect(client.updateComment.mock.calls.map(([, { body }]) => body)).toEqual(
      [BODY.replace("Results", "One"), BODY.replace("Results", "Two")]
    );
    expect(summary(sent.attachments ?? [])).toEqual(BOTH);
  });

  it("uses only the uploads in the new text when it has any", async () => {
    const { adapter, client } = setup(BODY);
    const body = `![chart.png](${CHART}-2)`;
    await adapter.editMessage(THREAD, "root", { markdown: body });
    expect(client.updateComment).toHaveBeenCalledWith("root", { body });
  });

  it("replaces or clears files when asked to", async () => {
    const { adapter, client } = setup(BODY);
    await adapter.editMessage(THREAD, "root", {
      markdown: "New",
      files: [files()[0]],
    });
    await adapter.editMessage(THREAD, "root", { markdown: "None", files: [] });
    expect(client.updateComment.mock.calls.map(([, { body }]) => body)).toEqual(
      [`New\n\n![chart.png](${CHART})`, "None"]
    );
  });

  it("does not update the comment when a replacement fails to upload", async () => {
    const { adapter, client } = setup(BODY);
    put.mockResolvedValue(new Response("", { status: 403 }));
    await expect(
      adapter.editMessage(THREAD, "root", { markdown: "New", files: files() })
    ).rejects.toThrow("chart.png");
    expect(client.updateComment).not.toHaveBeenCalled();
  });

  it("refuses session edits before uploading", async () => {
    const { adapter, client } = setup();
    await expect(
      adapter.editMessage(SESSION, "a", { markdown: "x", files: files() })
    ).rejects.toThrow("append-only");
    expect(client.fileUpload).not.toHaveBeenCalled();
  });
});

describe("receiving files", () => {
  it("finds uploads in order without downloading them", () => {
    const { adapter } = setup();
    const message = parse(adapter, BODY);
    expect(summary(message.attachments)).toEqual(BOTH);
    expect(message.raw.comment.body).toBe(BODY);
    expect(download).not.toHaveBeenCalled();
  });

  it.each([
    ["no alt text", `![](${CHART})`, ["image", "attachment", undefined]],
    [
      "a name in the URL",
      `![](${CHART}.jpg)`,
      ["image", "chart.jpg", "image/jpeg"],
    ],
    [
      "a video link",
      `[clip.mp4](${CHART})`,
      ["video", "clip.mp4", "video/mp4"],
    ],
    [
      "a formatted label",
      `[**notes**.txt](${CHART})`,
      ["file", "notes.txt", "text/plain"],
    ],
    [
      "a name that is not a file type",
      `[constructor](${CHART})`,
      ["file", "constructor", undefined],
    ],
    [
      "a file behind an external thumbnail",
      `[![a](https://example.com/a.png)](${CHART}.pdf)`,
      ["file", "a", undefined],
    ],
    ["a bare URL", `<${CHART}.mp4>`, ["video", "chart.mp4", "video/mp4"]],
    [
      "a linked image",
      `[![](${CHART})](${CHART})`,
      ["image", "attachment", undefined],
    ],
  ])("reads %s", (_, body, expected) => {
    const { adapter } = setup();
    expect(
      summary(parse(adapter, body).attachments).map((file) => file.slice(0, 3))
    ).toEqual([expected]);
  });

  it("ignores everything that is not an upload", () => {
    const { adapter } = setup();
    const body = [
      `\`![a](${CHART}1)\``,
      `\`\`\`\n![a](${CHART}2)\n\`\`\``,
      "![a](https://example.com/a.png)",
      "[doc](https://linear.app/acme/document/spec)",
      "[a](http://uploads.linear.app/org/a)",
      "[a](https://uploads.linear.app.evil.test/org/a)",
      "[a](https://x.uploads.linear.app/org/a)",
      "[a](https://uploads.linear.app:8443/org/a)",
      "[a](https://user@uploads.linear.app/org/a)",
      `[real.txt](${REPORT})`,
    ].join("\n\n");
    expect(parse(adapter, body).attachments.map(({ name }) => name)).toEqual([
      "real.txt",
    ]);
  });

  it("downloads on demand and learns the real type", async () => {
    const { adapter } = setup();
    download.mockResolvedValue(respond(PNG, { "content-type": "image/jpeg" }));
    const file = await attachmentToFile(
      parse(adapter, `![](${CHART})`).attachments[0]
    );
    expect(file).toEqual({
      data: PNG,
      filename: "attachment",
      mimeType: "image/jpeg",
    });
    const [url, , headers] = download.mock.calls[0];
    expect(String(url)).toBe(CHART);
    expect(headers.authorization).toBe("lin_api_key");
  });

  it.each([
    ["an error", respond(PNG, {}, 401)],
    ["a redirect", respond(PNG, { location: "https://evil.test/" }, 302)],
  ])("rejects only the download on %s", async (_, response) => {
    const { adapter } = setup();
    download.mockResolvedValue(response);
    const message = parse(adapter, BODY);
    await expect(message.attachments[0].fetchData?.()).rejects.toThrow();
    expect(download).toHaveBeenCalledOnce();
    expect(message.text).toBe(BODY);
  });
});

describe("credentials for stored messages", () => {
  const store = (message: Message): Attachment[] =>
    JSON.parse(JSON.stringify(message)).attachments;
  const authorizations = () =>
    download.mock.calls.map(([, , headers]) => headers.authorization);

  it("uses each organization's current token and never another's", async () => {
    const adapter = createLinearAdapter({
      clientId: "id",
      clientSecret: "secret",
      webhookSecret: "secret",
    });
    await adapter.initialize(
      createMockChatInstance({ state: createMockState() })
    );
    Object.assign(adapter, { defaultBotUserId: "bot" });
    const install = (organizationId: string, accessToken: string) =>
      adapter.setInstallation(organizationId, {
        accessToken,
        botUserId: "bot",
        expiresAt: null,
        organizationId,
      });
    await install("org-a", "a-old");
    await install("org-b", "b");
    const [a] = store(parse(adapter, BODY, "org-a"));
    const [b] = store(parse(adapter, BODY, "org-b"));
    expect(JSON.stringify(a)).not.toContain("a-old");
    await install("org-a", "a-new");

    await Promise.all(
      [a, b].map((file) => adapter.rehydrateAttachment(file).fetchData?.())
    );
    expect(authorizations().sort()).toEqual(["Bearer a-new", "Bearer b"]);

    await adapter.deleteInstallation("org-a");
    await expect(adapter.rehydrateAttachment(a).fetchData?.()).rejects.toThrow(
      "org-a"
    );
    expect(download).toHaveBeenCalledTimes(2);
  });

  it("asks for a fresh token in Connect mode and sends OAuth tokens as Bearer", async () => {
    const accessToken = vi.fn(async () => "fresh");
    const connect = createLinearAdapter({
      accessToken,
      webhookVerifier: () => true,
    });
    Object.assign(connect, { defaultBotUserId: "bot" });
    const oauth = createLinearAdapter({
      accessToken: "static",
      webhookSecret: "secret",
    });
    Object.assign(oauth, { defaultBotUserId: "bot" });
    for (const adapter of [connect, oauth]) {
      const [file] = store(parse(adapter, BODY));
      await adapter.rehydrateAttachment(file).fetchData?.();
    }
    expect(authorizations()).toEqual(["Bearer fresh", "Bearer static"]);
  });

  it("uses refreshed client credentials", async () => {
    const adapter = createLinearAdapter({
      clientCredentials: { clientId: "id", clientSecret: "secret" },
      webhookSecret: "secret",
    });
    put.mockImplementation(async () =>
      Response.json({ access_token: "renewed", expires_in: 7200 })
    );
    Object.assign(adapter, { accessTokenExpiry: 1, defaultBotUserId: "bot" });
    await parse(adapter, BODY).attachments[0].fetchData?.();
    expect(authorizations()).toEqual(["Bearer renewed"]);
  });

  it("does not add a download to a URL outside Linear's storage", () => {
    const { adapter } = setup();
    const [file] = store(parse(adapter, BODY));
    const changed = { ...file, url: "https://evil.test/chart" };
    expect(adapter.rehydrateAttachment(changed).fetchData).toBeUndefined();
  });
});

it("gives a handler the files of a comment that has no other text", async () => {
  const { adapter } = setup();
  const chat = new Chat({
    userName: "bot",
    adapters: { linear: adapter },
    state: createMockState(),
    logger: "silent",
  });
  vi.spyOn(adapter, "initialize").mockImplementation(async (instance) => {
    Object.assign(adapter, { chat: instance });
  });
  await chat.initialize();
  onTestFinished(() => chat.shutdown());
  const { issueId } = commentFiles.data;
  await chat.getState().subscribe(`linear:${issueId}:c:root`);
  const received: Message[] = [];
  chat.onSubscribedMessage(async (_thread, message) => {
    received.push(message);
  });

  const body = JSON.stringify({
    ...commentFiles,
    webhookTimestamp: Date.now(),
  });
  const tasks: Promise<unknown>[] = [];
  const response = await chat.webhooks.linear(
    new Request("https://example.com/webhook", {
      method: "POST",
      body,
      headers: {
        "linear-signature": createHmac("sha256", "secret")
          .update(body)
          .digest("hex"),
      },
    }),
    { waitUntil: (task) => tasks.push(task) }
  );
  await Promise.all(tasks);

  expect(response.status).toBe(200);
  expect(download).not.toHaveBeenCalled();
  expect(received).toHaveLength(1);
  expect(
    received[0].attachments.map(({ mimeType, name, type }) => [
      type,
      name,
      mimeType,
    ])
  ).toEqual([
    ["image", "Example image 1.2.png", "image/png"],
    ["video", "example-video (1).mp4", "video/mp4"],
    ["file", "example-document.pdf", "application/pdf"],
  ]);
});

it("returns usable files from thread.post(), channel.post() and edit()", async () => {
  const { adapter, client } = setup();
  const chat = new Chat({
    userName: "bot",
    adapters: { linear: adapter },
    state: createMockState(),
    logger: "silent",
  });
  vi.spyOn(adapter, "initialize").mockResolvedValue();
  await chat.initialize();
  onTestFinished(() => chat.shutdown());

  const posted = await chat
    .channel(`linear:${ISSUE}`)
    .post({ markdown: "Results", files: files() });
  const edited = await posted.edit("Caption");
  const again = await edited.edit("Caption two");
  const replied = await chat.thread(THREAD).post({
    markdown: "Copy",
    files: [await attachmentToFile(posted.attachments[0])],
  });

  for (const message of [posted, edited, again]) {
    expect(summary(message.attachments)).toEqual(BOTH);
  }
  expect(replied.attachments).toHaveLength(1);
  expect(client.comment).toHaveBeenCalledTimes(2);
});
