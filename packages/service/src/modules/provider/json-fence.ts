const FENCE_OPEN = /^\s*```[\w-]*[ \t]*\r?\n/;
const FENCE_CLOSE = /\r?\n?```\s*$/;

/** Removes one markdown code fence that wraps the whole text; any other text is returned unchanged. */
export function stripJsonFence(text: string): string {
  const open = FENCE_OPEN.exec(text);
  if (!open || !FENCE_CLOSE.test(text)) return text;
  return text.slice(open[0].length).replace(FENCE_CLOSE, '');
}

/** Streaming form of `stripJsonFence`: push text deltas, then call `end()` for the held-back tail. */
export class JsonFenceStripper {
  private buf = '';
  private mode: 'detect' | 'pass' | 'fenced' = 'detect';

  push(delta: string): string {
    if (this.mode === 'pass') return delta;
    this.buf += delta;
    if (this.mode === 'detect') {
      const head = this.buf.trimStart();
      if (head.length < 3) return '';
      if (!head.startsWith('```')) { this.mode = 'pass'; return this.take(this.buf.length); }
      const open = FENCE_OPEN.exec(this.buf);
      if (!open) return '';
      this.buf = this.buf.slice(open[0].length);
      this.mode = 'fenced';
    }
    // keep the tail that could still be the closing fence
    return this.take(Math.max(0, this.buf.length - 16));
  }

  end(): string {
    const rest = this.buf;
    this.buf = '';
    return this.mode === 'fenced' ? rest.replace(FENCE_CLOSE, '') : rest;
  }

  private take(n: number): string {
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }
}
