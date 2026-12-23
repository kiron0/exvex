<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/kiron0/exvex/main/assets/word-dark.svg">
  <img src="https://raw.githubusercontent.com/kiron0/exvex/main/assets/word.svg" alt="exvex" height="56">
</picture>

Find the test that breaks your code. Run, judge and stress-test contest solutions from the terminal, next to any editor.

[Website](https://exvex.js.org) · [Quick start](#quick-start) · [Commands](#commands) · [Describe your input](#describe-your-input) · [Settings](#settings)

[![npm version](https://img.shields.io/npm/v/exvex.svg?style=flat-square)](https://www.npmjs.com/package/exvex)
[![MIT license](https://img.shields.io/badge/license-MIT-10b981.svg?style=flat-square)](LICENSE)

</div>

## Find the case you missed

The samples pass, but the judge says no. Give exvex a slow solution you trust and describe the input in one line. It compares the two until they disagree, then looks for a shorter input that still fails.

<img src="https://raw.githubusercontent.com/kiron0/exvex/main/assets/stress.png" alt="exvex stress finds a wrong answer and shows a failing input with two numbers" width="800">

## See it on every save

Leave `npx exvex watch` open next to your editor. Every save runs all samples again and shows which ones pass, and exactly where a wrong answer differs.

<img src="https://raw.githubusercontent.com/kiron0/exvex/main/assets/test.png" alt="exvex test: two samples pass, and the second fails because 11 was expected and 4 was printed" width="800">

## Start without setting anything up

`npx exvex fetch` waits for the [Competitive Companion](https://github.com/jmerle/competitive-companion#readme) button in your browser. One click saves a problem or a whole contest, with a starter file, the samples and the time limit.

No compiler yet? exvex offers to install it, checks the download and adds it to your PATH. No admin rights needed.

## And the rest

| Feature                  | Details                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------- |
| **Ten languages**        | C, C++, Python, Java, JavaScript, Go, Rust, Kotlin, PHP and Ruby                        |
| **Quick C++ builds**     | Prepares `<bits/stdc++.h>` once when your compiler is Clang, and makes it work on a Mac |
| **Parallel tests**       | Runs several samples or stress rounds at once                                           |
| **Fast reruns**          | Compiles again only when your code or a file it includes changes                        |
| **Time limits**          | Stops an endless loop after 2 seconds, or the limit you choose                          |
| **Clear crashes**        | Says `segmentation fault (SIGSEGV)` instead of a bare exit code                         |
| **Ready folders**        | `init` creates starter files, contest folders and VS Code tasks                         |
| **Guided mode**          | Run `npx exvex` alone and answer the questions                                          |
| **Editor and CI output** | Add `--json` to a run, test, stress, init, setup or doctor command                      |

It works well next to extensions such as Competitive Programming Helper. One click in the browser sends the problem to both, so you can stress-test here and submit there.

Your code and samples stay on your computer. exvex only goes online to install a language you agreed to.

## Quick start

You need Node.js 20.12 or newer.

```bash
npx exvex init cpp --yes
```

This creates `main.cpp`, `input.txt`, `output.txt` and a small `./test` script. Write your solution, paste a sample into the two text files, then check it on every save:

```bash
npx exvex watch
```

If you use exvex every day, install it. Commands then start about a quarter of a second sooner, because `npx` has nothing to look up:

```bash
npm install -g exvex
exvex test
```

## Commands

| Command                                                                   | What it does                                 |
| ------------------------------------------------------------------------- | -------------------------------------------- |
| `npx exvex main.cpp`                                                      | Run a file                                   |
| `npx exvex test`                                                          | Judge the main file here against its samples |
| `npx exvex watch`                                                         | Judge it again on every save                 |
| `npx exvex stress solution.cpp brute.cpp --gen "n=1..8; list(n, 1..100)"` | Compare a solution with a brute force        |
| `npx exvex stress solution.cpp brute.cpp gen.cpp`                         | The same, with your own generator program    |
| `npx exvex fetch python`                                                  | Save problems from your browser              |
| `npx exvex init`                                                          | Set up a folder, with questions              |
| `npx exvex doctor`                                                        | See which languages are ready                |
| `npx exvex setup go rust`                                                 | Install languages                            |

### Options

| Option                                        | Works with                             | What it does                                                       |
| --------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------ |
| `--input <file>`                              | run                                    | Read the input from a file                                         |
| `--timeout <ms>`                              | run, test, watch, stress               | Time limit, `2000` by default. `0` turns it off                    |
| `--no-cache`                                  | run, test, stress                      | Build again instead of using the cached program                    |
| `--install`                                   | run, test, stress                      | Install a missing language without asking                          |
| `--jobs <n>`                                  | test, watch, stress                    | How many programs run at once, half of your CPU cores by default   |
| `--iterations <n>`                            | stress                                 | How many inputs to try, `100` by default                           |
| `--gen <recipe>`                              | stress                                 | Describe the input, or name a `.gen` file                          |
| `--smallest`                                  | stress                                 | Keep looking for a shorter failing input. Always on with a recipe  |
| `--input-dir <path>`                          | test, init                             | File or folder with the sample inputs                              |
| `--output-dir <path>`                         | test, init                             | File or folder with the expected outputs                           |
| `--json`                                      | run, test, stress, init, setup, doctor | Print the result as JSON, errors included                          |
| `--watch`                                     | fetch                                  | Start testing the problem as soon as it arrives                    |
| `--port <n>`                                  | fetch                                  | Listen on another port. Add the same port in the browser extension |
| `--all`                                       | setup                                  | Install every missing language                                     |
| `--no-path`                                   | setup                                  | Leave your PATH alone. exvex still finds what it installed         |
| `--remove`                                    | setup                                  | Remove languages that exvex installed                              |
| `--yes`                                       | init, setup                            | Go ahead without questions                                         |
| `--run`, `--test`, `--stress`                 | init                                   | What to set up, `test` by default. `--preset <name>` does the same |
| `--entry <file>`                              | init                                   | Name of the solution file                                          |
| `--solution`, `--brute`, `--generator <file>` | init --stress                          | Names of the three files. Give all three or none                   |
| `--contest`                                   | init                                   | Create the problem folders `a`, `b` and `c`                        |
| `--vscode`                                    | init                                   | Create `.vscode/tasks.json`                                        |
| `--gitignore`                                 | init                                   | Add `.exvex/` to `.gitignore`                                      |
| `--force`                                     | init                                   | Replace files that already exist                                   |
| `--version`, `-v`                             | alone                                  | Print the version                                                  |
| `--help`, `-h`                                | alone                                  | List every command and option                                      |

`--timeout 5000` and `--timeout=5000` mean the same. If a file name starts with a dash, put `--` before it: `npx exvex test -- -main.py`.

## Describe your input

Write what a valid input looks like, line by line. Put `;` between lines, or save them in a `.gen` file:

```text
n=2..8 m=0..n*(n-1)/2
graph(n, m, 1..9)
```

| Write                              | You get                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------- |
| `n=1..8`                           | A random number, kept as `n`                                                  |
| `n`, `2*n-1`, `min(n, 5)`, `10^9`  | A number worked out from earlier ones                                         |
| `list(n, 1..100)`                  | `n` random numbers. `sorted` puts them in order, `distinct` never repeats one |
| `perm(n)`                          | The numbers 1 to `n`, mixed                                                   |
| `string(n, a-z)`                   | `n` random characters                                                         |
| `grid(r, c, .#)`                   | `r` lines of `c` random characters                                            |
| `tree(n)`, `tree(n, 1..9)`         | The edges of a random tree, with weights if you add a range                   |
| `graph(n, m)`, `graph(n, m, 1..9)` | `m` different edges between `n` nodes                                         |
| `intervals(n, 1..9)`               | `n` pairs with the smaller number first                                       |
| `repeat t` … `end`                 | The lines in between, `t` times, with new values each time                    |

exvex starts with small values and grows them, so the first failure is usually a short one.

## Languages

exvex uses the compiler you already have. If there is none, it asks before it installs one:

| Language         | Installed from                                  |
| ---------------- | ----------------------------------------------- |
| C, C++           | Zig, which includes the Clang compiler          |
| Python           | Astral's python-build-standalone                |
| Java             | Eclipse Temurin                                 |
| Go, Rust, Kotlin | Their official releases                         |
| PHP, Ruby        | Homebrew, winget, or your Linux package manager |

Everything except PHP and Ruby goes into `.exvex` in your home folder, after its published checksum matches. Set `EXVEX_HOME` to use another place. `npx exvex setup go --remove` takes a language away again.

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

- **Fetching is private to your browser.** While `fetch` waits, it only accepts problems from a browser extension on this computer, never from a website.
- **Config files run commands.** Read `exvex.config.json` before you use exvex in a folder someone else sent you.
- **Solutions are not sandboxed.** They run with your permissions, like any program you start.
- **Comparing answers.** Line endings and blank space at the very end are ignored. Everything else must match.
- **Local debugging.** C and C++ builds define `DEBUG` and `CPH`, and every program gets both as environment variables. Use them for output you want only on your computer.
- **Running at once.** If a test fails while others are running, exvex checks it again alone, so solutions that share a file are not blamed. Use `--jobs 1` for the most exact times.
- **Large output.** When exvex checks a program's output, it stops the program after 64 MB.
- **Compile time.** Compiling gets at least 30 seconds, whatever your time limit is.
- **Cache size.** The cache keeps the 50 most recent builds.
- **No extension.** exvex reads the first line, such as `#!/usr/bin/env python3`, then looks for patterns it knows.
- **Windows compilers.** Without `g++` or `gcc` on your PATH, exvex also looks in the MSYS2 folders under `C:/msys64`.

## Links

[Website](https://exvex.js.org) · [Changelog](https://github.com/kiron0/exvex/blob/main/CHANGELOG.md) · [Report a bug](https://github.com/kiron0/exvex/issues) · [Contribute](https://github.com/kiron0/exvex/blob/main/CONTRIBUTING.md) · [MIT license](LICENSE)
