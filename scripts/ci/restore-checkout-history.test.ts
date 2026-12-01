import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const scriptPath = join(root, "scripts/ci/restore-checkout-history.sh");
const head = "1111111111111111111111111111111111111111";
const hasTimeout = Bun.spawnSync(["sh", "-c", "command -v timeout"]).success;

type FakeGit = { directory: string; bin: string; log: string; fetched: string };

function fakeGit(options: { lsRemoteExit: number; fetchExit?: number }): FakeGit {
  const directory = mkdtempSync(join(tmpdir(), "opengeni-restore-history-"));
  const bin = join(directory, "bin");
  mkdirSync(bin);
  const log = join(directory, "calls.log");
  const fetched = join(directory, "fetched");
  writeFileSync(log, "");
  const git = join(bin, "git");
  writeFileSync(
    git,
    [
      "#!/bin/sh",
      'printf "%s\\n" "$*" >> "$FAKE_GIT_LOG"',
      'case "$1" in',
      "  rev-parse)",
      '    if [ "$2" = "--is-shallow-repository" ]; then',
      '      if [ -f "$FAKE_GIT_FETCHED" ]; then printf "false\\n"; else printf "true\\n"; fi',
      "    else",
      '      printf "%s\\n" "$FAKE_GIT_HEAD"',
      "    fi",
      "    ;;",
      `  ls-remote) exit ${options.lsRemoteExit} ;;`,
      "  fetch)",
      '    touch "$FAKE_GIT_FETCHED"',
      `    exit ${options.fetchExit ?? 0}`,
      "    ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(git, 0o755);
  return { directory, bin, log, fetched };
}

function runRestore(git: FakeGit, environment: Record<string, string> = {}) {
  const child = Bun.spawnSync(["bash", scriptPath], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${git.bin}:${process.env.PATH ?? ""}`,
      FAKE_GIT_LOG: git.log,
      FAKE_GIT_HEAD: head,
      FAKE_GIT_FETCHED: git.fetched,
      ...environment,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: child.exitCode,
    output: `${child.stdout.toString()}${child.stderr.toString()}`,
    calls: readFileSync(git.log, "utf8"),
  };
}

function withFakeGit(
  options: { lsRemoteExit: number; fetchExit?: number },
  body: (git: FakeGit) => void,
) {
  const git = fakeGit(options);
  try {
    body(git);
  } finally {
    rmSync(git.directory, { recursive: true, force: true });
  }
}

function fetchCall(calls: string) {
  return calls.split("\n").find((line) => line.startsWith("fetch ")) ?? "";
}

describe("restore-checkout-history", () => {
  test.skipIf(!hasTimeout)(
    "leaves out the production refspec when origin has no production branch",
    () => {
      withFakeGit({ lsRemoteExit: 2 }, (git) => {
        const result = runRestore(git, { EXPECTED_CHECKOUT_SHA: head });
        expect(result.code).toBe(0);
        expect(fetchCall(result.calls)).toContain("+refs/heads/main:refs/remotes/origin/main");
        expect(fetchCall(result.calls)).toContain("+refs/tags/*:refs/tags/*");
        expect(fetchCall(result.calls)).toContain(head);
        expect(fetchCall(result.calls)).not.toContain("refs/heads/production");
      });
    },
  );

  test.skipIf(!hasTimeout)("keeps the production refspec when origin has the branch", () => {
    withFakeGit({ lsRemoteExit: 0 }, (git) => {
      const result = runRestore(git, { EXPECTED_CHECKOUT_SHA: head });
      expect(result.code).toBe(0);
      expect(fetchCall(result.calls)).toContain(
        "+refs/heads/production:refs/remotes/origin/production",
      );
    });
  });

  test.skipIf(!hasTimeout)(
    "bounds a failing fetch at three attempts and reports the failure",
    () => {
      withFakeGit({ lsRemoteExit: 2, fetchExit: 128 }, (git) => {
        const result = runRestore(git, { EXPECTED_CHECKOUT_SHA: head });
        expect(result.code).toBe(1);
        expect(result.output.split("::warning::Repository history fetch attempt").length - 1).toBe(
          3,
        );
        expect(result.output).toContain("::error::Could not restore complete repository history");
        expect(result.calls.split("\n").filter((line) => line.startsWith("fetch ")).length).toBe(3);
      });
    },
  );

  test.skipIf(!hasTimeout)("refuses a checkout at another commit than the expected one", () => {
    withFakeGit({ lsRemoteExit: 2 }, (git) => {
      const result = runRestore(git, { EXPECTED_CHECKOUT_SHA: "2".repeat(40) });
      expect(result.code).toBe(1);
      expect(result.output).toContain("::error::Selected checkout identity changed");
    });
  });

  test.skipIf(!hasTimeout)("refuses a selected pull ref that is not a pull request head", () => {
    withFakeGit({ lsRemoteExit: 2 }, (git) => {
      const result = runRestore(git, { EXPECTED_SELECTED_PULL_REF: "refs/heads/main" });
      expect(result.code).toBe(1);
      expect(result.output).toContain("::error::Selected checkout identity changed");
      expect(result.calls).not.toContain("fetch ");
    });
  });
});
