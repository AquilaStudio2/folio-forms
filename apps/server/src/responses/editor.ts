import {
  prisma,
  ResponseStatus,
  OperationTargetType,
  AuditOutcome,
  FillMethod,
} from "@onlyoffice/db";

import { createResponseAudit } from "../audit/events";
// oxlint-disable func-style prefer-destructuring no-await-in-loop no-use-before-define no-nested-ternary complexity no-shadow -- Route modules keep declaration order and sequential persistence invariants.
import type { Identity } from "../auth/identity";
import { requireResponseWriter } from "../auth/identity";
import { onlyOfficeFieldTagAliases } from "../documents/office-values";
import { validateTypedSpreadsheetWorkbook } from "../documents/spreadsheets/typed-projection";
import { prepareCorrectionValidations } from "../documents/spreadsheets/validation";
import { describeInvalidSpreadsheetValues } from "../documents/spreadsheets/validation-message";
import {
  readSpreadsheetWorkbook,
  XLSX_CONTENT_TYPE,
} from "../documents/spreadsheets/workbook";
import {
  attachmentCleanupWarning,
  attachmentMutationNotice,
  attachmentRoutingPending,
} from "../ecm/attachments";
import { actionEditorCapability } from "../editor/authorization";
import type {
  EditorLeaseGrant,
  CorrectionWorkspaceInput,
} from "../editor/leases";
import {
  renewEditorLease,
  editorLeaseProof,
  releaseEditorLease,
  claimEditorLease,
  editorLeaseBridge,
} from "../editor/leases";
import { nativeFields } from "../forms/query";
import {
  spreadsheetContractForTemplate,
  spreadsheetBindingsForTemplate,
} from "../forms/spreadsheet-fields";
import { spreadsheetPictureFramesForTemplate } from "../forms/spreadsheet-picture-frames";
import { fail } from "../http/errors";
import { validateId, jsonRecord } from "../http/input";
import type { FormWithDocuments } from "../model-types";
import { editorConfig, xlsxEditorOpening } from "../onlyoffice";
import { operationTimeoutMs } from "../operations/lifecycle";
import { deleteObjectUnlessCanonical } from "../operations/object-cleanup";
import { openPdmsProjectCatalog } from "../pdms/catalog";
import type { PdmsProjectsConfiguration } from "../pdms/projects";
import {
  lockedPrefillForSnapshot,
  editableFieldsForSnapshot,
} from "../prefill/values";
import {
  objectExists,
  objectKey,
  putObject,
  readObject,
  DOCX_CONTENT_TYPE,
} from "../storage";
import { initializeSpreadsheetResponse } from "./spreadsheet-document";

const spreadsheetOpeningFields = async (
  publishedTemplateId: string,
  key: string,
  checkSavedDraft = false
) => {
  const workbook = readSpreadsheetWorkbook(await readObject(key));
  const contract = await spreadsheetContractForTemplate(
    publishedTemplateId,
    workbook
  );
  const issues = checkSavedDraft
    ? validateTypedSpreadsheetWorkbook(workbook, contract)
    : [];
  return {
    spreadsheetBindings: contract,
    ...(issues.length
      ? {
          spreadsheetDraftIssues: describeInvalidSpreadsheetValues(
            contract,
            issues
          ).map(({ address, message }) => ({ address, message })),
        }
      : {}),
    spreadsheetPictureFrames:
      await spreadsheetPictureFramesForTemplate(publishedTemplateId),
  };
};

