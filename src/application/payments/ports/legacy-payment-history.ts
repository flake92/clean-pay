export type ArchiveStamp = {
  target: string;
  generation: number;
  archiveSha256: string;
  importSha256: string;
};

export type ArchiveActor = {
  nativeAccountId: number;
  /** A server-owned session fence, never sent to the archive store or browser. */
  sessionFence: string;
};

export type ArchiveSnapshot = {
  stamp: ArchiveStamp;
  nativeAccountId: number;
  legacyOwnerIds: number[];
  complete: boolean;
  rows: {
    id: number;
    ownerId: number;
    status: "PENDING" | "COMPLETED" | "FAILED" | "CANCELED" | "REFUNDED";
    kind: "NEW" | "RENEW" | "CHANGE" | "GIFT";
    currency: "USD" | "RUB" | "XTR";
    amount: string;
    createdAt: string;
  }[];
};

export interface LegacyPaymentHistory {
  /** Derive the actor from the verified current session, not request parameters. */
  authenticate(): Promise<ArchiveActor | null>;
  /**
   * Read only bound rows from the independently approved archive generation.
   * Raw storage, credentials, imported receipts and caller data do not belong here.
   */
  readBoundRows(nativeAccountId: number, limit: number): Promise<ArchiveSnapshot | null>;
  /** Revalidate the exact session, owner binding and evidence stamp before release. */
  authorizeRelease(actor: ArchiveActor, stamp: ArchiveStamp):
    Promise<"current" | "session-closed" | "archive-stale">;
}
