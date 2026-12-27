import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const repoRoot = new URL("../", import.meta.url);
const USES = /^\s*(?:-\s+)?uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([A-Za-z0-9_./-]+)/;
const SHA = /^[0-9a-f]{40}$/;

function workflowFiles(): URL[] {
  const files: URL[] = [];
  for (const dir of [".github/workflows", ".forgejo/workflows", ".gitea/workflows"]) {
    try {
      for (const name of readdirSync(new URL(`${dir}/`, repoRoot)).sort()) {
        if (name.endsWith(".yml") || name.endsWith(".yaml")) files.push(new URL(`${dir}/${name}`, repoRoot));
      }
    } catch {
      // directory absent in this checkout
    }
  }
  return files;
}

describe("GitHub Actions pins", () => {
  it("pins every uses: to a full commit SHA", () => {
    const unpinned: string[] = [];
    for (const file of workflowFiles()) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, index) => {
        const match = USES.exec(line);
        if (match && !SHA.test(match[2])) {
          unpinned.push(`${file.pathname}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(unpinned).toEqual([]);
  });
});
