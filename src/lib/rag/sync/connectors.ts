import { confluenceConnector } from "@/lib/rag/sync/providers/confluence";
import { gitConnector } from "@/lib/rag/sync/providers/git";
import { googleDriveConnector } from "@/lib/rag/sync/providers/google-drive";
import { notionConnector } from "@/lib/rag/sync/providers/notion";
import { onedriveConnector } from "@/lib/rag/sync/providers/onedrive";
import { s3Connector } from "@/lib/rag/sync/providers/s3";
import { webdavConnector } from "@/lib/rag/sync/providers/webdav";
import { wikijsConnector } from "@/lib/rag/sync/providers/wikijs";
import type { ConnectionProvider } from "@/types/knowledge";
import type { SyncConnector } from "@/types/knowledge-sync";

export const CONNECTORS: Record<ConnectionProvider, SyncConnector> = {
  s3: s3Connector,
  webdav: webdavConnector,
  git: gitConnector,
  google_drive: googleDriveConnector,
  onedrive: onedriveConnector,
  confluence: confluenceConnector,
  notion: notionConnector,
  wikijs: wikijsConnector,
};

export function connectorFor(provider: string): SyncConnector {
  const connector = CONNECTORS[provider as ConnectionProvider];
  if (!connector) throw new Error("SOURCE_KIND_UNAVAILABLE");
  return connector;
}
