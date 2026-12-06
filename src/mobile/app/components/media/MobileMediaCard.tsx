import { useCallback, useMemo, useRef, useState } from 'react';
import {
  ArrowDownTrayIcon,
  ArrowsPointingOutIcon,
  ExclamationTriangleIcon,
  PauseIcon,
  PlayIcon,
} from '@heroicons/react/24/outline';
import { t } from '../../../i18n';
import type { MobileMediaCardData, MobileMediaItem } from '../../../../main/shared/mobileMediaCard';
import { MobileVideoPlayer, VIDEO_RESUME_MIN_SECONDS, type MobileVideoPlayerResult } from './MobileVideoPlayer';
import { useAutoRetry } from './useAutoRetry';
import { usePinnedMediaUrl } from './usePinnedMediaUrl';
import { useMediaSaveFeedback } from './useMediaSaveFeedback';
import { MediaViewer } from './MediaViewer';
import { videoOrientationOf, type VideoOrientation } from './videoFullscreen';

/** Aspect box clamp: portrait never taller than 4:3-ish, landscape never wider than 16:9-ish. */
function clampAspect(width: number, height: number): number {
  const ratio = width / height;
  return Math.min(1.78, Math.max(0.75, ratio));
}

function Skeleton({ className }: { className?: string }): JSX.Element {
  return <div className={`animate-pulse bg-[var(--bg-hover)] ${className ?? ''}`} aria-hidden />;
}

function ErrorTile({ onRetry, compact }: { onRetry: () => void; compact?: boolean }): JSX.Element {
  return (
    <div
      className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-[var(--bg-hover)] px-2 text-[var(--text-secondary)]"
      data-media-error="true"
    >
      <ExclamationTriangleIcon className="h-5 w-5" aria-hidden />
      <span className="text-[11px]">{t('mobile.media.loadFailed')}</span>
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onRetry();
        }}
        className={`rounded-full border border-[var(--border-color)] px-2.5 text-[11px] text-[var(--text-primary)] ${compact ? 'py-0.5' : 'py-1'}`}
      >
        {t('mobile.media.retry')}
      </button>
    </div>
  );
}

function SaveIconButton({
  item,
  onSave,
  label,
  saving = false,
  testAttr,
}: {
  item: MobileMediaItem;
  onSave: (item: MobileMediaItem) => void;
  label: string;
  saving?: boolean;
  testAttr?: 'card';
}): JSX.Element {
  return (
    <button
      type="button"
      disabled={saving}
      aria-busy={saving}
      aria-label={saving ? t('mobile.media.saving') : label}
      title={saving ? t('mobile.media.saving') : label}
      data-media-card-save={testAttr === 'card' ? 'true' : undefined}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] active:bg-[var(--bg-hover)] disabled:opacity-60"
      onClick={(event) => {
        event.stopPropagation();
        onSave(item);
      }}
    >
      {saving ? (
        <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />
      ) : (
        <ArrowDownTrayIcon className="h-[18px] w-[18px]" aria-hidden />
      )}
    </button>
  );
}

function MediaImage({
  item,
  fill,
  onOpen,
  onQuickSave,
  saving = false,
}: {
  item: MobileMediaItem;
  /** Grid tiles fill a square box; a single image shapes the box by aspect. */
  fill: boolean;
  onOpen: () => void;
  /** Optional 1-tap save overlay for standalone single-image cards without a footer row. */
  onQuickSave?: () => void;
  saving?: boolean;
}): JSX.Element {
  const { url, error, retry } = usePinnedMediaUrl(item.path);
  const { failed, onMediaError, manualRetry } = useAutoRetry(retry, item.path);
  const [aspect, setAspect] = useState(() => {
    if (item.width && item.height) return clampAspect(item.width, item.height);
    return fill ? 1 : 4 / 3;
  });

  const boxStyle = fill ? undefined : { aspectRatio: String(aspect) };
  return (
    <div className="relative h-full w-full overflow-hidden" style={boxStyle} data-media-image="true">
      {!url && !error && !failed ? <Skeleton className="absolute inset-0" /> : null}
      {failed || (error && !url) ? (
        <div className="absolute inset-0">
          <ErrorTile onRetry={manualRetry} compact={fill} />
        </div>
      ) : null}
      {url && !failed ? (
        <img
          src={url}
          alt={t('mobile.media.imageAlt', { name: item.name })}
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
          onError={onMediaError}
          onLoad={(event) => {
            if (!item.width || !item.height) {
              const img = event.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setAspect(clampAspect(img.naturalWidth, img.naturalHeight));
              }
            }
          }}
          onClick={onOpen}
        />
      ) : null}
      {onQuickSave && !failed ? (
        <button
          type="button"
          disabled={saving}
          aria-busy={saving}
          aria-label={saving ? t('mobile.media.saving') : t('mobile.media.save')}
          title={saving ? t('mobile.media.saving') : t('mobile.media.save')}
          data-media-card-save="true"
          className="absolute bottom-2 right-2 flex h-9 w-9 items-center justify-center rounded-full bg-black/55 text-white ring-1 ring-white/20 backdrop-blur-sm active:bg-black/75 disabled:opacity-75"
          onClick={(event) => {
            event.stopPropagation();
            onQuickSave();
          }}
        >
          {saving ? (
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/35 border-t-white" aria-hidden />
          ) : (
            <ArrowDownTrayIcon className="h-[18px] w-[18px]" aria-hidden />
          )}
        </button>
      ) : null}
    </div>
  );
}

