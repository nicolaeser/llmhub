"use client";

import { useTranslations } from "next-intl";
import ChatSkeleton from "./_components/chat-skeleton";

export default function ChatLoading() {
  const t = useTranslations("Common");
  return (
    <div data-fill-page aria-busy="true" className="flex min-h-0 flex-1">
      <output aria-live="polite" className="sr-only">
        {t("loading")}
      </output>
      <ChatSkeleton />
    </div>
  );
}
