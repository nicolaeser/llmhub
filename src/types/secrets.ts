export type SecretPurpose = "data" | "signing" | "updater" | "backup";

export type ResealResult = { state: "current" | "resealed" | "unreadable"; value: string };

export type SecretChangeState = {
  current: string;
  previous: string[];
  finishedAt: string;
  resealed: number;
  unreadable: number;
};

export type SealedColumn = {
  name: string;
  rows: () => Promise<{ id: string; value: string }[]>;
  write: (id: string, from: string, to: string) => Promise<number>;
};

export type RetiredRecoveryKey = { key: string; retiredAt: string };

export type ResealCounts = { resealed: number; unreadable: number };
