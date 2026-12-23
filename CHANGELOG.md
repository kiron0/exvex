# Changelog

Older versions are listed on the [releases page](https://github.com/kiron0/exvex/releases).

## 0.2.0 - 2026-12-23

### Before you update

- exvex now needs Node.js 20.12 or newer. Version 0.1.6 already failed to start on Node 18.
- Only a line with exactly `---` separates cases now. A longer line, such as `-----`, counts as normal text.
- When exvex looks for your solution, it skips text files such as `notes.txt`, even if they contain code.
- The cache keeps the 50 most recent builds. Older ones are removed.
- `exvex test` and `exvex stress` run several programs at once. Use `--jobs 1` to run one at a time.

### New

- **Languages install themselves.** If a compiler is missing, exvex offers to install it, checks the download and can add it to your PATH. `exvex setup` installs languages, `exvex doctor` shows which ones are ready, and `--install` skips the question.
- **Stress tests without a generator.** Describe the input with `--gen "n=1..8; list(n, 1..100)"` or a `.gen` file. Trees, graphs, grids and strings are built in.
- **Short failing inputs.** With `--gen` or `--smallest`, exvex keeps looking for a shorter input that still fails, and prints it.
- Stress failures show the failing input in the terminal when it is short.
- **`exvex watch`** tests again on every save.
- **`exvex fetch`** saves a problem or a whole contest from the Competitive Companion browser extension.
- **`<bits/stdc++.h>` works on a Mac**, so the file from `exvex init cpp` compiles there.
- Guided mode can also fetch a problem, watch a solution and install languages.
- `exvex init` with a folder name now tells you to `cd` into it.
- `--json` results can include `signal`, `outputLimitExceeded`, `failingInput` and `comparedFailures`. Nothing was removed.

### Faster

- Samples and stress rounds run side by side, and the three stress programs compile together.
- `--no-cache` compiles once for each run instead of once for each test.
- C++ files that use `<bits/stdc++.h>` compile much faster with Clang after the first time.
- The `./test` script uses an installed exvex when there is one, instead of starting through `npx`.
- Stress tests no longer slow down next to large folders such as `node_modules`.

### Fixed

- Ctrl+C now also stops the program that exvex started.
- A program that prints without end is stopped after 64 MB instead of crashing exvex.
- Correct answers with characters such as `é` are no longer marked wrong by chance.
- Large `--json` results are no longer cut off.
- Changing any included file, such as `#include "solve.cpp"`, now compiles your program again.
- An interrupted compile no longer leaves a broken program in the cache.
- A run no longer waits for background processes your program left behind.
- Crashes say what happened, such as `segmentation fault (SIGSEGV)`, and failed samples show the program's own error message.
- Error messages are no longer printed twice.
- The `./test` script in contest folders works from any folder. Folders you create from now on get the new script.
- On Windows, using the MSYS2 compilers no longer hides the rest of your PATH.
