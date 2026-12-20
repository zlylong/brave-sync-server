// Minimal protobuf wire-format reader and writer. The server only needs the
// envelope of each message; entity payloads pass through as raw bytes, so data
// types added by newer Chromium versions need no schema update here.

const EMPTY = new Uint8Array(0);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export class WireError extends Error {}

/** Reads the fields of one message in order. */
export class Reader {
  /** Number of the field that `next()` just read. */
  no = 0;
  /** Value of a varint field, as a signed 64-bit integer. */
  num = 0;
  /** Value of a length-delimited field. */
  bytes: Uint8Array = EMPTY;

  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  /** Moves to the next field, or returns false at the end of the message. */
  next(): boolean {
    if (this.pos >= this.buf.length) return false;
    const tag = this.varint();
    this.no = Math.floor(tag / 8);
    if (this.no < 1) throw new WireError("invalid field number");
    this.num = 0;
    this.bytes = EMPTY;
    switch (tag % 8) {
      case 0:
        this.num = this.varint();
        return true;
      case 1:
        this.take(8);
        return true;
      case 2:
        this.bytes = this.take(this.varint());
        return true;
      case 5:
        this.take(4);
        return true;
      default:
        // No request message uses groups.
        throw new WireError("unsupported wire type");
    }
  }

  get text(): string {
    return decoder.decode(this.bytes);
  }

  varint(): number {
    let value = 0;
    let scale = 1;
    // Seven bytes hold 49 bits, which a number represents exactly.
    for (let i = 0; i < 7; i++) {
      const byte = this.byte();
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 128;
    }
    let big = BigInt(value);
    for (let shift = 49n; shift < 70n; shift += 7n) {
      const byte = this.byte();
      big |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return Number(BigInt.asIntN(64, big));
    }
    throw new WireError("varint is too long");
  }

  private byte(): number {
    if (this.pos >= this.buf.length) throw new WireError("truncated message");
    return this.buf[this.pos++]!;
  }

  private take(length: number): Uint8Array {
    if (length < 0 || this.pos + length > this.buf.length) throw new WireError("truncated message");
    return this.buf.subarray(this.pos, (this.pos += length));
  }
}

/** Writes the fields of one message. Null and undefined values are left out. */
export class Writer {
  length = 0;
  private buf = new Uint8Array(256);

  /** Writes an int32, int64, bool or enum field. */
  int(no: number, value: number | boolean | null | undefined): this {
    if (value == null) return this;
    this.varint(no * 8);
    this.varint(Number(value));
    return this;
  }

  /** Writes a string, bytes or message field. */
  data(no: number, value: string | Uint8Array | ArrayBuffer | Writer | null | undefined): this {
    if (value == null) return this;
    let bytes: Uint8Array;
    if (typeof value === "string") bytes = encoder.encode(value);
    else if (value instanceof Writer) bytes = value.finish();
    else bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
    this.varint(no * 8 + 2);
    this.varint(bytes.length);
    this.raw(bytes);
    return this;
  }

  group(no: number, body: Writer): this {
    this.varint(no * 8 + 3);
    this.raw(body.finish());
    this.varint(no * 8 + 4);
    return this;
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }

  private raw(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.buf.set(bytes, this.length);
    this.length += bytes.length;
  }

  private varint(value: number): void {
    this.reserve(10);
    if (value < 0 || value > Number.MAX_SAFE_INTEGER) {
      let big = BigInt.asUintN(64, BigInt(value));
      for (; big >= 0x80n; big >>= 7n) this.buf[this.length++] = Number(big & 0x7fn) | 0x80;
      this.buf[this.length++] = Number(big);
      return;
    }
    for (; value >= 0x80; value = Math.floor(value / 128)) this.buf[this.length++] = (value % 128) | 0x80;
    this.buf[this.length++] = value;
  }

  private reserve(extra: number): void {
    if (this.length + extra <= this.buf.length) return;
    const grown = new Uint8Array(Math.max(this.buf.length * 2, this.length + extra));
    grown.set(this.finish());
    this.buf = grown;
  }
}
