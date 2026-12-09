// oxlint-disable prefer-await-to-callbacks unicorn/no-await-expression-member no-empty-function -- Exercise transaction callbacks and HTTP responses with no-op infrastructure in an isolated subprocess.
// No database or object storage is connected.
import { mock } from "bun:test";
import assert from "node:assert/strict";

import { Elysia } from "elysia";

import type { Operation } from "../../src/model-types";

const operation = {
  actorId: "user-id",
  correctionId: null,
  createdAt: new Date(),
  documentKey: "draft-key",
  errorCode: null,
  formId: "form-id",
  id: crypto.randomUUID(),
  metadata: {
    action: "submit",
    documentKind: "xlsx",
    documentServerKey: `folio-xlsx-${"a".repeat(64)}`,
    finalObjectKey: "final.xlsx",
    formId: "form-id",
    responseId: "response-id",
    stagedObjectKey: "staged.xlsx",
  },
  ownerUserId: "user-id",
  responseId: "response-id",
  result: null,
  stagingObjectKey: null,
  status: "processing",
  submissionId: null,
  targetId: "response-id",
  targetType: "response",
  type: "submit_response",
  updatedAt: new Date(),
} satisfies Operation;
let callbackError: Error | undefined;
let consumed = false;
let canonicalReads = 0;
let currentObjectKey: string | null = "current-canonical.xlsx";
let missingPriorCapture = false;
let finalized: unknown[] = [];
let finished = Promise.withResolvers<undefined>();
let failureFinished = Promise.withResolvers<undefined>();
const failureDetails: unknown[][] = [];
class ValidationError extends Error {
  override name = "ValidationError";
  errors = [{ address: "U2", message: "Required field: name (U2)" }];
}
mock.module("@onlyoffice/db", () => ({
  FieldType: {
    checkbox: "checkbox",
    date: "date",
    picture: "picture",
    text: "text",
  },
  OperationStatus: {
    completed: "completed",
    failed: "failed",
    pending: "pending",
    processing: "processing",
  },
  prisma: {
    $transaction: (callback: (tx: unknown) => unknown) =>
      callback({
        callbackClaim: { create: () => Promise.resolve({}) },
        operation: { updateMany: () => Promise.resolve({ count: 1 }) },
      }),
    operation: {
      findFirst: () =>
        Promise.resolve(
          missingPriorCapture ? { ...operation, status: "failed" } : null
        ),
      findUnique: () => Promise.resolve(operation),
    },
  },
}));
mock.module("../../src/http/input", () => ({
  asRecord: (value: unknown) => value,
  jsonRecord: (value: unknown) => value,
  readJsonRecord: (request: Request) => request.json(),
}));
mock.module("../../src/documents/spreadsheets/engine", () => ({
  registerSpreadsheetBuilderRoutes: () => {},
}));
mock.module("../../src/documents/spreadsheets/export-snapshot", () => ({
  spreadsheetExportSnapshot: () => assert.fail("Unexpected export"),
}));
mock.module("../../src/documents/spreadsheets/protection", () => ({
  protectSpreadsheet: () => assert.fail("Unexpected protection"),
  spreadsheetInputRanges: () => assert.fail("Unexpected range lookup"),
}));
mock.module("../../src/forms/spreadsheet-fields", () => ({
  spreadsheetContractForTemplate: () =>
    assert.fail("Unexpected contract lookup"),
}));
mock.module("../../src/responses/spreadsheet-document", () => ({
  responseSpreadsheetExport: () => assert.fail("Unexpected response export"),
}));
mock.module("../../src/documents/spreadsheets/workbook", () => ({
  XLSX_CONTENT_TYPE: "application/octet-stream",
  readSpreadsheetWorkbook: () => assert.fail("Unexpected workbook read"),
}));
mock.module("../../src/operations/spreadsheet-document", () => ({
  SpreadsheetValidationError: ValidationError,
}));
mock.module("../../src/responses/native-document", () => ({
  nativePdfDocument: () => Promise.resolve(new Uint8Array()),
}));
mock.module("../../src/operations/object-cleanup", () => ({
  cleanupTerminalOperationObjects: () => Promise.resolve(),
  nativeCaptureKey: () => null,
}));
mock.module("../../src/storage", () => ({
  DOCX_CONTENT_TYPE: "application/octet-stream",
  objectExists: () => Promise.resolve(true),
  readObject: () => {
    canonicalReads += 1;
    return Promise.resolve(new Uint8Array([1]));
  },
  streamObject: () => new Uint8Array(),
}));
mock.module("../../src/operations/lifecycle", () => ({
  callbackClaimLifetimeSeconds: 300,
  consumeCallbackClaim: () => {
    consumed = true;
    return Promise.resolve("claimed");
  },
  operationDocumentKey: () => Promise.resolve(currentObjectKey),
  updateOperationFailed: (...args: unknown[]) => {
    failureDetails.push(args);
    failureFinished.resolve();
    return Promise.resolve(true);
  },
}));
mock.module("../../src/operations/callback", () => ({
  finalizeCallback: (...args: unknown[]) => {
    if (callbackError) {
      return Promise.reject(callbackError);
    }
    finalized = args;
    finished.resolve();
    return Promise.resolve();
  },
  maxCallbackBodyBytes: 65_536,
}));
const {
  createOnlyOfficeClient,
  createOnlyOfficeAuthorization,
  createCallbackUserdata,
} = await import("../../src/onlyoffice");
const { registerOnlyOfficeRoutes } =
  await import("../../src/routes/onlyoffice");
