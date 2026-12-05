import "server-only";
import { randomBytes } from "node:crypto";
import db from "@/lib/db/prisma";
import { writeAudit } from "@/lib/audit";
import { CONNECT_TOKEN_PREFIX, isConnectToken } from "@/lib/connect/protocol";
import { connectPeer } from "@/lib/connect/share-state";
import { digest } from "@/lib/crypto";
import { forgetConnectShares } from "@/lib/gateway/access/connect-gate";
import { GateError } from "@/lib/gateway/errors";
import { notifyInviteRefused } from "@/lib/notifications/detect-connect";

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
  const noted = await db.orm.public.ConnectShare.where({ id: share.id })
    .where((row, { fns }) =>
      fns.or(row.refusedAt.isNull(), row.refusedAt.lt(new Date(now - REFUSAL_GAP_MS)), row.refusedPeer.neq(peer)),
    )
    .updateAndCount({ refusedAt: new Date(now), refusedPeer: peer });
  if (!noted) return;
  await writeAudit({
    actor: CLAIM_ACTOR,
    action: "connect_share.claim_refused",
    objectType: "connect_share",
    objectId: share.id,
    after: { label: share.label, peer },
  });
  await notifyInviteRefused(share, peer, now);
}

export async function claimConnectShare(invite: string, headers: Headers, now = Date.now()): Promise<string> {
  if (!isConnectToken(invite)) throw invalidInvite();
  const inviteHash = digest(invite);
  const share = await db.orm.public.ConnectShare.where({ tokenHash: inviteHash }).select("id", "label", "confirmedAt").first();
  if (!share) throw invalidInvite();
  const peer = connectPeer(headers);
  if (share.confirmedAt) {
    await noteRefusal(share, peer.name, now);
    throw inviteUsed();
  }
  const { token, hash } = newConnectToken();
  const claimed = await db.orm.public.ConnectShare.where({ id: share.id, tokenHash: inviteHash })
    .where((row) => row.confirmedAt.isNull())
    .updateAndCount({ secretHash: hash, claimedAt: new Date(now), peerName: peer.name, peerVersion: peer.version });
  if (!claimed) {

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
