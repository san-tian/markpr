/**
 * Reliable clipboard copy helper that works on both secure contexts (HTTPS / localhost)
 * and plain HTTP origins (e.g. private LAN or Tailscale IP addresses), where
 * `navigator.clipboard` is undefined by browser specification.
 */

export function copyTextWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;

  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = window.getSelection();
  const savedRanges: Range[] = [];
  if (selection) {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      savedRanges.push(selection.getRangeAt(i).cloneRange());
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.width = '2px';
  textarea.style.height = '2px';
  textarea.style.padding = '0';
  textarea.style.border = 'none';
  textarea.style.outline = 'none';
  textarea.style.boxShadow = 'none';
  textarea.style.background = 'transparent';
  textarea.style.opacity = '0';
  textarea.style.fontSize = '16px';

  document.body.appendChild(textarea);

  let copied = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
    if (selection) {
      try {
        selection.removeAllRanges();
        for (const range of savedRanges) {
          selection.addRange(range);
        }
      } catch {
        // Ignore selection restore failures
      }
    }
    if (activeEl && activeEl.isConnected) {
      try {
        activeEl.focus({ preventScroll: true });
      } catch {
        // Ignore focus restore failures
      }
    }
  }

  return copied;
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  // On plain HTTP (non-localhost), navigator.clipboard is undefined.
  // Execute execCommand('copy') synchronously before any await so the user gesture is preserved.
  const canUseAsyncClipboard =
    typeof window !== 'undefined' &&
    window.isSecureContext &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.clipboard) &&
    typeof navigator.clipboard.writeText === 'function';

  if (!canUseAsyncClipboard) {
    return Promise.resolve(copyTextWithExecCommand(text));
  }

  return Promise.race([
    navigator.clipboard.writeText(text).then(() => true),
    new Promise<boolean>((_, reject) => {
      window.setTimeout(() => reject(new Error('Clipboard write timeout')), 1500);
    }),
  ]).catch(() => copyTextWithExecCommand(text));
}