const { launchForceSave } = await import("../../src/operations/force-save");
const app = new Elysia();
registerOnlyOfficeRoutes(app, {
  allowedCallbackOrigins: new Set(),
  callbackMaximumBytes: 1024,
});
const postCallback = () => {
  const payload = {
    key: operation.metadata.documentServerKey,
    status: 6,
    userdata: createCallbackUserdata({
      documentKey: operation.documentKey,
      documentServerKey: operation.metadata.documentServerKey,
      operationId: operation.id,
      operationType: "submit_response",
    }),
  };
  return app.handle(
    new Request("http://localhost/onlyoffice/callback", {
      body: JSON.stringify(payload),
      headers: { Authorization: createOnlyOfficeAuthorization(payload) },
      method: "POST",
    })
  );
};
const validationError = new ValidationError();
callbackError = validationError;
assert.deepEqual(await (await postCallback()).json(), { error: 0 });
assert.ok(consumed);
assert.equal(failureDetails[0]?.[1], "callback_processing_failed");
assert.deepEqual(failureDetails[0]?.[3], {
  errorMessage: "ยังไม่ได้บันทึก กรุณาตรวจสอบช่องกรอกที่ระบุ",
  validationErrors: validationError.errors,
});
callbackError = new Error("storage unavailable");
assert.deepEqual(await (await postCallback()).json(), { error: 1 });
callbackError = undefined;

const cachedUrl = "http://onlyoffice/cache/latest.xlsx";
const client = (body: unknown) =>
  createOnlyOfficeClient({
    fetch: Object.assign(() => Promise.resolve(Response.json(body)), {
      preconnect: () => {},
    }),
    internalUrl: "http://onlyoffice",
  });
assert.equal(await client({ error: 0 }).forceSave("key", "userdata"), true);
assert.equal(await client({ error: 4 }).forceSave("key", "userdata"), false);
assert.deepEqual(
  await client({ error: 4, url: cachedUrl }).forceSave("key", "userdata"),
  { url: cachedUrl }
);
await assert.rejects(
  client({ error: 4, url: "https://attacker.example/file.xlsx" }).forceSave(
    "key",
    "userdata"
  ),
  /disallowed/u
);
await assert.rejects(
  client({ error: 6 }).forceSave("key", "userdata"),
  /failed/u
);

const allowed = new Set(["http://onlyoffice"]);
launchForceSave(operation, client({ error: 4, url: cachedUrl }), allowed);
await finished.promise;
assert.equal(canonicalReads, 0);
assert.deepEqual(finalized, [
  operation.id,
  { key: operation.metadata.documentServerKey, status: 6, url: cachedUrl },
  undefined,
  allowed,
  undefined,
  undefined,
  false,
]);
finished = Promise.withResolvers<undefined>();
launchForceSave(operation, client({ error: 4 }), allowed);
await finished.promise;
assert.equal(canonicalReads, 1);
assert.deepEqual(finalized, [
  operation.id,
  { key: operation.metadata.documentServerKey, status: 6 },
  new Uint8Array([1]),
  allowed,
  undefined,
  undefined,
  false,
]);

// An unchanged report cannot borrow a canonical file once the opening has rotated.
finalized = [];
currentObjectKey = null;
failureFinished = Promise.withResolvers<undefined>();
launchForceSave(operation, client({ error: 4 }), allowed);
await failureFinished.promise;
assert.equal(failureDetails.at(-1)?.[1], "callback_document_unavailable");
assert.equal(canonicalReads, 1);
assert.deepEqual(finalized, []);

// An active opening with unproven failed native capture is a distinct retry case.
currentObjectKey = "current-canonical.xlsx";
missingPriorCapture = true;
failureFinished = Promise.withResolvers<undefined>();
launchForceSave(operation, client({ error: 4 }), allowed);
await failureFinished.promise;
assert.equal(failureDetails.at(-1)?.[1], "document_save_failed");
assert.equal(canonicalReads, 1);
assert.deepEqual(finalized, []);
console.log("force-save recovery passed");
