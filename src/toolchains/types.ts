import type { SupportedLanguage } from "../interface";

export type ToolchainId = "zig" | "python" | "java" | "kotlin" | "go" | "rust";

export type ToolName =
  | "gcc"
  | "g++"
  | "python3"
  | "javac"
  | "java"
  | "go"
  | "rustc"
  | "cargo"
  | "kotlinc"
  | "php"
  | "ruby"
  | "node";

export interface ToolCommand {
  command: string[];
  env?: Record<string, string>;
  pathPrepend?: string;
}

export interface InstalledToolchain {
  id: ToolchainId;
  version: string;
  source: string;
  sha256: string;
  tools: Partial<Record<ToolName, ToolCommand>>;
}

export interface ToolStatus {
  language: SupportedLanguage;
  state: "system" | "exvex" | "missing";
  commands: string[];
  version?: string;
}
