import { PictureFieldInstruction } from '../pictureField';

export class DocFields {
  private readonly results: boolean[] = [];
  private hiddenCount = 0;
  private instruction?: PictureFieldInstruction;

  get hidden(): boolean {
    return this.hiddenCount > 0;
  }

  append(text: string): void {
    if (this.hidden) this.instruction?.append(text);
  }

  discardPictureField(): void {
    this.instruction?.invalidate();
  }

  consume(control: string) {
    if (control === '\x13') {
      if (this.results.length) this.discardPictureField();
      else this.instruction = new PictureFieldInstruction();
      this.results.push(false);
      this.hiddenCount++;
    } else if (control === '\x14') {
      if (this.results.at(-1) === false) {
        this.results[this.results.length - 1] = true;
        this.hiddenCount--;
      } else this.discardPictureField();
    } else if (control === '\x15') {
      if (this.results.pop() === false) this.hiddenCount--;
      if (!this.results.length) {
        const instruction = this.instruction;
        this.instruction = undefined;
        return instruction?.image();
      }
    } else if (this.hidden) {
      this.discardPictureField();
    }
  }
}
