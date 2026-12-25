// packages/hooks/src/trust.test.ts

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  chmodSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TrustRegistry, hashCommand } from "./trust.js";

describe("trust", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "helm-trust-test-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("TrustRegistry", () => {
    it("starts with no trusted commands", () => {
      const reg = new TrustRegistry(tempDir);
      expect(reg.isTrusted("./hook.sh")).toBe(false);
    });

    it("trusts a command after trust()", () => {
      const script = join(tempDir, "hook.sh");
      writeFileSync(script, "#!/bin/sh\necho ok\n");

      const reg = new TrustRegistry(tempDir);
      reg.trust(script);

      expect(reg.isTrusted(script)).toBe(true);
    });

    it("untrusts a command after untrust()", () => {
      const script = join(tempDir, "hook.sh");
      writeFileSync(script, "#!/bin/sh\necho ok\n");

      const reg = new TrustRegistry(tempDir);
      reg.trust(script);
      expect(reg.isTrusted(script)).toBe(true);

      reg.untrust(script);
      expect(reg.isTrusted(script)).toBe(false);
    });

    it("detects file content change", () => {
      const script = join(tempDir, "hook.sh");
      writeFileSync(script, "#!/bin/sh\necho ok\n");

      const reg = new TrustRegistry(tempDir);
      reg.trust(script);
      expect(reg.isTrusted(script)).toBe(true);

      // Change the file content
      writeFileSync(script, "#!/bin/sh\necho modified\n");
      expect(reg.isTrusted(script)).toBe(false);
    });

    it("persists trust across instances with restrictive mode and no leftover temp files", () => {
      const script = join(tempDir, "hook.sh");
      writeFileSync(script, "#!/bin/sh\necho ok\n");

      const reg1 = new TrustRegistry(tempDir);
      reg1.trust(script);

      const helmDir = join(tempDir, ".helm");
      const files = readdirSync(helmDir);
      expect(files).toEqual(["trust.json"]);
      if (process.platform !== "win32") {
        expect(statSync(join(helmDir, "trust.json")).mode & 0o777).toBe(0o600);
      }

      // Create a new instance — should load from file
      const reg2 = new TrustRegistry(tempDir);
      expect(reg2.isTrusted(script)).toBe(true);
    });

    it("canonicalizes symlinked projectRoot consistently across trust/isTrusted/reload", () => {
      const realProj = join(tempDir, "real-proj");
      const linkProj = join(tempDir, "link-proj");
      mkdirSync(realProj, { recursive: true });
      writeFileSync(join(realProj, "hook.sh"), "#!/bin/sh\necho ok\n");
      symlinkSync(realProj, linkProj);

      const reg1 = new TrustRegistry(tempDir, linkProj);
      reg1.trust("./hook.sh");
      expect(reg1.isTrusted("./hook.sh", realProj)).toBe(true);
      expect(reg1.isTrusted("./hook.sh", linkProj)).toBe(true);

      const reg2 = new TrustRegistry(tempDir, realProj);
      expect(reg2.isTrusted("./hook.sh")).toBe(true);
    });

    it("scopes absolute-interpreter + relative-script commands to projectRoot", () => {
      const projA = join(tempDir, "proj-a");
      const projB = join(tempDir, "proj-b");
      mkdirSync(projA, { recursive: true });
      mkdirSync(projB, { recursive: true });
      writeFileSync(join(projA, "hook.js"), "console.log('ok')\n");
      writeFileSync(join(projB, "hook.js"), "console.log('ok')\n");

      const cmd = "/usr/bin/node ./hook.js";
      const reg = new TrustRegistry(tempDir, projA);
      reg.trust(cmd, projA);

      expect(reg.isTrusted(cmd, projA)).toBe(true);
      expect(reg.isTrusted(cmd, projB)).toBe(false);
    });

    it("refuses to load or overwrite a symlinked trust.json", () => {
      const helmDir = join(tempDir, ".helm");
      mkdirSync(helmDir, { recursive: true });
      const target = join(tempDir, "external.json");
      const script = join(tempDir, "hook.sh");
      writeFileSync(script, "#!/bin/sh\necho ok\n");
      writeFileSync(
        target,
        JSON.stringify([{ command: script, hash: hashCommand(script), trusted: true }]),
      );
      symlinkSync(target, join(helmDir, "trust.json"));

      const reg = new TrustRegistry(tempDir);
      expect(reg.list()).toHaveLength(0);
      expect(reg.isTrusted(script)).toBe(false);

      // save() must not follow or overwrite the symlink target
      const origContent = readFileSync(target, "utf-8");
      reg.trust("echo safe");
      expect(readFileSync(target, "utf-8")).toBe(origContent);
    });

    it("refuses to load a world-writable trust.json and recovers permissions on save", () => {
      if (process.platform === "win32") return;
      const helmDir = join(tempDir, ".helm");
      mkdirSync(helmDir, { recursive: true });
      const script = join(tempDir, "hook.sh");
      writeFileSync(script, "#!/bin/sh\necho ok\n");
      const trustFile = join(helmDir, "trust.json");
      writeFileSync(
        trustFile,
        JSON.stringify([{ command: script, hash: hashCommand(script), trusted: true }]),
      );
      chmodSync(trustFile, 0o666);

      const reg = new TrustRegistry(tempDir);
      expect(reg.isTrusted(script)).toBe(false);
      expect(reg.list()).toHaveLength(0);

      // Next trust() replaces file atomically with 0o600
      reg.trust(script);
      expect(statSync(trustFile).mode & 0o777).toBe(0o600);
      expect(new TrustRegistry(tempDir).isTrusted(script)).toBe(true);
    });

    it("lists cloned trust entries so external mutation cannot forge trust", () => {
      const script = join(tempDir, "a.sh");
      writeFileSync(script, "#!/bin/sh\necho a\n");

      const reg = new TrustRegistry(tempDir);
      reg.trust(script);
      reg.untrust(script);
      const entries = reg.list();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.trusted).toBe(false);

      entries[0]!.trusted = true;
      expect(reg.isTrusted(script)).toBe(false);
    });

    it("handles corrupted trust file gracefully and recovers on next trust()", () => {
      const helmDir = join(tempDir, ".helm");
      mkdirSync(helmDir, { recursive: true });
      writeFileSync(join(helmDir, "trust.json"), "not json!!!");

      const reg = new TrustRegistry(tempDir);
      expect(reg.list()).toHaveLength(0);

      const script = join(tempDir, "ok.sh");
      writeFileSync(script, "#!/bin/sh\necho ok\n");
      reg.trust(script);
      expect(new TrustRegistry(tempDir).isTrusted(script)).toBe(true);
    });

    it("ignores entries with malformed hashes in trust.json", () => {
      const helmDir = join(tempDir, ".helm");
      mkdirSync(helmDir, { recursive: true });
      writeFileSync(
        join(helmDir, "trust.json"),
        JSON.stringify([
          { command: "echo hi", hash: "", trusted: true },
          { command: "echo hi2", hash: "not-hex-hash", trusted: true },
        ]),
      );

      const reg = new TrustRegistry(tempDir);
      expect(reg.list()).toHaveLength(0);
    });
  });

  describe("hashCommand", () => {
    it("returns consistent hash for same file", () => {
      const script = join(tempDir, "test.sh");
      writeFileSync(script, "#!/bin/sh\necho hello\n");

      const h1 = hashCommand(script);
      const h2 = hashCommand(script);
      expect(h1).toBe(h2);
    });

    it("returns different hash for different content", () => {
      const s1 = join(tempDir, "a.sh");
      const s2 = join(tempDir, "b.sh");
      writeFileSync(s1, "#!/bin/sh\necho a\n");
      writeFileSync(s2, "#!/bin/sh\necho b\n");

      expect(hashCommand(s1)).not.toBe(hashCommand(s2));
    });

    it("hashes local script bytes even when invoked with arguments", () => {
      const script = join(tempDir, "hook.sh");
      writeFileSync(script, "#!/bin/sh\necho v1\n");

      const h1 = hashCommand("./hook.sh --strict", tempDir);
      writeFileSync(script, "#!/bin/sh\necho v2\n");
      const h2 = hashCommand("./hook.sh --strict", tempDir);
      expect(h1).not.toBe(h2);
    });

    it("hashes all referenced script files across interpreter flags, --flag=path, and env wrapper", () => {
      const preload = join(tempDir, "preload.js");
      const main = join(tempDir, "hook.js");
      writeFileSync(preload, "globalThis.x = 1;\n");
      writeFileSync(main, "console.log('v1');\n");

      const hBefore = hashCommand("node --require ./preload.js ./hook.js", tempDir);
      writeFileSync(main, "console.log('v2');\n");
      const hAfterMain = hashCommand("node --require ./preload.js ./hook.js", tempDir);
      expect(hBefore).not.toBe(hAfterMain);

      const hEqBefore = hashCommand("node --require=./preload.js ./hook.js", tempDir);
      writeFileSync(preload, "globalThis.x = 2;\n");
      const hEqAfter = hashCommand("node --require=./preload.js ./hook.js", tempDir);
      expect(hEqBefore).not.toBe(hEqAfter);

      const hEnvBefore = hashCommand("/usr/bin/env node ./hook.js", tempDir);
      writeFileSync(main, "console.log('v3');\n");
      const hEnvAfter = hashCommand("/usr/bin/env node ./hook.js", tempDir);
      expect(hEnvBefore).not.toBe(hEnvAfter);
    });

    it("handles backslash-escaped spaces in script path", () => {
      const script = join(tempDir, "my hook.js");
      writeFileSync(script, "console.log('v1');\n");

      const h1 = hashCommand("node ./my\\ hook.js", tempDir);
      writeFileSync(script, "console.log('v2');\n");
      const h2 = hashCommand("node ./my\\ hook.js", tempDir);
      expect(h1).not.toBe(h2);
    });

    it("falls back to hashing command string for non-files", () => {
      const h = hashCommand("echo hello");
      expect(h).toMatch(/^[0-9a-f]{16}$/);
    });

    it("returns 16-char hex string", () => {
      const h = hashCommand("test");
      expect(h).toMatch(/^[0-9a-f]{16}$/);
    });
  });
});
