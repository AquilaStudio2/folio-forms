import {
  prisma,
  AuditOutcome,
  ResponseStatus,
  OperationStatus,
  FieldType,
} from "@onlyoffice/db";
// oxlint-disable func-style prefer-destructuring no-await-in-loop no-use-before-define no-nested-ternary complexity no-shadow -- Route modules keep declaration order and sequential persistence invariants.
import type { Elysia } from "elysia";

import {
  createResponseAudit,
  createResponseDeletionAudit,
} from "../audit/events";
import {
  requireIdentity,
  requireAdmin,
  requireResponseWriter,
} from "../auth/identity";
import { responsePicturePresence } from "../documents/pictures";
import { decorateSpreadsheetCheckboxes } from "../documents/spreadsheets/checkbox-export";
import { renderSpreadsheetPdf } from "../documents/spreadsheets/checkbox-pdf";
import { processSpreadsheet } from "../documents/spreadsheets/engine";
import {
  overlaySpreadsheetPictures,
  readSpreadsheetPictures,
  restoreSpreadsheetPictureFrames,
} from "../documents/spreadsheets/pictures";
import {
  projectNativeSpreadsheet,
  restoreTypedSpreadsheetDateDisplay,
} from "../documents/spreadsheets/typed-projection";
import {
  readSpreadsheetWorkbook,
  XLSX_CONTENT_TYPE,
} from "../documents/spreadsheets/workbook";
import {
  attachmentCleanupWarning,
  attachmentMutationNotice,
  attachmentRoutingPending,
} from "../ecm/attachments";
import {
  requireActionEditorAuthorization,
  requireEditorScope,
  requireDocumentServerKey,
} from "../editor/authorization";
import { editorLeaseProof, requireActiveEditorLease } from "../editor/leases";
import {
  spreadsheetContractForTemplate,
  spreadsheetPicturePresence,
} from "../forms/spreadsheet-fields";
import { spreadsheetPictureFramesForTemplate } from "../forms/spreadsheet-picture-frames";
import { fail } from "../http/errors";
import {
  validateId,
  readJsonRecord,
  accountBodyMaximumBytes,
  documentActionBodyMaximumBytes,
  jsonRecord,
  requiredString,
} from "../http/input";
import { readOnlyViewerConfig } from "../onlyoffice";
import { activeOperationForResponse } from "../operations/lifecycle";
import {
  deleteResponseData,
  responseDeletionWarnings,
} from "../responses/deletion";
import { responseSummary, correctionRevisionSummary } from "../responses/query";
import type { CorrectionRevisionSummary } from "../responses/query";
import { responseSpreadsheetExport } from "../responses/spreadsheet-document";
import {
  DOCX_CONTENT_TYPE,
  objectExists,
  readObject,
  streamObject,
} from "../storage";
import type { RouteDependencies } from "./dependencies";

