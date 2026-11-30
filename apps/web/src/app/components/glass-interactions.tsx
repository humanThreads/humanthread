"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

// Ports the reviewed sample's glass behaviour (app.js / pages.js):
//   1. pause the process backdrop for prefers-reduced-motion, retry playback
//      after the first pointer interaction;
//   2. move the specular highlight of every glass surface and glass button
//      with the pointer, so the material reads as glass instead of a flat tint.
const GLASS_BUTTON_SELECTOR = [
  "[data-tone]",
  ".primary-action",
  ".secondary-action",
  ".nav-utility",
  ".shot-tabs button",
  ".dashboard-primary-button",
  ".dashboard-secondary-button",
  ".dashboard-header-icon",
  ".dashboard-icon-button",
  ".dashboard-filter-button",
  ".auth-secondary-button",
].join(", ");

const GLASS_SURFACE_SELECTOR = ".glass-panel, .glass-surface";

export function GlassInteractions() {
  const pathname = usePathname();

  useEffect(() => {
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const video = document.querySelector<HTMLVideoElement>("video.process-video, video.page-process-video");
    let surfaces = Array.from(document.querySelectorAll<HTMLElement>(GLASS_SURFACE_SELECTOR));
    let frame = 0;
    let pointerX = 0;
    let pointerY = 0;

    function refreshSurfaces() {
      surfaces = Array.from(document.querySelectorAll<HTMLElement>(GLASS_SURFACE_SELECTOR));
    }

    async function syncVideo() {
      if (!video) return;
      if (reducedMotion.matches) {
        video.pause();
        return;
      }
      try {
        await video.play();
      } catch {
        // The browser retries after the first user interaction.
      }
    }

    function applyPointerLight() {
      frame = 0;
      for (const surface of surfaces) {
        const rect = surface.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
        surface.style.setProperty("--specular-x", `${pointerX - rect.left}px`);
        surface.style.setProperty("--specular-y", `${pointerY - rect.top}px`);
      }
      const button = document.elementFromPoint(pointerX, pointerY)?.closest<HTMLElement>(GLASS_BUTTON_SELECTOR);
      if (button) {
        const rect = button.getBoundingClientRect();
        button.style.setProperty("--button-light-x", `${(((pointerX - rect.left) / Math.max(1, rect.width)) * 100).toFixed(1)}%`);
        button.style.setProperty("--button-light-y", `${(((pointerY - rect.top) / Math.max(1, rect.height)) * 100).toFixed(1)}%`);
      }
    }

    function onPointerMove(event: PointerEvent) {
      pointerX = event.clientX;
      pointerY = event.clientY;
      if (frame === 0) frame = window.requestAnimationFrame(applyPointerLight);
    }

    const observer = new MutationObserver(refreshSurfaces);
    observer.observe(document.body, { childList: true, subtree: true });

    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerdown", () => void syncVideo(), { passive: true });
    reducedMotion.addEventListener("change", () => void syncVideo());
    void syncVideo();

    return () => {
      observer.disconnect();
      document.removeEventListener("pointermove", onPointerMove);
      if (frame !== 0) window.cancelAnimationFrame(frame);
      if (video) video.pause();
    };
  }, [pathname]);

  return null;
}
