import type { SlackEvent } from "./event";

const origins = new Set([
  "https://files.slack.com",
  "https://files.slack-gov.com",
  "https://slack-files.com",
  "https://slack-files-gov.com",
]);

export function isSlackAuthUrl(url: string, apiUrl?: string): boolean {
  try {
    const origin = new URL(url).origin;
    return (
      origins.has(origin) ||
      (apiUrl !== undefined && origin === new URL(apiUrl).origin)
    );
  } catch {
    return false;
  }
}

// Slack sets url_private on remote files too, so the URL alone is insufficient.
export function isSlackHostedFile(
  file: NonNullable<SlackEvent["files"]>[number]
): boolean {
  return (
    file.is_external !== true &&
    file.mode !== "external" &&
    file.filetype !== "remote" &&
    (file.is_external === false ||
      file.mode === "hosted" ||
      file.mode === "snippet" ||
      file.mode === "post")
  );
}
