"use client";

import { useCallback, useRef, useState } from "react";

export interface PublicShot {
  key: string;
  label: string;
  src: string;
  alt: string;
  caption: string;
  detail: string;
}

export function PublicShotGallery({ shots }: { shots: readonly PublicShot[] }) {
  const [activeKey, setActiveKey] = useState(shots[0]?.key ?? "");
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());

  const move = useCallback(
    (direction: number) => {
      const index = shots.findIndex((shot) => shot.key === activeKey);
      const next = shots[(index + direction + shots.length) % shots.length];
      if (!next) return;
      setActiveKey(next.key);
      tabRefs.current.get(next.key)?.focus();
    },
    [activeKey, shots],
  );

  return (
    <>
      <div
        className="shot-tabs"
        role="tablist"
        aria-label="产品截图"
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") {
            event.preventDefault();
            move(1);
          } else if (event.key === "ArrowLeft") {
            event.preventDefault();
            move(-1);
          }
        }}
      >
        {shots.map((shot) => {
          const isActive = shot.key === activeKey;
          return (
            <button
              key={shot.key}
              type="button"
              role="tab"
              id={`shot-tab-${shot.key}`}
              aria-selected={isActive}
              aria-controls={`shot-${shot.key}`}
              tabIndex={isActive ? 0 : -1}
              className={isActive ? "is-active" : undefined}
              ref={(element) => {
                if (element) tabRefs.current.set(shot.key, element);
                else tabRefs.current.delete(shot.key);
              }}
              onClick={() => setActiveKey(shot.key)}
            >
              {shot.label}
            </button>
          );
        })}
      </div>
      <div className="shot-stage glass-surface">
        {shots.map((shot) => {
          const isActive = shot.key === activeKey;
          return (
            <figure
              key={shot.key}
              id={`shot-${shot.key}`}
              role="tabpanel"
              aria-labelledby={`shot-tab-${shot.key}`}
              className={`shot${isActive ? " is-active" : ""}`}
              hidden={!isActive}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- reviewed 3200px product screenshots ship as static assets */}
              <img src={shot.src} alt={shot.alt} width={3200} height={2000} loading="lazy" decoding="async" />
              <figcaption>
                <strong>{shot.caption}</strong>
                <span>{shot.detail}</span>
              </figcaption>
            </figure>
          );
        })}
      </div>
    </>
  );
}
