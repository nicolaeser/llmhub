"use client";

import { Button, Card } from "@heroui/react";
import { LibraryBig, PlugZap, ShieldCheck, type LucideIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import IconTile from "@/components/console/icon-tile";
import EndpointLine from "./endpoint-line";
import { useOrigin } from "@/lib/hooks/use-origin";
import { setSearchParams } from "@/lib/hooks/use-search-param";
import { connectParams, targetPath, type ConnectTarget } from "./connect-target";
import SectionHeading from "./section-heading";

const BUILT_IN: readonly { id: "system" | "kb"; icon: LucideIcon; target: ConnectTarget }[] = [
  { id: "system", icon: ShieldCheck, target: { kind: "system" } },
  { id: "kb", icon: LibraryBig, target: { kind: "kb", storeId: null } },
];

export default function BuiltInEndpoints() {
  const t = useTranslations("Mcp.builtIn");
  const tList = useTranslations("Mcp.list");
  const origin = useOrigin();
  return (
    <section className="space-y-3" aria-labelledby="mcp-built-in">
      <SectionHeading id="mcp-built-in" title={t("title")} hint={t("description")} />
      <ul className="grid gap-3 md:grid-cols-2">
        {BUILT_IN.map(({ id, icon, target }) => {
          const name = t("name", { id });
          return (
            <Card<"li"> key={id} render={(props) => <li {...props} />} className="gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <IconTile icon={icon} />
                <div className="min-w-0 flex-1 space-y-1">
                  <Card.Title>{name}</Card.Title>
                  <Card.Description>{t("hint", { id })}</Card.Description>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1 basis-48">
                  <EndpointLine url={`${origin}${targetPath(target)}`} copyLabel={tList("copyEndpoint", { name })} />
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={tList("connectLabel", { name })}
                  onPress={() => setSearchParams(connectParams(target))}
                >
                  <PlugZap size={14} aria-hidden />
                  {tList("connect")}
                </Button>
              </div>
            </Card>
          );
        })}
      </ul>
    </section>
  );
}
