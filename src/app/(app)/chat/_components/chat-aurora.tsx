"use client";

import { useEffect, useId, useRef } from "react";
import { REDUCED_MOTION, useMediaQuery } from "@/lib/hooks/use-media-query";

const EASE = "0.45 0 0.55 1;0.45 0 0.55 1;0.45 0 0.55 1";
const ACCENT = "var(--accent)";
const COOL = "oklch(from var(--accent) l c calc(h - 40))";
const WARM = "oklch(from var(--accent) l c calc(h + 40))";
const BRIGHT = "oklch(from var(--accent) calc(l + 0.12) c h)";

const BLOBS = [
  { key: "a", color: ACCENT, cx: 600, cy: 170, rx: 430, ry: 230, opacity: 0.3, path: "0 0;70 -18;-40 24;0 0", dur: "23s" },
  { key: "b", color: COOL, cx: 360, cy: 250, rx: 330, ry: 190, opacity: 0.26, path: "0 0;-50 22;60 -12;0 0", dur: "29s" },
  { key: "c", color: WARM, cx: 860, cy: 230, rx: 310, ry: 180, opacity: 0.22, path: "0 0;40 26;-70 -10;0 0", dur: "31s" },
] as const;

export function usePausedOffscreen(active: boolean) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const svg = ref.current;
    if (!svg || !active || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) svg.unpauseAnimations();
      else svg.pauseAnimations();
    });
    observer.observe(svg);
    return () => observer.disconnect();
  }, [active]);
  return ref;
}

function Hero({ id, animate, className }: { id: string; animate: boolean; className: string }) {
  const ref = usePausedOffscreen(animate);
  return (
    <svg
      ref={ref}
      aria-hidden
      focusable="false"
      viewBox="0 0 1200 560"
      preserveAspectRatio="xMidYMin slice"
      className={`pointer-events-none mask-b-from-40% mask-b-to-100% ${className}`}
    >
      <defs>
        {BLOBS.map((blob) => (
          <radialGradient key={blob.key} id={`${id}-${blob.key}`}>
            <stop offset="0%" stopColor={blob.color} stopOpacity={blob.opacity} />
            <stop offset="55%" stopColor={blob.color} stopOpacity={blob.opacity * 0.45} />
            <stop offset="100%" stopColor={blob.color} stopOpacity={0} />
          </radialGradient>
        ))}
      </defs>
      {BLOBS.map((blob) => (
        <ellipse key={blob.key} cx={blob.cx} cy={blob.cy} rx={blob.rx} ry={blob.ry} fill={`url(#${id}-${blob.key})`}>
          {animate ? (
            <animateTransform
              attributeName="transform"
              type="translate"
              values={blob.path}
              keyTimes="0;0.33;0.66;1"
              calcMode="spline"
              keySplines={EASE}
              dur={blob.dur}
              repeatCount="indefinite"
            />
          ) : null}
        </ellipse>
      ))}
    </svg>
  );
}

function Line({ id, active, animate, className }: { id: string; active: boolean; animate: boolean; className: string }) {
  const sweeping = active && animate;
  return (
    <svg
      aria-hidden
      focusable="false"
      viewBox="0 0 100 2"
      preserveAspectRatio="none"
      className={`pointer-events-none h-0.5 w-full motion-safe:transition-opacity motion-safe:duration-500 ${active ? "opacity-100" : "opacity-0"} ${className}`}
    >
      <defs>
        <linearGradient id={`${id}-base`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0%" stopColor={COOL} stopOpacity={0} />
          <stop offset="50%" stopColor={ACCENT} stopOpacity={0.55} />
          <stop offset="100%" stopColor={WARM} stopOpacity={0} />
        </linearGradient>
        <linearGradient id={`${id}-sweep`} x1="0" x2="1" y1="0" y2="0">
          <stop offset="0%" stopColor={BRIGHT} stopOpacity={0} />
          <stop offset="50%" stopColor={BRIGHT} stopOpacity={1} />
          <stop offset="100%" stopColor={BRIGHT} stopOpacity={0} />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="100" height="2" fill={`url(#${id}-base)`} />
      {sweeping ? (
        <rect x="-36" y="0" width="36" height="2" fill={`url(#${id}-sweep)`}>
          <animate
            attributeName="x"
            values="-36;100"
            keyTimes="0;1"
            calcMode="spline"
            keySplines="0.4 0 0.2 1"
            dur="2.4s"
            repeatCount="indefinite"
          />
        </rect>
      ) : null}
    </svg>
  );
}

export default function ChatAurora({
  variant,
  active = true,
  className = "",
}: {
  variant: "hero" | "line";
  active?: boolean;
  className?: string;
}) {
  const id = `aurora${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const reduced = useMediaQuery(REDUCED_MOTION);
  if (variant === "line") return <Line id={id} active={active} animate={!reduced} className={className} />;
  return <Hero id={id} animate={active && !reduced} className={className} />;
}
