// packages/plugin/src/installer.test.ts
import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { execFileCalls, execFileImpl } = vi.hoisted(() => {
  const calls: Array<{ file: string; args: string[]; opts: Record<string, unknown> }> = [];
  const impl = vi.fn();
  return { execFileCalls: calls, execFileImpl: impl };
});

vi.mock("node:child_process", () => ({
  execFile: (
    file: string,
    args: string[],
    opts: Record<string, unknown>,
    cb: (err: Error | null, stdout?: string, stderr?: string) => void,
  ) => {
    execFileCalls.push({ file, args, opts });
    try {
      const result = execFileImpl(file, args, opts);
      if (result instanceof Error) {
        cb(result);
      } else {
        cb(null, "", "");
      }
    } catch (err) {
      cb(err instanceof Error ? err : new Error(String(err)));
    }
  },
}));

import {
  installPlugin,
  uninstallPlugin,
  listInstalledPlugins,
  validatePackageSpec,
  isValidNpmPackageName,
} from "./installer.js";

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "helm-installer-test-"));
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

describe("installer package spec validation & injection prevention", () => {
  beforeEach(() => {
    execFileCalls.length = 0;
    execFileImpl.mockReset();
  });

  it("accepts valid unscoped, scoped, versioned, and dist-tag npm package specs", () => {
    const valid = [
      "helm-plugin-foo",
      "my.pkg_1@1.2.3",
      "my-pkg@^2.0.0",
      "my-pkg@~0.1.5-beta.1+build",
      "my-pkg@latest",
      "@acme/helm-plugin",
      "@acme/helm-plugin@1.0.0",
      "@acme/helm-plugin@^3.2.1",
      "@scope-1/pkg.name@next",
    ];
    for (const spec of valid) {
      expect(validatePackageSpec(spec)).toBe(spec);
    }
    expect(isValidNpmPackageName("helm-plugin-foo")).toBe(true);
    expect(isValidNpmPackageName("@acme/helm-plugin")).toBe(true);
  });

  it("rejects flag injection, shell metacharacters, URLs, paths, tarballs, GitHub shorthands, and control chars without spawning npm", async () => {
    const tmpDir = makeTmpDir();
    const maliciousSpecs = [
      "",
      "   ",
      "--evil",
      "-f",
      "--registry=https://evil.example",
      "pkg; rm -rf /",
      "pkg && whoami",
      "pkg | cat /etc/passwd",
      "$(whoami)",
      "`id`",
      "pkg --ignore-scripts=false",
      "pkg\n--evil",
      "pkg\x00evil",
      "../escape",
      "@scope/../escape",
      "file:/etc/passwd",
      "file:///tmp/evil",
      "https://evil.example/plugin.tgz",
      "http://evil.example/plugin.tgz",
      "git+https://evil.example/repo.git",
      "ssh://git@evil.example/repo.git",
      "github:attacker/repo",
      "npm:other@1.0.0",
      "attacker/evil-repo",
      "./local-plugin",
      "/abs/local-plugin",
      "evil.tgz",
      "evil.tar.gz",
      "@scope-only",
      "@scope/a/b",
      "UPPERCASE-PKG",
      "pkg@",
      "pkg@--flag",
      "pkg@file:/etc/passwd",
      "pkg@1.0.0 && id",
      "node_modules",
      "package.json",
    ];

    try {
      for (const spec of maliciousSpecs) {
        expect(() => validatePackageSpec(spec)).toThrow();
        await expect(installPlugin(spec, tmpDir)).rejects.toThrow();
      }
      // Crucial: npm must NEVER have been invoked for any invalid specifier
      expect(execFileCalls).toHaveLength(0);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("invokes npm with --ignore-scripts --no-audit --no-fund -- <spec> and cwd=pluginDir", async () => {
    const tmpDir = makeTmpDir();
    try {
      execFileImpl.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === "install") {
          const pkgDir = join(tmpDir, "node_modules", "@acme", "my-plug");
          mkdirSync(pkgDir, { recursive: true });
          writeFileSync(
            join(pkgDir, "plugin.json"),
            JSON.stringify({ name: "my-plug", version: "1.2.3" }),
          );
        }
      });

      const res = await installPlugin("@acme/my-plug@1.2.3", tmpDir);
      expect(res.name).toBe("my-plug");
      expect(res.version).toBe("1.2.3");
      expect(execFileCalls).toHaveLength(1);
      expect(execFileCalls[0]!.file).toBe("npm");
      expect(execFileCalls[0]!.args).toEqual([
        "install",
        "--prefix",
        resolve(tmpDir),
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--",
        "@acme/my-plug@1.2.3",
      ]);
      expect(execFileCalls[0]!.opts.cwd).toBe(resolve(tmpDir));
    } finally {
      cleanup(tmpDir);
    }
  });

  it("rolls back via npm uninstall and removes empty @scope dir when installed plugin.json is invalid", async () => {
    const tmpDir = makeTmpDir();
    try {
      execFileImpl.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === "install") {
          const pkgDir = join(tmpDir, "node_modules", "@acme", "bad-plug");
          mkdirSync(pkgDir, { recursive: true });
          // Manifest has path traversal in main — must be rejected and rolled back!
          writeFileSync(
            join(pkgDir, "plugin.json"),
            JSON.stringify({ name: "bad-plug", version: "1.0.0", main: "../../evil.js" }),
          );
        }
      });

      await expect(installPlugin("@acme/bad-plug@1.0.0", tmpDir)).rejects.toThrow(
        "invalid plugin.json",
      );

      // Should have attempted npm uninstall with --ignore-scripts
      expect(execFileCalls).toHaveLength(2);
      expect(execFileCalls[1]!.args).toEqual([
        "uninstall",
        "--prefix",
        resolve(tmpDir),
        "--ignore-scripts",
        "--",
        "@acme/bad-plug",
      ]);
      // Installed package and empty @acme dir must be removed
      expect(existsSync(join(tmpDir, "node_modules", "@acme", "bad-plug"))).toBe(false);
      expect(existsSync(join(tmpDir, "node_modules", "@acme"))).toBe(false);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("rejects and rolls back when installed package symlinks outside node_modules", async () => {
    const tmpDir = makeTmpDir();
    try {
      const outside = join(tmpDir, "outside-pkg");
      mkdirSync(outside, { recursive: true });
      writeFileSync(
        join(outside, "plugin.json"),
        JSON.stringify({ name: "esc-plug", version: "1.0.0" }),
      );

      const pluginDir = join(tmpDir, "plugins");
      execFileImpl.mockImplementation((_file: string, args: string[]) => {
        if (args[0] === "install") {
          const nmDir = join(pluginDir, "node_modules");
          mkdirSync(nmDir, { recursive: true });
          symlinkSync(outside, join(nmDir, "esc-plug"));
        }
      });

      await expect(installPlugin("esc-plug", pluginDir)).rejects.toThrow("escapes node_modules");
      expect(existsSync(join(pluginDir, "node_modules", "esc-plug"))).toBe(false);
      // Outside directory itself must NOT be deleted
      expect(existsSync(outside)).toBe(true);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("rejects invalid targetDir with control characters or empty string", async () => {
    await expect(installPlugin("valid-pkg", "")).rejects.toThrow("non-empty string");
    await expect(installPlugin("valid-pkg", "/tmp/bad\x00dir")).rejects.toThrow("control characters");
    expect(execFileCalls).toHaveLength(0);
  });

  it("hardens uninstallPlugin against reserved/traversal names and ignores malicious package.json names", async () => {
    const tmpDir = makeTmpDir();
    try {
      // Create a normal plugin + package.json + node_modules
      const nmPlug = join(tmpDir, "node_modules", "@acme", "good-plug");
      mkdirSync(nmPlug, { recursive: true });
      writeFileSync(
        join(nmPlug, "plugin.json"),
        JSON.stringify({ name: "good-plug", version: "1.0.0" }),
      );
      // Malicious package.json name should NOT be passed to npm uninstall
      writeFileSync(
        join(nmPlug, "package.json"),
        JSON.stringify({ name: "file:/etc/passwd; rm -rf /" }),
      );
      writeFileSync(join(tmpDir, "package.json"), "{}");

      // Dangerous uninstall targets must all be rejected
      for (const badName of [
        "",
        "node_modules",
        "package.json",
        "package-lock.json",
        ".hidden",
        "../outside",
        "--evil",
        "@acme",
        "a/b",
        "plug\x00name",
      ]) {
        await expect(uninstallPlugin(badName, tmpDir)).rejects.toThrow("invalid plugin name");
      }
      expect(existsSync(join(tmpDir, "node_modules"))).toBe(true);
      expect(existsSync(join(tmpDir, "package.json"))).toBe(true);

      // Uninstalling good-plug removes it via rmSync without calling npm with malicious pkg.name
      expect(await uninstallPlugin("good-plug", tmpDir)).toBe(true);
      expect(execFileCalls).toHaveLength(0);
      expect(existsSync(nmPlug)).toBe(false);
      expect(existsSync(join(tmpDir, "node_modules", "@acme"))).toBe(false);
    } finally {
      cleanup(tmpDir);
    }
  });

  it("listInstalledPlugins still lists direct plugins when node_modules is a regular file", () => {
    const tmpDir = makeTmpDir();
    try {
      writeFileSync(join(tmpDir, "node_modules"), "not-a-directory");
      const pDir = join(tmpDir, "direct-plug");
      mkdirSync(pDir, { recursive: true });
      writeFileSync(
        join(pDir, "plugin.json"),
        JSON.stringify({ name: "direct-plug", version: "1.0.0" }),
      );

      const listed = listInstalledPlugins(tmpDir);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.name).toBe("direct-plug");
    } finally {
      cleanup(tmpDir);
    }
  });
});
