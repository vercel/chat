import fs from "node:fs";
import path from "node:path";
import { log, spinner } from "@clack/prompts";
import { execa } from "execa";
import { parseDocument } from "yaml";
import { frameworks } from "../frameworks.js";
import { generateBotTs } from "../generators/bot.js";
import { generateEnvExample } from "../generators/env-example.js";
import {
  generatePackageJson,
  OPENAI_BASE_VERSION,
} from "../generators/package-json.js";
import { generateReadme } from "../generators/readme.js";
import {
  generateAuthStub,
  generateVercelJson,
  needsDiscordGateway,
  needsVercelJson,
  needsWebRoute,
} from "../generators/routes.js";
import type { ProjectConfig, ScaffoldOptions } from "../types.js";
import {
  copyDir,
  readProjectJson,
  removeProjectFile,
  writeProjectFile,
  writeProjectJson,
} from "./fs.js";
import { readState, type State, writeState } from "./state.js";
import { templateDir } from "./template.js";

// Only replace unmodified CLI settings on --force. Never merge or discard user YAML.
const nuxtBuilds = "allowBuilds:\n  esbuild: false\n";
const githubOverride = `# GitHub Tools requires TanStack AI 0.64.\noverrides:\n  "@tanstack/openai-base": "${OPENAI_BASE_VERSION}"\n`;

const workspaceFile = "pnpm-workspace.yaml";

function syncPnpmSettings(
  projectDir: string,
  config: ProjectConfig,
  previous: State,
  files: State["files"]
) {
  const pnpm = config.packageManager === "pnpm";
  const needsOverride = pnpm && config.ai === "tanstack" && config.githubTools;
  const pathToFile = path.join(projectDir, workspaceFile);
  const stat = fs.lstatSync(pathToFile, { throwIfNoEntry: false });
  if (stat) {
    const existing = stat.isFile()
      ? fs.readFileSync(pathToFile, "utf8")
      : undefined;
    const owned =
      previous.files.includes(workspaceFile) &&
      existing !== undefined &&
      [nuxtBuilds, githubOverride, nuxtBuilds + githubOverride].includes(
        existing
      );
    if (!owned) {
      if (needsOverride) {
        if (existing === undefined) {
          throw new Error(
            `GitHub Tools with TanStack AI requires a regular ${workspaceFile} file. Choose a new directory or replace the link or directory before retrying.`
          );
        }
        const doc = parseDocument(existing);
        if (
          doc.errors.length ||
          doc.getIn(["overrides", "@tanstack/openai-base"]) !==
            OPENAI_BASE_VERSION
        ) {
          throw new Error(
            `GitHub Tools with TanStack AI requires this setting in ${workspaceFile}. Add it to your existing overrides and retry, or choose a new directory:\n${githubOverride}`
          );
        }
      }
      return;
    }
  }
  // pnpm 11+ requires explicit build settings for Nuxt's esbuild.
  const settings =
    (pnpm && config.framework === "nuxt" ? nuxtBuilds : "") +
    (needsOverride ? githubOverride : "");
  if (settings) {
    writeProjectFile(projectDir, workspaceFile, settings);
    files.push(workspaceFile);
  } else if (stat) {
    removeProjectFile(projectDir, workspaceFile);
  }
}

/**
 * Create a project on disk from the resolved config.
 *
 * File generation failures are fatal and are re-thrown after stopping the
 * spinner. Git initialization and dependency installation failures are
 * non-fatal because the generated files are still usable; the CLI prints manual
 * follow-up commands for those steps.
 *
 * @param config - Project configuration.
 * @param options - Filesystem and output options.
 * @returns Whether scaffolding completed. `false` means the user cancelled.
 */
