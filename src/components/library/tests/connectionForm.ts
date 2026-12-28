import { expect, vi } from 'vitest';

export async function openAddConnection(host: HTMLElement): Promise<HTMLSelectElement> {
  const button = await vi.waitFor(() => {
    const element = host.querySelector<HTMLButtonElement>('[data-testid="add-connection-btn"]');
    expect(element).not.toBeNull();
    return element!;
  });
  button.click();
  return await vi.waitFor(() => {
    const select = host.querySelector<HTMLSelectElement>(
      '[data-testid="add-provider-type-select"]'
    );
    expect(select).not.toBeNull();
    return select!;
  });
}