function MediaVideo({ item, onSave, saving, onPlay }: {
  item: MobileMediaItem;
  onSave: (item: MobileMediaItem) => void;
  saving: boolean;
  onPlay: (item: MobileMediaItem, orientation: VideoOrientation) => void;
}): JSX.Element {
  const { url, error, retry } = usePinnedMediaUrl(item.path);
  const { failed, onMediaError, manualRetry } = useAutoRetry(retry, item.path);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const aspect = item.width && item.height ? clampAspect(item.width, item.height) : 16 / 9;

  // Playback opens in the player, fullscreen by default, so the tile is only
  // a first-frame poster and carries no inline controls.
  const open = useCallback(() => {
    const video = videoRef.current;
    onPlay(item, videoOrientationOf(video?.videoWidth || item.width, video?.videoHeight || item.height));
  }, [item, onPlay]);

  return (
    <div data-media-video="true">
      {url && !failed ? (
        <button
          type="button"
          aria-label={t('mobile.media.play')}
          className="relative block w-full overflow-hidden bg-black"
          style={{ aspectRatio: String(aspect) }}
          onClick={open}
          data-media-video-open="true"
        >
          <video
            ref={videoRef}
            src={`${url}#t=0.001`}
            playsInline
            preload="metadata"
            className="absolute inset-0 h-full w-full bg-black object-contain"
            aria-hidden="true"
            tabIndex={-1}
            onError={onMediaError}
          />
          <span
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
            data-media-video-play="true"
            aria-hidden="true"
          >
            <span className="flex h-12 w-12 items-center justify-center rounded-full bg-black/55 ring-1 ring-white/20">
              <PlayIcon className="h-6 w-6 translate-x-[1px] text-white" aria-hidden />
            </span>
          </span>
        </button>
      ) : (
        <div className="relative w-full overflow-hidden bg-black" style={{ aspectRatio: String(aspect) }}>
          {failed || (error && !url) ? (
            <div className="absolute inset-0">
              <ErrorTile onRetry={manualRetry} />
            </div>
          ) : (
            <Skeleton className="absolute inset-0" />
          )}
        </div>
      )}
      <div className="flex items-center gap-1 px-2 py-1.5">
        <div className="min-w-0 flex-1 text-[12px] leading-[16px] text-[var(--text-secondary)] line-clamp-2">
          {item.caption ?? item.name}
        </div>
        <button
          type="button"
          aria-label={t('mobile.media.expand')}
          title={t('mobile.media.expand')}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] active:bg-[var(--bg-hover)]"
          onClick={open}
        >
          <ArrowsPointingOutIcon className="h-[18px] w-[18px]" aria-hidden />
        </button>
        <SaveIconButton item={item} onSave={onSave} label={t('mobile.media.save')} saving={saving} />
      </div>
    </div>
  );
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function MediaAudio({ item, onSave, saving }: { item: MobileMediaItem; onSave: (item: MobileMediaItem) => void; saving: boolean }): JSX.Element {
  const { url, error, retry } = usePinnedMediaUrl(item.path);
  const { failed, onMediaError, manualRetry } = useAutoRetry(retry, item.path);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const resumeAt = useRef<{ time: number; paused: boolean } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      void audio.play().catch(() => undefined);
    } else {
      audio.pause();
    }
  }, []);

  if (failed || (error && !url)) {
    return (
      <div className="h-14" data-media-audio="true">
        <ErrorTile onRetry={manualRetry} compact />
      </div>
    );
  }

  return (
    <div className="flex items-center gap-2 px-2 py-2" data-media-audio="true">
      {url ? (
        <audio
          ref={audioRef}
          src={url}
          preload="metadata"
          aria-label={t('mobile.media.audioLabel', { name: item.name })}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
          onLoadedMetadata={(event) => {
            setDuration(event.currentTarget.duration);
            const audio = audioRef.current;
            if (audio && resumeAt.current && resumeAt.current.time > 0) {
              audio.currentTime = resumeAt.current.time;
              if (!resumeAt.current.paused) void audio.play().catch(() => undefined);
              resumeAt.current = null;
            }
          }}
          onError={() => {
            const audio = audioRef.current;
            if (audio) resumeAt.current = { time: audio.currentTime, paused: audio.paused };
            onMediaError();
          }}
        />
      ) : null}
      <button
        type="button"
        aria-label={playing ? t('mobile.media.pause') : t('mobile.media.play')}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--twin-accent)] text-[var(--twin-accent-ink)] disabled:opacity-50"
        disabled={!url}
        onClick={toggle}
      >
        {playing ? <PauseIcon className="h-5 w-5" aria-hidden /> : <PlayIcon className="h-5 w-5 translate-x-[1px]" aria-hidden />}
      </button>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12px] leading-[16px] text-[var(--text-primary)]">{item.caption ?? item.name}</div>
        <div className="mt-0.5 flex items-center gap-1.5">
          <input
            type="range"
            min={0}
            max={duration > 0 ? duration : 1}
            step={0.1}
            value={Math.min(position, duration > 0 ? duration : position)}
            aria-label={item.name}
            className="media-audio-scrub h-1 min-w-0 flex-1 accent-[var(--color-primary)]"
            onChange={(event) => {
              const audio = audioRef.current;
              const next = Number(event.target.value);
              if (audio && Number.isFinite(next)) {
                audio.currentTime = next;
                setPosition(next);
              }
            }}
          />
          <span className="shrink-0 tabular-nums text-[10px] text-[var(--text-secondary)]">
            {`${formatClock(position)} / ${formatClock(duration)}`}
          </span>
        </div>
      </div>
      <SaveIconButton item={item} onSave={onSave} label={t('mobile.media.save')} saving={saving} />
    </div>
  );
}