export async function scaffold(
  config: ProjectConfig,
  options: ScaffoldOptions
): Promise<boolean> {
  const projectDir = path.resolve(process.cwd(), config.name);

  if (
    fs.existsSync(projectDir) &&
    fs.readdirSync(projectDir).length > 0 &&
    !options.force
  ) {
    throw new Error(
      `Directory "${config.name}" already exists and is not empty. Re-run with --force to overwrite generated files.`
    );
  }

  const createSpinner = options.quiet ? null : spinner();
  createSpinner?.start("Creating project files");

  try {
    const framework = config.framework;
    const spec = frameworks[framework];
    const previousState = readState(projectDir);
    if (previousState.framework && previousState.framework !== framework) {
      throw new Error(
        `Found framework "${previousState.framework}" in "${config.name}". Choose a new directory to switch frameworks.`
      );
    }
    // Older scaffolds have no recorded framework. A shared Node entry point
    // does not identify a particular framework.
    for (const other of Object.values(frameworks)) {
      if (
        other !== spec &&
        other.config !== "src/index.ts" &&
        fs.existsSync(path.join(projectDir, other.config))
      ) {
        throw new Error(
          `Found ${other.config} in "${config.name}". Choose a new directory to switch frameworks.`
        );
      }
    }

    const files: State["files"] = [];
    syncPnpmSettings(projectDir, config, previousState, files);
    const shared = templateDir();
    copyDir(shared, projectDir);
    copyDir(path.join(shared, "..", "_frameworks", framework), projectDir);
    writeProjectFile(projectDir, ".env.example", generateEnvExample(config));
    writeProjectFile(projectDir, spec.config, spec.generateConfig(config));
    writeProjectFile(projectDir, "README.md", generateReadme(config));
    writeProjectFile(projectDir, spec.bot, generateBotTs(config));

    if (needsWebRoute(config)) {
      files.push(spec.web, spec.auth);
      writeProjectFile(projectDir, spec.web, spec.generateWeb());
      writeProjectFile(projectDir, spec.auth, generateAuthStub());
    }
    if (needsDiscordGateway(config)) {
      files.push(spec.discord);
      writeProjectFile(projectDir, spec.discord, spec.generateDiscord());
    }
    if (needsVercelJson(config)) {
      files.push("vercel.json");
      writeProjectFile(projectDir, "vercel.json", generateVercelJson(config));
    }
    // Remove only optional files owned by a previous scaffold.
    for (const file of previousState.files) {
      // Workspace settings also require a content check in syncPnpmSettings.
      if (file !== workspaceFile && !files.includes(file)) {
        removeProjectFile(projectDir, file);
      }
    }

    const packageJson = readProjectJson<Record<string, unknown>>(
      projectDir,
      "package.json"
    );
    writeProjectJson(
      projectDir,
      "package.json",
      generatePackageJson(packageJson, config)
    );
    writeState(projectDir, files, framework);
  } catch (error) {
    createSpinner?.stop("Failed to create project files.");
    throw error;
  }

  createSpinner?.stop("Project files created.");

  if (config.shouldInitializeGit) {
    const gitSpinner = options.quiet ? null : spinner();
    gitSpinner?.start("Initializing git repository");
    try {
      await execa("git", ["init"], {
        cwd: projectDir,
        stdio: "pipe",
      });
      gitSpinner?.stop("Git repository initialized.");
    } catch {
      gitSpinner?.stop("Failed to initialize git repository.");
      log.warning('Run "git init" manually in the project directory.');
    }
  }

  if (!config.shouldInstall) {
    return true;
  }

  const installSpinner = options.quiet ? null : spinner();
  installSpinner?.start(
    `Installing dependencies with ${config.packageManager}`
  );
  try {
    await execa(config.packageManager, ["install"], {
      cwd: projectDir,
      stdio: "pipe",
    });
    installSpinner?.stop("Dependencies installed.");
  } catch {
    installSpinner?.stop("Failed to install dependencies.");
    log.warning(
      `Run "${config.packageManager} install" manually in the project directory.`
    );
    // The generated files are still usable, so interactive runs stay successful
    // and only print the manual follow-up command. Non-interactive runs (-y,
    // quiet, CI, coding agents) must fail loudly so automation can detect that
    // the project is missing its dependencies.
    if (options.yes || options.quiet) {
      process.exitCode = 1;
    }
  }

  return true;
}
