import { redisUrlEnv } from "../../env";
import { adapterSource } from "../../source";
import type { CatalogAdapter } from "../../types";

export const redis = {
  description:
    "Production-ready state adapter using Redis for persistence and distributed locking.",
  env: {
    config: ["client", "keyPrefix"],
    credentialModes: [
      {
        label: "Connection URL",
        vars: [redisUrlEnv],
      },
      {
        label: "Existing client",
        vars: [],
      },
    ],
  },
  factoryExport: "createRedisState",
  features: {
    persistence: "yes",
    multiInstance: "yes",
    subscriptions: "yes",
    distributedLocking: "yes",
    keyValueCache: { status: "yes", label: "TTL" },
    lists: "yes",
    queues: "yes",
    automaticReconnect: "yes",
    keyPrefix: "yes",
  },
  group: "official",
  icon: "redis",
  name: "Redis",
  packageName: "@chat-adapter/state-redis",
  peerDeps: ["redis"],
  ...adapterSource(
    "https://github.com/vercel/chat/tree/main/packages/state-redis"
  ),
  slug: "redis",
  type: "state",
} as const satisfies CatalogAdapter;
