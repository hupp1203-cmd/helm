/**
 * Checkpoint — auto-snapshot and restore files safely within a workspace root.
 *
 * Run: npx tsx examples/advanced/checkpoint.ts
 */

import { CheckpointManager } from "@helm/checkpoint";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), "helm-checkpoint-demo-"));
  try {
    const checkpointDir = join(tmpDir, "checkpoints");
    const testFile = join(tmpDir, "demo.ts");

    // Create initial file
    writeFileSync(testFile, "const x = 1;", "utf-8");
    console.log("Initial content:", readFileSync(testFile, "utf-8"));

    const mgr = new CheckpointManager({
      sessionId: "demo-session",
      checkpointDir,
      workspaceRoot: tmpDir,
    });

    // Capture pre-edit snapshot before modifying the file
    const preSnap = mgr.snapshotFile(testFile);
    writeFileSync(testFile, "const x = 2;", "utf-8");
    console.log("Modified content:", readFileSync(testFile, "utf-8"));

    const cp1 = mgr.createFromFileEdit(
      [testFile],
      0,
      "edit demo.ts (x: 1 -> 2)",
      preSnap ? [preSnap] : undefined,
    );
    console.log("Created checkpoint:", cp1!.id);

    // Modify again and record second checkpoint
    const preSnap2 = mgr.snapshotFile(testFile);
    writeFileSync(testFile, "const x = 3;", "utf-8");
    console.log("Modified again:", readFileSync(testFile, "utf-8"));

    const cp2 = mgr.createFromFileEdit(
      [testFile],
      1,
      "edit demo.ts (x: 2 -> 3)",
      preSnap2 ? [preSnap2] : undefined,
    );
    console.log("Created checkpoint:", cp2!.id);

    // List checkpoints
    console.log("\nCheckpoints:");
    for (const cp of mgr.list()) {
      console.log(`  ${cp.id} [${cp.type}] ${cp.description}`);
    }

    // Restore back to cp1 (reverts to initial version: const x = 1;)
    const result = mgr.restore(cp1!.id, "code");
    console.log("\nRestored to", cp1!.id);
    console.log("Files restored:", result!.filesRestored);
    console.log("Restored content:", readFileSync(testFile, "utf-8"));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
