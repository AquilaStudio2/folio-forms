import { OperationStatus, OperationTargetType } from "@onlyoffice/db";
import type { Prisma } from "@onlyoffice/db";

import {
  deleteAttachmentCleanup,
  retireResponseAttachments,
} from "../ecm/attachments";
import type { EcmClient } from "../ecm/client";
import { fail } from "../http/errors";
import type { Response as ResponseRecord } from "../model-types";

export interface RetiredDraft {
  attachments: { operationId: string; versionId: string }[];
  objectKey: string | null;
}

/**
 * Releases what only the current Draft owns, inside the transaction that gives
 * the Response its next document key. Submissions and Corrections keep theirs.
 */
export const retireDraft = async (
  tx: Prisma.TransactionClient,
  response: ResponseRecord
): Promise<RetiredDraft> => {
  const operations = await tx.operation.findMany({
    select: { id: true, status: true },
    where: {
      targetId: response.id,
      targetType: OperationTargetType.response,
    },
  });
  if (
    operations.some(
      ({ status }) =>
        status === OperationStatus.pending ||
        status === OperationStatus.processing
    )
  ) {
    fail(409, "operation_in_progress", "The Draft is being saved");
  }
  const { initial } = await retireResponseAttachments(
    tx,
    response.id,
    response.formId,
    crypto.randomUUID(),
    {
      operationIds: operations.map(({ id }) => id),
      snapshotIds: response.draftDocumentKey ? [response.draftDocumentKey] : [],
    }
  );
  // An editor still open on the cleared Draft can no longer save into it.
  await tx.editorLease.deleteMany({
    where: {
      targetId: response.id,
      targetType: OperationTargetType.response,
    },
  });
  return { attachments: initial, objectKey: response.draftObjectKey };
};

export const deleteRetiredAttachments = async (
  attachments: RetiredDraft["attachments"],
  ecm: EcmClient
): Promise<void> => {
  for (const { operationId, versionId } of attachments) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Each provider DELETE is dispatched once, in order.
      await deleteAttachmentCleanup(operationId, versionId, ecm);
    } catch {
      // The Draft stays cleared; durable cleanup evidence retains the outcome.
    }
  }
};
