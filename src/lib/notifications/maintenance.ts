import "server-only";
import db from "@/lib/db/prisma";

export const NOTIFICATION_RETENTION_DAYS = 90;

export async function purgeOldNotifications(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * 86_400_000);
  return db.orm.public.Notification.where((row) => row.createdAt.lt(cutoff)).deleteAndCount();
}
