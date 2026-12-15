import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";

const script = join(import.meta.dirname, "..", "scripts", "link-env.mjs");
// Git hooks export GIT_DIR and friends; without this, the commands below hit the real repo.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

test("link-env links the main env file into a worktree and prints key presence only", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "link-env-")));
  try {
    const main = join(dir, "main");
    const wt = join(dir, "wt");
    const git = (cwd: string, ...a: string[]) =>
      execFileSync("git", a, { cwd, env, stdio: "ignore" });
    execFileSync("git", ["init", "-q", main], { env });
    writeFileSync(join(main, ".gitignore"), ".env\n");
    git(main, "add", ".gitignore");
    git(main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
    writeFileSync(join(main, ".env"), "ALPHA=secret-value-123\nBETA=\n");
    git(main, "worktree", "add", "-q", wt);

    const run = () => spawnSync("node", [script], { cwd: wt, env, encoding: "utf8" });
    // second run proves an existing link is left alone
    for (const r of [run(), run()]) {
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("ALPHA: yes");
      expect(r.stdout).toContain("BETA: no");
      expect(r.stdout + r.stderr).not.toContain("secret-value-123");
      expect(lstatSync(join(wt, ".env")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(wt, ".env"))).toBe(join(main, ".env"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
