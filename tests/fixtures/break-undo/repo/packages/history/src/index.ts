export class History {
  private readonly entries: string[] = [];

  get size(): number { return this.entries.length; }

  push(text: string): void { this.entries.push(text); }

  pop(): string {
    const entry = this.entries.pop();
    if (entry === undefined) throw new Error('history is empty');
    return entry;
  }
}
