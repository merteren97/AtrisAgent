export interface BoundedEventQueueOptions<T> {
  maxItems: number;
  maxBytes?: number;
  sizeOf?: (item: T) => number;
}

/**
 * Small in-memory queue for live SSE/WebSocket consumers. Slow clients never
 * retain an unbounded event history: oldest entries are dropped and the drop
 * count lets the transport report a replay gap to the client.
 */
interface QueueEntry<T> {
  item: T;
  bytes: number;
}

export class BoundedEventQueue<T> {
  private readonly buffer: Array<QueueEntry<T> | undefined>;
  private readonly maxItems: number;
  private readonly maxBytes: number;
  private readonly sizeOf: (item: T) => number;
  private head = 0;
  private count = 0;
  private bytes = 0;
  private dropped = 0;

  constructor(options: BoundedEventQueueOptions<T>) {
    this.maxItems = Math.max(1, Math.floor(options.maxItems));
    this.maxBytes = Math.max(0, Math.floor(options.maxBytes ?? 0));
    this.sizeOf = options.sizeOf || (() => 1);
    this.buffer = new Array<QueueEntry<T> | undefined>(this.maxItems);
  }

  enqueue(item: T): void {
    const itemBytes = Math.max(0, this.sizeOf(item));
    if (this.maxBytes > 0 && itemBytes > this.maxBytes) {
      this.dropped += 1;
      return;
    }
    while (this.count >= this.maxItems || (this.maxBytes > 0 && this.count > 0 && this.bytes + itemBytes > this.maxBytes)) {
      const evicted = this.buffer[this.head];
      this.buffer[this.head] = undefined;
      this.head = (this.head + 1) % this.maxItems;
      this.count -= 1;
      if (evicted) this.bytes -= evicted.bytes;
      this.dropped += 1;
    }
    const tail = (this.head + this.count) % this.maxItems;
    this.buffer[tail] = { item, bytes: itemBytes };
    this.count += 1;
    this.bytes += itemBytes;
  }

  dequeue(limit = this.count): T[] {
    const take = Math.min(this.count, Math.max(0, Math.floor(limit)));
    const output = new Array<T>(take);
    for (let i = 0; i < take; i += 1) {
      const entry = this.buffer[this.head]!;
      this.buffer[this.head] = undefined;
      this.head = (this.head + 1) % this.maxItems;
      this.bytes -= entry.bytes;
      output[i] = entry.item;
    }
    this.count -= take;
    if (this.count === 0) this.head = 0;
    return output;
  }

  get length(): number { return this.count; }
  get byteLength(): number { return this.bytes; }
  get droppedCount(): number { return this.dropped; }

  takeDroppedCount(): number {
    const count = this.dropped;
    this.dropped = 0;
    return count;
  }

  clear(): void {
    for (let i = 0; i < this.count; i += 1) {
      this.buffer[(this.head + i) % this.maxItems] = undefined;
    }
    this.head = 0;
    this.count = 0;
    this.bytes = 0;
    this.dropped = 0;
  }
}
