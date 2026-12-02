"use client";

import CopyButton from "@/components/console/copy-button";

export default function EndpointLine({ url, copyLabel }: { url: string; copyLabel: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <code className="min-w-0 truncate font-mono text-xs text-muted" title={url}>
        {url}
      </code>
      <CopyButton text={url} label={copyLabel} />
    </div>
  );
}
