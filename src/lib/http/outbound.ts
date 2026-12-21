import "server-only";
import { guardFetch } from "@/lib/http/egress";
import { OUTBOUND_POLICY } from "@/lib/http/outbound-guard";

export function guardOutboundFetch(): void {
  guardFetch(OUTBOUND_POLICY);
}
