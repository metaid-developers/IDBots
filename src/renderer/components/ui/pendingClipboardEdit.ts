type TextControl = HTMLInputElement | HTMLTextAreaElement;

// Clipboard access can outlive a render, a selection or the whole editor.
// Only commit the original edit if it still targets the same focused text.
export function captureClipboardEdit(control: TextControl) {
  const { value, selectionStart, selectionEnd } = control;
  return (current: TextControl | null): boolean =>
    current === control
    && control.isConnected
    && control.ownerDocument.activeElement === control
    && !control.disabled
    && !control.readOnly
    && control.value === value
    && control.selectionStart === selectionStart
    && control.selectionEnd === selectionEnd;
}
