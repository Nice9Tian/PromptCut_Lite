import type { TranscriptSegment } from "./kernel/projectTypes.ts";

/** Shape of SSE JSON events streamed from server endpoints (STT, shots, subject, track, collect). */
export interface SttEvent {
  event?: string;
  /** log event */
  line?: string;
  data?: string;
  stream?: string;
  /** error event */
  message?: string;
  stderr?: string;
  /** progress event */
  done?: number;
  total?: number;
  /** segment event */
  start?: number;
  end?: number;
  text?: string;
  /** done event */
  engine?: string;
  model?: string;
  language?: string;
  segments?: TranscriptSegment[];
  [key: string]: unknown;
}

/** Parse an SSE byte stream and call `onEvent` for each JSON `data:` event. */
export async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (ev: SttEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buf = "";

  const emit = (block: string) => {
    const dataLine = block
      .split("\n")
      .find((l) => l.startsWith("data:"));
    if (!dataLine) return;
    const jsonStr = dataLine.slice("data:".length).trim();
    if (!jsonStr) return;
    try {
      const ev = JSON.parse(jsonStr) as SttEvent;
      onEvent(ev);
    } catch { /* Ignore non-JSON */ }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const events = buf.split("\n\n");
      buf = events.pop() ?? "";
      for (const block of events) emit(block);
    }
    buf += decoder.decode();
    if (buf.trim()) emit(buf);
  } finally {
    reader.releaseLock();
  }
}
