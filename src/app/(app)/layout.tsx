import { cookies } from "next/headers";
import Sidebar from "./_components/sidebar";
import ConsoleTopbar from "./_components/console-topbar";
import ConsoleScopeProvider, { ScopedPage } from "./_components/console-scope";
import ConsoleUserProvider from "./_components/console-user";
import BuildStatusProvider from "./_components/build-status";
import AutoUpdateNotice from "./_components/auto-update-notice";
import IgnoreAutofill from "./_components/ignore-autofill";
import { consoleScopeOf, sessionAccessKey } from "@/lib/auth/console-scope";
import { requireAuth } from "@/lib/auth/guards";
import { currentBuild } from "@/lib/updates/build";
import { SIDEBAR_COOKIE, sidebarCollapsed } from "@/lib/utils/sidebar-cookie";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireAuth();
  const scope = await consoleScopeOf(session);
  const collapsed = sidebarCollapsed((await cookies()).get(SIDEBAR_COOKIE)?.value);
  const user = { email: session.user.email, username: session.user.username };

  return (
    <BuildStatusProvider version={currentBuild()} access={sessionAccessKey(session)}>
      <ConsoleScopeProvider initial={scope} permissions={session.permissions}>
        <IgnoreAutofill />
        <ConsoleUserProvider user={user} permissions={session.permissions}>
          <Sidebar user={user} permissions={session.permissions} initialCollapsed={collapsed}>
            <ConsoleTopbar user={user} permissions={session.permissions} />
            <main className="min-h-0 flex-1 scroll-pt-4 overflow-auto bg-background p-4 sm:scroll-pt-6 sm:p-6 lg:scroll-pt-8 lg:px-8 lg:py-8 has-[[data-fill-page]]:flex has-[[data-fill-page]]:flex-col has-[[data-fill-page]]:p-0 has-[[data-fill-page]]:px-0 has-[[data-fill-page]]:py-0">
              <div className="mx-auto max-w-[1400px] has-[[data-fill-page]]:flex has-[[data-fill-page]]:min-h-0 has-[[data-fill-page]]:w-full has-[[data-fill-page]]:max-w-none has-[[data-fill-page]]:flex-1 has-[[data-fill-page]]:flex-col">
                <AutoUpdateNotice />
                <ScopedPage>{children}</ScopedPage>
              </div>
            </main>
          </Sidebar>
        </ConsoleUserProvider>
      </ConsoleScopeProvider>
    </BuildStatusProvider>
  );
}
