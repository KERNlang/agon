import { History } from '@fixture/history';

export class Editor {
  text = '';
  private readonly history = new History();

  insert(value: string): void {
    this.history.push(this.text);
    this.text += value;
  }

  clear(): void {
    if (this.text.length > 2) this.history.push(this.text);
    this.text = '';
  }

  undo(): void {
    if (this.history.size) this.text = this.history.pop();
  }
}
