import { prisma, OperationStatus } from "@onlyoffice/db";
// oxlint-disable func-style prefer-destructuring no-await-in-loop no-use-before-define no-nested-ternary complexity no-shadow -- Route modules keep declaration order and sequential persistence invariants.
import type { Elysia } from "elysia";

import { registerSpreadsheetBuilderRoutes } from "../documents/spreadsheets/engine";
import { spreadsheetExportSnapshot } from "../documents/spreadsheets/export-snapshot";
import { protectSpreadsheet } from "../documents/spreadsheets/protection";
import { uploadPocGuid } from "../documents/spreadsheets/upload-poc-preview";
import {
  readSpreadsheetWorkbook,
  XLSX_CONTENT_TYPE,
} from "../documents/spreadsheets/workbook";
import { spreadsheetContractForTemplate } from "../forms/spreadsheet-fields";
import { fail } from "../http/errors";
import { readJsonRecord } from "../http/input";
import { corsOrigin } from "../http/origins";
import {
  verifyDocumentAccessToken,
  verifyEditableSpreadsheetToken,
  verifyOnlyOfficeAuthorization,
  verifySavedSpreadsheetToken,
  pluginGuid,
  pdmsPopupGuid,
  attachmentCategoryPopupGuid,
  callbackClaim,
} from "../onlyoffice";
import { maxCallbackBodyBytes, finalizeCallback } from "../operations/callback";
import {
  updateOperationFailed,
  operationDocumentKey,
  consumeCallbackClaim,
} from "../operations/lifecycle";
import type { CallbackPayload } from "../operations/model";
import {
  isReportableOperationError,
  operationDocumentServerKey,
} from "../operations/model";
import { cleanupTerminalOperationObjects } from "../operations/object-cleanup";
import { SpreadsheetValidationError } from "../operations/spreadsheet-document";
import {
  uploadPocIndexResponse,
  uploadPocScriptResponse,
  pluginIndexResponse,
  pluginOrigins,
  pluginScriptResponse,
  pluginSettingsIconResponse,
  pdmsPopupIndexResponse,
  pdmsPopupScriptResponse,
  attachmentCategoryPopupIndexResponse,
  attachmentCategoryPopupScriptResponse,
} from "../plugin-assets";
import {
  hasSpreadsheetAttachments,
  spreadsheetAttachmentSlots,
} from "../responses/attachment-data";
import { rewriteSpreadsheetAttachmentLinks } from "../responses/attachment-projection";
import { nativePdfDocument } from "../responses/native-document";
import { responseSpreadsheetExport } from "../responses/spreadsheet-document";
import {
  DOCX_CONTENT_TYPE,
  objectExists,
  streamObject,
  readObject,
} from "../storage";
import type { RouteDependencies } from "./dependencies";

