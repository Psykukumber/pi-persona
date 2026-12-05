// pi-persona — CLI persona documents and strict YAML metadata loading.
// Paths follow getAgentDir(); only missing files are optional, never malformed documents.
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseFrontmatter, splitFrontmatter } from "./frontmatter.js";
import type { SoulDefinition, SoulTraits } from "./types.js";
import { DEFAULT_TRAITS } from "./types.js";

export type SoulWarningSink = (message: string) => void;

export interface LoadSoulOptions {
  onWarning?: SoulWarningSink;
}

type FileStamp =
  | { exists: true; mtimeMs: number; size: number }
  | { exists: false };

interface SoulCacheStamp {
  agentDir: string;
  soul: FileStamp;
  identify: FileStamp;
  userProfile: FileStamp;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function getFileStamp(filePath: string): FileStamp {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error(`[pi-persona] Expected a file: ${filePath}`);
    return { exists: true, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (error) {
    if (isMissing(error)) return { exists: false };
    throw error;
  }
}

function getSoulCacheStamp(agentDir: string): SoulCacheStamp {
  return {
    agentDir,
    soul: getFileStamp(path.join(agentDir, "SOUL.md")),
    identify: getFileStamp(path.join(agentDir, "IDENTIFY.md")),
    userProfile: getFileStamp(path.join(agentDir, "USER.md")),
  };
}

function sameFileStamp(a: FileStamp, b: FileStamp): boolean {
  if (a.exists !== b.exists) return false;
  if (!a.exists || !b.exists) return true;
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function sameSoulCacheStamp(a: SoulCacheStamp | undefined, b: SoulCacheStamp): boolean {
  return !!a && a.agentDir === b.agentDir &&
    sameFileStamp(a.soul, b.soul) &&
    sameFileStamp(a.identify, b.identify) &&
    sameFileStamp(a.userProfile, b.userProfile);
}

function readDocument(filePath: string): { data: Record<string, unknown>; content: string } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    if (!isMissing(error)) throw error;
    raw = "";
  }
  raw = raw.replace(/^\uFEFF/, "");
  if (/^---(?!-)/.test(raw) && !/^---(?:ya?ml)?[\t ]*\r?\n/.test(raw)) {
    throw new Error(`[pi-persona] Expected a YAML frontmatter opening in ${filePath}`);
  }
  try {
    return { data: parseFrontmatter(raw), content: splitFrontmatter(raw).content };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`[pi-persona] ${filePath}: ${detail}`, { cause: error });
  }
}

function buildTraits(metadata: Record<string, unknown>): SoulTraits {
  const traits = { ...DEFAULT_TRAITS };
  for (const key of Object.keys(traits) as (keyof SoulTraits)[]) {
    const value = metadata[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new Error(`[pi-persona] IDENTIFY.md trait ${key} must be a number between 0 and 1`);
    }
    traits[key] = value;
  }
  return traits;
}

function buildSoul(metadata: Record<string, unknown>, systemPrompt: string, userProfile: string): SoulDefinition {
  const traits = buildTraits(metadata);
  for (const key of ["name", "emoji", "description"]) {
    const value = metadata[key];
    if (value !== undefined && (typeof value !== "string" || (key !== "description" && !value.trim()))) {
      throw new Error(`[pi-persona] IDENTIFY.md metadata ${key} must be ${key === "description" ? "a string" : "a nonempty string"}`);
    }
  }
  return {
    name: metadata.name === undefined ? "Soul" : (metadata.name as string).trim(),
    emoji: metadata.emoji as string ?? "󰊠",
    description: metadata.description as string ?? "User-defined soul",
    traits,
    systemPrompt,
    ...(userProfile ? { userProfile } : {}),
  };
}

let cachedSoul: SoulDefinition | null | undefined;
let cachedStamp: SoulCacheStamp | undefined;

/** Clear the soul cache; called by /persona reload. */
export function invalidateSoulCache(): void {
  cachedSoul = undefined;
  cachedStamp = undefined;
}

/**
 * Read SOUL / IDENTIFY / USER from the CLI agent directory.
 * Missing or empty SOUL disables the persona, but never masks invalid companion documents.
 * The warning option remains API-compatible; invalid documents now throw instead of warning.
 */
export function loadSoul(_options: LoadSoulOptions = {}): SoulDefinition | null {
  const agentDir = path.resolve(getAgentDir());
  const currentStamp = getSoulCacheStamp(agentDir);
  if (cachedSoul !== undefined && sameSoulCacheStamp(cachedStamp, currentStamp)) return cachedSoul;

  const soul = readDocument(path.join(agentDir, "SOUL.md"));
  const identify = readDocument(path.join(agentDir, "IDENTIFY.md"));
  const user = readDocument(path.join(agentDir, "USER.md"));
  const definition = buildSoul(identify.data, soul.content.trim(), user.content.trim());

  // Publish the cache only after every document and metadata field has validated.
  cachedSoul = definition.systemPrompt ? definition : null;
  cachedStamp = currentStamp;
  return cachedSoul;
}
