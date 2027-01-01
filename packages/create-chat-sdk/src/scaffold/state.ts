import fs from "node:fs";
import path from "node:path";
import { frameworks } from "../frameworks.js";
import type { Framework } from "../types.js";
import { readProjectJson, writeProjectJson } from "./fs.js";

const paths = [
  ...Object.values(frameworks).flatMap(({ auth, discord, web }) => [
    auth,
    discord,
    web,
  ]),
  "vercel.json",
  "pnpm-workspace.yaml",
] as const;

type File = (typeof paths)[number];

export interface State {
  files: File[];
  framework?: Framework;
  version: 1;
}

const file = ".chat-sdk.json";
const allowed = new Set<string>(paths);

const isFile = (value: unknown): value is File =>
  typeof value === "string" && allowed.has(value);

export const readState = (projectDir: string): State => {
  if (!fs.existsSync(path.join(projectDir, file))) {
    return { files: [], version: 1 };
  }

  try {
    const state = readProjectJson<Partial<State>>(projectDir, file);
    if (
      state.version !== 1 ||
      !Array.isArray(state.files) ||
      !state.files.every(isFile)
    ) {
      return { files: [], version: 1 };
    }
    if (
      typeof state.framework === "string" &&
      Object.hasOwn(frameworks, state.framework)
    ) {
      return { files: state.files, framework: state.framework, version: 1 };
    }
    return { files: state.files, version: 1 };
  } catch {
    return { files: [], version: 1 };
  }
};

export const writeState = (
  projectDir: string,
  files: readonly File[],
  framework: Framework
): void => {
  writeProjectJson(projectDir, file, { files, framework, version: 1 });
};
