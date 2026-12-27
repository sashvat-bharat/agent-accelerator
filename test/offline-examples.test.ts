import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const EXAMPLES = [
  "16-definition-history.ts",
  "17-image-generation.ts",
  "18-embeddings.ts",
  "19-decisions.ts",
  "20-video.ts",
] as const;

describe("offline examples", () => {
  for (const file of EXAMPLES) {
    it(`${file} runs offline and exits 0`, () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-example-"));
      try {
        const script = path.resolve(import.meta.dir, "../examples", file);
        const proc = Bun.spawnSync(["bun", script], {
          cwd: workDir,
          env: { PATH: process.env.PATH ?? "", HOME: workDir },
          stdout: "pipe",
          stderr: "pipe",
        });
        if (proc.exitCode !== 0) {
          throw new Error(
            `${file} exited ${proc.exitCode}\nstdout: ${proc.stdout.toString()}\nstderr: ${proc.stderr.toString()}`
          );
        }
        expect(proc.exitCode).toBe(0);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    }, 30_000);
  }
});
