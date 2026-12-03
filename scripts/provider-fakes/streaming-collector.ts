import type { AgentClient } from "../../src/backend/agent-client";
import { type AppServerNotification, getRecord, getString } from "../../src/backend/protocol";

export type StreamChunk = { channel: "text" | "reasoning"; text: string };

export class StreamingCollector {
  readonly chunks: StreamChunk[] = [];
  readonly completedText: string[] = [];
  status: string | null = null;
  private readonly phases = new Map<string, string>();
  private readonly waiters = new Map<() => void, () => void>();
  private readonly listener: (event: AppServerNotification) => void;

  constructor(
    private readonly client: AgentClient,
    private readonly thread: string,
  ) {
    this.listener = (event) => {
      if (getString(event.params, "threadId") !== this.thread) return;
      const item = getRecord(event.params, "item");
      const id = getString(item, "id");
      if (event.method === "item/started" && id) this.phases.set(id, getString(item, "phase") ?? "");
      if (event.method === "item/agentMessage/delta") {
        const itemId = getString(event.params, "itemId") ?? "";
        const text = getString(event.params, "delta") ?? "";
        this.chunks.push({ channel: this.phases.get(itemId) === "commentary" ? "reasoning" : "text", text });
      }
      if (event.method === "item/completed" && getString(item, "phase") === "final_answer") {
        this.completedText.push(getString(item, "text") ?? "");
      }
      if (event.method === "turn/completed") this.status = getString(getRecord(event.params, "turn"), "status");
      for (const wake of this.waiters.keys()) wake();
    };
    client.on("notification", this.listener);
  }

  async waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    if (predicate()) return;
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        if (!predicate()) return;
        clearTimeout(timer);
        this.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.delete(wake);
        reject(new Error("Streaming notification deadline exceeded"));
      }, timeoutMs);
      this.waiters.set(wake, () => {
        clearTimeout(timer);
        reject(new Error("Streaming collector closed"));
      });
      wake();
    });
  }

  close(): void {
    this.client.off("notification", this.listener);
    for (const cancel of this.waiters.values()) cancel();
    this.waiters.clear();
  }
}
