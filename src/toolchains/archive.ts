import { spawn } from "child_process";
import { chmod, mkdir, open, writeFile } from "fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "path";
import { promisify } from "util";
import { inflateRaw } from "zlib";

const inflate = promisify(inflateRaw);
const END_RECORD_SIGNATURE = 0x06054b50;
const ENTRY_SIGNATURE = 0x02014b50;
const END_RECORD_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;
const EXECUTABLE_BITS = 0o111;

function withoutFirstFolder(name: string) {
  return name.split("/").slice(1).join("/");
}

function getSafePath(directory: string, name: string) {
  const path = normalize(join(directory, name));

  if (isAbsolute(name) || !path.startsWith(normalize(directory) + sep)) {
    throw new Error(`The download holds an unsafe path: ${name}`);
  }

  return path;
}

async function extractZip(archivePath: string, directory: string) {
  const file = await open(archivePath, "r");
  const read = async (position: number, length: number) => {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, position);

    if (bytesRead !== length) {
      throw new Error("The downloaded archive is incomplete.");
    }

    return buffer;
  };

  try {
    const { size } = await file.stat();
    const tailSize = Math.min(size, END_RECORD_SIZE + MAX_COMMENT_SIZE);
    const tail = await read(size - tailSize, tailSize);
    let endOffset = tail.length - END_RECORD_SIZE;

    while (
      endOffset >= 0 &&
      tail.readUInt32LE(endOffset) !== END_RECORD_SIGNATURE
    ) {
      endOffset -= 1;
    }

    if (endOffset < 0) {
      throw new Error("The downloaded archive cannot be read.");
    }

    const entryCount = tail.readUInt16LE(endOffset + 10);
    const entries = await read(
      tail.readUInt32LE(endOffset + 16),
      tail.readUInt32LE(endOffset + 12),
    );
    let offset = 0;

    for (let index = 0; index < entryCount; index += 1) {
      if (entries.readUInt32LE(offset) !== ENTRY_SIGNATURE) {
        throw new Error("The downloaded archive cannot be read.");
      }

      const method = entries.readUInt16LE(offset + 10);
      const compressedSize = entries.readUInt32LE(offset + 20);
      const nameLength = entries.readUInt16LE(offset + 28);
      const extraLength = entries.readUInt16LE(offset + 30);
      const commentLength = entries.readUInt16LE(offset + 32);
      const mode = entries.readUInt32LE(offset + 38) >>> 16;
      const localOffset = entries.readUInt32LE(offset + 42);
      const name = withoutFirstFolder(
        entries.toString("utf8", offset + 46, offset + 46 + nameLength),
      );
      offset += 46 + nameLength + extraLength + commentLength;

      if (!name) {
        continue;
      }

      const path = getSafePath(directory, name);

      if (name.endsWith("/")) {
        await mkdir(path, { recursive: true });
        continue;
      }

      const local = await read(localOffset, 30);
      const data = await read(
        localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28),
        compressedSize,
      );
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, method === 0 ? data : await inflate(data));

      if (mode & EXECUTABLE_BITS) {
        await chmod(path, 0o755);
      }
    }
  } finally {
    await file.close();
  }
}

async function extractTar(archivePath: string, directory: string) {
  const tar =
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:/Windows", "System32/tar.exe")
      : "tar";

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(
      tar,
      ["-xf", archivePath, "-C", directory, "--strip-components=1"],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    let message = "";
    child.stderr.on("data", (chunk: Buffer) => {
      message += chunk.toString();
    });
    child.once("error", (error) => {
      rejectPromise(
        new Error(`"tar" is needed to unpack the download: ${error.message}`),
      );
    });
    child.once("close", (code) => {
      if (code === 0) {
        resolvePromise();
        return;
      }

      rejectPromise(
        new Error(
          `The download could not be unpacked: ${message.trim() || `exit code ${code}`}`,
        ),
      );
    });
  });
}

export async function extractArchive(archivePath: string, directory: string) {
  await mkdir(directory, { recursive: true });

  if (/\.(?:zip|whl)$/.test(archivePath)) {
    await extractZip(archivePath, directory);
    return;
  }

  await extractTar(archivePath, directory);
}
