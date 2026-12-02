/** Parsed Server-Sent Events message. */
interface SSEMessage {
  id?: string;
  event?: string;
  data: string;
}

/**
 * Incremental SSE parser that preserves events split across network chunks.
 *
 * @example
 * ```ts
 * const parser = new SSEParser();
 * const events = parser.feed("event: message\\ndata: hello\\n\\n");
 * ```
 */
export class SSEParser {
  private buffer = "";
  // Persist across feed() calls — otherwise split SSE messages lose state (S1 fix)
  private currentEvent: string | undefined = undefined;
  private currentData: string[] = [];
  /** Characters held in `currentData`, so the size of an unfinished event is known without summing. */
  private dataLength = 0;
  private currentId: string | undefined = undefined;

  /** Characters of input not handed out yet: the unfinished line plus the data lines of the unfinished event; readers cap it so a stream that never ends an event cannot fill the memory. */
  pendingLength(): number {
    return this.buffer.length + this.dataLength;
  }

  /** Feeds a chunk and returns all complete messages found in it. */
  feed(chunk: string): SSEMessage[] {
    this.buffer += chunk;
    const messages: SSEMessage[] = [];

    let start = 0;
    while (start < this.buffer.length) {
      const newlineIdx = this.buffer.indexOf("\n", start);
      if (newlineIdx === -1) {
        break;
      }

      let lineEnd = newlineIdx;
      if (lineEnd > start && this.buffer.charCodeAt(lineEnd - 1) === 13) {
        lineEnd--;
      }

      const line = this.buffer.slice(start, lineEnd);
      start = newlineIdx + 1;

      if (line.length === 0) {
        // A blank line ends a frame: it is sent when it has data, and its name and id are reset either way (WHATWG
        // SSE), so an `event: ping` with no data never names the next frame.
        if (this.currentData.length > 0) {
          messages.push({
            id: this.currentId,
            event: this.currentEvent,
            data: this.currentData.join("\n"),
          });
        }
        this.currentEvent = undefined;
        this.currentData = [];
        this.dataLength = 0;
        this.currentId = undefined;
      } else if (line.charCodeAt(0) === 58) {
        // Comment / ping
        continue;
      } else if (line.startsWith("data:")) {
        // Per WHATWG SSE, strip exactly one leading space — never tabs or
        // further whitespace, so indented code/JSON payloads survive intact.
        const data = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
        this.currentData.push(data);
        this.dataLength += data.length;
      } else if (line.startsWith("event:")) {
        const val = line.slice(6);
        this.currentEvent = (val.startsWith(" ") ? val.slice(1) : val).trim();
      } else if (line.startsWith("id:")) {
        const val = line.slice(3);
        this.currentId = (val.startsWith(" ") ? val.slice(1) : val).trim();
      }
    }

    this.buffer = this.buffer.slice(start);
    return messages;
  }

  /** Flushes any unterminated final event. */
  flush(): SSEMessage[] {
    const messages: SSEMessage[] = [];
    // S7: flush pending currentData first, then treat remaining buffer as final lines (avoid duplication)
    if (this.buffer.trim() !== "") {
      // Terminate the leftover buffer in place: feed() appends its argument
      // to this.buffer, so re-feeding the buffer itself would duplicate it.
      const pending = this.feed("\n\n");
      messages.push(...pending);
      this.buffer = "";
    }
    if (this.currentData.length > 0) {
      messages.push({
        id: this.currentId,
        event: this.currentEvent,
        data: this.currentData.join("\n"),
      });
    }
    this.currentEvent = undefined;
    this.currentData = [];
    this.dataLength = 0;
    this.currentId = undefined;
    this.buffer = "";
    return messages;
  }
}
