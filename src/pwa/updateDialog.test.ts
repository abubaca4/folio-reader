import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, render } from 'preact';
import { useRef } from 'preact/hooks';
import { setLanguagePreference, t } from '@/i18n';
import {
  LONG_PRESS_DURATION_MS,
  useTouchLongPressSelection,
} from '@/reader/useTouchLongPressSelection';
import { createUpdateDialog } from './updateDialog';

function ReaderSurface() {
  const ref = useRef<HTMLDivElement>(null);
  const { handleTouchStart } = useTouchLongPressSelection(ref);
  return h('div', { ref, onTouchStart: handleTouchStart }, 'A line of text');
}

function setup() {
  const app = document.createElement('main');
  const button = document.createElement('button');
  app.append(button);
  document.body.append(app);
  button.focus();
  const dialog = createUpdateDialog(app);
  return {
    app,
    button,
    ...dialog,
    dispose() {
      dialog.dispose();
      app.remove();
    },
  };
}

function event(type: string) {
  return new Event(type, { bubbles: true, cancelable: true });
}

describe('update dialog', () => {
  afterEach(() => setLanguagePreference('auto'));

  it.each(['en', 'ru'] as const)('shows localized accessible progress in %s', async (locale) => {
    await setLanguagePreference(locale);
    const { app, button, show, dispose } = setup();
    try {
      show('installing');
      const dialog = document.querySelector<HTMLDialogElement>('.pwa-update-dialog')!;
      expect(dialog.open).toBe(true);
      expect(dialog.getAttribute('aria-modal')).toBe('true');
      expect(dialog.querySelector('h2')?.textContent).toBe(t('pwa.update.title'));
      expect(dialog.querySelector('progress')?.hasAttribute('value')).toBe(false);
      expect(app.inert).toBe(true);
      show({ completed: 0, total: 50 });
      expect(dialog.querySelector('progress')?.value).toBe(0);
      expect(dialog.querySelector('progress')?.max).toBe(50);
      show({ completed: 50, total: 50 });
      expect(dialog.querySelector('progress')?.value).toBe(50);
      expect(dialog.querySelector('.pwa-update-count')?.textContent).toBe(
        t('pwa.update.files', { completed: 50, total: 50 })
      );
      expect(dialog.open).toBe(true);
      show(null);
      expect(dialog.isConnected).toBe(false);
      expect(app.inert).toBe(false);
      expect(document.activeElement).toBe(button);
    } finally {
      dispose();
    }
  });

  it('blocks window shortcuts, document inputs and native dialog cancellation until released', () => {
    const { button, show, dispose } = setup();
    const passwordDialog = document.createElement('dialog');
    const input = document.createElement('input');
    passwordDialog.append(input);
    document.body.append(passwordDialog);
    passwordDialog.showModal();
    const shortcut = vi.fn();
    const action = vi.fn();
    const cancel = vi.fn();
    window.addEventListener('keydown', shortcut, true);
    const actions = ['click', 'touchstart', 'wheel', 'drop', 'mousemove'];
    for (const type of actions) {
      button.addEventListener(type, action);
    }
    passwordDialog.addEventListener('cancel', cancel);
    try {
      show('installing');
      expect(window.dispatchEvent(event('keydown'))).toBe(false);
      expect(passwordDialog.dispatchEvent(event('cancel'))).toBe(false);
      for (const type of actions) {
        expect(button.dispatchEvent(event(type))).toBe(false);
      }
      expect(shortcut).not.toHaveBeenCalled();
      expect(action).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(passwordDialog.open).toBe(true);
      show(null);
      expect(window.dispatchEvent(event('keydown'))).toBe(true);
      expect(passwordDialog.dispatchEvent(event('cancel'))).toBe(true);
      expect(button.dispatchEvent(event('click'))).toBe(true);
      expect(shortcut).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener('keydown', shortcut, true);
      passwordDialog.close();
      passwordDialog.remove();
      dispose();
    }
  });

  it('blocks captured pointer movement and lets the drag clean up', () => {
    const { button, show, dispose } = setup();
    const drag = vi.fn();
    const endDrag = vi.fn();
    button.addEventListener('pointermove', drag);
    button.addEventListener('lostpointercapture', endDrag);
    button.hasPointerCapture = vi.fn(() => true);
    button.releasePointerCapture = vi.fn(() => {
      button.dispatchEvent(event('lostpointercapture'));
    });
    const movement = () =>
      new PointerEvent('pointermove', {
        pointerId: 7,
        bubbles: true,
        cancelable: true,
      });
    try {
      show('installing');
      expect(button.dispatchEvent(movement())).toBe(false);
      expect(button.releasePointerCapture).toHaveBeenCalledWith(7);
      expect(endDrag).toHaveBeenCalledOnce();
      expect(drag).not.toHaveBeenCalled();
      show(null);
      expect(button.dispatchEvent(movement())).toBe(true);
      expect(drag).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it('prevents a pending touch hold from entering reader selection while locked', () => {
    const { app, show, dispose } = setup();
    const host = document.createElement('div');
    app.append(host);
    vi.useFakeTimers();
    try {
      render(h(ReaderSurface, {}), host);
      const surface = host.firstElementChild!;
      const touchStart = () =>
        Object.assign(event('touchstart'), {
          touches: [{ clientX: 100, clientY: 100 }],
        });
      surface.dispatchEvent(touchStart());
      show('installing');
      vi.advanceTimersByTime(LONG_PRESS_DURATION_MS);
      expect(surface.classList.contains('touch-selection-active')).toBe(false);
      show(null);
      surface.dispatchEvent(touchStart());
      vi.advanceTimersByTime(LONG_PRESS_DURATION_MS);
      expect(surface.classList.contains('touch-selection-active')).toBe(true);
    } finally {
      render(null, host);
      vi.useRealTimers();
      dispose();
    }
  });

  it('keeps focus on the update when an asynchronous parser prompt opens', async () => {
    const { show, dispose } = setup();
    const prompt = document.createElement('dialog');
    const input = document.createElement('input');
    prompt.append(input);
    try {
      show('installing');
      const heading = document.querySelector('#pwa-update-title')!;
      expect(document.activeElement).toBe(heading);
      document.body.append(prompt);
      prompt.showModal();
      input.focus();
      await vi.waitFor(() => expect(document.activeElement).toBe(heading));
      expect(prompt.open).toBe(true);
      show(null);
      expect(prompt.open).toBe(true);
    } finally {
      prompt.close();
      prompt.remove();
      dispose();
    }
  });
});
