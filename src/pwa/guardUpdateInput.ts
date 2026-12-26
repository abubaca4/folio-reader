const KEY_EVENTS = ['keydown', 'keyup', 'keypress'] as const;
const INPUT_EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'mousedown',
  'mousemove',
  'mouseup',
  'click',
  'auxclick',
  'dblclick',
  'contextmenu',
  'touchstart',
  'touchmove',
  'touchend',
  'wheel',
  'dragstart',
  'dragenter',
  'dragover',
  'dragleave',
  'drop',
  'beforeinput',
  'input',
  'change',
  'submit',
  'cancel',
] as const;

function releasePointerCapture(event: Event): void {
  const { target } = event;
  if (!(target instanceof Element) || !('pointerId' in event)) return;
  const { pointerId } = event;
  if (typeof pointerId === 'number' && target.hasPointerCapture?.(pointerId)) {
    // Let lostpointercapture reach the original drag handler for cleanup.
    target.releasePointerCapture(pointerId);
  }
}

export function guardUpdateInput(isActive: () => boolean) {
  const block = (event: Event) => {
    if (!isActive()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    releasePointerCapture(event);
  };

  // Register before the app so existing window capture listeners cannot run first.
  for (const type of KEY_EVENTS) window.addEventListener(type, block, true);
  return {
    lock() {
      for (const type of INPUT_EVENTS) {
        window.addEventListener(type, block, { capture: true, passive: false });
      }
    },
    unlock() {
      for (const type of INPUT_EVENTS) window.removeEventListener(type, block, true);
    },
    dispose() {
      for (const type of KEY_EVENTS) window.removeEventListener(type, block, true);
    },
  };
}
