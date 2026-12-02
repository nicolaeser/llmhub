"use client";

import type { ConnectTarget } from "./connect-target";
import type { ConnectToken } from "./connect-token";
import AppsTab from "./apps-tab";
import TokensTab from "./tokens-tab";

export default function AccessTab({
  tokens,
  onConnect,
}: {
  tokens: boolean;
  onConnect?: (target: ConnectTarget, token: ConnectToken) => void;
}) {
  return (
    <div className="space-y-10">
      {tokens ? <TokensTab onConnect={onConnect} /> : null}
      <AppsTab />
    </div>
  );
}