export function registerResponseRoutes(
  app: Elysia,
  dependencies: Pick<RouteDependencies, "onlyOffice" | "removeObject" | "ecm">
): void {
  const { onlyOffice, removeObject, ecm } = dependencies;
  app
    .get("/api/responses/deletion-status", async ({ request }) => {
      const identity = await requireIdentity(request);
      return { warnings: await responseDeletionWarnings(identity.id) };
    })
    .get(
      "/api/responses/:id/attachment-status",
      async ({ request, params }) => {
        const identity = await requireIdentity(request);
        validateId(params.id, "Response");
        const response = await prisma.response.findUnique({
          select: { id: true, userId: true },
          where: { id: params.id },
        });
        if (!response) {
          fail(404, "not_found", "Response was not found");
        }
        if (
          identity.role !== "admin" &&
          identity.role !== "viewer" &&
          response.userId !== identity.id
        ) {
          fail(403, "forbidden", "You may only access your own Response");
        }
        return {
          attachmentRoutingPending: await attachmentRoutingPending(response.id),
          cleanupWarning: await attachmentCleanupWarning(response.id),
          mutationNotice: await attachmentMutationNotice(response.id),
        };
      }
    )
    .get("/api/responses/me", async ({ request }) => {
      const identity = await requireIdentity(request);
      const responses = await prisma.response.findMany({
        include: {
          form: true,
          submissions: {
            include: {
              corrections: {
                orderBy: { revision: "desc" },
                select: { revision: true },
                take: 1,
              },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 1,
          },
        },
        orderBy: { updatedAt: "desc" },
        where: { userId: identity.id },
      });
      return {
        responses: responses.map((response) =>
          responseSummary(response, {
            documentKind: response.form.documentKind,
            formPublicId: response.form.publicId,
            formTitle: response.form.title,
            latestCorrectionNumber:
              response.submissions[0]?.corrections[0]?.revision ?? null,
            submissionId: response.submissions[0]?.id,
            submittedAt: response.submissions[0]?.createdAt,
          })
        ),
      };
    })
    .get("/api/responses/:id/corrections", async ({ request, params }) => {
      const identity = await requireIdentity(request);
      validateId(params.id, "Response");
      const response = await prisma.response.findUnique({
        include: {
          form: true,
          publishedTemplate: {
            include: { manifest: { include: { fields: true } } },
          },
          submissions: {
            include: { corrections: { orderBy: { revision: "desc" } } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 1,
          },
        },
        where: { id: params.id },
      });
      const submission = response?.submissions[0];
      if (
        !response ||
        response.status !== ResponseStatus.submitted ||
        !submission
      ) {
        fail(404, "not_found", "Submitted Response was not found");
      }
      if (
        identity.role !== "admin" &&
        identity.role !== "viewer" &&
        response.userId !== identity.id
      ) {
        fail(403, "forbidden", "You may only access your own Response");
      }
      const actorIds = submission.corrections.map(
        (correction) => correction.actorId
      );
      const actors = await prisma.user.findMany({
        select: { email: true, id: true, name: true },
        where: { id: { in: [...new Set(actorIds)] } },
      });
      const actorById = new Map(
        actors.map((actor) => [actor.id, actor] as const)
      );
      const originalAvailable = await objectExists(submission.objectKey);
      const pictureFields =
        response.publishedTemplate.manifest?.fields.filter(
          (field) => field.type === FieldType.picture
        ) ?? [];
      const picturePresence =
        response.form.documentKind === "xlsx"
          ? spreadsheetPicturePresence
          : responsePicturePresence;
      const originalPictures =
        originalAvailable && pictureFields.length > 0
          ? picturePresence(
              await readObject(submission.objectKey),
              pictureFields
            )
          : null;
      const correctionSummaries: CorrectionRevisionSummary[] = [];
      for (const correction of submission.corrections.toReversed()) {
        const documentAvailable = await objectExists(correction.objectKey);
        const pictures =
          documentAvailable && pictureFields.length > 0
            ? picturePresence(
                await readObject(correction.objectKey),
                pictureFields
              )
            : null;
        correctionSummaries.push(
          correctionRevisionSummary(
            correction,
            actorById.get(correction.actorId),
            documentAvailable,
            pictures
          )
        );
      }
      await createResponseAudit({
        action: "view_response",
        actorId: identity.id,
        outcome: AuditOutcome.success,
        safeMetadata: { revision: 0, state: "submitted" },
        targetId: submission.id,
        targetType: "submission",
      });
      for (const correction of submission.corrections) {
        await createResponseAudit({
          action: "view_correction",
          actorId: identity.id,
          outcome: AuditOutcome.success,
          safeMetadata: {
            revision: correction.revision,
            state: "submitted",
          },
          targetId: correction.id,
          targetType: "correction",
        });
      }
      return {
        latestRevision: submission.corrections[0]?.revision ?? 0,
        revisions: [
          {
            actorEmail: null,
            actorName: null,
            createdAt: submission.createdAt,
            data: jsonRecord(submission.data),
            document: {
              available: originalAvailable,
              state: "submission",
            },
            id: null,
            pictures: originalPictures,
            reason: null,
            revision: 0,
          },
          ...correctionSummaries.map((correction) => ({
            actorEmail: correction.actorEmail,
            actorName: correction.actorName,
            createdAt: correction.createdAt,
            data: correction.data,
            document: {
              available: correction.documentAvailable,
              state: "correction",
            },
            id: correction.id,
            pictures: correction.pictures,
            reason: correction.reason,
            revision: correction.revision,
          })),
        ],
      };
    })
    .post(
      "/api/responses/:id/editor-export/:format",
      async ({ request, params }) => {
        const responseId = validateId(params.id, "Response");
        const { format } = params;
        if (format !== "xlsx" && format !== "pdf") {
          fail(404, "not_found", "Workbook export was not found");
        }

        const identity = await requireIdentity(request);
        requireResponseWriter(identity);
        const authorization = await requireActionEditorAuthorization(request);
        const correction = authorization.capability.targetType === "correction";
        const targetType = correction ? "correction" : "response";
        if (correction) {
          requireAdmin(identity);
        }
        if (
          authorization.actor.id !== identity.id ||
          authorization.capability.leaseProof !==
            editorLeaseProof(identity, targetType, responseId)
        ) {
          fail(
            403,
            "editor_capability_scope_mismatch",
            "Workbook export requires the active editor session"
          );
        }

        const response = await prisma.response.findUnique({
          select: {
            draftDocumentKey: true,
            draftObjectKey: true,
            form: { select: { documentKind: true, version: true } },
            formId: true,
            prefillSnapshot: { select: { lockedFields: true } },
            publishedTemplateId: true,
            publishedVersion: true,
            status: true,
            userId: true,
          },
          where: { id: responseId },
        });
        if (!response || response.form.documentKind !== "xlsx") {
          fail(404, "not_found", "Workbook export was not found");
        }
        if (!correction && response.userId !== identity.id) {
          fail(
            403,
            "forbidden",
            "You may only export your own response workbook"
          );
        }
        const workspace = correction
          ? await prisma.editorLease.findFirst({
              select: { workspaceDocumentKey: true, workspaceObjectKey: true },
              where: {
                id: authorization.capability.leaseId,
                targetId: responseId,
                targetType,
              },
            })
          : null;
        const documentKey = correction
          ? workspace?.workspaceDocumentKey
          : response.draftDocumentKey;
        const baseKey = correction
          ? workspace?.workspaceObjectKey
          : response.draftObjectKey;
        if (
          !documentKey ||
          (!correction &&
            (response.status !== ResponseStatus.draft ||
              response.publishedVersion !== response.form.version))
        ) {
          fail(409, "stale_response", "The response is no longer editable");
        }
        const scope = {
          documentKey,
          formId: response.formId,
          targetId: responseId,
          targetType,
        } as const;
        requireEditorScope(authorization, {
          ...scope,
          action: "export-workbook",
        });
        await requireActiveEditorLease(authorization, scope);

        const input = await readJsonRecord(
          request,
          documentActionBodyMaximumBytes
        );
        if (Object.keys(input).some((key) => key !== "snapshotUrl")) {
          fail(400, "invalid_request", "Unexpected workbook export property");
        }
        const snapshotUrl = requiredString(input, "snapshotUrl");
        if (snapshotUrl.length > documentActionBodyMaximumBytes) {
          fail(400, "invalid_request", "Workbook snapshot URL is too long");
        }
        let workbook = await onlyOffice.downloadEditorWorkbook({
          documentServerKey: requireDocumentServerKey(authorization),
          signal: request.signal,
          snapshotUrl,
        });
        let current;
        try {
          current = readSpreadsheetWorkbook(workbook);
        } catch {
          fail(
            422,
            "invalid_workbook_snapshot",
            "The workbook snapshot is not a supported Excel document"
          );
        }
        if (!baseKey) {
          fail(409, "stale_response", "Workbook baseline is unavailable");
        }
        const baseBytes = await readObject(baseKey);
        const baseline = readSpreadsheetWorkbook(baseBytes);
        const contract = await spreadsheetContractForTemplate(
          response.publishedTemplateId,
          baseline
        );
        const locked = new Set(
          Object.entries(
            jsonRecord(response.prefillSnapshot?.lockedFields ?? {})
          )
            .filter(([, value]) => !correction && value === true)
            .map(([tag]) => tag)
        );
        try {
          workbook = projectNativeSpreadsheet(
            baseBytes,
            baseline,
            current,
            contract,
            locked
          );
        } catch (error) {
          fail(
            422,
            "invalid_workbook_snapshot",
            error instanceof Error ? error.message : "ตรวจข้อมูลในเอกสารไม่สำเร็จ"
          );
        }
        if (workbook !== baseBytes) {
          const recalculated = await processSpreadsheet(workbook);
          workbook =
            restoreTypedSpreadsheetDateDisplay(
              readSpreadsheetWorkbook(recalculated.workbook),
              contract
            ) ?? recalculated.workbook;
        }
        if (contract.fields.some((field) => field.type === "picture")) {
          const pictures = readSpreadsheetPictures(current, contract, {
            includePlaceholders: true,
          });
          const frames = await spreadsheetPictureFramesForTemplate(
            response.publishedTemplateId
          );
          workbook = overlaySpreadsheetPictures(
            workbook,
            contract,
            restoreSpreadsheetPictureFrames(pictures, frames),
            { lockPosition: true }
          );
        }
        workbook = decorateSpreadsheetCheckboxes(workbook, contract);
        workbook = await responseSpreadsheetExport(
          workbook,
          response.publishedTemplateId
        );
        const headers = {
          "Cache-Control": "no-store",
          "Content-Disposition": `attachment; filename="response-${responseId}.${format}"`,
          "Content-Type":
            format === "xlsx" ? XLSX_CONTENT_TYPE : "application/pdf",
        };
        if (format === "xlsx") {
          return new Response(workbook, { headers });
        }
        try {
          const pdf = await renderSpreadsheetPdf(
            workbook,
            (key) => onlyOffice.convertDocxToPdf(key, true, "xlsx"),
            request.signal
          );
          return new Response(pdf, { headers });
        } catch {
          fail(502, "pdf_conversion_failed", "สร้าง PDF ไม่สำเร็จ กรุณาลองใหม่");
        }
      },
      { parse: "none" }
    )
    .get(
      "/api/responses/:id/draft/viewer-config",
      async ({ request, params }) => {
        const identity = await requireIdentity(request);
        validateId(params.id, "Response");
        const response = await prisma.response.findUnique({
          include: { form: { select: { documentKind: true, publicId: true } } },
          where: { id: params.id },
        });
        if (!response) {
          fail(404, "not_found", "Response was not found");
        }
        if (
          response.userId !== identity.id &&
          identity.role !== "admin" &&
          identity.role !== "viewer"
        ) {
          fail(403, "forbidden", "You may only inspect your own saved Draft");
        }
        if (
          !["draft", "submitting"].includes(response.status) ||
          !response.draftDocumentKey ||
          !response.draftObjectKey ||
          !(await objectExists(response.draftObjectKey))
        ) {
          fail(
            404,
            "document_unavailable",
            "Saved Draft document was not found"
          );
        }
        return readOnlyViewerConfig(
          response.draftDocumentKey,
          response.form.publicId,
          { id: identity.id, name: identity.name },
          response.form.documentKind,
          {
            objectKey: response.draftObjectKey,
            publishedTemplateId: response.publishedTemplateId,
          }
        );
      }
    )
    .get(
      "/api/responses/:id/draft/:format",
      async ({ request, params, query, set }) => {
        const identity = await requireIdentity(request);
        validateId(params.id, "Response");
        if (
          params.format !== "json" &&
          params.format !== "docx" &&
          params.format !== "xlsx" &&
          params.format !== "pdf"
        ) {
          fail(404, "not_found", "Draft export was not found");
        }
        const response = await prisma.response.findUnique({
          include: { form: { select: { documentKind: true } } },
          where: { id: params.id },
        });
        if (!response) {
          fail(404, "not_found", "Response was not found");
        }
        const documentExport =
          params.format === "docx" || params.format === "xlsx";
        if (
          response.userId !== identity.id &&
          identity.role !== "viewer" &&
          !(identity.role === "admin" && documentExport)
        ) {
          fail(403, "forbidden", "You may only export your own Draft");
        }
        if (response.status !== ResponseStatus.draft) {
          fail(409, "draft_unavailable", "Only a Draft can be exported");
        }
        if (
          query.draftUpdatedAt !== undefined &&
          query.draftUpdatedAt !== response.updatedAt.toISOString()
        ) {
          fail(409, "stale_draft", "The Draft snapshot is no longer current");
        }
        const saveInProgress =
          identity.role === "admin" && documentExport
            ? Boolean(
                await prisma.operation.findFirst({
                  select: { id: true },
                  where: {
                    responseId: response.id,
                    status: {
                      in: [OperationStatus.pending, OperationStatus.processing],
                    },
                  },
                })
              )
            : await activeOperationForResponse(response.id);
        if (saveInProgress) {
          fail(409, "operation_in_progress", "The Draft is still being saved");
        }
        if (params.format === "json") {
          return Response.json(jsonRecord(response.draftData ?? {}), {
            headers: {
              "Content-Disposition": `attachment; filename="response-${response.id}.json"`,
              "Content-Type": "application/json; charset=utf-8",
            },
          });
        }
        if (!response.draftDocumentKey || !response.draftObjectKey) {
          fail(409, "document_unavailable", "Draft document is unavailable");
        }
        if (!(await objectExists(response.draftObjectKey))) {
          fail(404, "document_unavailable", "Draft document is unavailable");
        }
        if (documentExport) {
          if (params.format !== response.form.documentKind) {
            fail(404, "not_found", "This document format is unavailable");
          }
          const body =
            response.form.documentKind === "xlsx"
              ? await responseSpreadsheetExport(
                  await readObject(response.draftObjectKey),
                  response.publishedTemplateId
                )
              : streamObject(response.draftObjectKey);
          if (identity.role === "admin") {
            await createResponseAudit({
              action: "export_response",
              actorId: identity.id,
              outcome: AuditOutcome.success,
              safeMetadata: { format: params.format, state: "draft" },
              targetId: response.id,
              targetType: "response",
            });
          }
          return new Response(body, {
            headers: {
              "Cache-Control": "no-store",
              "Content-Disposition": `attachment; filename="response-${response.id}.${response.form.documentKind}"`,
              "Content-Type":
                response.form.documentKind === "xlsx"
                  ? XLSX_CONTENT_TYPE
                  : DOCX_CONTENT_TYPE,
            },
          });
        }
        const pdf =
          response.form.documentKind === "xlsx"
            ? await renderSpreadsheetPdf(
                await responseSpreadsheetExport(
                  await readObject(response.draftObjectKey),
                  response.publishedTemplateId
                ),
                (key) => onlyOffice.convertDocxToPdf(key, true, "xlsx"),
                request.signal
              )
            : await onlyOffice.convertDocxToPdf(
                response.draftDocumentKey,
                true,
                response.form.documentKind
              );
        set.headers["Content-Disposition"] =
          `attachment; filename="response-${response.id}.pdf"`;
        set.headers["Content-Type"] = "application/pdf";
        return pdf;
      }
    )
    .delete(
      "/api/admin/responses/:id",
      async ({ request, params }) => {
        const identity = await requireIdentity(request);
        requireAdmin(identity);
        const responseId = validateId(params.id, "Response");
        try {
          const input = await readJsonRecord(request, accountBodyMaximumBytes);
          if (Object.keys(input).length !== 1 || input.confirm !== true) {
            fail(400, "invalid_request", "confirm must be true");
          }
          const result = await deleteResponseData({
            actor: identity,
            ecm,
            intent: "confirmed-admin-delete",
            removeObject,
            responseId,
          });
          if (result.alreadyDeleted) {
            await createResponseDeletionAudit({
              actorId: identity.id,
              outcome: AuditOutcome.success,
              targetId: responseId,
            });
          }
          return { attachmentCleanup: result.attachmentCleanup, deleted: true };
        } catch (error) {
          try {
            await createResponseDeletionAudit({
              actorId: identity.id,
              error,
              outcome: AuditOutcome.failure,
              targetId: responseId,
            });
          } catch {
            // Preserve the deletion error if the failure audit cannot be persisted.
          }
          throw error;
        }
      },
      { parse: "none" }
    )
    .delete("/api/responses/:id", async ({ request, params }) => {
      const identity = await requireIdentity(request);
      requireResponseWriter(identity);
      const responseId = validateId(params.id, "Response");
      try {
        const result = await deleteResponseData({
          actor: identity,
          ecm,
          intent: "discard-own-draft",
          removeObject,
          responseId,
        });
        return { attachmentCleanup: result.attachmentCleanup, discarded: true };
      } catch (error) {
        try {
          await createResponseDeletionAudit({
            actorId: identity.id,
            error,
            outcome: AuditOutcome.failure,
            targetId: responseId,
          });
        } catch {
          // Preserve the deletion error if the failure audit cannot be persisted.
        }
        throw error;
      }
    });
}
