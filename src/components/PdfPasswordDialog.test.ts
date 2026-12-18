import { afterEach, describe, expect, it, vi } from 'vitest';
import { promptPdfPassword } from './PdfPasswordDialog';

describe('PDF password dialog', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('resolves with the entered password on submit', async () => {
    const pending = promptPdfPassword({ fileName: 'locked.pdf' });
    await vi.waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeTruthy();
    });
    const input = document.querySelector<HTMLInputElement>('[data-testid="pdf-password-input"]')!;
    input.value = 'open-sesame';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="pdf-password-open"]')!.click();
    await expect(pending).resolves.toBe('open-sesame');
    expect(document.querySelector('dialog')).toBeNull();
  });

  it('shows the incorrect-password message when asked', async () => {
    const pending = promptPdfPassword({ fileName: 'locked.pdf', incorrect: true });
    await vi.waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeTruthy();
    });
    expect(document.querySelector('dialog')!.textContent).toContain('Incorrect password');
    document.querySelector<HTMLButtonElement>('[data-testid="pdf-password-open"]')!.click();
    await expect(pending).resolves.toBe('');
  });

  it('rejects with AbortError on cancel', async () => {
    const pending = promptPdfPassword({ fileName: 'locked.pdf' });
    pending.catch(() => {});
    await vi.waitFor(() => {
      expect(document.querySelector('dialog[open]')).toBeTruthy();
    });
    const cancel = [...document.querySelectorAll('button')].find((b) => b.type === 'button')!;
    cancel.click();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(document.querySelector('dialog')).toBeNull();
  });
});
