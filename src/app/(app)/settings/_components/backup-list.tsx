"use client";

import { Chip, Table } from "@heroui/react";
import { useFormatter, useTranslations } from "next-intl";
import RowCard, { RowCards, TABLE_FROM_LG } from "@/components/console/row-cards";
import { formats } from "@/i18n/formats";
import { formatBytes } from "@/lib/utils/bytes";
import type { BackupsView } from "@/types/backup";

type StoredBackup = BackupsView["backups"][number];

export default function BackupList({ backups }: { backups: StoredBackup[] }) {
  const t = useTranslations("Settings.backups.stored");
  const format = useFormatter();

  if (!backups.length) return <p className="text-sm text-muted">{t("empty")}</p>;

  const created = (backup: StoredBackup) => format.dateTime(new Date(backup.createdAt), formats.dateTime.stamp);
  const size = (backup: StoredBackup) => formatBytes(format, backup.bytes);
  const secret = (backup: StoredBackup) => (
    <Chip size="sm" variant="soft" color={backup.previousSecret ? "warning" : "default"}>
      {t("secret", { previous: backup.previousSecret ? "true" : "false" })}
    </Chip>
  );
  const name = (backup: StoredBackup) => <code className="font-mono text-xs break-words">{backup.name}</code>;

  return (
    <>
      <RowCards label={t("title")}>
        {backups.map((backup) => (
          <RowCard
            key={backup.name}
            variant="secondary"
            title={created(backup)}
            description={size(backup)}
            details={[
              { label: t("columns.secret"), value: secret(backup) },
              { label: t("columns.name"), value: name(backup), wide: true },
            ]}
          />
        ))}
      </RowCards>
      <Table className={TABLE_FROM_LG}>
        <Table.ScrollContainer>
          <Table.Content aria-label={t("title")}>
            <Table.Header>
              <Table.Column isRowHeader>{t("columns.created")}</Table.Column>
              <Table.Column>{t("columns.size")}</Table.Column>
              <Table.Column>{t("columns.secret")}</Table.Column>
              <Table.Column>{t("columns.name")}</Table.Column>
            </Table.Header>
            <Table.Body>
              {backups.map((backup) => (
                <Table.Row key={backup.name} id={backup.name}>
                  <Table.Cell>
                    <span className="whitespace-nowrap">{created(backup)}</span>
                  </Table.Cell>
                  <Table.Cell>
                    <span className="whitespace-nowrap tabular-nums">{size(backup)}</span>
                  </Table.Cell>
                  <Table.Cell>{secret(backup)}</Table.Cell>
                  <Table.Cell>{name(backup)}</Table.Cell>
                </Table.Row>
              ))}
            </Table.Body>
          </Table.Content>
        </Table.ScrollContainer>
      </Table>
    </>
  );
}
