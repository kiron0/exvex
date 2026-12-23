import type { SupportedLanguage } from "../interface";
import { ResponseError, withRetries } from "./network";
import { findOnPath } from "./resolve";
import type { ToolchainId, ToolCommand, ToolName } from "./types";

export interface Release {
  version: string;
  url: string;
  sha256: string;
  size?: number;
}

export interface Toolchain {
  id: ToolchainId;
  label: string;
  publisher: string;
  findRelease: () => Promise<Release>;
  getTools: () => Partial<Record<ToolName, ToolCommand>>;
}

const REQUEST_TIMEOUT_MS = 30000;
const SHA256_PATTERN = /\b[0-9a-f]{64}\b/i;
const isWindows = process.platform === "win32";
const executable = (path: string) => (isWindows ? `${path}.exe` : path);

function pick(names: Partial<Record<string, string>>, label: string) {
  const name = names[`${process.platform}-${process.arch}`];

  if (!name) {
    throw new Error(
      `${label} has no ready-made download for ${process.platform} on ${process.arch}. Install it with your system's package manager.`,
    );
  }

  return name;
}

async function request(url: string) {
  const { host } = new URL(url);

  try {
    return await withRetries(async () => {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new ResponseError(response.status);
      }

      return response;
    });
  } catch (error) {
    throw new Error(
      error instanceof ResponseError
        ? `${host} answered with status ${error.status}. Try again later.`
        : `Could not reach ${host}. Check your internet connection and try again.`,
      { cause: error },
    );
  }
}

async function requestJson<Result>(url: string) {
  return (await (await request(url)).json()) as Result;
}

function readSha256(text: string, label: string) {
  const sha256 = text.match(SHA256_PATTERN)?.[0];

  if (!sha256) {
    throw new Error(`No checksum was published for ${label}.`);
  }

  return sha256.toLowerCase();
}

async function findZigWheel(): Promise<Release> {
  const target = pick(
    { "linux-arm64": "_aarch64.whl", "linux-x64": "_x86_64.whl" },
    "Zig",
  );
  const { info, urls } = await requestJson<{
    info: { version: string };
    urls: {
      filename: string;
      url: string;
      size: number;
      digests: { sha256: string };
    }[];
  }>("https://pypi.org/pypi/ziglang/json");
  const file = urls.find(
    ({ filename }) =>
      filename.includes("manylinux") && filename.endsWith(target),
  );

  if (!file) {
    throw new Error("No Zig download was found for this computer.");
  }

  return {
    version: info.version,
    url: file.url,
    sha256: file.digests.sha256,
    size: file.size,
  };
}

const zig: Toolchain = {
  id: "zig",
  label: "C and C++ (Zig's Clang compiler)",
  publisher: "ziglang.org",
  findRelease: async () => {
    if (process.platform === "linux" && !(await findOnPath("xz"))) {
      return await findZigWheel();
    }

    const target = pick(
      {
        "darwin-arm64": "aarch64-macos",
        "darwin-x64": "x86_64-macos",
        "linux-arm64": "aarch64-linux",
        "linux-x64": "x86_64-linux",
        "win32-arm64": "aarch64-windows",
        "win32-x64": "x86_64-windows",
      },
      "Zig",
    );
    const index = await requestJson<
      Record<
        string,
        Record<string, { tarball: string; shasum: string; size: string }>
      >
    >("https://ziglang.org/download/index.json");
    const version = Object.keys(index)
      .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
      .sort((left, right) =>
        right.localeCompare(left, undefined, { numeric: true }),
      )[0]!;
    const { tarball, shasum, size } = index[version]![target]!;
    return { version, url: tarball, sha256: shasum, size: Number(size) };
  },
  getTools: () => {
    const env = {
      ZIG_GLOBAL_CACHE_DIR: "{root}/cache",
      ZIG_LOCAL_CACHE_DIR: "{root}/cache",
    };
    const path = executable("{root}/zig");
    return {
      gcc: { command: [path, "cc"], env },
      "g++": { command: [path, "c++"], env },
    };
  },
};

const python: Toolchain = {
  id: "python",
  label: "Python",
  publisher: "Astral's python-build-standalone",
  findRelease: async () => {
    const target = pick(
      {
        "darwin-arm64": "aarch64-apple-darwin",
        "darwin-x64": "x86_64-apple-darwin",
        "linux-arm64": "aarch64-unknown-linux-gnu",
        "linux-x64": "x86_64-unknown-linux-gnu",
        "win32-arm64": "aarch64-pc-windows-msvc",
        "win32-x64": "x86_64-pc-windows-msvc",
      },
      "Python",
    );
    const { asset_url_prefix: prefix } = await requestJson<{
      asset_url_prefix: string;
    }>(
      "https://raw.githubusercontent.com/astral-sh/python-build-standalone/latest-release/latest-release.json",
    );
    const checksums = await (await request(`${prefix}/SHA256SUMS`)).text();
    const suffix = `-${target}-install_only_stripped.tar.gz`;
    const [release] = checksums
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(
        ([, name = ""]) =>
          /^cpython-3\.\d+\.\d+\+/.test(name) && name.endsWith(suffix),
      )
      .map(([sha256 = "", name = ""]) => ({
        sha256,
        version: name.slice("cpython-".length, name.indexOf("+")),
        url: `${prefix}/${encodeURIComponent(name)}`,
      }))
      .sort((left, right) =>
        right.version.localeCompare(left.version, undefined, { numeric: true }),
      );

    if (!release) {
      throw new Error("No Python download was found for this computer.");
    }

    return release;
  },
  getTools: () => ({
    python3: {
      command: [isWindows ? "{root}/python.exe" : "{root}/bin/python3"],
    },
  }),
};

