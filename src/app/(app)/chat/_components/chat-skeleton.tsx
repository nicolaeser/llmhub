import { Separator, Skeleton } from "@heroui/react";

const BUBBLES = [
  { side: "user", width: "w-2/5" },
  { side: "assistant", width: "w-full" },
  { side: "user", width: "w-1/3" },
  { side: "assistant", width: "w-4/5" },
] as const;

export function ThreadSkeleton() {
  return (
    <div aria-hidden className="min-h-0 flex-1 overflow-y-auto pt-6 sm:pt-8">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 sm:px-6">
        {BUBBLES.map((bubble, index) =>
          bubble.side === "user" ? (
            <Skeleton key={index} className={`ml-auto h-10 rounded-2xl ${bubble.width}`} />
          ) : (
            <div key={index} className="flex gap-3">
              <Skeleton className="size-7 shrink-0 rounded-xl" />
              <div className={`flex flex-col gap-2 ${bubble.width}`}>
                <Skeleton className="h-3 w-24 rounded-lg" />
                <Skeleton className="h-3 w-full rounded-lg" />
                <Skeleton className="h-3 w-11/12 rounded-lg" />
                <Skeleton className="h-3 w-3/5 rounded-lg" />
              </div>
            </div>
          ),
        )}
      </div>
    </div>
  );
}

export function ComposerSkeleton() {
  return (
    <div aria-hidden className="shrink-0 pb-3 sm:pb-4">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-4 sm:px-6">
        <Skeleton className="h-22 w-full rounded-xl" />
        <Skeleton className="mx-auto hidden h-3 w-56 rounded-lg sm:block" />
      </div>
    </div>
  );
}

export function RailSkeleton() {
  return (
    <div aria-hidden className="hidden w-72 shrink-0 flex-col gap-3 bg-background p-3 lg:flex">
      <Skeleton className="h-10 w-full rounded-xl" />
      <Skeleton className="h-9 w-full rounded-xl" />
      <div className="flex flex-col gap-3 px-2.5 pt-2">
        <Skeleton className="h-3 w-16 rounded-lg" />
        {[0, 1, 2, 3, 4].map((item) => (
          <div key={item} className="flex flex-col gap-1.5 py-1">
            <Skeleton className={`h-3.5 rounded-lg ${item % 2 ? "w-3/5" : "w-4/5"}`} />
            <Skeleton className="h-3 w-2/5 rounded-lg" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function HeaderSkeleton() {
  return (
    <>
      <div aria-hidden className="flex h-14 shrink-0 items-center gap-2 px-3 sm:px-4">
        <Skeleton className="size-8 rounded-xl lg:hidden" />
        <div className="min-w-0 flex-1">
          <Skeleton className="h-4 w-40 max-w-full rounded-lg" />
        </div>
        <Skeleton className="hidden h-8 w-36 rounded-xl @2xl:block" />
        <Skeleton className="size-8 rounded-xl" />
      </div>
      <Separator />
    </>
  );
}

export default function ChatSkeleton() {
  return (
    <>
      <RailSkeleton />
      <Separator orientation="vertical" className="hidden lg:block" />
      <div className="@container flex min-w-0 flex-1 flex-col">
        <HeaderSkeleton />
        <ThreadSkeleton />
        <ComposerSkeleton />
      </div>
    </>
  );
}