export function registerOnlyOfficeRoutes(
  app: Elysia,
  dependencies: Pick<
    RouteDependencies,
    "allowedCallbackOrigins" | "callbackMaximumBytes"
  >
): void {
  const { allowedCallbackOrigins, callbackMaximumBytes } = dependencies;
  registerSpreadsheetBuilderRoutes(app);
  app
    .get("/onlyoffice/document/:key", async ({ request, params, query }) => {
      const { key } = params;
      const token = typeof query.token === "string" ? query.token : "";
      const snapshot =
        query.readonly === "1" ? verifySavedSpreadsheetToken(token, key) : null;
      const editableObjectKey =
        query.editable === "1"
          ? verifyEditableSpreadsheetToken(token, key)
          : null;
      if (
        !(query.readonly === "1"
          ? snapshot
          : query.editable === "1"
            ? editableObjectKey
            : verifyDocumentAccessToken(token, key)) ||
        !verifyOnlyOfficeAuthorization(request.headers.get("authorization"), {
          url: request.url,
        })
      ) {
        fail(
          401,
          "unauthorized",
          "Document access token is invalid or expired"
        );
      }
      if (snapshot) {
        if (!(await objectExists(snapshot.objectKey))) {
          fail(404, "not_found", "Document was not found");
        }
        return new Response(
          await responseSpreadsheetExport(
            await readObject(snapshot.objectKey),
            snapshot.publishedTemplateId
          ),
          {
            headers: {
              "Cache-Control": "no-store",
              "Content-Type": XLSX_CONTENT_TYPE,
            },
          }
        );
      }
      const exportSnapshot = spreadsheetExportSnapshot(key);
      if (exportSnapshot) {
        return new Response(exportSnapshot, {
          headers: {
            "Cache-Control": "no-store",
            "Content-Type": XLSX_CONTENT_TYPE,
          },
        });
      }
      const objectKey = editableObjectKey ?? (await operationDocumentKey(key));
      if (!objectKey || !(await objectExists(objectKey))) {
        fail(404, "not_found", "Document was not found");
      }
      if (query.pdf === "1" && !objectKey.endsWith(".xlsx")) {
        return new Response(await nativePdfDocument(key), {
          headers: { "Content-Type": DOCX_CONTENT_TYPE },
        });
      }
      const workspace = await prisma.editorLease.findFirst({
        select: { targetId: true },
        where: { targetType: "correction", workspaceDocumentKey: key },
      });
      const response = await prisma.response.findFirst({
        select: {
          form: { select: { documentKind: true } },
          prefillSnapshot: { select: { lockedFields: true } },
          publishedTemplateId: true,
        },
        where: workspace
          ? { id: workspace.targetId }
          : { draftDocumentKey: key },
      });
      if (response?.form.documentKind === "xlsx") {
        const bytes = await readObject(objectKey);
        const workbook = readSpreadsheetWorkbook(bytes);
        const contract = await spreadsheetContractForTemplate(
          response.publishedTemplateId,
          workbook
        );
        const editableBytes =
          !workspace && hasSpreadsheetAttachments(contract)
            ? rewriteSpreadsheetAttachmentLinks(
                bytes,
                workbook,
                new Map(
                  [...spreadsheetAttachmentSlots(contract)].map(
                    ({ address }) => [address, ""]
                  )
                )
              )
            : bytes;
        const lockedFields = (response.prefillSnapshot?.lockedFields ??
          {}) as Record<string, unknown>;
        return new Response(
          protectSpreadsheet(
            editableBytes,
            contract,
            new Set(
              workspace
                ? []
                : Object.keys(lockedFields).filter(
                    (field) => lockedFields[field] === true
                  )
            )
          ),
          {
            headers: {
              "Cache-Control": "no-store",
              "Content-Type": XLSX_CONTENT_TYPE,
            },
          }
        );
      }
      return new Response(streamObject(objectKey), {
        headers: {
          "Content-Type": objectKey.endsWith(".xlsx")
            ? XLSX_CONTENT_TYPE
            : DOCX_CONTENT_TYPE,
        },
      });
    })
    .get("/onlyoffice-plugin/config.json", ({ request, set }) => {
      const origin = request.headers.get("origin");
      if (origin && !pluginOrigins.has(origin)) {
        fail(403, "forbidden_origin", "Origin is not allowed");
      }
      if (origin && origin !== corsOrigin) {
        set.headers["Access-Control-Allow-Origin"] = origin;
        set.headers.Vary = "Origin";
      }
      return {
        guid: pluginGuid,
        name: "ตั้งค่าฟิลด์",
        variations: [
          {
            EditorsSupport: ["word", "cell"],
            buttons: [],
            description: "แผงตั้งค่าฟิลด์สำหรับแบบฟอร์ม",
            events: [
              "onToolbarMenuClick",
              "onDocumentContentReady",
              "onChangeContentControl",
              "onTargetPositionChanged",
            ],
            icons:
              "resources/%theme-type%(light|dark)/settings.%extension%(svg)",
            initData: "",
            initDataType: "none",
            initOnSelectionChanged: true,
            isActivated: true,
            isInsideMode: false,
            isModal: false,
            isViewer: false,
            isVisual: true,
            type: "panelRight",
            url: "index.html",
          },
        ],
        version: "2.1.0",
      };
    })
    .get("/onlyoffice-plugin/pdms-project/config.json", ({ request, set }) => {
      const origin = request.headers.get("origin");
      if (origin && !pluginOrigins.has(origin)) {
        fail(403, "forbidden_origin", "Origin is not allowed");
      }
      if (origin && origin !== corsOrigin) {
        set.headers["Access-Control-Allow-Origin"] = origin;
        set.headers.Vary = "Origin";
      }
      return {
        guid: pdmsPopupGuid,
        name: "เลือกชื่อโครงการ PDMS",
        variations: [
          {
            EditorsSupport: ["cell"],
            buttons: [],
            description: "เลือกรายการข้างเซลล์โครงการ",
            initData: "",
            initDataType: "none",
            initOnSelectionChanged: true,
            isViewer: false,
            type: "background",
            url: "index.html",
          },
        ],
        version: "1.0.0",
      };
    })
    .get("/onlyoffice-plugin/pdms-project/index.html", pdmsPopupIndexResponse)
    .get("/onlyoffice-plugin/pdms-project/popup.js", pdmsPopupScriptResponse)
    .get(
      "/onlyoffice-plugin/attachment-category/config.json",
      ({ request, set }) => {
        const origin = request.headers.get("origin");
        if (origin && !pluginOrigins.has(origin)) {
          fail(403, "forbidden_origin", "Origin is not allowed");
        }
        if (origin && origin !== corsOrigin) {
          set.headers["Access-Control-Allow-Origin"] = origin;
          set.headers.Vary = "Origin";
        }
        return {
          guid: attachmentCategoryPopupGuid,
          name: "เลือกหมวดหมู่จัดเก็บเอกสาร",
          variations: [
            {
              EditorsSupport: ["cell"],
              buttons: [],
              description: "เลือกหมวดหมู่จัดเก็บเอกสารแนบ",
              initData: "",
              initDataType: "none",
              initOnSelectionChanged: false,
              isActivated: true,
              isViewer: false,
              type: "background",
              url: "index.html",
            },
          ],
          version: "1.0.0",
        };
      }
    )
    .get(
      "/onlyoffice-plugin/attachment-category/index.html",
      attachmentCategoryPopupIndexResponse
    )
    .get(
      "/onlyoffice-plugin/attachment-category/popup.js",
      attachmentCategoryPopupScriptResponse
    )
    .get("/onlyoffice-plugin/upload-poc/config.json", ({ request, set }) => {
      const origin = request.headers.get("origin");
      if (origin && !pluginOrigins.has(origin)) {
        fail(403, "forbidden_origin", "Origin is not allowed");
      }
      if (origin && origin !== corsOrigin) {
        set.headers["Access-Control-Allow-Origin"] = origin;
        set.headers.Vary = "Origin";
      }
      return {
        guid: uploadPocGuid,
        name: "แนบไฟล์",
        variations: [
          {
            EditorsSupport: ["cell"],
            buttons: [{ primary: true, text: "บันทึก" }, { text: "ยกเลิก" }],
            description: "เลือกไฟล์ไว้ในหน้านี้ ยังไม่อัปโหลด",
            initData: "",
            initDataType: "ole",
            isUpdateOleOnResize: false,
            isVisual: true,
            size: [460, 360],
            type: "window",
            url: "index.html",
          },
        ],
        version: "0.3.0",
      };
    })
    .get("/onlyoffice-plugin/upload-poc/index.html", uploadPocIndexResponse)
    .get("/onlyoffice-plugin/upload-poc/picker.js", uploadPocScriptResponse)
    .get("/onlyoffice-plugin", pluginIndexResponse)
    .get("/onlyoffice-plugin/", pluginIndexResponse)
    .get("/onlyoffice-plugin/index.html", pluginIndexResponse)
    .get("/onlyoffice-plugin/plugin.js", pluginScriptResponse)
    .get("/onlyoffice-plugin/resources/light/settings.svg", () =>
      pluginSettingsIconResponse("light")
    )
    .get("/onlyoffice-plugin/resources/dark/settings.svg", () =>
      pluginSettingsIconResponse("dark")
    )
    .post(
      "/onlyoffice/callback",
      async ({ request }) => {
        const payload = await readJsonRecord(request, maxCallbackBodyBytes);
        if (
          !verifyOnlyOfficeAuthorization(
            request.headers.get("authorization"),
            payload
          )
        ) {
          fail(401, "invalid_onlyoffice_token", "OnlyOffice token is invalid");
        }
        const status =
          typeof payload.status === "number"
            ? payload.status
            : Number(payload.status);
        if (status !== 6 && status !== 7) {
          return { error: 0 };
        }
        if (typeof payload.userdata !== "string") {
          return { error: 1 };
        }
        const claim = callbackClaim(payload.userdata);
        if (!claim) {
          return { error: 1 };
        }
        const operation = await prisma.operation.findUnique({
          where: { id: claim.operationId },
        });
        if (
          !operation ||
          claim.documentKey !== operation.documentKey ||
          claim.operationType !== operation.type ||
          typeof payload.key !== "string" ||
          claim.documentServerKey !== operationDocumentServerKey(operation) ||
          payload.key !== claim.documentServerKey
        ) {
          return { error: 1 };
        }
        const consumption = await consumeCallbackClaim(
          operation.id,
          payload.userdata
        );
        if (consumption === "invalid") {
          return { error: 1 };
        }
        if (
          consumption === "replayed" ||
          operation.status === OperationStatus.completed ||
          operation.status === OperationStatus.failed
        ) {
          if (
            operation.status === OperationStatus.completed ||
            operation.status === OperationStatus.failed
          ) {
            await cleanupTerminalOperationObjects(operation);
          }
          return { error: 0 };
        }
        if (status === 7) {
          await updateOperationFailed(
            operation.id,
            "onlyoffice_document_error"
          );
          return { error: 0 };
        }
        try {
          await finalizeCallback(
            operation.id,
            payload as unknown as CallbackPayload,
            undefined,
            allowedCallbackOrigins,
            callbackMaximumBytes
          );
          return { error: 0 };
        } catch (error) {
          const reported = isReportableOperationError(error);
          await updateOperationFailed(
            operation.id,
            reported ? error.code : "callback_processing_failed",
            undefined,
            reported
              ? { errorMessage: error.message }
              : error instanceof SpreadsheetValidationError
                ? {
                    errorMessage: "ตรวจสอบช่องกรอกที่ระบุก่อนส่งคำตอบ",
                    validationErrors: error.errors,
                  }
                : undefined
          );
          // Validation is a completed application decision. Acknowledge receipt
          // so ONLYOFFICE does not replay this failed action's cached userdata
          // for the next force-save; the operation still reports failure.
          return {
            error:
              error instanceof SpreadsheetValidationError ||
              (reported && error.code !== "invalid_template")
                ? 0
                : 1,
          };
        }
      },
      { parse: "none" }
    );
}