export async function correctionEditorConfig(
  responseId: string,
  identity: Identity,
  pdmsOpeningId?: unknown,
  pdmsProjects: PdmsProjectsConfiguration | null = null,
  submissionId?: string
): Promise<Record<string, unknown>> {
  validateId(responseId, "Response");
  if (submissionId !== undefined) {
    validateId(submissionId, "Submission");
  }
  const response = await prisma.response.findUnique({
    include: {
      prefillSnapshot: true,
      publishedTemplate: { select: { objectKey: true } },
    },
    where: { id: responseId },
  });
  const submission = submissionId
    ? await prisma.submission.findUnique({
        include: { corrections: { orderBy: { revision: "desc" }, take: 1 } },
        where: { id: submissionId, responseId },
      })
    : await prisma.submission.findFirst({
        include: { corrections: { orderBy: { revision: "desc" }, take: 1 } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        where: { responseId },
      });
  if (
    !response ||
    (!submissionId && response.status !== ResponseStatus.submitted) ||
    !submission ||
    submission.responseId !== responseId
  ) {
    fail(404, "not_found", "Submitted Response was not found");
  }
  const form = await prisma.form.findUnique({
    include: { publishedTemplate: true, templateDraft: true },
    where: { id: response.formId },
  });
  if (!form) {
    fail(404, "not_found", "Form was not found");
  }
  const latest = submission.corrections[0];
  const baseRevision = latest?.revision ?? 0;
  const baseDocumentKey = latest?.documentKey ?? submission.documentKey;
  const sourceObjectKey = latest?.objectKey ?? submission.objectKey;
  if (!(await objectExists(sourceObjectKey))) {
    fail(409, "document_unavailable", "Response document is unavailable");
  }

  const now = new Date();
  const priorLease = await prisma.editorLease.findFirst({
    select: {
      expiresAt: true,
      id: true,
      workspaceBaseDocumentKey: true,
      workspaceBaseRevision: true,
      workspaceDocumentKey: true,
      workspaceObjectKey: true,
    },
    where: {
      holderSessionId: identity.sessionId,
      holderUserId: identity.id,
      targetId: response.id,
      targetType: OperationTargetType.correction,
    },
  });
  let lease: EditorLeaseGrant;
  if (
    priorLease &&
    priorLease.expiresAt > now &&
    priorLease.workspaceBaseDocumentKey === baseDocumentKey &&
    priorLease.workspaceBaseRevision === baseRevision &&
    priorLease.workspaceDocumentKey &&
    priorLease.workspaceObjectKey &&
    (await objectExists(priorLease.workspaceObjectKey))
  ) {
    const renewed = await renewEditorLease(identity, priorLease.id);
    lease = {
      ...renewed,
      proof: editorLeaseProof(identity, "correction", response.id),
      workspaceBaseDocumentKey: priorLease.workspaceBaseDocumentKey,
      workspaceBaseRevision: priorLease.workspaceBaseRevision,
      workspaceDocumentKey: priorLease.workspaceDocumentKey,
      workspaceObjectKey: priorLease.workspaceObjectKey,
    };
  } else {
    if (priorLease) {
      await releaseEditorLease(identity, priorLease.id);
    }
    const workspace: CorrectionWorkspaceInput = {
      baseDocumentKey,
      baseRevision,
      documentKey: `correction-workspace-${response.id}-${crypto.randomUUID()}`,
      objectKey: objectKey(
        "responses",
        response.id,
        "correction-workspaces",
        crypto.randomUUID(),
        form.documentKind
      ),
    };
    const source = await readObject(sourceObjectKey);
    const editable =
      form.documentKind === "xlsx"
        ? prepareCorrectionValidations(
            source,
            await spreadsheetBindingsForTemplate(response.publishedTemplateId),
            readSpreadsheetWorkbook(
              await readObject(response.publishedTemplate.objectKey)
            )
          )
        : source;
    const workspaceCleanupAfter = new Date(Date.now() + operationTimeoutMs);
    await prisma.objectCleanupIntent.upsert({
      create: {
        cleanupAfter: workspaceCleanupAfter,
        objectKey: workspace.objectKey,
      },
      update: { cleanupAfter: workspaceCleanupAfter },
      where: { objectKey: workspace.objectKey },
    });
    await putObject(
      workspace.objectKey,
      editable,
      form.documentKind === "xlsx" ? XLSX_CONTENT_TYPE : DOCX_CONTENT_TYPE
    );
    try {
      lease = await claimEditorLease(
        identity,
        "correction",
        response.id,
        form.id,
        workspace
      );
    } catch (error) {
      if (await deleteObjectUnlessCanonical(workspace.objectKey)) {
        await prisma.objectCleanupIntent.deleteMany({
          where: { objectKey: workspace.objectKey },
        });
      }
      throw error;
    }
    if (
      lease.workspaceDocumentKey !== workspace.documentKey ||
      lease.workspaceObjectKey !== workspace.objectKey
    ) {
      if (await deleteObjectUnlessCanonical(workspace.objectKey)) {
        await prisma.objectCleanupIntent.deleteMany({
          where: { objectKey: workspace.objectKey },
        });
      }
      fail(
        409,
        "editor_lease_inactive",
        "The correction workspace is unavailable"
      );
    }
    await prisma.objectCleanupIntent.deleteMany({
      where: { objectKey: workspace.objectKey },
    });
    if (
      priorLease?.workspaceObjectKey &&
      priorLease.workspaceObjectKey !== lease.workspaceObjectKey
    ) {
      await deleteObjectUnlessCanonical(priorLease.workspaceObjectKey);
    }
  }
  const currentSubmission = await prisma.submission.findUnique({
    select: {
      corrections: {
        orderBy: { revision: "desc" },
        select: {
          documentKey: true,
          id: true,
          objectKey: true,
          revision: true,
        },
        take: 1,
      },
      documentKey: true,
      id: true,
      objectKey: true,
    },
    where: { id: submission.id, responseId },
  });
  const currentLatest = currentSubmission?.corrections[0];
  const currentBaseRevision = currentLatest?.revision ?? 0;
  const currentBaseDocumentKey =
    currentLatest?.documentKey ?? currentSubmission?.documentKey;
  const currentSourceObjectKey =
    currentLatest?.objectKey ?? currentSubmission?.objectKey;
  if (
    !currentSubmission ||
    currentBaseRevision !== baseRevision ||
    currentBaseDocumentKey !== baseDocumentKey ||
    currentSourceObjectKey !== sourceObjectKey
  ) {
    await releaseEditorLease(identity, lease.id);
    fail(
      409,
      "stale_document",
      "The Submission changed while the correction editor was opening"
    );
  }
  await createResponseAudit({
    action: currentLatest ? "view_correction" : "view_response",
    actorId: identity.id,
    outcome: AuditOutcome.success,
    safeMetadata: {
      revision: currentBaseRevision,
      state:
        response.status === ResponseStatus.submitted ? "submitted" : "draft",
    },
    targetId: currentLatest?.id ?? response.id,
    targetType: currentLatest ? "correction" : "response",
  });
  const capabilityScope = {
    documentKey: lease.workspaceDocumentKey as string,
    formId: form.id,
    targetId: response.id,
    targetType: "correction",
  } as const;
  const opening =
    form.documentKind === "xlsx"
      ? xlsxEditorOpening(
          capabilityScope.documentKey,
          JSON.stringify([identity.id, identity.sessionId]),
          pdmsOpeningId
        )
      : null;
  const pdmsProjectCatalog =
    form.documentKind === "xlsx"
      ? await openPdmsProjectCatalog({
          bindings: await spreadsheetBindingsForTemplate(
            response.publishedTemplateId
          ),
          configuration: pdmsProjects,
          identity,
          lease,
          openingId: opening?.openingId,
          scope: capabilityScope,
        })
      : null;
  const catalogScope = {
    ...capabilityScope,
    ...(opening ? { documentServerKey: opening.documentServerKey } : {}),
    ...(pdmsProjectCatalog
      ? { pdmsCatalogSessionId: pdmsProjectCatalog.sessionId }
      : {}),
  };
  return {
    ...(pdmsProjectCatalog ? { pdmsProjectCatalog } : {}),
    ...editorConfig(
      {
        action: "correction",
        attachmentCleanupWarning:
          form.documentKind === "xlsx"
            ? await attachmentCleanupWarning(response.id)
            : null,
        attachmentMutationNotice:
          form.documentKind === "xlsx"
            ? await attachmentMutationNotice(response.id)
            : null,
        attachmentSavedData: jsonRecord(latest?.data ?? submission.data),
        ...(pdmsProjectCatalog ? { pdmsProjectCatalog } : {}),
        documentKind: form.documentKind,
        ...(opening ? { documentServerKey: opening.documentServerKey } : {}),
        ...(form.documentKind === "xlsx"
          ? await spreadsheetOpeningFields(
              response.publishedTemplateId,
              lease.workspaceObjectKey as string
            )
          : {}),
        capabilities: {
          ...(opening
            ? {
                "export-workbook": actionEditorCapability(
                  identity,
                  catalogScope,
                  "export-workbook",
                  lease
                ),
              }
            : {}),
          "save-correction": actionEditorCapability(
            identity,
            catalogScope,
            "save-correction",
            lease
          ),
          "save-correction-workspace": actionEditorCapability(
            identity,
            catalogScope,
            "save-correction-workspace",
            lease
          ),
        },
        documentKey: capabilityScope.documentKey,
        lease: editorLeaseBridge(lease),
        prefill: lockedPrefillForSnapshot(response.prefillSnapshot),
        publicId: form.publicId,
        responseId: response.id,
        submissionId: submission.id,
        tagAliases:
          form.documentKind !== "xlsx" && form.publishedTemplate?.objectKey
            ? onlyOfficeFieldTagAliases(
                await readObject(form.publishedTemplate.objectKey)
              )
            : {},
      },
      identity
    ),
  };
}

export async function userEditorConfig(
  form: FormWithDocuments,
  identity: Identity,
  responseId: string | undefined,
  requestedAction?: string,
  pdmsOpeningId?: unknown,
  pdmsProjects: PdmsProjectsConfiguration | null = null,
  continuation?: { operationId?: unknown; nativeSessionDocumentKey?: unknown }
): Promise<Record<string, unknown>> {
  requireResponseWriter(identity);
  const publishedTemplate = form.publishedTemplate;
  if (!publishedTemplate?.objectKey || !publishedTemplate.documentKey) {
    fail(409, "not_published", "This form has no published document");
  }
  let response = responseId
    ? await prisma.response.findFirst({
        include: { prefillSnapshot: true },
        where: {
          formId: form.id,
          id: responseId,
          userId: identity.id,
        },
      })
    : await prisma.response.findFirst({
        include: { prefillSnapshot: true },
        where: { formId: form.id, userId: identity.id },
      });
  if (!response) {
    fail(404, "not_found", "Start a response before opening the editor");
  }
  if (response.status === ResponseStatus.submitted) {
    fail(409, "already_submitted", "This response has already been submitted");
  }
  if (!response.draftDocumentKey || !response.draftObjectKey) {
    fail(409, "document_unavailable", "Response document is unavailable");
  }
  if (!(await objectExists(response.draftObjectKey))) {
    fail(
      409,
      "document_unavailable",
      "Response document artifact is unavailable"
    );
  }
  const snapshot = response.prefillSnapshot;
  const capabilityScope = {
    documentKey: response.draftDocumentKey,
    formId: form.id,
    targetId: response.id,
    targetType: "response",
  } as const;
  const lease = await claimEditorLease(
    identity,
    capabilityScope.targetType,
    capabilityScope.targetId,
    form.id
  );
  if (form.documentKind === "xlsx") {
    response = await initializeSpreadsheetResponse(response);
  }
  if (!response.draftObjectKey || !response.draftDocumentKey) {
    fail(409, "document_unavailable", "Response document is unavailable");
  }
  if (form.fillMethod === FillMethod.native) {
    const nativeFieldConfig = await nativeFields(
      publishedTemplate.id,
      await readObject(response.draftObjectKey)
    );
    return {
      capabilities: {
        "save-draft": actionEditorCapability(
          identity,
          capabilityScope,
          "save-draft",
          lease
        ),
        submit: actionEditorCapability(
          identity,
          capabilityScope,
          "submit",
          lease
        ),
      },
      data:
        response.draftData === null
          ? jsonRecord(snapshot?.values ?? {})
          : jsonRecord(response.draftData),
      documentKey: response.draftDocumentKey,
      fields: nativeFieldConfig.fields,
      fillMethod: FillMethod.native,
      lockedFields: snapshot ? jsonRecord(snapshot.lockedFields) : {},
      pictures: nativeFieldConfig.pictures,
      responseId: response.id,
    };
  }
  let opening =
    form.documentKind === "xlsx"
      ? xlsxEditorOpening(
          response.draftDocumentKey,
          JSON.stringify([identity.id, identity.sessionId]),
          pdmsOpeningId
        )
      : null;
  if (
    continuation?.operationId !== undefined ||
    continuation?.nativeSessionDocumentKey !== undefined
  ) {
    if (
      !opening ||
      typeof continuation.operationId !== "string" ||
      typeof continuation.nativeSessionDocumentKey !== "string" ||
      typeof pdmsOpeningId !== "string"
    ) {
      fail(
        409,
        "stale_editor_continuation",
        "The original native editor cannot be continued"
      );
    }
    validateId(continuation.operationId, "Operation");
    const operation = await prisma.operation.findUnique({
      where: { id: continuation.operationId },
    });
    const batch = await prisma.ecmAttachmentBatch.findUnique({
      where: { operationId: continuation.operationId },
    });
    const originalOpening = xlsxEditorOpening(
      continuation.nativeSessionDocumentKey,
      JSON.stringify([identity.id, identity.sessionId]),
      pdmsOpeningId
    );
    // Only persisted completion evidence can bind a live native cache to the new canonical revision.
    if (
      !operation ||
      operation.type !== "save_draft" ||
      operation.status !== "completed" ||
      operation.actorId !== identity.id ||
      operation.formId !== form.id ||
      operation.responseId !== response.id ||
      operation.targetType !== "response" ||
      operation.targetId !== response.id ||
      jsonRecord(operation.result).documentKey !== response.draftDocumentKey ||
      jsonRecord(operation.metadata).documentServerKey !==
        originalOpening.documentServerKey ||
      !batch ||
      batch.state !== "committed" ||
      batch.leaseId !== lease.id ||
      batch.authSessionId !== identity.sessionId ||
      batch.actorId !== identity.id ||
      batch.responseId !== response.id ||
      batch.formId !== form.id
    ) {
      fail(
        409,
        "stale_editor_continuation",
        "The original native editor cannot be continued"
      );
    }
    opening = originalOpening;
  }
  const pdmsProjectCatalog =
    form.documentKind === "xlsx"
      ? await openPdmsProjectCatalog({
          bindings: await spreadsheetBindingsForTemplate(
            response.publishedTemplateId
          ),
          configuration: pdmsProjects,
          identity,
          lease,
          openingId: opening?.openingId,
          scope: { ...capabilityScope, documentKey: response.draftDocumentKey },
        })
      : null;
  const catalogScope = {
    ...capabilityScope,
    documentKey: response.draftDocumentKey,
    ...(opening ? { documentServerKey: opening.documentServerKey } : {}),
    ...(pdmsProjectCatalog
      ? { pdmsCatalogSessionId: pdmsProjectCatalog.sessionId }
      : {}),
  };
  const attachmentNotice =
    form.documentKind === "xlsx"
      ? await attachmentMutationNotice(response.id)
      : null;
  const { spreadsheetDraftIssues, ...spreadsheetFields } =
    form.documentKind === "xlsx"
      ? await spreadsheetOpeningFields(
          response.publishedTemplateId,
          response.draftObjectKey,
          response.draftData !== null &&
            (requestedAction === undefined || requestedAction === "draft") &&
            continuation?.operationId === undefined
        )
      : {};
  return {
    ...(pdmsProjectCatalog ? { pdmsProjectCatalog } : {}),
    ...(spreadsheetDraftIssues ? { spreadsheetDraftIssues } : {}),
    attachmentNotice,
    attachmentRoutingPending:
      form.documentKind === "xlsx" &&
      (await attachmentRoutingPending(response.id)),
    ...editorConfig(
      {
        ...(pdmsProjectCatalog ? { pdmsProjectCatalog } : {}),
        action:
          requestedAction === "submit"
            ? "submit"
            : requestedAction === "fill"
              ? "fill"
              : "draft",
        attachmentCleanupWarning:
          form.documentKind === "xlsx"
            ? await attachmentCleanupWarning(response.id)
            : null,
        attachmentMutationNotice: attachmentNotice,
        attachmentSavedData: response.draftData,
        capabilities: {
          ...(form.documentKind === "xlsx" && requestedAction !== "submit"
            ? {
                "export-workbook": actionEditorCapability(
                  identity,
                  catalogScope,
                  "export-workbook",
                  lease
                ),
              }
            : {}),
          "save-draft": actionEditorCapability(
            identity,
            catalogScope,
            "save-draft",
            lease
          ),
          submit: actionEditorCapability(
            identity,
            catalogScope,
            "submit",
            lease
          ),
        },
        documentKey: response.draftDocumentKey as string,
        documentKind: form.documentKind,
        ...(opening ? { documentServerKey: opening.documentServerKey } : {}),
        ...spreadsheetFields,
        lease: editorLeaseBridge(lease),
        // The page keeps its first opening URL after a save; editable Prefill
        // must not overwrite what the User has already saved over it.
        prefill: snapshot
          ? requestedAction === "fill" && response.draftData === null
            ? {
                data: jsonRecord(snapshot.values),
                editableFields: editableFieldsForSnapshot(snapshot),
              }
            : lockedPrefillForSnapshot(snapshot)
          : undefined,
        publicId: form.publicId,
        responseId: response.id,
        tagAliases:
          form.documentKind === "xlsx"
            ? {}
            : onlyOfficeFieldTagAliases(
                await readObject(publishedTemplate.objectKey)
              ),
      },
      identity
    ),
    fillMethod: FillMethod.onlyoffice,
  };
}