const java: Toolchain = {
  id: "java",
  label: "Java",
  publisher: "Eclipse Temurin",
  findRelease: async () => {
    const os = pick(
      {
        "darwin-arm64": "mac",
        "darwin-x64": "mac",
        "linux-arm64": "linux",
        "linux-x64": "linux",
        "win32-arm64": "windows",
        "win32-x64": "windows",
      },
      "Java",
    );
    const architecture = process.arch === "arm64" ? "aarch64" : "x64";
    const { most_recent_lts: feature } = await requestJson<{
      most_recent_lts: number;
    }>("https://api.adoptium.net/v3/info/available_releases");
    const [asset] = await requestJson<
      {
        binary: { package: { link: string; checksum: string; size: number } };
        version: { semver: string };
      }[]
    >(
      `https://api.adoptium.net/v3/assets/latest/${feature}/hotspot?architecture=${architecture}&image_type=jdk&os=${os}&vendor=eclipse`,
    );

    if (!asset) {
      throw new Error("No Java download was found for this computer.");
    }

    const { link, checksum, size } = asset.binary.package;
    return {
      version: asset.version.semver.split("+")[0]!,
      url: link,
      sha256: checksum,
      size,
    };
  },
  getTools: () => {
    const bin =
      process.platform === "darwin" ? "{root}/Contents/Home/bin" : "{root}/bin";
    return {
      java: { command: [executable(`${bin}/java`)] },
      javac: { command: [executable(`${bin}/javac`)] },
    };
  },
};

const kotlin: Toolchain = {
  id: "kotlin",
  label: "Kotlin",
  publisher: "JetBrains",
  findRelease: async () => {
    const latest = await request(
      "https://github.com/JetBrains/kotlin/releases/latest",
    );
    const version = latest.url.match(/\/tag\/v(\d+\.\d+\.\d+)$/)?.[1];
    await latest.body?.cancel();

    if (!version) {
      throw new Error("The latest Kotlin version could not be read.");
    }

    const url = `https://github.com/JetBrains/kotlin/releases/download/v${version}/kotlin-compiler-${version}.zip`;
    return {
      version,
      url,
      sha256: readSha256(await (await request(`${url}.sha256`)).text(), url),
    };
  },
  getTools: () => ({
    kotlinc: {
      command: [
        "java",
        "-Xmx512M",
        "-cp",
        "{root}/lib/kotlin-compiler.jar",
        "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
        "-kotlin-home",
        "{root}",
      ],
    },
  }),
};

const go: Toolchain = {
  id: "go",
  label: "Go",
  publisher: "go.dev",
  findRelease: async () => {
    const os = isWindows ? "windows" : process.platform;
    const arch = process.arch === "x64" ? "amd64" : process.arch;
    const [release] = await requestJson<
      {
        version: string;
        files: {
          filename: string;
          os: string;
          arch: string;
          kind: string;
          sha256: string;
          size: number;
        }[];
      }[]
    >("https://go.dev/dl/?mode=json");
    const file = release?.files.find(
      (entry) =>
        entry.kind === "archive" && entry.os === os && entry.arch === arch,
    );

    if (!release || !file) {
      throw new Error("No Go download was found for this computer.");
    }

    return {
      version: release.version.replace(/^go/, ""),
      url: `https://go.dev/dl/${file.filename}`,
      sha256: file.sha256,
      size: file.size,
    };
  },
  getTools: () => ({ go: { command: [executable("{root}/bin/go")] } }),
};

const rust: Toolchain = {
  id: "rust",
  label: "Rust",
  publisher: "rust-lang.org",
  findRelease: async () => {
    const target = getRustTarget();
    const url = `https://static.rust-lang.org/rustup/dist/${target}/${executable("rustup-init")}`;
    return {
      version: "stable",
      url,
      sha256: readSha256(await (await request(`${url}.sha256`)).text(), url),
    };
  },
  getTools: () => {
    const env = { RUSTUP_HOME: "{root}/rustup", CARGO_HOME: "{root}/cargo" };
    const bin = `{root}/rustup/toolchains/stable-${getRustTarget()}/bin`;
    return {
      rustc: { command: [executable(`${bin}/rustc`)], env },
      cargo: {
        command: [executable(`${bin}/cargo`)],
        env,
        pathPrepend: bin,
      },
    };
  },
};

export function getRustTarget() {
  return pick(
    {
      "darwin-arm64": "aarch64-apple-darwin",
      "darwin-x64": "x86_64-apple-darwin",
      "linux-arm64": "aarch64-unknown-linux-gnu",
      "linux-x64": "x86_64-unknown-linux-gnu",
      "win32-arm64": "aarch64-pc-windows-gnullvm",
      "win32-x64": "x86_64-pc-windows-gnu",
    },
    "Rust",
  );
}

export const TOOLCHAINS: Record<ToolchainId, Toolchain> = {
  zig,
  python,
  java,
  kotlin,
  go,
  rust,
};

export const LANGUAGE_TOOLCHAINS: Partial<
  Record<SupportedLanguage, ToolchainId[]>
> = {
  c: ["zig"],
  cpp: ["zig"],
  python: ["python"],
  java: ["java"],
  kotlin: ["java", "kotlin"],
  go: ["go"],
  rust: ["rust"],
};
