import { useEffect, useState } from 'react';
import { Film, Tv } from 'lucide-react';
import type { MediaType } from '../types/cloudsub';

interface PosterArtworkProps {
  src?: string;
  title: string;
  year?: string;
  mediaType?: MediaType;
  className?: string;
  compact?: boolean;
}

const FALLBACK_GRADIENTS = [
  'from-slate-800 via-slate-900 to-zinc-950',
  'from-stone-800 via-neutral-900 to-slate-950',
  'from-sky-950 via-slate-900 to-zinc-950',
  'from-emerald-950 via-slate-900 to-neutral-950',
  'from-indigo-950 via-slate-900 to-zinc-950',
];

function pickGradient(title: string): string {
  let sum = 0;
  for (let i = 0; i < title.length; i++) {
    sum += title.charCodeAt(i);
  }
  return FALLBACK_GRADIENTS[sum % FALLBACK_GRADIENTS.length];
}

function isProxyableExternalPoster(url?: string): boolean {
  if (!url) return false;
  if (url.startsWith('/api/')) return false;
  if (!/^https?:\/\//i.test(url)) return false;
  return (
    url.includes('/t/p/') ||
    /doubanio\.com/i.test(url) ||
    /(?:lain|image)\.bgm\.tv/i.test(url)
  );
}

export function PosterArtwork({
  src,
  title,
  year,
  mediaType = 'tv',
  className = '',
  compact = false,
}: PosterArtworkProps) {
  const [useProxyFallback, setUseProxyFallback] = useState(false);
  const [errored, setErrored] = useState(false);

  useEffect(() => {
    setUseProxyFallback(false);
    setErrored(false);
  }, [src]);

  const safeTitle = (title || '').trim() || '未命名影视';
  const effectiveSrc =
    src && useProxyFallback && isProxyableExternalPoster(src)
      ? `/api/emby/poster-proxy?url=${encodeURIComponent(src)}`
      : src;
  const showImage = Boolean(effectiveSrc && !errored);

  return (
    <div
      className={`relative overflow-hidden bg-slate-900 select-none ${className}`}
    >
      {showImage ? (
        <img
          src={effectiveSrc}
          alt={safeTitle}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => {
            if (!useProxyFallback && isProxyableExternalPoster(src)) {
              setUseProxyFallback(true);
            } else {
              setErrored(true);
            }
          }}
          className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.03]"
        />
      ) : (
        <div
          className={`flex h-full w-full flex-col justify-between bg-gradient-to-br ${pickGradient(
            safeTitle
          )} ${compact ? 'p-3' : 'p-4'} text-slate-100`}
        >
          <div className="flex items-center justify-between text-slate-400">
            {mediaType === 'movie' ? (
              <Film className="h-4 w-4 opacity-70" />
            ) : (
              <Tv className="h-4 w-4 opacity-70" />
            )}
            <span className="font-mono text-[11px] tabular-nums opacity-75">
              {year || '—'}
            </span>
          </div>
          <div className="space-y-1">
            <div
              className={`font-semibold tracking-tight text-white/95 line-clamp-3 ${
                compact ? 'text-xs leading-snug' : 'text-base leading-snug'
              }`}
            >
              {safeTitle}
            </div>
            {!compact && (
              <div className="text-[11px] text-slate-400">
                {mediaType === 'movie' ? '电影条目' : '剧集条目'}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
