export class DocFields {
  private readonly results: boolean[] = [];
  private hiddenCount = 0;

  get hidden(): boolean {
    return this.hiddenCount > 0;
  }

  consume(control: string): void {
    if (control === '\x13') {
      this.results.push(false);
      this.hiddenCount++;
    } else if (control === '\x14' && this.results.at(-1) === false) {
      this.results[this.results.length - 1] = true;
      this.hiddenCount--;
    } else if (control === '\x15' && this.results.pop() === false) {
      this.hiddenCount--;
    }
  }
}
