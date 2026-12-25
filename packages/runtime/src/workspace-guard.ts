import * as fs from "node:fs";
import * as path from "node:path";

const MAX_SYMLINK_HOPS = 40;

export class WorkspaceGuard {
  constructor(readonly root: string) {
    this.root = path.resolve(root);
  }

  /**
   * Validate that `filePath` resolves within the workspace root.
   * Returns the resolved absolute path on success.
   * Throws on any escape attempt or resolution failure.
   */
  validate(filePath: string): string {
    if (filePath.includes("\0")) {
      throw new Error(`Workspace escape blocked: invalid null byte in path "${filePath}"`);
    }
    // Resolve relative to workspace root
    const resolved = path.resolve(this.root, filePath);

    // Canonicalize root first for comparison
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(this.root);
    } catch {
      throw new Error("Workspace root does not exist");
    }

    let realPath: string;
    try {
      realPath = fs.realpathSync(resolved);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        if (code === "ELOOP") {
          throw new Error(
            `Workspace escape blocked: symlink loop detected for "${filePath}"`,
          );
        }
        throw new Error(
          `Workspace escape blocked: cannot resolve path "${filePath}" (${code ?? "unknown error"})`,
        );
      }
      // realpath fails with ENOENT/ENOTDIR if the file or any parent doesn't
      // exist yet (or is a dangling symlink). Walk up and resolve symlinks
      // explicitly so dangling symlinks pointing outside root are caught.
      realPath = this.resolveNonExistent(resolved, 0, new Set());
    }

    const rootPrefix = realRoot.endsWith(path.sep)
      ? realRoot
      : realRoot + path.sep;

    if (!realPath.startsWith(rootPrefix) && realPath !== realRoot) {
      throw new Error(
        `Workspace escape blocked: "${filePath}" resolves outside workspace root`,
      );
    }

    return resolved;
  }

  /** Walk up from `target` until we find an existing ancestor or symlink,
   *  resolve it (following dangling symlinks safely with loop protection),
   *  then append the remaining segments. Returns the canonicalised path. */
  private resolveNonExistent(
    target: string,
    hops: number,
    visitedLinks: Set<string>,
  ): string {
    let current = path.resolve(target);
    const missing: string[] = [];

    while (true) {
      let lstat: fs.Stats | null = null;
      try {
        lstat = fs.lstatSync(current);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          if (code === "ELOOP") {
            throw new Error(
              `Workspace escape blocked: symlink loop detected for "${target}"`,
            );
          }
          throw new Error(
            `Workspace escape blocked: cannot resolve path "${target}" (${code ?? "unknown error"})`,
          );
        }
      }

      if (lstat) {
        if (lstat.isSymbolicLink()) {
          // Resolve the symlink's parent directory canonically so relative link
          // targets (e.g. "../../outside") are resolved against the real POSIX
          // parent rather than a deeper logical symlink path.
          const realParent = fs.realpathSync(path.dirname(current));
          const canonicalLink = path.join(realParent, path.basename(current));
          if (hops >= MAX_SYMLINK_HOPS || visitedLinks.has(canonicalLink)) {
            throw new Error(
              `Workspace escape blocked: symlink loop detected for "${target}"`,
            );
          }
          visitedLinks.add(canonicalLink);
          const linkTarget = fs.readlinkSync(current);
          const resolvedLink = path.resolve(realParent, linkTarget);
          const nextTarget =
            missing.length === 0
              ? resolvedLink
              : path.join(resolvedLink, ...missing.reverse());
          try {
            return fs.realpathSync(nextTarget);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== "ENOENT" && code !== "ENOTDIR") {
              if (code === "ELOOP") {
                throw new Error(
                  `Workspace escape blocked: symlink loop detected for "${target}"`,
                );
              }
              throw new Error(
                `Workspace escape blocked: cannot resolve path "${target}" (${code ?? "unknown error"})`,
              );
            }
            return this.resolveNonExistent(nextTarget, hops + 1, visitedLinks);
          }
        }

        const real = fs.realpathSync(current);
        if (missing.length === 0) return real;
        return path.join(real, ...missing.reverse());
      }

      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error(
          `Workspace escape blocked: cannot resolve path "${target}"`,
        );
      }
      missing.push(path.basename(current));
      current = parent;
    }
  }
}
