// Symlinks the main checkout's env file into a git worktree and lists which keys are set.
// Never exits non-zero, so it can't break `npm install` or CI. Never prints values.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";

const NAME = ".env";
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

try {
  const main = dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir"));
  const here = git("rev-parse", "--show-toplevel");
  if (realpathSync(main) !== realpathSync(here)) {
    try {
      execFileSync("git", ["check-ignore", "-q", NAME], { stdio: "ignore" });
    } catch {
      throw new Error(`${NAME} is not git-ignored here; refusing to link`);
    }
    const dest = join(here, NAME);
    const src = join(main, NAME);
    let present = true;
    try {
      lstatSync(dest);
    } catch {
      present = false;
    }
    if (!present) {
      try {
        lstatSync(src);
        symlinkSync(src, dest);
        console.log(`linked ${NAME} -> main checkout`);
      } catch {
        console.log(`main checkout has no ${NAME}; nothing to link`);
      }
    }
  }
  const text = readFileSync(join(here, NAME), "utf8");
  for (const [k, v] of Object.entries(parseEnv(text))) console.log(`${k}: ${v ? "yes" : "no"}`);
} catch (e) {
  if (e?.code !== "ENOENT") console.error(`link-env: ${e?.message ?? e}`);
}
process.exit(0);
