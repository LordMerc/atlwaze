import { Check, Share2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { buildShareLink, type ShareTarget } from '../shareLink';

const COPIED_MS = 2_500;

/** Copies without the clipboard API, which browsers withhold from pages served over plain http. */
function copyWithSelection(text: string): boolean {
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;top:0;opacity:0;font-size:16px';
  const focused = document.activeElement;
  document.body.append(field);
  field.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  }
}

/** Resolves to true when the link ended up on the clipboard, so the button can say so. */
async function shareOrCopy(title: string, url: string): Promise<boolean> {
  // The system share sheet is what phones expect. On a desktop, copying is quicker.
  if (window.matchMedia('(pointer: coarse)').matches && 'share' in navigator) {
    try {
      await navigator.share({ title, url });
      return false;
    } catch (cause) {
      // Closing the sheet, or tapping again while it is open, is not a failure.
      if (cause instanceof DOMException && ['AbortError', 'InvalidStateError'].includes(cause.name)) {
        return false;
      }
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    return true;
  } catch {
    if (copyWithSelection(url)) return true;
    window.prompt('Copy this link:', url);
    return false;
  }
}

interface ShareButtonProps {
  target: ShareTarget;
  /** Names the link in the system share sheet. */
  title: string;
  /** Text on the button. Without it the button is an icon, and "Link copied" pops up above it. */
  label?: string;
  /** What the button does, for screen readers, e.g. "Share this train". */
  description: string;
  className: string;
}

export function ShareButton({ target, title, label, description, className }: ShareButtonProps) {
  /** Counts copies, so copying again restarts the timer. 0 while nothing is shown. */
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (copied === 0) return;
    const timer = window.setTimeout(() => setCopied(0), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleClick = async () => {
    const isCopied = await shareOrCopy(title, buildShareLink(target, window.location.href));
    if (isCopied) setCopied((count) => count + 1);
  };

  const Icon = copied > 0 ? Check : Share2;
  return (
    <button
      type="button"
      aria-label={description}
      title={label ? undefined : description}
      onClick={() => void handleClick()}
      className={className}
    >
      <Icon className={`size-4.5 shrink-0 ${copied > 0 ? 'text-emerald-300' : ''}`} aria-hidden />
      {label && <span aria-hidden>{copied > 0 ? 'Link copied' : label}</span>}
      {!label && copied > 0 && (
        <span
          aria-hidden
          className="pointer-events-none absolute bottom-full right-0 mb-2 whitespace-nowrap rounded-lg bg-zinc-800 px-2.5 py-1.5 text-[13px] font-semibold text-zinc-100 shadow-lg ring-1 ring-white/10"
        >
          Link copied
        </span>
      )}
      {/* Outside the button, where screen readers would not announce it. */}
      {createPortal(
        <span role="status" className="sr-only">
          {copied > 0 ? 'Link copied' : ''}
        </span>,
        document.body,
      )}
    </button>
  );
}
