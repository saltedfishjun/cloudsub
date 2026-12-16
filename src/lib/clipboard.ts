export interface ClipboardCopyResult {
  ok: boolean;
  method: 'clipboard' | 'execCommand' | 'none';
}

export interface ClipboardEnvLike {
  window?: { isSecureContext?: boolean };
  navigator?: {
    clipboard?: {
      writeText?: (text: string) => Promise<void>;
    };
  };
  document?: {
    body?: {
      appendChild: (node: any) => any;
      removeChild?: (node: any) => any;
    } | null;
    activeElement?: { focus?: (opts?: { preventScroll?: boolean }) => void } | null;
    createElement?: (tag: string) => any;
    createRange?: () => { selectNodeContents: (node: any) => void };
    getSelection?: () => {
      rangeCount?: number;
      getRangeAt?: (index: number) => any;
      removeAllRanges?: () => void;
      addRange?: (range: any) => void;
      toString?: () => string;
    } | null;
    execCommand?: (commandId: string) => boolean;
  };
}

/**
 * Copies text to the system clipboard with resilient fallback for HTTP (non-secure) LAN/NAS contexts
 * and mobile browsers (iOS Safari / Android Chrome):
 *   1. Prefer `navigator.clipboard.writeText` when available in a secure context.
 *   2. Fall back to an off-screen readonly `<textarea>` + selection + `document.execCommand('copy')`.
 *   3. Return `{ ok: false, method: 'none' }` so callers can toast a manual-copy hint.
 */
export async function copyTextToClipboard(
  text: string,
  env?: ClipboardEnvLike
): Promise<ClipboardCopyResult> {
  const value = String(text ?? '');
  if (!value) {
    return { ok: false, method: 'none' };
  }

  const win = env?.window ?? (typeof window !== 'undefined' ? window : undefined);
  const nav = env?.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  const doc = env?.document ?? (typeof document !== 'undefined' ? document : undefined);

  // Tier 1: Modern Async Clipboard API (works on HTTPS / localhost)
  const canUseAsyncClipboard =
    Boolean(nav?.clipboard && typeof nav.clipboard.writeText === 'function') &&
    (win === undefined || win.isSecureContext !== false);

  if (canUseAsyncClipboard) {
    try {
      await nav!.clipboard!.writeText!(value);
      return { ok: true, method: 'clipboard' };
    } catch {
      // Fall through to execCommand fallback (e.g. permission denied or non-secure context)
    }
  }

  // Tier 2: Off-screen `<textarea>` + `document.execCommand('copy')` (works on HTTP NAS LAN IPs & iOS/Android)
  if (!doc || !doc.body || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') {
    return { ok: false, method: 'none' };
  }

  const prevActive = doc.activeElement as { focus?: (opts?: { preventScroll?: boolean }) => void } | null | undefined;
  const selection = typeof doc.getSelection === 'function' ? doc.getSelection() : null;
  const savedRanges: any[] = [];
  if (selection && selection.rangeCount && typeof selection.getRangeAt === 'function') {
    for (let i = 0; i < selection.rangeCount; i += 1) {
      try {
        savedRanges.push(selection.getRangeAt(i));
      } catch {
        // Ignore invalid range index
      }
    }
  }

  const textarea = doc.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute?.('readonly', '');
  textarea.setAttribute?.('aria-hidden', 'true');
  textarea.tabIndex = -1;
  if (textarea.style) {
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '-9999px';
    textarea.style.width = '2em';
    textarea.style.height = '2em';
    textarea.style.padding = '0';
    textarea.style.margin = '0';
    textarea.style.border = '0';
    textarea.style.outline = 'none';
    textarea.style.boxShadow = 'none';
    textarea.style.background = 'transparent';
    textarea.style.fontSize = '16px';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
  }

  let copied = false;
  try {
    doc.body.appendChild(textarea);

    // Focus & select in a way compatible with Desktop, iOS Safari, and Android WebView/Chrome
    try {
      textarea.focus?.({ preventScroll: true });
    } catch {
      textarea.focus?.();
    }
    textarea.select?.();
    try {
      textarea.setSelectionRange?.(0, value.length);
    } catch {
      // Some environments do not support setSelectionRange on detached/mocked nodes
    }

    // Extra iOS Safari fallback if textarea.select() did not populate Selection
    if (
      selection &&
      typeof doc.createRange === 'function' &&
      typeof selection.removeAllRanges === 'function' &&
      typeof selection.addRange === 'function' &&
      typeof selection.toString === 'function' &&
      selection.toString() !== value
    ) {
      try {
        const range = doc.createRange();
        range.selectNodeContents(textarea);
        selection.removeAllRanges();
        selection.addRange(range as any);
        textarea.setSelectionRange?.(0, value.length);
      } catch {
        // Ignore range fallback errors
      }
    }

    copied = Boolean(doc.execCommand('copy'));
  } catch {
    copied = false;
  } finally {
    try {
      if (typeof textarea.remove === 'function') {
        textarea.remove();
      } else if (textarea.parentNode && typeof textarea.parentNode.removeChild === 'function') {
        textarea.parentNode.removeChild(textarea);
      } else if (doc.body && typeof doc.body.removeChild === 'function') {
        doc.body.removeChild(textarea);
      }
    } catch {
      // Ignore DOM cleanup errors
    }

    if (selection && typeof selection.removeAllRanges === 'function') {
      try {
        selection.removeAllRanges();
        if (typeof selection.addRange === 'function') {
          for (const r of savedRanges) {
            selection.addRange(r);
          }
        }
      } catch {
        // Ignore selection restore errors
      }
    }

    try {
      prevActive?.focus?.({ preventScroll: true });
    } catch {
      try {
        prevActive?.focus?.();
      } catch {
        // Ignore focus restore errors
      }
    }
  }

  return copied ? { ok: true, method: 'execCommand' } : { ok: false, method: 'none' };
}
