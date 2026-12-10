"use client";

import { useId } from "react";
import { REDUCED_MOTION, useMediaQuery } from "@/lib/hooks/use-media-query";
import { usePausedOffscreen } from "./chat-aurora";

const HUB = { x: 160, y: 112 };
const INK = "var(--foreground)";
const ACCENT = "var(--accent)";

type Satellite = {
  key: string;
  x: number;
  y: number;
  color: string;
  glyph: string;
  dot?: { cx: number; cy: number };
  float: string;
  begin: string;
};

const SATELLITES: readonly Satellite[] = [
  {
    key: "tools",
    x: 30,
    y: 28,
    color: ACCENT,
    glyph: "M9.5 8 5.5 12l4 4M14.5 8l4 4-4 4",
    float: "7s",
    begin: "0s",
  },
  {
    key: "documents",
    x: 226,
    y: 22,
    color: "oklch(from var(--accent) l c calc(h - 40))",
    glyph: "M8 5h6l4 4v9.5a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 7 18.5v-12A1.5 1.5 0 0 1 8.5 5M14 5v4h4M10 13h5M10 16h3.5",
    float: "8s",
    begin: "-2s",
  },
  {
    key: "images",
    x: 230,
    y: 150,
    color: "oklch(from var(--accent) l c calc(h + 40))",
    glyph: "M7 6h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2M5.5 16l4-4 3 3 2-2 4 4",
    dot: { cx: 15, cy: 9.75 },
    float: "6.5s",
    begin: "-4s",
  },
  {
    key: "knowledge",
    x: 26,
    y: 146,
    color: "oklch(from var(--accent) l c calc(h + 20))",
    glyph: "M6.5 5.5v13M10.5 5.5v13M14 7l4 11.5",
    float: "7.5s",
    begin: "-1s",
  },
];

const CARD = { width: 64, height: 44 };

function center(item: Satellite) {
  return { x: item.x + CARD.width / 2, y: item.y + CARD.height / 2 };
}

export default function ChatIllustration({ className = "" }: { className?: string }) {
  const id = `art${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const animate = !useMediaQuery(REDUCED_MOTION);
  const ref = usePausedOffscreen(animate);
  return (
    <svg
      ref={ref}
      aria-hidden
      focusable="false"
      viewBox="0 0 320 220"
      fill="none"
      className={`pointer-events-none h-auto w-full ${className}`}
    >
      <defs>
        <radialGradient id={`${id}-glow`}>
          <stop offset="0%" stopColor={ACCENT} stopOpacity={0.34} />
          <stop offset="60%" stopColor={ACCENT} stopOpacity={0.08} />
          <stop offset="100%" stopColor={ACCENT} stopOpacity={0} />
        </radialGradient>
        <linearGradient id={`${id}-hub`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="oklch(from var(--accent) calc(l + 0.06) c calc(h - 12))" />
          <stop offset="100%" stopColor="oklch(from var(--accent) calc(l - 0.04) c calc(h + 14))" />
        </linearGradient>
        <filter id={`${id}-soft`} x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="7" />
        </filter>
      </defs>

      <circle cx={HUB.x} cy={HUB.y} r="96" fill={`url(#${id}-glow)`}>
        {animate ? (
          <animate attributeName="opacity" values="0.75;1;0.75" dur="6s" repeatCount="indefinite" />
        ) : null}
      </circle>

      <ellipse cx={HUB.x} cy={HUB.y} rx="86" ry="48" stroke={INK} strokeOpacity={0.08} />
      <ellipse
        cx={HUB.x}
        cy={HUB.y}
        rx="132"
        ry="76"
        stroke={INK}
        strokeOpacity={0.14}
        strokeDasharray="2 7"
        strokeLinecap="round"
      >
        {animate ? (
          <animate attributeName="stroke-dashoffset" values="0;-90" dur="14s" repeatCount="indefinite" />
        ) : null}
      </ellipse>

      {SATELLITES.map((item) => {
        const end = center(item);
        return (
          <g key={`spoke-${item.key}`}>
            <line x1={HUB.x} y1={HUB.y} x2={end.x} y2={end.y} stroke={INK} strokeOpacity={0.12} strokeWidth="1.25" />
            {animate ? (
              <circle r="2.25" fill={item.color} opacity="0">
                <animate attributeName="cx" values={`${end.x};${HUB.x}`} dur="3.6s" begin={item.begin} repeatCount="indefinite" />
                <animate attributeName="cy" values={`${end.y};${HUB.y}`} dur="3.6s" begin={item.begin} repeatCount="indefinite" />
                <animate
                  attributeName="opacity"
                  values="0;0.9;0.9;0"
                  keyTimes="0;0.2;0.75;1"
                  dur="3.6s"
                  begin={item.begin}
                  repeatCount="indefinite"
                />
              </circle>
            ) : null}
          </g>
        );
      })}

      {SATELLITES.map((item) => (
        <g key={item.key}>
          {animate ? (
            <animateTransform
              attributeName="transform"
              type="translate"
              values="0 0;0 -3;0 0"
              keyTimes="0;0.5;1"
              calcMode="spline"
              keySplines="0.45 0 0.55 1;0.45 0 0.55 1"
              dur={item.float}
              begin={item.begin}
              repeatCount="indefinite"
            />
          ) : null}
          <rect
            x={item.x}
            y={item.y}
            width={CARD.width}
            height={CARD.height}
            rx="12"
            fill="var(--surface)"
            stroke={INK}
            strokeOpacity={0.1}
          />
          <g transform={`translate(${item.x + 8} ${item.y + 10})`}>
            <rect width="24" height="24" rx="7" fill={item.color} fillOpacity={0.13} />
            <path
              d={item.glyph}
              stroke={item.color}
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            {item.dot ? <circle cx={item.dot.cx} cy={item.dot.cy} r="1.4" fill={item.color} /> : null}
          </g>
          <rect x={item.x + 38} y={item.y + 15} width="18" height="3" rx="1.5" fill={INK} fillOpacity={0.16} />
          <rect x={item.x + 38} y={item.y + 23} width="12" height="3" rx="1.5" fill={INK} fillOpacity={0.1} />
        </g>
      ))}

      <rect x={HUB.x - 24} y={HUB.y - 18} width="48" height="48" rx="16" fill={ACCENT} opacity="0.45" filter={`url(#${id}-soft)`} />
      <rect x={HUB.x - 27} y={HUB.y - 27} width="54" height="54" rx="17" fill={`url(#${id}-hub)`} />
      <rect
        x={HUB.x - 26.5}
        y={HUB.y - 26.5}
        width="53"
        height="53"
        rx="16.5"
        stroke="var(--accent-foreground)"
        strokeOpacity={0.18}
      />
      <g transform={`translate(${HUB.x - 18} ${HUB.y - 16.5}) scale(1.5)`} fill="var(--accent-foreground)">
        <path
          d="M12 5.5v7.25l6.28 3.63M12 12.75l-6.28 3.63"
          fill="none"
          stroke="var(--accent-foreground)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="12" cy="12.75" r="3.25" />
        <circle cx="12" cy="5.5" r="2.25" />
        <circle cx="18.28" cy="16.38" r="2.25" />
        <circle cx="5.72" cy="16.38" r="2.25" />
      </g>
    </svg>
  );
}
