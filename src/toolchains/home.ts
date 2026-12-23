import { homedir } from "os";
import { join, resolve } from "path";

export function getExvexHome() {
  const customHome = process.env.EXVEX_HOME;
  return customHome ? resolve(customHome) : join(homedir(), ".exvex");
}

export function getToolchainsDirectory() {
  return join(getExvexHome(), "toolchains");
}

export function getRustLinkerPath() {
  return join(getExvexHome(), "linker", "cc");
}

export function getShimsDirectory() {
  return join(getExvexHome(), "bin");
}
