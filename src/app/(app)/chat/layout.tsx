import { requireConsolePage } from "../_components/page-access";

export default async function ChatLayout({ children }: { children: React.ReactNode }) {
  await requireConsolePage("/chat");
  return children;
}
