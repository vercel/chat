import { after } from "next/server";
import { bot } from "@/lib/bot";
import { useLogger as getRequestLogger, withEvlog } from "@/lib/evlog";
import { runChat } from "@/lib/logging";
import { recorder } from "@/lib/recorder";

type Platform = keyof typeof bot.webhooks;

async function handlePost(
  request: Request,
  { params }: { params: Promise<{ platform: string }> }
): Promise<Response> {
  const requestLog = getRequestLogger();
  requestLog.set({ route: "webhook" });
  const { platform } = await params;

  // Check if we have a webhook handler for this platform
  const webhookHandler = bot.webhooks[platform as Platform];
  if (!webhookHandler) {
    return new Response(`Unknown platform: ${platform}`, { status: 404 });
  }

  const recordingRequest = recorder.isEnabled ? request.clone() : null;

  // Handle the webhook with waitUntil for background processing
  // Next.js after() ensures work completes after the response is sent
  const response = await runChat(
    requestLog,
    platform,
    (options) => webhookHandler(request, options),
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
  const requestLog = getRequestLogger();
  requestLog.set({ route: "webhook" });
  const { platform } = await params;

  const webhookHandler = bot.webhooks[platform as Platform];
  if (!webhookHandler) {
    return new Response(`${platform} adapter not configured`, {
      status: 404,
    });
  }

  requestLog.set({ platform });
  // If the request has verification query params, forward to the adapter
  const url = new URL(request.url);
  if (
    url.searchParams.has("hub.mode") ||
    url.searchParams.has("hub.verify_token") ||
    url.searchParams.has("crc_token")
  ) {
    return webhookHandler(request);
  }

  return new Response(`${platform} webhook endpoint is active`, {
    status: 200,
  });
}

export const POST = withEvlog(handlePost);
export const GET = withEvlog(handleGet);
