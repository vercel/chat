import { after } from "next/server";
import { bot } from "@/lib/bot";
import {
  createError,
  useLogger as getRequestLogger,
  withEvlog,
} from "@/lib/evlog";
import { runChat } from "@/lib/logging";
import { recorder } from "@/lib/recorder";

type Platform = keyof typeof bot.webhooks;

function getWebhookHandler(platform: string) {
  const requestLog = getRequestLogger();
  requestLog.set({ route: "webhook" });
  const handler = Object.hasOwn(bot.webhooks, platform)
    ? bot.webhooks[platform as Platform]
    : undefined;
  if (!handler) {
    const code = "UNKNOWN_PLATFORM";
    requestLog.set({ errorCode: code });
    throw createError({
      status: 404,
      code,
      message: "Unknown platform",
      why: "No webhook adapter is configured for this platform.",
      fix: "Check the platform in the webhook URL and the adapter configuration.",
    });
  }
  return { handler, requestLog };
}

async function handlePost(
  request: Request,
  { params }: { params: Promise<{ platform: string }> }
): Promise<Response> {
  const { platform } = await params;
  const { handler, requestLog } = getWebhookHandler(platform);
  const recordingRequest = recorder.isEnabled ? request.clone() : null;

  // Handle the webhook with waitUntil for background processing
  // Next.js after() ensures work completes after the response is sent
  const response = await runChat(
    requestLog,
    platform,
    (options) => handler(request, options),
    (task) => after(task)
  );
  // Only successful, adapter-verified deliveries are eligible for recording.
  if (recordingRequest && response.ok) {
    await recorder.recordWebhook(platform, recordingRequest);
  }
  return response;
}

// GET handler — serves as health check, but also forwards to webhook handler
// for platforms that need GET verification (e.g. WhatsApp/Facebook hub
// challenge, X CRC challenge)
async function handleGet(
  request: Request,
  { params }: { params: Promise<{ platform: string }> }
): Promise<Response> {
  const { platform } = await params;
  const { handler, requestLog } = getWebhookHandler(platform);
  requestLog.set({ platform });
  // If the request has verification query params, forward to the adapter
  const url = new URL(request.url);
  if (
    url.searchParams.has("hub.mode") ||
    url.searchParams.has("hub.verify_token") ||
    url.searchParams.has("crc_token")
  ) {
    return handler(request);
  }

  return new Response(`${platform} webhook endpoint is active`, {
    status: 200,
  });
}

export const POST = withEvlog(handlePost);
export const GET = withEvlog(handleGet);
