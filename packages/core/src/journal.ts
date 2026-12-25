import { open, mkdir, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { type RunEvent, eventToString } from "./events.js";

export class JsonlJournal {
  private filePath: string;
  private handle: FileHandle | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async open(): Promise<void> {
    if (this.handle) {
      await this.close();
    }
    await mkdir(dirname(this.filePath), { recursive: true });
    this.handle = await open(this.filePath, "a");
  }

  async append(event: RunEvent): Promise<void> {
    if (!this.handle) {
      throw new Error("Journal is not open");
    }
    const line = eventToString(event) + "\n";
    const buf = Buffer.from(line, "utf-8");

    const run = async (): Promise<void> => {
      const handle = this.handle;
      if (!handle) {
        throw new Error("Journal is not open");
      }
      let offset = 0;
      while (offset < buf.length) {
        const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
        if (bytesWritten <= 0) {
          throw new Error("Short write to journal file");
        }
        offset += bytesWritten;
      }
    };

    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  isOpen(): boolean {
    return this.handle !== null;
  }

  getPath(): string {
    return this.filePath;
  }

  async flush(): Promise<void> {
    const run = async (): Promise<void> => {
      const h = this.handle;
      if (h) {
        await h.datasync();
      }
    };
    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  async close(): Promise<void> {
    try {
      await this.writeQueue;
    } catch {
      // Ensure handle is still closed even if a prior write failed
    }
    const h = this.handle;
    this.handle = null;
    if (h) {
      await h.close();
    }
  }
}
