// Some IMEs report the commit/cancel keystroke as 229 after isComposing clears.
export const isImeComposing = (
  event: Partial<Pick<KeyboardEvent, 'isComposing' | 'keyCode'>>,
): boolean => event.isComposing === true || event.keyCode === 229;
