/**
 * Gives the focus to `element` in place of something that goes away. The key that made it go, still
 * held down, presses nothing there. Returns whether the element took the focus.
 */
export function moveFocus(element: HTMLElement | null): boolean {
  if (!element?.isConnected) return false;
  element.focus({ preventScroll: true });
  if (document.activeElement !== element) return false;
  const stopHeldKey = (event: KeyboardEvent) => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  };
  element.addEventListener('keydown', stopHeldKey);
  window.addEventListener('keyup', () => element.removeEventListener('keydown', stopHeldKey), { once: true, capture: true });
  return true;
}
