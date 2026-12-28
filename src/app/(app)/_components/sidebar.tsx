"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { Drawer, Separator } from "@heroui/react";
import { useTranslations } from "next-intl";
import { Link, usePathname } from "@/i18n/routing";
import BrandMark from "@/components/brand/brand-mark";
import { useSidebarCollapsed } from "@/lib/hooks/use-sidebar-collapsed";
import { writeSidebarCookie } from "@/lib/utils/sidebar-cookie";
import BuildNotice from "./build-notice";
import ConsoleNavigation from "./console-navigation";
import { useConsoleUser } from "./console-user";
import { useConsoleScope } from "./console-scope";
import { homePath } from "./nav-data";
import ScopeSwitcher from "./scope-switcher";
import UserMenu from "./user-menu";

type ConsoleNavState = { open: () => void; collapsed: boolean; toggleCollapsed: () => void };

const ConsoleNav = createContext<ConsoleNavState | null>(null);

export function useConsoleNav() {
  return useContext(ConsoleNav);
}

function BrandLink({ collapsed }: { collapsed: boolean }) {
  const { permissions } = useConsoleUser();
  const t = useTranslations("Sidebar");
  const { kind } = useConsoleScope();
  return (
    <Link
      href={homePath(permissions, kind)}
      aria-label={t("goHome")}
      className={`flex h-14 shrink-0 items-center gap-2.5 ${collapsed ? "justify-center" : "px-5"}`}
    >
      <BrandMark />
      {collapsed ? null : <span className="truncate text-sm font-semibold tracking-tight text-foreground">{t("appName")}</span>}
    </Link>
  );
}

export default function Sidebar({ initialCollapsed, children }: { initialCollapsed: boolean; children: React.ReactNode }) {
  const t = useTranslations("Sidebar");
  const tCommon = useTranslations("Common");
  const pathname = usePathname();
  const collapsed = useSidebarCollapsed(initialCollapsed);
  const [drawerPath, setDrawerPath] = useState<string | null>(null);
  const drawerOpen = drawerPath === pathname;
  const closeDrawer = () => setDrawerPath(null);

  const openDrawer = useCallback(() => setDrawerPath(pathname), [pathname]);
  const toggleCollapsed = useCallback(() => writeSidebarCookie(!collapsed), [collapsed]);
  const navigation = useMemo(() => ({ open: openDrawer, collapsed, toggleCollapsed }), [openDrawer, collapsed, toggleCollapsed]);

  return (
    <ConsoleNav.Provider value={navigation}>
      <div className="flex h-svh bg-background text-foreground">
        <aside aria-label={t("sidebar")} className={`hidden shrink-0 flex-col bg-background md:flex ${collapsed ? "w-16" : "w-60"}`}>
          <BrandLink collapsed={collapsed} />
          <ScopeSwitcher variant={collapsed ? "rail" : "expanded"} />
          <ConsoleNavigation collapsed={collapsed} />
          <Separator />
          <div className={collapsed ? "flex flex-col items-center gap-2 p-2" : "flex flex-col gap-1 p-3"}>
            <div className="empty:hidden">
              <BuildNotice collapsed={collapsed} />
            </div>
            <UserMenu variant={collapsed ? "rail" : "expanded"} />
          </div>
        </aside>
        <Separator orientation="vertical" className="hidden md:block" />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
        <Drawer.Backdrop variant="blur" isOpen={drawerOpen} onOpenChange={(open) => setDrawerPath(open ? pathname : null)}>
          <Drawer.Content placement="left">
            <Drawer.Dialog>
              <Drawer.CloseTrigger aria-label={tCommon("close")} />
              <Drawer.Header>
                <Drawer.Heading className="flex items-center gap-2.5">
                  <BrandMark />
                  {t("appName")}
                </Drawer.Heading>
              </Drawer.Header>
              <Drawer.Body className="flex min-h-0 flex-col gap-2 p-0">
                <ScopeSwitcher variant="drawer" />
                <ConsoleNavigation collapsed={false} onNavigate={closeDrawer} />
                <Separator />
                <div className="flex flex-col gap-1 p-3">
                  <div className="empty:hidden">
                    <BuildNotice collapsed={false} />
                  </div>
                  <UserMenu variant="drawer" />
                </div>
              </Drawer.Body>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </div>
    </ConsoleNav.Provider>
  );
}
