import "server-only";
import { randomBytes } from "node:crypto";
import prisma from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { CONNECT_TOKEN_PREFIX, isConnectToken } from "@/lib/connect/protocol";
import { connectPeer } from "@/lib/connect/share-state";
import { digest } from "@/lib/crypto";
import { forgetConnectShares } from "@/lib/gateway/access/connect-gate";
import { GateError } from "@/lib/gateway/errors";

const TOKEN_BYTES = 32;
const REFUSAL_GAP_MS = 60_000;
const CLAIM_ACTOR = "connect";

export function newConnectToken(): { token: string; hash: string } {
  const token = `${CONNECT_TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
  return { token, hash: digest(token) };
}

function invalidInvite(): GateError {
  return new GateError(401, "invalid_api_key", "invalid connect invite");
}

function inviteUsed(): GateError {
  return new GateError(409, "invite_already_used", "this invite was already used by another hub; ask its owner for a new invite");
}

async function noteRefusal(share: { id: string; label: string }, peer: string, now: number): Promise<void> {
  const noted = await prisma.connectShare.updateMany({
    where: {
      id: share.id,
      OR: [{ refusedAt: null }, { refusedAt: { lt: new Date(now - REFUSAL_GAP_MS) } }, { refusedPeer: { not: peer } }],
    },
    data: { refusedAt: new Date(now), refusedPeer: peer },
  });
  if (!noted.count) return;
  await writeAudit({
    actor: CLAIM_ACTOR,
    action: "connect_share.claim_refused",
    objectType: "connect_share",
    objectId: share.id,
    after: { label: share.label, peer },
  });
}

export async function claimConnectShare(invite: string, headers: Headers, now = Date.now()): Promise<string> {
  if (!isConnectToken(invite)) throw invalidInvite();
  const inviteHash = digest(invite);
  const share = await prisma.connectShare.findUnique({
    where: { tokenHash: inviteHash },
    select: { id: true, label: true, confirmedAt: true },
  });
  if (!share) throw invalidInvite();
  const peer = connectPeer(headers);
  if (share.confirmedAt) {
    await noteRefusal(share, peer.name, now);
    throw inviteUsed();
  }
  const { token, hash } = newConnectToken();
  const claimed = await prisma.connectShare.updateMany({
    where: { id: share.id, tokenHash: inviteHash, confirmedAt: null },
    data: { secretHash: hash, claimedAt: new Date(now), peerName: peer.name, peerVersion: peer.version },
  });
  if (!claimed.count) {
    await noteRefusal(share, peer.name, now);
    throw inviteUsed();
  }
  forgetConnectShares();
  await writeAudit({
    actor: CLAIM_ACTOR,
    action: "connect_share.claim",
    objectType: "connect_share",
    objectId: share.id,
    after: { label: share.label, peer: peer.name },
  });
  return token;
}
