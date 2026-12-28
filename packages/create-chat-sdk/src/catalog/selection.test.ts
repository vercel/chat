import { ADAPTER_NAMES, getAdapter } from "@chat-adapter/catalog";
import { describe, expect, it } from "vitest";
import { CLI_SCAFFOLD_SPEC, getCliScaffoldSpec } from "./scaffold-spec.js";
import {
  defaultStateAdapter,
  resolveAdapterSelection,
  resolveAdapterValue,
} from "./selection.js";

describe("CLI_SCAFFOLD_SPEC", () => {
  it("covers every catalog adapter", () => {
    expect(Object.keys(CLI_SCAFFOLD_SPEC).sort()).toEqual([...ADAPTER_NAMES]);
  });

  it("throws for unknown scaffold specs", () => {
    expect(() => getCliScaffoldSpec("not-real")).toThrow(
      "Missing scaffold spec for not-real"
    );
  });
});

describe("resolveAdapterValue", () => {
  it("returns catalog slugs", () => {
    expect(resolveAdapterValue("slack")).toBe("slack");
  });

  it("suggests only supported adapters for unknown values", () => {
    const resolveUnknown = () => resolveAdapterValue("not-real");
    expect(resolveUnknown).toThrow("Unknown adapter value: not-real");
    expect(resolveUnknown).toThrow("slack");
    expect(resolveUnknown).not.toThrow("google-reviews");
  });

  it("rejects Google Reviews even alongside a supported adapter", () => {
    expect(() => resolveAdapterSelection(["slack", "google-reviews"])).toThrow(
      "approval before posting public review replies"
    );
  });

  it("rejects adapters incompatible with the webhook-only scaffold", () => {
    expect(() => resolveAdapterValue("matrix")).toThrow("not supported");
    expect(() => resolveAdapterValue("lark")).toThrow("not supported");
    expect(() => resolveAdapterValue("cloudflare-agents")).toThrow(
      "not supported"
    );
  });
});

describe("resolveAdapterSelection", () => {
  it("resolves platforms and state adapters", () => {
    const selection = resolveAdapterSelection(["slack", "redis"]);
    expect(selection.platformAdapters.map((adapter) => adapter.slug)).toEqual([
      "slack",
    ]);
    expect(selection.stateAdapter.slug).toBe("redis");
  });

  it("dedupes repeated platform adapters", () => {
    const selection = resolveAdapterSelection(["slack", "slack"]);
    expect(selection.platformAdapters).toHaveLength(1);
  });

  it("defaults to memory state", () => {
    const selection = resolveAdapterSelection(["slack"]);
    expect(selection.stateAdapter.slug).toBe("memory");
  });

  it("throws on multiple state adapters", () => {
    expect(() => resolveAdapterSelection(["memory", "redis"])).toThrow(
      'Choose one state adapter. Received "memory" and "redis"'
    );
  });
});

describe("state adapter helpers", () => {
  it("returns memory as the default state adapter", () => {
    expect(defaultStateAdapter()).toBe(getAdapter("memory"));
  });
});
