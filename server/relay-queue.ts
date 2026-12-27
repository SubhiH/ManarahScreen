// A unit here is an encoder write, not a video frame. Keep ordered controls
// (including encoder resets) between the same writes even on a slow socket.
type Chunk = { seq: number; generation: number; at: number; end: number; data: Buffer };
export class RelayQueue {
  private chunks: Chunk[] = [];
  private unsent: (Chunk | string)[] = [];
  private nextSeq = 1;
  private generation = 0;
  private lastReceipt?: number;
  private confirmed = 0;
  private submitted = 0;
  private total = 0;
  get sent() { return this.total; }
  get received() { return this.confirmed; }
  get pending() { return this.total - this.confirmed; }
  get ackSeq() { return this.lastReceipt; }
  age(now: number) { return this.chunks.length ? Math.max(0, now - this.chunks[0].at) : 0; }

  record() { this.generation++; }
  control(message: string) {
    if (this.unsent.length >= 8192) throw new Error('Relay queue full');
    this.unsent.push(message);
  }
  append(data: Buffer, at: number) {
    if (!data.length || this.pending + data.length > 8 * 1024 * 1024 ||
        this.chunks.length >= 8192 || this.age(at) >= 30_000) return false;
    this.total += data.length;
    const chunk = { seq: this.nextSeq++, generation: this.generation, at, end: this.total, data };
    this.chunks.push(chunk);
    this.unsent.push(chunk);
    return true;
  }
  take() {
    const item = this.unsent.shift();
    if (item && typeof item !== 'string') this.submitted = item.end;
    return item;
  }
  receipt(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < this.confirmed || bytes > this.submitted) throw new Error('Invalid relay receipt');
    this.confirmed = bytes;
    while (this.chunks.length && this.chunks[0].end <= bytes) this.lastReceipt = this.chunks.shift()!.seq;
  }
  // Only a negotiated resumable transport can acknowledge contiguous chunks.
  // Legacy sockets use receipt() and abandon() and must never replay bytes.
  resumeAfter(seq: number) {
    const previous = (this.chunks[0]?.seq ?? this.nextSeq) - 1;
    if (!Number.isSafeInteger(seq) || seq < previous || seq >= this.nextSeq) throw new Error('Invalid resume point');
    if (seq > previous) this.receipt(this.chunks[seq - previous - 1].end);
    this.unsent = [...this.chunks];
  }
  abandon(now: number) {
    const first = this.chunks[0];
    const range = first && { firstSeq: first.seq, lastSeq: this.nextSeq - 1, pendingBytes: this.pending, ageMs: this.age(now) };
    this.chunks = [];
    this.unsent = [];
    this.lastReceipt = undefined;
    this.total = this.submitted = this.confirmed = 0;
    return range;
  }
}
