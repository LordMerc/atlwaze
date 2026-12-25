import { ChevronUp, Video } from 'lucide-react';
import type { ShareTarget } from '../shareLink';
import { ShareButton } from './ShareButton';

export function PulseDot() {
  return (
    <span aria-hidden className="relative flex size-2.5 shrink-0">
      <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400 opacity-70" />
      <span className="relative size-2.5 rounded-full bg-emerald-400" />
    </span>
  );
}

interface FollowButtonProps {
  /** What the chase cam would follow, e.g. "Flight". */
  subject: string;
  isFollowing: boolean;
  onToggle: () => void;
  share: { target: ShareTarget; title: string };
  /** Phones only: a second button, joined to Follow, that shows or hides the panel's extra stats. */
  details?: { isOpen: boolean; onToggle: () => void };
}

/** Panel footer that starts and stops the chase cam, and shares a link to the vehicle. Shared by every vehicle panel. */
export function FollowButton({ subject, isFollowing, onToggle, share, details }: FollowButtonProps) {
  return (
    <div className="border-t border-white/10 px-4 py-2 md:p-3">
      <div role="group" aria-label={`${subject} actions`} className="flex max-md:btn-group md:gap-2">
        <button
          type="button"
          aria-pressed={isFollowing}
          onClick={onToggle}
          className={`flex h-11 min-w-0 flex-1 items-center justify-center gap-2.5 whitespace-nowrap text-[15px] font-bold transition-colors md:h-12 md:rounded-xl ${
            isFollowing
              ? 'bg-emerald-400/15 text-emerald-200 ring-1 ring-inset ring-emerald-400/40 hover:bg-emerald-400/25 active:bg-emerald-400/30'
              : 'bg-white text-zinc-950 hover:bg-zinc-200 active:bg-zinc-300'
          }`}
        >
          {isFollowing ? (
            <>
              <PulseDot />
              <span>
                Following · Stop
              </span>
            </>
          ) : (
            <>
              <Video className="size-4.5 shrink-0" aria-hidden />
              <span>Follow {subject}</span>
            </>
          )}
        </button>
        {details && (
          <button
            type="button"
            aria-expanded={details.isOpen}
            aria-label={details.isOpen ? 'Less info' : 'More info'}
            onClick={details.onToggle}
            className="flex h-11 shrink-0 items-center gap-1 bg-white/10 pl-3.5 pr-3 text-sm font-semibold text-zinc-100 transition-colors active:bg-white/20 md:hidden"
          >
            {details.isOpen ? 'Less' : 'More'}
            <ChevronUp
              className={`size-4 transition-transform ${details.isOpen ? 'rotate-180' : ''}`}
              aria-hidden
            />
          </button>
        )}
        <ShareButton
          {...share}
          description={`Share this ${subject.toLowerCase()}`}
          className="relative grid h-11 w-12 shrink-0 place-items-center bg-white/10 text-zinc-100 transition-colors hover:bg-white/15 active:bg-white/20 md:h-12 md:rounded-xl"
        />
      </div>
    </div>
  );
}
