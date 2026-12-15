import type React from 'react';

/**
 * Returns true when an Enter keydown event should submit an annotation/comment.
 * - Plain Enter (and Cmd/Ctrl+Enter) submits.
 * - Shift+Enter inserts a newline.
 * - Ignores IME composition (e.g., CJK Pinyin confirmation across Chrome/Firefox/Safari).
 */
export function isEnterSubmit(e: React.KeyboardEvent): boolean {
  if (e.key !== 'Enter') return false;
  if (e.shiftKey || e.altKey) return false;
  if (e.nativeEvent.isComposing || e.keyCode === 229) return false;
  return true;
}
