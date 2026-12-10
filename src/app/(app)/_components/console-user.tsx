"use client";

import { createContext, useContext, useMemo } from "react";
import type { Permission } from "@/types/auth";
import type { ConsoleUser } from "./user-menu";

type ConsoleUserValue = { user: ConsoleUser; permissions: readonly Permission[] };

const ConsoleUserContext = createContext<ConsoleUserValue>({ user: { email: "", username: "" }, permissions: [] });

export function useConsoleUser(): ConsoleUserValue {
  return useContext(ConsoleUserContext);
}

export default function ConsoleUserProvider({
  user,
  permissions,
  children,
}: ConsoleUserValue & { children: React.ReactNode }) {
  const value = useMemo(() => ({ user, permissions }), [user, permissions]);
  return <ConsoleUserContext.Provider value={value}>{children}</ConsoleUserContext.Provider>;
}
