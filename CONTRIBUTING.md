# Contribute to exvex

You need [Bun](https://bun.sh) and Node.js 20.12 or newer.

```bash
bun install
bun run build
node dist/index.js --help
```

## Before you open a pull request

```bash
bunx tsc --noEmit
bun run lint
bun run format
bun run test
bun run build
bun run test:build
bun run test:pack
```

Tests for a language are skipped when its compiler is not installed. To test real installs, run `bun run test:toolchains`, or name a language, such as `bun run test:toolchains go`. It downloads several hundred megabytes into a temporary folder.

## Where things are

| Path                  | What it holds                                             |
| --------------------- | --------------------------------------------------------- |
| `src/cli/index.ts`    | Options, questions and printed results                    |
| `src/cli/init.ts`     | Starter files and folders                                 |
| `src/lib/index.ts`    | Compiling, judging and stress testing                     |
| `src/lib/process.ts`  | Starting programs, time limits, output limits and cleanup |
| `src/lib/parallel.ts` | Running several programs at once                          |
| `src/lib/recipe.ts`   | The input descriptions for `--gen`                        |
| `src/toolchains`      | Finding, downloading and removing languages               |
| `src/lib/sources.ts`  | Which files belong to a program                           |
| `src/lib/cache.ts`    | Saving and removing cached builds                         |
| `assets`              | The logo and the README images                            |

The README and [the website](https://github.com/kiron0/exvex-docs) describe the same commands and defaults. Change both together.

## Release

Change the version in `package.json`, add a section with the same number to `CHANGELOG.md`, and push to `main`. When CI passes, the release workflow creates the tag and the GitHub release, with that section as its notes. Publish to npm with `npm publish`, which builds and checks the version first.
