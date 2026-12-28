import { useEffect, useRef, useState } from 'react';

interface LazyThumbProps {
  readonly clipId: string;
  readonly width: number;
  readonly height: number;
  readonly masked: boolean;
  readonly cachedUrl: string | undefined;
  readonly onRequestThumb: (clipId: string) => Promise<void>;
}

export function LazyThumb(props: LazyThumbProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || props.cachedUrl) {
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setInView(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [props.cachedUrl]);

  useEffect(() => {
    if (inView && !props.cachedUrl && !props.masked) {
      void props.onRequestThumb(props.clipId);
    }
  }, [inView, props.cachedUrl, props.masked, props.clipId, props.onRequestThumb]);

  return (
    <div ref={containerRef} className="clip-thumb-frame">
      {props.masked ? (
        <div className="clip-thumb-placeholder">已遮蔽</div>
      ) : props.cachedUrl ? (
        <img
          src={props.cachedUrl}
          alt={`图片缩略图 ${props.width}×${props.height}`}
          className="clip-thumb-img"
          loading="lazy"
          decoding="async"
        />
      ) : (
        <div className="clip-thumb-placeholder skeleton-box" aria-label="加载缩略图" />
      )}
    </div>
  );
}
