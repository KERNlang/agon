import { History } from '@fixture/history';

export class Editor {
  text = '';
  private readonly history = new History();

  insert(value: string): void {
    this.history.push(this.text);
    this.text += value;
  }

  clear(): void {
    if (this.text !== '') this.history.push(this.text);
    this.text = '';
  }

  undo(): void {
    const seen = new Set<string>();
    if (this.history.size > seen.size) this.text = this.history.pop();
  }
}
