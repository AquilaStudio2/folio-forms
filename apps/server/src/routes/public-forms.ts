import {
  AuditOutcome,
  prisma,
  Prisma,
  ResponseStatus,
  FormStatus,
} from "@onlyoffice/db";
// oxlint-disable func-style prefer-destructuring no-await-in-loop no-use-before-define no-nested-ternary complexity no-shadow -- Route modules keep declaration order and sequential persistence invariants.
import type { Elysia } from "elysia";

import { createResponseAudit } from "../audit/events";
import { requireIdentity, requireResponseWriter } from "../auth/identity";
import { databaseErrorCode, isSerializationConflict } from "../db-errors";
import { XLSX_CONTENT_TYPE } from "../documents/spreadsheets/workbook";
import { lockAttachmentLedger } from "../ecm/identity";
import { findFormByPublicId } from "../forms/query";
import { fail } from "../http/errors";
import { jsonRecord } from "../http/input";
import type {
  FormWithDocuments,
  PrefillSnapshot,
  Response as ResponseRecord,
  Submission,
} from "../model-types";
import {
  deleteObjects,
  deleteObjectUnlessCanonical,
  drainObjectCleanupIntents,
  objectCleanupIntentGraceMs,
} from "../operations/object-cleanup";
import {
  pendingClaimCookie,
  pendingClaimFor,
  handoffUnavailable,
  prefillRequired,
} from "../prefill/input";
import {
  consumeSubmittedPrefillHandoff,
  redeemPrefillHandoff,
} from "../prefill/redemption";
import { editableFieldsForSnapshot } from "../prefill/values";
import { jsonValue } from "../responses/data";
import {
  deleteRetiredAttachments,
  retireDraft,
} from "../responses/draft-reset";
import type { RetiredDraft } from "../responses/draft-reset";
import { userEditorConfig } from "../responses/editor";
import { responseSummary } from "../responses/query";
import {
  putObject,
  DOCX_CONTENT_TYPE,
  objectExists,
  readObject,
  objectKey,
} from "../storage";
import type { RouteDependencies } from "./dependencies";

const startPrefill = (snapshot: PrefillSnapshot | null) => ({
  data: jsonRecord(snapshot?.values ?? {}),
  editableFields: snapshot ? editableFieldsForSnapshot(snapshot) : {},
});

