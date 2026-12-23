import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { runFile } from "../src/lib";
import {
  getMissingToolchains,
  installToolchain,
} from "../src/toolchains/install";
import { writeShims } from "../src/toolchains/path";
import type { SupportedLanguage } from "../src/interface";

const PROGRAMS: Partial<Record<SupportedLanguage, [string, string]>> = {
  c: [
    "main.c",
    '#include <stdio.h>\nint main() { int a, b; scanf("%d %d", &a, &b); printf("%d\\n", a + b); }\n',
  ],
  cpp: [
    "main.cpp",
    "#include <bits/stdc++.h>\nusing namespace std;\nint main() { int a, b; cin >> a >> b; cout << a + b << endl; }\n",
  ],
  python: ["main.py", "a, b = map(int, input().split())\nprint(a + b)\n"],
  java: [
    "Main.java",
    "import java.util.*;\npublic class Main { public static void main(String[] args) { Scanner s = new Scanner(System.in); System.out.println(s.nextInt() + s.nextInt()); } }\n",
  ],
  go: [
    "main.go",
    'package main\n\nimport "fmt"\n\nfunc main() {\n\tvar a, b int\n\tfmt.Scan(&a, &b)\n\tfmt.Println(a + b)\n}\n',
  ],
  rust: [
    "main.rs",
    'fn main() { let mut s = String::new(); std::io::stdin().read_line(&mut s).unwrap(); let t: i32 = s.split_whitespace().map(|x| x.parse::<i32>().unwrap()).sum(); println!("{}", t); }\n',
  ],
  kotlin: [
    "Main.kt",
    'fun main() { val (a, b) = readln().trim().split(" ").map { it.toInt() }; println(a + b) }\n',
  ],
};
const RUN_TIMEOUT_MS = 180000;
const chosen = process.argv.slice(2) as SupportedLanguage[];
const languages =
  chosen.length > 0 ? chosen : (Object.keys(PROGRAMS) as SupportedLanguage[]);
const workspace = await mkdtemp(join(tmpdir(), "exvex-toolchains-"));
const systemDirectories =
  process.platform === "win32"
    ? [join(process.env.SystemRoot ?? "C:/Windows", "System32")]
    : [];
const systemPath = process.env.PATH;
const barePath = [dirname(process.execPath), ...systemDirectories].join(
  delimiter,
);

try {
  process.env.EXVEX_HOME ??= join(workspace, "home");

  for (const language of languages) {
    const program = PROGRAMS[language];
    assert.ok(program, `There is no test program for ${language}.`);
    process.env.PATH = barePath;
    const missing = await getMissingToolchains(language);
    process.env.PATH = systemPath;

    for (const id of missing) {
      const { version } = await installToolchain(id);
      process.stdout.write(`Installed ${id} ${version}\n`);
    }
    await writeShims();

    const [name, source] = program;
    const cwd = join(workspace, language);
    await mkdir(cwd);
    await writeFile(join(cwd, name), source);
    process.env.PATH = barePath;
    const result = await runFile({
      cwd,
      entryFile: name,
      inputText: "2 3\n",
      timeoutMs: RUN_TIMEOUT_MS,
    });
    process.env.PATH = systemPath;

    assert.equal(result.stdout.trim(), "5", `${language}: ${result.stderr}`);
    process.stdout.write(`${language} works\n`);
  }
} finally {
  await rm(workspace, { recursive: true, force: true });
}
