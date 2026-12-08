// oxlint-disable func-style prefer-destructuring no-await-in-loop no-use-before-define no-nested-ternary complexity no-shadow -- Route modules keep declaration order and sequential persistence invariants.
import type { OperationType } from "@onlyoffice/db";

import { spreadsheetEditorSaveOptions } from "../documents/spreadsheets/editor-save-proof";
import type { SpreadsheetAnchorSnapshot } from "../documents/spreadsheets/save-snapshot";
import type { SavedUploadPocButton } from "../documents/spreadsheets/upload-poc";
import { fail, HttpError } from "../http/errors";
import { asRecord } from "../http/input";
import type { JsonRecord } from "../model-types";
import { isDocumentServerKey } from "../onlyoffice";
import type { PdmsSelection } from "../pdms/catalog";
import { pdmsSelectionSchema } from "../pdms/selection";
import type { XlsxDraftCandidate } from "./xlsx-draft";

type OperationAction =
  | "save-template"
  | "publish"
  | "save-draft"
  | "submit"
  | "save-correction"
  | "save-correction-workspace";
export const operationTypeForAction: Record<OperationAction, OperationType> = {
  publish: "publish_form",
  "save-correction": "save_correction",
  "save-correction-workspace": "save_correction",
  "save-draft": "save_draft",
  "save-template": "save_template_draft",
  submit: "submit_response",
};
const reportableOperationErrorCodes = [
  "attachment_mapping_unproved",
  "attachment_template_stale",
  "invalid_field_config",
  "invalid_template",
  "spreadsheet_row_delete_unsafe",
] as const;
type ReportableOperationError = (typeof reportableOperationErrorCodes)[number];

export const isReportableOperationError = (
  error: unknown
): error is HttpError & { code: ReportableOperationError } =>
  error instanceof HttpError &&
  reportableOperationErrorCodes.some((code) => error.code === code);

export type OperationErrorCode =
  | ReportableOperationError
  | "callback_claim_invalid"
  | "callback_document_unavailable"
  | "callback_key_mismatch"
  | "callback_processing_failed"
  | "document_save_failed"
  | "fill_method_changed"
  | "force_save_failed"
  | "native_snapshot_read_failed"
  | "onlyoffice_document_error"
  | "operation_timeout"
  | "pdf_conversion_failed";
export interface OperationMetadata extends JsonRecord {
  pdmsSelection?: PdmsSelection;
  pdmsCatalogSessionId?: string;
  spreadsheetAnchors?: SpreadsheetAnchorSnapshot;
  documentKind?: "docx" | "xlsx";
  documentServerKey?: string;
  bindingRevision?: number;
  xlsxDraft?: XlsxDraftCandidate;
  action: OperationAction;
  baseDocumentKey?: string;
  baseRevision?: number;
  callbackEmptyFieldTags?: string[];
  cleanupObjectKeys?: string[];
  correctionId?: string;
  correctionStartSnapshotId?: string | null;
  data?: JsonRecord;
  finalObjectKey: string;
  formId: string;
  nativeDocumentStaged?: boolean;
  nativeCaptureLeaseId?: string;
  nativeCaptureObjectKey?: string;
  nextDocumentKey?: string;
  preserveEditorSession?: true;
  uploadPocBindingId?: string;
  preserveEditorSessionPurpose?: "placement" | "manual" | "delete";
  spreadsheetSaveCheckpoint?: string;
  spreadsheetUploadPocSnapshot?: SavedUploadPocButton[];
  deletedUploadPocBindingIds?: string[];
  publicId?: string;
  publishedKey?: string;
  publishedVersion?: number;
  reason?: string;
  responseId?: string;
  result?: JsonRecord;
  serverHeldFieldTags?: string[];
  stagedObjectKey: string;
  submissionDocumentKey?: string;
  submissionId?: string;
  workspaceLeaseId?: string;
  workspaceDocumentKey?: string;
  workspaceObjectKey?: string;
}

export interface OperationCompletion {
  cleanupObjectKeys: string[];
}
export interface CallbackPayload {
  key?: unknown;
  status?: unknown;
  url?: unknown;
  userdata?: unknown;
}

