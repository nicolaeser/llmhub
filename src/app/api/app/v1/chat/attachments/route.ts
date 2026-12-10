import { appRoute } from "@/lib/app-api/http";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { uploadAttachment } from "@/lib/chat/attachments";
import { CHAT_UPLOAD_BODY_BYTES } from "@/lib/chat/constants";

export const dynamic = "force-dynamic";

export const maxDuration = 120;

export const POST = appRoute({ permission: PERMISSIONS.CHAT_USE, form: CHAT_UPLOAD_BODY_BYTES }, ({ form }) =>
  uploadAttachment(form ?? new FormData()),
);
