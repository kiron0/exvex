<div align="center">

<img src="https://raw.githubusercontent.com/kiron0/exvex/main/assets/logo.png" alt="" width="96" height="96">

# exvex

Run, judge and stress-test your competitive programming solutions, and find the test that breaks them. Ten languages, the same commands.

[Website](https://exvex.js.org) · [Quick start](#quick-start) · [Commands](#commands) · [Settings](#settings)

[![npm version](https://img.shields.io/npm/v/exvex.svg?style=flat-square)](https://www.npmjs.com/package/exvex)
[![MIT license](https://img.shields.io/badge/license-MIT-10b981.svg?style=flat-square)](LICENSE)

</div>

## Know before you submit

Put the samples next to your solution and run one command. You see which ones pass, and exactly where a wrong answer differs.

<img src="https://raw.githubusercontent.com/kiron0/exvex/main/assets/test.png" alt="exvex test: two samples pass, and the second fails because 11 was expected and 4 was printed" width="800">

## Find the case you missed

The samples pass, but the judge says no. Give exvex a slow solution you trust and a program that prints random inputs. It compares the two until they disagree, then saves the input for you.

<img src="https://raw.githubusercontent.com/kiron0/exvex/main/assets/stress.png" alt="exvex stress stops at a wrong answer and saves the input that caused it" width="800">

## And the rest

| Feature                  | Details                                                          |
| ------------------------ | ---------------------------------------------------------------- |
| **Any language**         | C, C++, Python, Java, JavaScript, Go, Rust, Kotlin, PHP and Ruby |
| **Fast reruns**          | Compiles again only when your code or a file it includes changes |
| **Parallel tests**       | Runs several samples or stress rounds at once                    |
| **Time limits**          | Stops an endless loop after 2 seconds, or the limit you choose   |
| **Clear crashes**        | Says `segmentation fault (SIGSEGV)` instead of a bare exit code  |
| **Ready folders**        | `init` creates starter files, contest folders and VS Code tasks  |
| **Guided mode**          | Run `npx exvex` alone and answer the questions                   |
| **Editor and CI output** | Add `--json` to any command                                      |

Your code and samples stay on your computer. exvex itself makes no network requests.

## Quick start

You need Node.js 20.12 or newer, and the compiler or runtime for your language.

```bash
npx exvex init cpp --yes
```

This creates `main.cpp`, `input.txt`, `output.txt` and a small `./test` script. Write your solution, paste a sample into the two text files, then check it:

```bash
npx exvex test
```

If you use exvex every day, install it. Commands then start about a quarter of a second sooner, because `npx` has nothing to look up:

```bash
npm install -g exvex
exvex test
```

## Commands

| Command                                           | What it does                                 |
| ------------------------------------------------- | -------------------------------------------- |
| `npx exvex main.cpp`                              | Run a file                                   |
| `npx exvex test`                                  | Judge the main file here against its samples |
| `npx exvex test solve.py`                         | Judge a file you name                        |
| `npx exvex stress solution.cpp brute.cpp gen.cpp` | Compare a solution with a brute force        |
| `npx exvex init`                                  | Set up a folder, with questions              |
| `npx exvex init python round-1/a`                 | Set up another folder for a language         |

### Options

| Option                                        | Works with        | What it does                                                       |
| --------------------------------------------- | ----------------- | ------------------------------------------------------------------ |
| `--input <file>`                              | run               | Read the input from a file                                         |
| `--timeout <ms>`                              | run, test, stress | Time limit, `2000` by default. `0` turns it off                    |
| `--no-cache`                                  | run, test, stress | Build again instead of using the cached program                    |
| `--iterations <n>`                            | stress            | How many inputs to try, `100` by default                           |
| `--jobs <n>`                                  | test, stress      | How many programs run at once, half of your CPU cores by default   |
| `--input-dir <path>`                          | test, init        | File or folder with the sample inputs                              |
| `--output-dir <path>`                         | test, init        | File or folder with the expected outputs                           |
| `--json`                                      | all               | Print the result as JSON, errors included                          |
| `--run`, `--test`, `--stress`                 | init              | What to set up, `test` by default. `--preset <name>` does the same |
| `--entry <file>`                              | init              | Name of the solution file                                          |
| `--solution`, `--brute`, `--generator <file>` | init --stress     | Names of the three files. Give all three or none                   |
| `--contest`                                   | init              | Create the problem folders `a`, `b` and `c`                        |
| `--vscode`                                    | init              | Create `.vscode/tasks.json`                                        |
| `--gitignore`                                 | init              | Add `.exvex/` to `.gitignore`                                      |
| `--yes`                                       | init              | Accept the defaults without questions                              |
| `--force`                                     | init              | Replace files that already exist                                   |
| `--version`, `-v`                             | alone             | Print the version                                                  |
| `--help`, `-h`                                | alone             | List every command and option                                      |

`--timeout 5000` and `--timeout=5000` mean the same. If a file name starts with a dash, put `--` before it: `npx exvex test -- -main.py`.

## Samples

Keep all cases in two files, or give each case its own file:

```text
problem/                 problem/
├── main.cpp             ├── main.cpp
├── input.txt            ├── input/
└── output.txt           │   ├── 1.txt
                         │   └── 2.txt
                         └── output/
                             ├── 1.txt
                             └── 2.txt
```

Any of these files can hold several cases. Put a line with only `---` between them, in the input and in the output:

```text
input.txt        output.txt
3                10
1 10 2           ---
---              8
4
1 5 8 3
```

If both layouts exist, the folders win. `--input-dir` and `--output-dir` win over both.

## Failing stress tests

exvex writes these files to `.exvex/stress/` when it finds a wrong answer, a crash or a timeout:

| File                  | What it holds                      |
| --------------------- | ---------------------------------- |
| `failing-input.txt`   | The input that broke your solution |
| `solution-output.txt` | What your solution printed         |
| `brute-output.txt`    | What the brute force printed       |
| `metadata.json`       | Which round failed, and why        |

A new failure replaces the last one. Set `stressArtifactMode` to `timestamp` to keep them all.

## Settings

Everything works without a config file. To change something, add `exvex.config.json` to the folder you run exvex from, with only the settings you need:

```json
{
  "cpp": "g++ -O2 -std=c++20",
  "timeout": 5000
}
```

| Setting                           | Default                           | Purpose                                          |
| --------------------------------- | --------------------------------- | ------------------------------------------------ |
| `c`                               | `gcc -O2 -std=c11`                | Compile C                                        |
| `cpp`                             | `g++ -O2 -std=c++17`              | Compile C++                                      |
| `go`                              | `go build`                        | Compile Go                                       |
| `rust`                            | `rustc -O`                        | Compile Rust                                     |
| `javaCompiler`, `javaRuntime`     | `javac`, `java`                   | Compile and run Java                             |
| `kotlinCompiler`, `kotlinRuntime` | `kotlinc`, `java`                 | Compile and run Kotlin                           |
| `python`                          | `python3`, or `python` on Windows | Run Python                                       |
| `javascript`                      | `node`                            | Run JavaScript                                   |
| `php`                             | `php`                             | Run PHP                                          |
| `ruby`                            | `ruby`                            | Run Ruby                                         |
| `timeout`                         | `2000`                            | Time limit in milliseconds                       |
| `inputDir`                        | `input.txt`                       | File or folder with the sample inputs            |
| `outputDir`                       | `output.txt`                      | File or folder with the expected outputs         |
| `cacheDir`                        | `.exvex/cache`                    | Where compiled programs are kept                 |
| `stressArtifactMode`              | `overwrite`                       | `timestamp` keeps every failing case             |
| `retainTempArtifactsOnSuccess`    | `false`                           | Keep `--no-cache` builds after a run that worked |
| `retainTempArtifactsOnFailure`    | `false`                           | Keep `--no-cache` builds after a run that failed |

Write a command as a program and its arguments. exvex starts it directly, so pipes and other shell features do not work.

## Good to know

- **Config files run commands.** Read `exvex.config.json` before you use exvex in a folder someone else sent you.
- **Solutions are not sandboxed.** They run with your permissions, like any program you start.
- **Comparing answers.** Line endings and blank space at the very end are ignored. Everything else must match.
- **Local debugging.** C and C++ builds define `DEBUG` and `CPH`, and every program gets both as environment variables. Use them for output you want only on your computer.
- **Running at once.** If a test fails while others are running, exvex checks it again alone, so solutions that share a file are not blamed. Use `--jobs 1` for the most exact times.
- **Large output.** When exvex checks a program's output, it stops the program after 64 MB.
- **Compile time.** Compiling gets at least 30 seconds, whatever your time limit is.
- **Cache size.** The cache keeps the 50 most recent builds.
- **No extension.** exvex reads the first line, such as `#!/usr/bin/env python3`, then looks for patterns it knows.
- **Windows compilers.** If `g++` or `gcc` cannot start, exvex tries the MSYS2 folders under `C:/msys64`.

## Links

[Website](https://exvex.js.org) · [Report a bug](https://github.com/kiron0/exvex/issues) · [Contribute](https://github.com/kiron0/exvex/blob/main/CONTRIBUTING.md) · [MIT license](LICENSE)