export function operationMetadata(value: unknown): OperationMetadata {
  const metadata = asRecord(value, "Operation metadata is invalid");
  let editorOptions;
  try {
    editorOptions = spreadsheetEditorSaveOptions(metadata);
  } catch {
    return fail(
      500,
      "invalid_operation",
      "Operation editor-save metadata is invalid"
    );
  }
  const {
    action,
    callbackEmptyFieldTags,
    cleanupObjectKeys,
    finalObjectKey,
    formId,
    nativeDocumentStaged,
    serverHeldFieldTags,
    stagedObjectKey,
    workspaceDocumentKey,
    workspaceObjectKey,
  } = metadata;
  if (
    (action !== "save-template" &&
      action !== "publish" &&
      action !== "save-draft" &&
      action !== "submit" &&
      action !== "save-correction" &&
      action !== "save-correction-workspace") ||
    typeof formId !== "string" ||
    typeof stagedObjectKey !== "string" ||
    typeof finalObjectKey !== "string" ||
    (editorOptions &&
      (action !== "save-template" || metadata.documentKind !== "xlsx")) ||
    (nativeDocumentStaged !== undefined &&
      typeof nativeDocumentStaged !== "boolean") ||
    (callbackEmptyFieldTags !== undefined &&
      (!Array.isArray(callbackEmptyFieldTags) ||
        callbackEmptyFieldTags.some((tag) => typeof tag !== "string"))) ||
    (serverHeldFieldTags !== undefined &&
      (!Array.isArray(serverHeldFieldTags) ||
        serverHeldFieldTags.some((tag) => typeof tag !== "string"))) ||
    (cleanupObjectKeys !== undefined &&
      (!Array.isArray(cleanupObjectKeys) ||
        cleanupObjectKeys.some((key) => typeof key !== "string"))) ||
    (metadata.correctionStartSnapshotId !== undefined &&
      metadata.correctionStartSnapshotId !== null &&
      typeof metadata.correctionStartSnapshotId !== "string") ||
    (metadata.workspaceLeaseId !== undefined &&
      !pdmsSelectionSchema.shape.leaseId.safeParse(metadata.workspaceLeaseId)
        .success) ||
    (metadata.nativeCaptureLeaseId !== undefined &&
      !pdmsSelectionSchema.shape.leaseId.safeParse(
        metadata.nativeCaptureLeaseId
      ).success) ||
    (workspaceDocumentKey !== undefined &&
      typeof workspaceDocumentKey !== "string") ||
    (workspaceObjectKey !== undefined &&
      typeof workspaceObjectKey !== "string") ||
    (metadata.documentServerKey !== undefined &&
      !isDocumentServerKey(metadata.documentServerKey))
  ) {
    fail(500, "invalid_operation", "Operation metadata is invalid");
  }
  if (
    (metadata.pdmsSelection !== undefined &&
      !pdmsSelectionSchema.safeParse(metadata.pdmsSelection).success) ||
    (metadata.pdmsCatalogSessionId !== undefined &&
      typeof metadata.pdmsCatalogSessionId !== "string")
  ) {
    fail(500, "invalid_operation", "Operation picker metadata is invalid");
  }
  return metadata as unknown as OperationMetadata;
}

export function operationDocumentServerKey(operation: {
  documentKey: string | null;
  metadata: unknown;
}): string {
  const metadata = operation.metadata;
  if (
    metadata &&
    typeof metadata === "object" &&
    !Array.isArray(metadata) &&
    "documentKind" in metadata &&
    metadata.documentKind === "xlsx"
  ) {
    const key =
      "documentServerKey" in metadata ? metadata.documentServerKey : undefined;
    if (!isDocumentServerKey(key)) {
      fail(
        500,
        "invalid_operation",
        "The signed native editor opening is unavailable"
      );
    }
    return key;
  }
  if (!operation.documentKey) {
    fail(500, "invalid_operation", "Operation has no document key");
  }
  return operation.documentKey;
}
