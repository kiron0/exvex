import { readFile } from "node:fs/promises";

const read = (name: string) =>
  readFile(new URL(`../${name}`, import.meta.url), "utf8");

const { version } = JSON.parse(await read("package.json")) as {
  version: string;
};
const sections = (await read("CHANGELOG.md")).split(/^## /m).slice(1);
const section = sections.find(
  (text) => text.split("\n", 1)[0]!.split(" ", 1)[0] === version,
);
const notes = section?.split("\n").slice(1).join("\n").trim();

if (!notes) {
  process.stderr.write(
    `CHANGELOG.md has no notes for ${version}. Add a "## ${version}" section before you release.\n`,
  );
  process.exit(1);
}

process.stdout.write(
  process.argv.includes("--print")
    ? `${notes}\n`
    : `CHANGELOG.md has notes for ${version}.\n`,
);
