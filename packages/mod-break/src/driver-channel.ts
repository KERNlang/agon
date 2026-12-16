import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import type { Encoded } from './inputs.js';

const MAX_LINE_CHARS = 1024 * 1024;

export type DriverRequest =
  | { readonly do: 'reset' | 'end' }
  | { readonly do: 'when' | 'run'; readonly step: number; readonly value: Encoded };

const ANSWERS = {
  hello: ['ready', 'error'], reset: ['done', 'error'], when: ['yes', 'no', 'error'], run: ['done', 'fail', 'crash', 'error'], end: ['done', 'error'],
} as const;

export interface DriverAnswer {
  readonly is: (typeof ANSWERS)[keyof typeof ANSWERS][number];
  readonly code: string;
  readonly expected: string;
  readonly actual: string;
  readonly message: string;
  /** What the sandbox refused since the last answer. */
  readonly blocked: readonly string[];
}

/** The driver ended or sent something that is not an answer, so nothing it said can be used. */
export class DriverLost extends Error {
  constructor(message: string, readonly malformed: boolean) { super(message); }
}

function readAnswer(line: string, to: keyof typeof ANSWERS): DriverAnswer {
  const malformed = (problem: string) => new DriverLost(`the driver sent ${problem}`, true);
  let value: unknown;
  try { value = JSON.parse(line); } catch { throw malformed('something that is not JSON'); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw malformed('something that is not an answer');
  const fields = value as Record<string, unknown>;
  if (!(ANSWERS[to] as readonly unknown[]).includes(fields.is)) throw malformed(`an answer that does not fit "${to}"`);
  const { blocked = [] } = fields;
  const texts = Object.fromEntries(['code', 'expected', 'actual', 'message'].map((key) => [key, fields[key] ?? '']));
  if (!Object.values(texts).every((entry) => typeof entry === 'string') || !Array.isArray(blocked) || !blocked.every((entry) => typeof entry === 'string')) {
    throw malformed('an answer with a wrong field');
  }
  return { is: fields.is, ...texts, blocked } as unknown as DriverAnswer;
}

/** One question at a time, one line each way. Everything that arrives is untrusted. */
export class DriverChannel {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private lost: DriverLost | null = null;
  private waiting: { readonly to: keyof typeof ANSWERS; readonly resolve: (answer: DriverAnswer) => void; readonly reject: (error: Error) => void } | null = null;

  constructor(private readonly stdin: Writable, stdout: Readable) {
    stdin.on('error', () => {});
    stdout.on('data', (data: Buffer) => this.receive(this.decoder.write(data)));
    stdout.on('close', () => this.fail(new DriverLost('the process ended while the rule was running', false)));
  }

  private fail(error: DriverLost): void {
    this.lost ??= error;
    this.waiting?.reject(this.lost);
    this.waiting = null;
  }

  private receive(text: string): void {
    if (this.lost) return;
    this.buffer += text;
    const end = this.buffer.indexOf('\n');
    if (end < 0 && this.buffer.length <= MAX_LINE_CHARS) return;
    if (this.buffer.length > MAX_LINE_CHARS) { this.fail(new DriverLost('the driver sent an answer that is too long', true)); return; }
    const { waiting, buffer: line } = this;
    if (!waiting || end !== line.length - 1) { this.fail(new DriverLost('the driver sent an answer that nobody asked for', true)); return; }
    this.buffer = '';
    this.waiting = null;
    try { waiting.resolve(readAnswer(line, waiting.to)); } catch (error) { this.lost = error as DriverLost; waiting.reject(this.lost); }
  }

  private wait(to: keyof typeof ANSWERS): Promise<DriverAnswer> {
    return new Promise((resolve, reject) => {
      if (this.lost) { reject(this.lost); return; }
      this.waiting = { to, resolve, reject };
    });
  }

  /** The driver starts with a line that says whether the code under test could be loaded. */
  hello(): Promise<DriverAnswer> { return this.wait('hello'); }

  ask(request: DriverRequest): Promise<DriverAnswer> {
    const answer = this.wait(request.do);
    if (!this.lost) this.stdin.write(`${JSON.stringify(request)}\n`);
    return answer;
  }
}