export function registerPublicFormRoutes(
  app: Elysia,
  dependencies: Pick<RouteDependencies, "ecm" | "handoffClock" | "pdmsProjects">
): void {
  const { handoffClock } = dependencies;
  app
    .get("/api/forms/:publicId", async ({ params, request }) => {
      const identity = await requireIdentity(request);
      const form = await findFormByPublicId(params.publicId);
      if (
        !form.publishedTemplate?.objectKey ||
        !form.publishedTemplate.documentKey
      ) {
        fail(404, "not_found", "Form was not found");
      }
      if (form.status === FormStatus.archived) {
        const existingResponse = await prisma.response.findUnique({
          select: { id: true },
          where: {
            formId_userId: { formId: form.id, userId: identity.id },
          },
        });
        if (!existingResponse) {
          fail(404, "not_found", "Form was not found");
        }
      } else if (form.status !== FormStatus.published) {
        fail(404, "not_found", "Form was not found");
      }
      return {
        form: {
          description: form.description ?? "",
          documentKind: form.documentKind,
          fillMethod: form.fillMethod,
          publicId: form.publicId,
          published: Boolean(
            form.publishedTemplate?.objectKey &&
            form.publishedTemplate.documentKey
          ),
          title: form.title,
          version: form.version,
        },
      };
    })
    .get(
      "/api/forms/:publicId/editor-config",
      async ({ request, params, query }) => {
        const identity = await requireIdentity(request);
        const form = await findFormByPublicId(params.publicId);
        const responseId =
          typeof query.responseId === "string" ? query.responseId : undefined;
        const requestedAction =
          typeof query.action === "string" ? query.action : undefined;
        return userEditorConfig(
          form,
          identity,
          responseId,
          requestedAction,
          query.pdmsOpeningId,
          dependencies.pdmsProjects,
          {
            nativeSessionDocumentKey: query.nativeSessionDocumentKey,
            operationId: query.continuedOperationId,
          }
        );
      }
    )
    .get("/api/forms/:publicId/my-submissions", async ({ request, params }) => {
      const identity = await requireIdentity(request);
      const form = await findFormByPublicId(params.publicId);
      const submissions = await prisma.submission.findMany({
        orderBy: { createdAt: "desc" },
        select: { createdAt: true, id: true },
        where: { formId: form.id, userId: identity.id },
      });
      return { submissions };
    })
    .get(
      "/api/forms/:publicId/my-submissions/export",
      async ({ request, params }) => {
        const identity = await requireIdentity(request);
        const form = await findFormByPublicId(params.publicId);
        const submissions = await prisma.submission.findMany({
          orderBy: { createdAt: "desc" },
          select: { createdAt: true, data: true, id: true },
          where: { formId: form.id, userId: identity.id },
        });
        return new Response(JSON.stringify(submissions, null, 2), {
          headers: {
            "Content-Disposition": `attachment; filename="${form.publicId}-submissions.json"`,
            "Content-Type": "application/json; charset=utf-8",
          },
        });
      }
    )
    .post(
      "/api/forms/:publicId/start",
      async ({ body, request, params, set }) => {
        const identity = await requireIdentity(request);
        requireResponseWriter(identity);
        // Only an explicit request starts the next round after a Submission;
        // otherwise the owner keeps seeing the submitted revision read-only.
        const options =
          typeof body === "object" && body !== null
            ? (body as Record<string, unknown>)
            : {};
        const newRound = options.newRound === true;
        // Clearing an unsent Draft is its own request, so a stale page asking
        // for the next round can never erase a Draft that already exists.
        const resetDraft = options.resetDraft === true;
        const form = await findFormByPublicId(params.publicId);
        const publishedTemplate = form.publishedTemplate;
        const pendingClaimToken = pendingClaimFor(request);
        const prefillConfiguration = publishedTemplate
          ? await prisma.prefillConfiguration.findUnique({
              include: { fields: true },
              where: { publishedTemplateId: publishedTemplate.id },
            })
          : null;
        const hasPrefillConfiguration =
          (prefillConfiguration?.fields.length ?? 0) > 0;
        const existing = await prisma.response.findUnique({
          include: {
            prefillSnapshot: true,
            submissions: { orderBy: { createdAt: "desc" }, take: 1 },
          },
          where: {
            formId_userId: { formId: form.id, userId: identity.id },
          },
        });
        const latestSubmission = existing?.submissions[0] ?? null;
        if (
          !publishedTemplate?.objectKey ||
          !publishedTemplate.documentKey ||
          (form.status !== FormStatus.published &&
            !(form.status === FormStatus.archived && existing))
        ) {
          if (pendingClaimToken) {
            handoffUnavailable();
          }
          fail(
            409,
            "form_unavailable",
            "This form is not accepting new responses"
          );
        }
        // A handoff claim arriving for an already-submitted response means the
        // external system wants a receipt, not another editing pass.
        if (
          existing?.status === ResponseStatus.submitted &&
          pendingClaimToken
        ) {
          try {
            await consumeSubmittedPrefillHandoff(
              form,
              identity,
              pendingClaimToken,
              existing.id,
              handoffClock
            );
            set.headers["Set-Cookie"] = pendingClaimCookie("", 0);
          } catch (error) {
            set.headers["Set-Cookie"] = pendingClaimCookie("", 0);
            throw error;
          }
          if (!latestSubmission) {
            fail(500, "internal_error", "The submitted receipt is unavailable");
          }
          return submittedReceipt(form, existing, latestSubmission);
        }
        if (existing?.status === ResponseStatus.submitting) {
          fail(
            409,
            "operation_in_progress",
            "Your submission is being processed"
          );
        }
        if (pendingClaimToken && !resetDraft) {
          if (!hasPrefillConfiguration) {
            handoffUnavailable();
          }
          try {
            const redeemed = await redeemPrefillHandoff(
              form,
              identity,
              pendingClaimToken,
              handoffClock
            );
            await deleteObjects(redeemed.cleanupObjectKeys);
            set.headers["Set-Cookie"] = pendingClaimCookie("", 0);
            return {
              documentKind: form.documentKind,
              editorConfigUrl: `/api/forms/${form.publicId}/editor-config?responseId=${redeemed.response.id}&action=fill`,
              fillMethod: form.fillMethod,
              prefill: startPrefill(redeemed.response.prefillSnapshot),
              response: responseSummary(redeemed.response),
            };
          } catch (error) {
            set.headers["Set-Cookie"] = pendingClaimCookie("", 0);
            throw error;
          }
        }
        if (hasPrefillConfiguration && !existing) {
          prefillRequired();
        }
        if (existing?.status === ResponseStatus.submitted && !newRound) {
          if (!latestSubmission) {
            fail(500, "internal_error", "The submitted receipt is unavailable");
          }
          return submittedReceipt(form, existing, latestSubmission);
        }
        if (
          !resetDraft &&
          existing?.status === ResponseStatus.draft &&
          existing.publishedVersion === form.version &&
          existing.draftObjectKey &&
          existing.draftDocumentKey
        ) {
          if (!(await objectExists(existing.draftObjectKey))) {
            fail(
              409,
              "document_unavailable",
              "Response document artifact is unavailable"
            );
          }
          return {
            documentKind: form.documentKind,
            editorConfigUrl: `/api/forms/${form.publicId}/editor-config?responseId=${existing.id}&action=${existing.draftData ? "draft" : "fill"}`,
            fillMethod: form.fillMethod,
            prefill: existing.draftData ? null : undefined,
            response: responseSummary(existing),
          };
        }

        // Every round starts from the Published Template, whatever the Form
        // kind; earlier Submissions stay readable but never seed a new Draft.
        if (
          existing?.status === ResponseStatus.submitted &&
          !latestSubmission
        ) {
          fail(500, "internal_error", "The submitted receipt is unavailable");
        }
        if (!(await objectExists(publishedTemplate.objectKey))) {
          fail(
            409,
            "document_unavailable",
            "The published document artifact is unavailable"
          );
        }
        const document = await readObject(publishedTemplate.objectKey);
        const responseId = existing?.id ?? crypto.randomUUID();
        const draftObjectKey = objectKey(
          "responses",
          responseId,
          "draft",
          crypto.randomUUID(),
          form.documentKind
        );
        const draftDocumentKey = `response-${responseId}-${crypto.randomUUID()}`;
        const snapshotId = crypto.randomUUID();
        let unusedDraftObjectKey: string | undefined;
        const retiredDrafts: RetiredDraft[] = [];
        const isSpreadsheet = form.documentKind === "xlsx";
        const transactionTimeout = 5000;
        if (isSpreadsheet) {
          await prisma.objectCleanupIntent.create({
            data: {
              cleanupAfter: new Date(Date.now() + objectCleanupIntentGraceMs),
              objectKey: draftObjectKey,
            },
          });
        }
        try {
          await putObject(
            draftObjectKey,
            document,
            form.documentKind === "xlsx" ? XLSX_CONTENT_TYPE : DOCX_CONTENT_TYPE
          );
          const response = await prisma.$transaction(
            async (tx) => {
              if (resetDraft) {
                // Attachment retirement takes the ledger before the Form lock.
                await lockAttachmentLedger(tx);
              }
              const [lockedFormRow] = await tx.$queryRaw<{ id: string }[]>(
                Prisma.sql`
                SELECT "id"
                FROM "forms"
                WHERE "id" = ${form.id}::uuid
                FOR UPDATE
              `
              );
              if (!lockedFormRow) {
                fail(404, "not_found", "The form was not found");
              }
              const lockedForm = await tx.form.findUnique({
                include: { publishedTemplate: true },
                where: { id: lockedFormRow.id },
              });
              const current = await tx.response.findUnique({
                include: { prefillSnapshot: true },
                where: {
                  formId_userId: { formId: form.id, userId: identity.id },
                },
              });
              if (lockedForm?.status === FormStatus.archived && !current) {
                fail(
                  409,
                  "form_unavailable",
                  "This form is not accepting new responses"
                );
              }
              if (
                !lockedForm ||
                (lockedForm.status !== FormStatus.published &&
                  !(lockedForm.status === FormStatus.archived && current)) ||
                lockedForm.version !== form.version ||
                !lockedForm.publishedTemplate ||
                lockedForm.publishedTemplate.id !== publishedTemplate.id
              ) {
                fail(
                  409,
                  "stale_form",
                  "The form was published while starting"
                );
              }
              if (current?.status === ResponseStatus.submitting) {
                fail(
                  409,
                  "operation_in_progress",
                  "Your submission is being processed"
                );
              }
              if (current?.status === ResponseStatus.submitted && !newRound) {
                fail(
                  409,
                  "response_submitted",
                  "The response was submitted while starting"
                );
              }
              if (
                !resetDraft &&
                current?.status === ResponseStatus.draft &&
                current.publishedVersion === form.version &&
                current.draftDocumentKey &&
                current.draftObjectKey
              ) {
                unusedDraftObjectKey = draftObjectKey;
                return current;
              }
              if (resetDraft && current) {
                retiredDrafts.push(await retireDraft(tx, current));
              }
              const responseTargetId = current?.id ?? responseId;
              if (!current) {
                await tx.response.create({
                  data: {
                    draftData: Prisma.DbNull,
                    draftDocumentKey,
                    draftObjectKey,
                    form: { connect: { id: form.id } },
                    id: responseTargetId,
                    owner: { connect: { id: identity.id } },
                    publishedTemplate: {
                      connect: { id: lockedForm.publishedTemplate.id },
                    },
                    publishedVersion: form.version,
                    spreadsheetInitialized: false,
                    status: ResponseStatus.draft,
                  },
                });
              }
              // The snapshot holds only source values, never User edits, so the
              // next round keeps them and their locks under a new round id.
              const earlierPrefill = await tx.prefillSnapshot.findUnique({
                where: { responseId: responseTargetId },
              });
              await tx.prefillSnapshot.deleteMany({
                where: { responseId: responseTargetId },
              });
              await tx.prefillSnapshot.create({
                data: {
                  form: { connect: { id: form.id } },
                  id: snapshotId,
                  lockedFields: jsonValue(earlierPrefill?.lockedFields ?? {}),
                  owner: { connect: { id: identity.id } },
                  response: { connect: { id: responseTargetId } },
                  values: jsonValue(earlierPrefill?.values ?? {}),
                },
              });
              const updated = await tx.response.updateMany({
                data: {
                  draftData: Prisma.DbNull,
                  draftDocumentKey,
                  draftObjectKey,
                  publishedTemplateId: lockedForm.publishedTemplate.id,
                  publishedVersion: form.version,
                  spreadsheetInitialized: false,
                  status: ResponseStatus.draft,
                  updatedAt: new Date(),
                },
                where: { id: responseTargetId },
              });
              if (updated.count !== 1) {
                fail(500, "start_failed", "Unable to start response");
              }
              if (isSpreadsheet) {
                // Keep the candidate ineligible for sweeping until this transaction can commit.
                const retired = await tx.objectCleanupIntent.deleteMany({
                  where: {
                    cleanupAfter: {
                      gt: new Date(Date.now() + transactionTimeout),
                    },
                    objectKey: draftObjectKey,
                  },
                });
                if (retired.count !== 1) {
                  fail(
                    409,
                    "start_expired",
                    "The new workbook could not be committed"
                  );
                }
              }
              return tx.response.findUnique({
                include: { prefillSnapshot: true },
                where: { id: responseTargetId },
              });
            },
            {
              isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
              timeout: transactionTimeout,
            }
          );
          if (!response) {
            fail(500, "start_failed", "Unable to start response");
          }
          if (isSpreadsheet) {
            if (
              response.draftObjectKey === draftObjectKey &&
              existing?.draftObjectKey
            ) {
              await deleteObjectUnlessCanonical(existing.draftObjectKey);
            }
          } else {
            await deleteObjects([
              existing?.draftObjectKey,
              unusedDraftObjectKey,
            ]);
          }
          for (const retired of retiredDrafts) {
            // A save may have moved the Draft after this request first read it.
            if (retired.objectKey) {
              await deleteObjectUnlessCanonical(retired.objectKey);
            }
            await deleteRetiredAttachments(
              retired.attachments,
              dependencies.ecm
            );
            await createResponseAudit({
              action: "reset_draft",
              actorId: identity.id,
              outcome: AuditOutcome.success,
              safeMetadata: { state: "draft" },
              targetId: response.id,
              targetType: "response",
            });
          }
          return {
            documentKind: form.documentKind,
            editorConfigUrl: `/api/forms/${form.publicId}/editor-config?responseId=${response.id}&action=${response.draftData ? "draft" : "fill"}`,
            fillMethod: form.fillMethod,
            prefill: response.draftData
              ? null
              : startPrefill(response.prefillSnapshot),
            response: responseSummary(response),
          };
        } catch (error) {
          if (!isSpreadsheet) {
            await deleteObjectUnlessCanonical(draftObjectKey);
          }
          if (resetDraft && isSerializationConflict(error)) {
            // Never answer with the surviving Draft as if it had been cleared.
            fail(
              409,
              "operation_in_progress",
              "The Draft changed while it was being cleared"
            );
          }
          if (databaseErrorCode(error) === "P2034") {
            const current = await prisma.response.findUnique({
              include: { prefillSnapshot: true },
              where: {
                formId_userId: { formId: form.id, userId: identity.id },
              },
            });
            if (
              current?.status === ResponseStatus.draft &&
              current.publishedVersion === form.version &&
              current.draftDocumentKey &&
              current.draftObjectKey &&
              (await objectExists(current.draftObjectKey))
            ) {
              return {
                documentKind: form.documentKind,
                editorConfigUrl: `/api/forms/${form.publicId}/editor-config?responseId=${current.id}&action=${current.draftData ? "draft" : "fill"}`,
                fillMethod: form.fillMethod,
                prefill: current.draftData
                  ? null
                  : startPrefill(current.prefillSnapshot),
                response: responseSummary(current),
              };
            }
          }
          throw error;
        } finally {
          if (isSpreadsheet) {
            try {
              const pending = await prisma.objectCleanupIntent.updateMany({
                data: { cleanupAfter: new Date() },
                where: { objectKey: draftObjectKey },
              });
              if (pending.count !== 0) {
                await drainObjectCleanupIntents([draftObjectKey]);
              }
            } catch (error) {
              console.error("Spreadsheet start cleanup will be retried", error);
            }
          }
        }
      }
    );
}

function submittedReceipt(
  form: Pick<FormWithDocuments, "documentKind" | "fillMethod">,
  response: ResponseRecord,
  submission: Pick<Submission, "createdAt" | "id">
) {
  return {
    documentKind: form.documentKind,
    fillMethod: form.fillMethod,
    receiptUrl: `/receipt/${submission.id}`,
    response: responseSummary(response, {
      submissionId: submission.id,
      submittedAt: submission.createdAt,
    }),
    submissionId: submission.id,
  };
}