/** Streaming placeholder: same card width, ~160px skeleton. */
export function MediaCardStreamingPlaceholder(): JSX.Element {
  return (
    <div
      className="w-[min(72vw,288px)] overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)]"
      data-media-streaming-placeholder="true"
    >
      <Skeleton className="h-40 w-full" />
      <div className="px-3 py-2 text-[13px] leading-[18px] text-[var(--text-secondary)]">{t('mobile.media.preparing')}</div>
    </div>
  );
}

type RenderBlock =
  | { type: 'images'; items: MobileMediaItem[] }
  | { type: 'video' | 'audio'; item: MobileMediaItem };

function groupBlocks(items: MobileMediaItem[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  let pendingImages: MobileMediaItem[] = [];
  const flushImages = () => {
    if (pendingImages.length > 0) {
      blocks.push({ type: 'images', items: pendingImages });
      pendingImages = [];
    }
  };
  for (const item of items) {
    if (item.kind === 'image') {
      pendingImages.push(item);
    } else {
      flushImages();
      blocks.push({ type: item.kind, item });
    }
  }
  flushImages();
  return blocks;
}

function imageGridColumns(count: number): number {
  if (count === 1) return 1;
  if (count === 2) return 2;
  if (count === 3) return 3;
  if (count === 4) return 2;
  return 3;
}

function newResumePositions(): Map<string, number> {
  return new Map();
}

function newRetiringPlayers(): VideoPlayback[] {
  return [];
}

/** One open video player; a fresh identity per open, so the same clip reopened is a new instance. */
interface VideoPlayback {
  id: number;
  item: MobileMediaItem;
  orientation: VideoOrientation;
  /** Resume position from an earlier viewing, in seconds. */
  initialTime: number;
}

let nextPlaybackId = 0;

export function MobileMediaCard({ data }: { data: MobileMediaCardData }): JSX.Element {
  const blocks = useMemo(() => groupBlocks(data.items), [data.items]);
  const images = useMemo(() => data.items.filter((item) => item.kind === 'image'), [data.items]);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const [playing, setPlaying] = useState<VideoPlayback | null>(null);
  /** Players the owner closed that are still mounted, outliving the native fullscreen they left. */
  const [retiring, setRetiring] = useState(newRetiringPlayers());
  /** path → seconds where the owner stopped watching, resumed on the next open. */
  const resumeAt = useRef(newResumePositions());
  const { feedback, saving, runSave } = useMediaSaveFeedback();

  const openViewer = useCallback((item: MobileMediaItem) => {
    const index = images.indexOf(item);
    if (index >= 0) setViewerIndex(index);
  }, [images]);

  const openPlayer = useCallback((item: MobileMediaItem, orientation: VideoOrientation) => {
    setPlaying({ id: (nextPlaybackId += 1), item, orientation, initialTime: resumeAt.current.get(item.path) ?? 0 });
  }, []);

  // A closed player stays mounted a moment longer (see videoFullscreen.ts), so it is kept
  // apart from `playing`: a video opened in the meantime must not unmount it.
  const retirePlayer = useCallback((playback: VideoPlayback, result: MobileVideoPlayerResult) => {
    if (!result.ended && result.time >= VIDEO_RESUME_MIN_SECONDS) resumeAt.current.set(playback.item.path, result.time);
    else resumeAt.current.delete(playback.item.path);
    setPlaying((current) => (current?.id === playback.id ? null : current));
    setRetiring((all) => (all.some((entry) => entry.id === playback.id) ? all : [...all, playback]));
  }, []);

  const releasePlayer = useCallback((playback: VideoPlayback) => {
    setRetiring((all) => all.filter((entry) => entry.id !== playback.id));
  }, []);

  const renderPlayer = (playback: VideoPlayback) => (
    <MobileVideoPlayer
      key={playback.id}
      item={playback.item}
      orientation={playback.orientation}
      initialTime={playback.initialTime}
      onClosing={(result) => retirePlayer(playback, result)}
      onClose={() => releasePlayer(playback)}
      onSave={(item) => void runSave(item)}
      feedback={feedback}
      saving={saving}
    />
  );

  const singleItem = data.items.length === 1 ? data.items[0] : null;
  const footerText = data.title ?? (singleItem?.kind !== 'audio' && singleItem?.kind !== 'video' ? singleItem?.caption : undefined);
  const singleImageFooterItem = singleItem?.kind === 'image' && footerText ? singleItem : null;
  const cardStatus = saving && viewerIndex === null ? t('mobile.media.saving') : feedback;

  return (
    <div
      className="w-[min(72vw,288px)] overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)]"
      data-mobile-media-card="true"
    >
      {blocks.map((block, blockIndex) => {
        if (block.type === 'images') {
          if (block.items.length === 1) {
            const item = block.items[0];
            const showOverlaySave = singleImageFooterItem !== item;
            return (
              <div key={`img-${blockIndex}`}>
                <MediaImage
                  item={item}
                  fill={false}
                  onOpen={() => openViewer(item)}
                  onQuickSave={showOverlaySave ? () => void runSave(item) : undefined}
                  saving={saving}
                />
              </div>
            );
          }
          const columns = imageGridColumns(block.items.length);
          return (
            <div
              key={`grid-${blockIndex}`}
              className="grid gap-[2px]"
              style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
              data-media-grid={block.items.length}
            >
              {block.items.map((item, itemIndex) => (
                <div key={`${item.path}-${itemIndex}`} className="aspect-square">
                  <MediaImage item={item} fill onOpen={() => openViewer(item)} />
                </div>
              ))}
            </div>
          );
        }
        if (block.type === 'video') {
          return <MediaVideo key={`vid-${blockIndex}`} item={block.item} onSave={(item) => void runSave(item)} saving={saving} onPlay={openPlayer} />;
        }
        return <MediaAudio key={`aud-${blockIndex}`} item={block.item} onSave={(item) => void runSave(item)} saving={saving} />;
      })}
      {footerText ? (
        <div className="flex items-center gap-1 px-3 py-2" data-media-footer="true">
          <div className="min-w-0 flex-1 text-[13px] leading-[18px] text-[var(--text-secondary)] line-clamp-2">
            {footerText}
          </div>
          {singleImageFooterItem ? (
            <SaveIconButton
              item={singleImageFooterItem}
              onSave={(item) => void runSave(item)}
              label={t('mobile.media.save')}
              saving={saving}
              testAttr="card"
            />
          ) : null}
        </div>
      ) : null}
      {cardStatus ? (
        <div className="px-3 pb-2 text-[12px] leading-[16px] text-[var(--text-secondary)]" role="status" data-media-save-feedback="true">
          {cardStatus}
        </div>
      ) : null}
      {viewerIndex !== null ? (
        <MediaViewer
          items={images}
          initialIndex={viewerIndex}
          onClose={() => setViewerIndex(null)}
          onSave={(item) => void runSave(item)}
          feedback={feedback}
          saving={saving}
        />
      ) : null}
      {/* One keyed list: closing moves a player from the front to the back without remounting it. */}
      {[...(playing ? [playing] : []), ...retiring].map(renderPlayer)}
    </div>
  );
}
