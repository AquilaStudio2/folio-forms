// Isolated process: no database or object storage is connected by this harness.
import { mock } from "bun:test";
import assert from "node:assert/strict";

import {
  spreadsheetColumnAnchor,
  spreadsheetTableColumnsAnchor,
} from "../../src/documents/spreadsheets/columns";
import { spreadsheetBindingSchema } from "../../src/documents/spreadsheets/contract";
import {
  overlaySpreadsheetPictures,
  readSpreadsheetPictures,
  synchronizeSpreadsheetPictureAnchors,
} from "../../src/documents/spreadsheets/pictures";
import { protectSpreadsheet } from "../../src/documents/spreadsheets/protection";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "../../src/documents/spreadsheets/workbook";
import type {
  spreadsheetDraftFieldData as DraftFieldData,
  spreadsheetManifestFieldData as ManifestFieldData,
} from "../../src/forms/spreadsheet-fields";
import type { OperationMetadata } from "../../src/operations/model";
import {
  descendants,
  workbookXml,
} from "../spreadsheet-runtime/runtime-fixture";
import { fixtureBindings, fixtureWorkbook, mutatePart } from "./fixture";

const bindings = fixtureBindings();
const raw = fixtureWorkbook();
const state = resolveSpreadsheetContract(
  bindings,
  readSpreadsheetWorkbook(raw)
);
const base = protectSpreadsheet(raw, state);
let output: Uint8Array | undefined;
let savedBase = base;
const publishedBase: { bytes?: Uint8Array } = {};
let calls = 0;
let workerInput: Uint8Array | undefined;
let workerOptions: Record<string, unknown> = {};
let lockAgency = false;
const pickerDocumentKey = "picker-document";
const pickerLeaseId = "845694c8-54af-4711-8f24-81a2b7e45daf";
const pickerSessionId = "8fab94c8-4deb-44af-9f24-81b2b7e45daf";
const pickerSession = {
  actorId: "picker-user",
  documentKey: pickerDocumentKey,
  formId: "form",
  leaseId: pickerLeaseId,
  names: ["Replacement project"],
  status: "ready",
  targetId: "response",
  targetType: "response",
};
const form = {
  documentKind: "xlsx",
  templateDraft: {
    bindingRevision: 2,
    contentHash: null,
    id: "draft",
    objectKey: "trusted.xlsx",
  },
};
let draftRows: ReturnType<typeof DraftFieldData> = [];
let manifestRows: ReturnType<typeof ManifestFieldData> = [];
mock.module("@onlyoffice/db", () => ({
  FieldType: {
    checkbox: "checkbox",
    date: "date",
    dropdown: "dropdown",
    number: "number",
    picture: "picture",
    table: "table",
    text: "text",
  },
  Prisma: { DbNull: null },
  prisma: {
    draftFieldRule: { findMany: () => Promise.resolve(draftRows) },
    editorLease: {
      findFirst: () =>
        Promise.resolve({
          workspaceDocumentKey: "correction-workspace",
          workspaceObjectKey: "trusted.xlsx",
        }),
    },
    fieldManifest: {
      findUnique: () =>
        Promise.resolve({
          fields: manifestRows,
          publishedTemplate: { prefillConfiguration: null },
        }),
    },
    form: { findUnique: () => Promise.resolve(form) },
    pdmsProjectCatalogSession: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === pickerSessionId ? pickerSession : null),
    },
    publishedTemplate: {
      findUnique: () => Promise.resolve({ objectKey: "published.xlsx" }),
    },
    response: {
      findUnique: () =>
        Promise.resolve({
          draftDocumentKey: pickerDocumentKey,
          draftObjectKey: "trusted.xlsx",
          id: "response",
          prefillSnapshot: { lockedFields: lockAgency ? { agency: true } : {} },
          publishedTemplateId: "published",
          status: "submitted",
        }),
    },
  },
}));
mock.module("@onlyoffice/env/server", () => ({
  env: {
    BETTER_AUTH_SECRET: "spreadsheet-operations-test-only-auth-secret",
    BETTER_AUTH_URL: "http://application.test",
    EDITOR_CAPABILITY_SECRET: "spreadsheet-operations-test-only-editor-secret",
    ONLYOFFICE_JWT_SECRET: "spreadsheet-operations-test-only-jwt-secret",
    PREFILL_HANDOFF_SECRET: "spreadsheet-operations-test-only-handoff-secret",
  },
}));
mock.module("../../src/storage", () => ({
  DOCX_CONTENT_TYPE:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  deleteObject: () => {
    throw new Error("Unexpected storage delete");
  },
  objectExists: () => {
    throw new Error("Unexpected storage existence check");
  },
  objectKey: () => {
    throw new Error("Unexpected object allocation");
  },
  putObject: () => {
    throw new Error("Unexpected storage write");
  },
  readObject: (key: string) => {
    if (key === "published.xlsx") {
      return Promise.resolve(publishedBase.bytes ?? savedBase);
    }
    assert.equal(key, "trusted.xlsx");
    return Promise.resolve(savedBase);
  },
  streamObject: () => {
    throw new Error("Unexpected storage stream");
  },
}));
mock.module("../../src/documents/spreadsheets/engine", () => ({
  processSpreadsheet: (input: Uint8Array, options: Record<string, unknown>) => {
    calls += 1;
    workerInput = input;
    workerOptions = options;
    return Promise.resolve({ workbook: output ?? input });
  },
}));
// Load after storage and environment mocks are registered.
const uploadPoc = await import("../../src/documents/spreadsheets/upload-poc");
let stubNativeAttachmentButtons = false;
const validateNativeButtons = uploadPoc.validateSpreadsheetAttachmentButtons;
mock.module("../../src/documents/spreadsheets/upload-poc", () => ({
  ...uploadPoc,
  validateSpreadsheetAttachmentButtons: (
    ...args: Parameters<typeof validateNativeButtons>
  ) => {
    if (!stubNativeAttachmentButtons) {
      validateNativeButtons(...args);
    }
  },
}));
const { spreadsheetDraftFieldData, spreadsheetManifestFieldData } =
  await import("../../src/forms/spreadsheet-fields");
draftRows = spreadsheetDraftFieldData(bindings);
manifestRows = spreadsheetManifestFieldData(bindings);
const { prepareSpreadsheetOperation: prepare, SpreadsheetValidationError } =
  await import("../../src/operations/spreadsheet-document");
const prepareSpreadsheetOperation = (
  metadata: OperationMetadata,
  snapshot: Uint8Array,
  heartbeat: () => Promise<unknown>,
  prepareAttachments?: Parameters<typeof prepare>[4]
) =>
  prepare(
    metadata,
    metadata.workspaceDocumentKey ?? pickerDocumentKey,
    snapshot,
    heartbeat,
    prepareAttachments
  );
const metadata = (action: OperationMetadata["action"]): OperationMetadata => ({
  action,
  bindingRevision: 2,
  finalObjectKey: "final",
  formId: "form",
  responseId: "response",
  stagedObjectKey: "staged",
  ...(action === "save-correction" || action === "save-correction-workspace"
    ? {
        workspaceDocumentKey: "correction-workspace",
        workspaceLeaseId: "fixture-lease",
        workspaceObjectKey: "trusted.xlsx",
      }
    : {}),
});
const templateMetadata = (
  action: "save-template" | "publish",
  candidate = bindings,
  revision = 2
): OperationMetadata => ({
  ...metadata(action),
  xlsxDraft: {
    baseContentHash: null,
    baseObjectKey: form.templateDraft.objectKey,
    bindings: candidate,
    checkpoint: crypto.randomUUID(),
    revision,
    version: 1,
  },
});
const trackedTemplateCapture = (bytes: Uint8Array) =>
  mutatePart(bytes, "xl/workbook.xml", (xml) =>
    xml.replace(
      "</definedNames>",
      `${[
        [spreadsheetTableColumnsAnchor("folio_table"), "$A$4:$D$8"],
        [spreadsheetColumnAnchor("folio_quantity"), "$A$4:$A$8"],
        [spreadsheetColumnAnchor("folio_active"), "$B$4:$B$8"],
        [spreadsheetColumnAnchor("folio_note"), "$C$4:$C$8"],
        [spreadsheetColumnAnchor("folio_total"), "$D$4:$D$8"],
      ]
        .map(
          ([name, address]) =>
            `<definedName name="${name}">'Form'!${address}</definedName>`
        )
        .join("")}</definedNames>`
    )
  );
const heartbeat = () => Promise.resolve();

// Load response validators only after the fixture's infrastructure mocks.
const { changedResponseData, manifestFieldValueMatches } =
  await import("../../src/responses/data");
const dateBindings = spreadsheetBindingSchema.parse({
  ...bindings,
  table: {
    ...bindings.table,
    columns: bindings.table?.columns.map((column) =>
      column.key === "note" ? { ...column, type: "date" } : column
    ),
  },
});
assert.deepEqual(
  changedResponseData(
    {
      activities: [{ note: "2024-02-29" }],
      agency: "2026-12-08",
      date: "2026-12-08",
    },
    {
      activities: [{ note: "29/02/2567" }],
      agency: "08/12/2569",
      date: "08/12/2569",
    },
    dateBindings
  ),
  { agency: "08/12/2569" }
);
const dateDefinition = { options: null, type: "date" } as const;
assert.equal(
  manifestFieldValueMatches(dateDefinition, "29/02/2567", true),
  true
);
assert.equal(
  manifestFieldValueMatches(dateDefinition, "29/02/2568", true),
  false
);
assert.equal(manifestFieldValueMatches(dateDefinition, "29/02/2567"), false);

const staleOpening = metadata("save-draft");
await assert.rejects(
  prepare(staleOpening, "superseded", base, heartbeat, () => {
    throw new Error("Stale opening reached attachment preparation");
  }),
  /opening is no longer current/u
);
assert.equal(calls, 0);
assert.equal(staleOpening.data, undefined);

// Altered styles are discarded because the server worker receives its trusted base.
const pasted = mutatePart(base, "xl/styles.xml", (xml) =>
  xml.replaceAll('locked="1"', 'locked="0"')
);
const draft = metadata("save-draft");
const canonical = await prepareSpreadsheetOperation(draft, pasted, heartbeat);
assert.ok(workerInput);
assert.equal(
  descendants(workbookXml(workerInput).sheet, "sheetProtection").length,
  0
);
assert.deepEqual(
  workbookXml(workerInput).parse("xl/styles.xml"),
  workbookXml(base).parse("xl/styles.xml")
);
assert.equal(
  descendants(workbookXml(canonical).sheet, "sheetProtection").length,
  1
);
assert.deepEqual(workerOptions.clearRanges, []);
assert.equal(draft.spreadsheetState, undefined);
assert.deepEqual(draft.data, {
  activities: [
    { active: false, note: "First", quantity: 0, total: 0 },
    { active: true, note: "Last", quantity: 4, total: 8 },
  ],
  agency: "Agency",
  date: "01/03/2443",
});

// Legacy invalid cells open unchanged but no response write may pass them through.
savedBase = mutatePart(base, "xl/worksheets/sheet1.xml", (xml) =>
  xml
    .replace(
      /<c r="A4"[^>]*>.*?<\/c>/u,
      '<c r="A4" t="inlineStr"><is><t>invalid</t></is></c>'
    )
    .replace(
      /<c r="D1"[^>]*>.*?<\/c>/u,
      '<c r="D1" t="inlineStr"><is><t>2026-12-08</t></is></c>'
    )
);
const callsBeforeInvalid = calls;
for (const action of [
  "save-draft",
  "submit",
  "save-correction",
  "save-correction-workspace",
] as const) {
  const invalid = metadata(action);
  // oxlint-disable-next-line no-await-in-loop -- Exercise every write action at the persistence boundary.
  await assert.rejects(
    prepareSpreadsheetOperation(invalid, savedBase, heartbeat, () => {
      throw new Error("Invalid values reached attachment preparation");
    }),
    (error: unknown) => {
      assert.ok(error instanceof SpreadsheetValidationError);
      assert.deepEqual(error.errors.map(({ address }) => address).toSorted(), [
        "A4",
        "D1",
      ]);
      return true;
    }
  );
  assert.equal(invalid.data, undefined);
}
assert.equal(calls, callsBeforeInvalid);
const invalidBatch = metadata("save-draft");
invalidBatch.spreadsheetTypedEdits = [
  { fieldId: "folio_date", rowIndex: null, value: "29/02/2568" },
];
await assert.rejects(
  prepareSpreadsheetOperation(invalidBatch, savedBase, heartbeat, () => {
    throw new Error("Invalid date reached attachment preparation");
  }),
  (error: unknown) =>
    error instanceof SpreadsheetValidationError &&
    error.errors.some(({ address }) => address === "A4") &&
    error.errors.some(({ address }) => address === "D1")
);
const repair = metadata("save-draft");
repair.spreadsheetTypedEdits = [
  { fieldId: "folio_date", rowIndex: null, value: "08/12/2569" },
  { fieldId: "folio_quantity", rowIndex: 3, value: 0 },
];
await prepareSpreadsheetOperation(repair, savedBase, heartbeat);
assert.equal(repair.data?.date, "08/12/2569");
savedBase = base;

const changedAgency = mutatePart(base, "xl/worksheets/sheet1.xml", (xml) =>
  xml.replace("Agency", "Changed")
);
lockAgency = true;
const prior = calls;
await assert.rejects(
  prepareSpreadsheetOperation(metadata("save-draft"), changedAgency, heartbeat),
  /protected cell/u
);
assert.equal(calls, prior);
await assert.rejects(
  prepareSpreadsheetOperation(metadata("save-draft"), changedAgency, heartbeat),
  /protected cell/u
);
lockAgency = true;
const lockedDraft = metadata("save-draft");
lockedDraft.spreadsheetTypedEdits = [
  { fieldId: "folio_agency", rowIndex: null, value: "Changed" },
];
await assert.rejects(
  prepareSpreadsheetOperation(lockedDraft, base, heartbeat),
  /locked/u
);
const correction = metadata("save-correction");
correction.submissionId = "submission";
correction.spreadsheetTypedEdits = lockedDraft.spreadsheetTypedEdits;
await prepareSpreadsheetOperation(correction, base, heartbeat);
assert.equal(correction.data?.agency, "Changed");
lockAgency = false;

const badRow = metadata("submit");
badRow.spreadsheetRowChange = { action: "insert", index: 2 };
await assert.rejects(
  prepareSpreadsheetOperation(badRow, base, heartbeat),
  /Invalid spreadsheet row operation/u
);

// Saved named ranges, rather than published coordinates, own response positions.
const shifted = mutatePart(
  mutatePart(raw, "xl/workbook.xml", (xml) =>
    xml
      .replaceAll("$A$1:$B$1", "$A$2:$B$2")
      .replaceAll("$D$1", "$D$2")
      .replaceAll("$A$4:$D$8", "$A$4:$D$9")
  ),
  "xl/worksheets/sheet1.xml",
  (xml) =>
    xml
      .replaceAll('<row r="1">', '<row r="2">')
      .replaceAll('r="A1"', 'r="A2"')
      .replaceAll('r="D1"', 'r="D2"')
      .replaceAll('ref="A1:B1"', 'ref="A2:B2"')
);
const shiftedContract = resolveSpreadsheetContract(
  bindings,
  readSpreadsheetWorkbook(shifted)
);
savedBase = protectSpreadsheet(shifted, shiftedContract);
output = shifted;
await prepareSpreadsheetOperation(metadata("save-draft"), savedBase, heartbeat);
assert.deepEqual(workerOptions.clearRanges, []);
const movedByClient = mutatePart(savedBase, "xl/workbook.xml", (xml) =>
  xml.replaceAll("$A$4:$D$9", "$A$4:$D$10")
);
const callsBeforeRelocation = calls;
await assert.rejects(
  prepareSpreadsheetOperation(metadata("save-draft"), movedByClient, heartbeat),
  /field position was changed/u
);
assert.equal(calls, callsBeforeRelocation);
savedBase = base;
output = undefined;

// Saving a Template Draft retains native content and unfinished mappings,
// without starting a publication worker or rejecting incomplete table setup.
const { table } = bindings;
assert.ok(table);
const oldColumns = table.columns;
table.columns = [];
draftRows = spreadsheetDraftFieldData(bindings);
const callsBeforeSave = calls;
const incompleteDraft = readSpreadsheetWorkbook(
  await prepareSpreadsheetOperation(
    templateMetadata("save-template"),
    raw,
    heartbeat
  )
);
const originalDraft = readSpreadsheetWorkbook(raw);
assert.deepEqual(incompleteDraft.cells, originalDraft.cells);
assert.deepEqual(incompleteDraft.names, originalDraft.names);
assert.equal(calls, callsBeforeSave);
await assert.rejects(
  prepareSpreadsheetOperation(templateMetadata("publish"), raw, heartbeat),
  /คอลัมน์/u
);
table.columns = oldColumns;
draftRows = spreadsheetDraftFieldData(bindings);
const missing = mutatePart(raw, "xl/workbook.xml", (xml) =>
  xml.replace('name="folio_body"', 'name="other_body"')
);
await assert.rejects(
  prepareSpreadsheetOperation(templateMetadata("publish"), missing, heartbeat),
  /Missing field binding/u
);

const stale = templateMetadata("publish", bindings, 1);
await assert.rejects(
  prepareSpreadsheetOperation(stale, base, heartbeat),
  /configuration changed/u
);
const published = templateMetadata("publish");
const publishedBytes = await prepareSpreadsheetOperation(
  published,
  trackedTemplateCapture(base),
  heartbeat
);
assert.equal(
  descendants(workbookXml(publishedBytes).sheet, "sheetProtection").length,
  1
);
assert.equal(Object.hasOwn(published, "spreadsheetState"), false);
// Picture answers stay embedded in the trusted workbook across draft and correction saves.
const pictureBindings = spreadsheetBindingSchema.parse({
  ...bindings,
  fields: [
    ...bindings.fields,
    {
      anchor: "folio_photo",
      id: "folio_photo",
      key: "photo",
      label: "Photo",
      required: true,
      type: "picture",
    },
  ],
});
manifestRows = spreadsheetManifestFieldData(pictureBindings);
const pictureRaw = mutatePart(raw, "xl/workbook.xml", (xml) =>
  xml.replace(
    "</definedNames>",
    `<definedName name="folio_photo">'Form'!$G$2</definedName></definedNames>`
  )
);
const pictureContract = resolveSpreadsheetContract(
  pictureBindings,
  readSpreadsheetWorkbook(pictureRaw)
);
const png = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FoUAAAAASUVORK5CYII=",
    "base64"
  )
);
const firstPicture = overlaySpreadsheetPictures(
  pictureRaw,
  pictureContract,
  new Map([["folio_photo", { bytes: png, height: 9525, width: 9525 }]])
);
const drawingPath = Object.keys(
  readSpreadsheetWorkbook(firstPicture).archive
).find((name) => name.startsWith("xl/drawings/") && name.endsWith(".xml"));
assert.ok(drawingPath);
// A static logo shares the original image media and must survive mapped-image replacement.
const trustedPictures = mutatePart(firstPicture, drawingPath, (xml) =>
  xml.replace(
    "</xdr:wsDr>",
    `${xml
      .slice(xml.indexOf("<xdr:oneCellAnchor"), xml.indexOf("</xdr:wsDr>"))
      .replace('name="folio_picture_folio_photo"', 'name="Trusted logo"')
      .replace('id="1"', 'id="2"')}</xdr:wsDr>`
  )
);
savedBase = protectSpreadsheet(trustedPictures, pictureContract);
output = trustedPictures;
const pictureDraft = metadata("save-draft");
const pictureSaved = await prepareSpreadsheetOperation(
  pictureDraft,
  savedBase,
  heartbeat
);
assert.deepEqual(
  readSpreadsheetPictures(
    readSpreadsheetWorkbook(pictureSaved),
    pictureContract
  ).get("folio_photo")?.bytes,
  png
);
assert.ok(!Object.hasOwn(pictureDraft.data ?? {}, "photo"));
assert.deepEqual(pictureDraft.spreadsheetErrors, []);
assert.ok(!(workerOptions.clearRanges as string[]).includes("G2:G2"));

const withoutPicture = overlaySpreadsheetPictures(
  savedBase,
  pictureContract,
  new Map()
);
const emptyPictureDraft = metadata("save-draft");
const missingPictureSaved = await prepareSpreadsheetOperation(
  emptyPictureDraft,
  withoutPicture,
  heartbeat
);
assert.equal(
  readSpreadsheetPictures(
    readSpreadsheetWorkbook(missingPictureSaved),
    pictureContract
  ).size,
  0
);
await assert.rejects(
  prepareSpreadsheetOperation(metadata("submit"), withoutPicture, heartbeat),
  (error: unknown) =>
    error instanceof SpreadsheetValidationError &&
    error.errors.some(
      (item) =>
        item.address === "G2" && item.message === "กรุณาใส่รูปภาพในช่อง Photo"
    )
);
const pictureSubmission = metadata("submit");
await prepareSpreadsheetOperation(pictureSubmission, pictureSaved, heartbeat);
assert.ok(!Object.hasOwn(pictureSubmission.data ?? {}, "photo"));

const replacement = overlaySpreadsheetPictures(
  savedBase,
  pictureContract,
  new Map([["folio_photo", { bytes: png, height: 19_050, width: 19_050 }]])
);
const alteredPictureLayout = mutatePart(
  mutatePart(replacement, drawingPath, (xml) =>
    xml.replace("Trusted logo", "Client logo")
  ),
  "xl/styles.xml",
  (xml) => xml.replaceAll('locked="1"', 'locked="0"')
);
const pictureCorrection = metadata("save-correction");
pictureCorrection.submissionId = "submission";
const correctedPictureBytes = await prepareSpreadsheetOperation(
  pictureCorrection,
  alteredPictureLayout,
  heartbeat
);
const correctedPictures = readSpreadsheetWorkbook(correctedPictureBytes);
assert.equal(
  readSpreadsheetPictures(correctedPictures, pictureContract).get("folio_photo")
    ?.width,
  19_050
);
assert.ok(!Object.hasOwn(pictureCorrection.data ?? {}, "photo"));
assert.deepEqual(pictureCorrection.spreadsheetErrors, []);
assert.ok(workerInput);
assert.deepEqual(
  workbookXml(workerInput).parse("xl/styles.xml"),
  workbookXml(savedBase).parse("xl/styles.xml")
);
const drawingXml = workbookXml(correctedPictureBytes).parse(drawingPath);
assert.ok(
  descendants(drawingXml, "cNvPr").some(
    (node) => node.attributes.name === "Trusted logo"
  )
);
assert.ok(
  !descendants(drawingXml, "cNvPr").some(
    (node) => node.attributes.name === "Client logo"
  )
);
assert.equal(
  Object.keys(correctedPictures.archive).filter((name) =>
    name.startsWith("xl/media/")
  ).length,
  2
);
// Publication provides frames for old mappings and never accepts admin photos as answers.
draftRows = spreadsheetDraftFieldData(pictureBindings);
const framedPublication = await prepareSpreadsheetOperation(
  templateMetadata("publish", pictureBindings),
  trackedTemplateCapture(trustedPictures),
  heartbeat
);
assert.equal(
  readSpreadsheetPictures(
    readSpreadsheetWorkbook(framedPublication),
    pictureContract
  ).size,
  0
);
assert.equal(
  readSpreadsheetPictures(
    readSpreadsheetWorkbook(framedPublication),
    pictureContract,
    {
      includePlaceholders: true,
    }
  ).size,
  1
);
savedBase = framedPublication;
output = framedPublication;
const frameDraft = await prepareSpreadsheetOperation(
  metadata("save-draft"),
  framedPublication,
  heartbeat
);
assert.equal(
  readSpreadsheetPictures(
    readSpreadsheetWorkbook(frameDraft),
    pictureContract,
    {
      includePlaceholders: true,
    }
  ).size,
  1
);
const resumedFrame = await prepareSpreadsheetOperation(
  metadata("save-draft"),
  frameDraft,
  heartbeat
);
for (const action of ["submit", "save-correction"] as const) {
  const unchanged = metadata(action);
  unchanged.submissionId = "submission";
  // oxlint-disable-next-line no-await-in-loop -- Operations share the mocked worker state and must execute sequentially.
  await assert.rejects(
    prepareSpreadsheetOperation(unchanged, resumedFrame, heartbeat),
    (error: unknown) =>
      error instanceof SpreadsheetValidationError &&
      error.errors.some((item) => item.message === "กรุณาใส่รูปภาพในช่อง Photo")
  );
}
const actualReplacement = overlaySpreadsheetPictures(
  resumedFrame,
  pictureContract,
  new Map([["folio_photo", { bytes: png, height: 19_050, width: 19_050 }]])
);
await prepareSpreadsheetOperation(
  metadata("submit"),
  actualReplacement,
  heartbeat
);
output = pictureRaw;
const legacyPublication = await prepareSpreadsheetOperation(
  templateMetadata("publish", pictureBindings),
  trackedTemplateCapture(pictureRaw),
  heartbeat
);
assert.equal(
  readSpreadsheetPictures(
    readSpreadsheetWorkbook(legacyPublication),
    pictureContract,
    {
      includePlaceholders: true,
    }
  ).size,
  1
);
// Publication accepts admin movement; respondent layout keeps the trusted offsets and permits resizing.
const adminLayout = overlaySpreadsheetPictures(
  pictureRaw,
  pictureContract,
  new Map([
    [
      "folio_photo",
      {
        bytes: png,
        columnOffset: 647_699,
        height: 514_350,
        rowOffset: 114_299,
        width: 857_250,
      },
    ],
  ])
);
const adminDrawingPath = Object.keys(
  readSpreadsheetWorkbook(adminLayout).archive
).find((name) => name.startsWith("xl/drawings/") && name.endsWith(".xml"));
assert.ok(adminDrawingPath);
const adminMoved = mutatePart(adminLayout, adminDrawingPath, (xml) =>
  xml.replace("<xdr:row>1</xdr:row>", "<xdr:row>2</xdr:row>")
);
output = synchronizeSpreadsheetPictureAnchors(adminMoved, pictureBindings);
const publishedMoved = await prepareSpreadsheetOperation(
  templateMetadata("publish", pictureBindings),
  trackedTemplateCapture(adminMoved),
  heartbeat
);
assert.ok(workerInput);
assert.equal(
  readSpreadsheetWorkbook(workerInput).names.get("folio_photo")?.firstRow,
  2
);
const movedContract = resolveSpreadsheetContract(
  pictureBindings,
  readSpreadsheetWorkbook(publishedMoved)
);
const movedPicture = readSpreadsheetPictures(
  readSpreadsheetWorkbook(publishedMoved),
  movedContract,
  { includePlaceholders: true }
).get("folio_photo");
assert.equal(movedPicture?.columnOffset, 647_699);
assert.equal(movedPicture?.rowOffset, 114_299);
assert.equal(movedPicture?.height, 514_350);
assert.equal(movedPicture?.width, 857_250);
savedBase = publishedMoved;
output = publishedMoved;
const userResize = overlaySpreadsheetPictures(
  publishedMoved,
  movedContract,
  new Map([
    [
      "folio_photo",
      {
        bytes: png,
        columnOffset: 1,
        height: 600_000,
        rowOffset: 2,
        width: 1_000_000,
      },
    ],
  ])
);
const resized = await prepareSpreadsheetOperation(
  metadata("save-draft"),
  userResize,
  heartbeat
);
const resizedPicture = readSpreadsheetPictures(
  readSpreadsheetWorkbook(resized),
  movedContract
).get("folio_photo");
assert.equal(resizedPicture?.width, 1_000_000);
assert.equal(resizedPicture?.height, 600_000);
assert.equal(resizedPicture?.columnOffset, 647_699);
assert.equal(resizedPicture?.rowOffset, 114_299);
const [responseLock] = descendants(
  workbookXml(resized).parse(adminDrawingPath),
  "picLocks"
);
assert.equal(responseLock?.attributes.noMove, "1");
assert.equal(responseLock?.attributes.noResize, "0");
const [templateLock] = descendants(
  workbookXml(publishedMoved).parse(adminDrawingPath),
  "picLocks"
);
assert.equal(templateLock?.attributes.noMove, undefined);

// The immutable published frame remains authoritative after the current draft was resized.
publishedBase.bytes = publishedMoved;
savedBase = resized;
output = resized;
const { spreadsheetPictureFramesForTemplate } =
  await import("../../src/forms/spreadsheet-picture-frames");
const initialFrames = await spreadsheetPictureFramesForTemplate("published");
assert.equal(initialFrames[0]?.width, 857_250);
assert.equal(initialFrames[0]?.height, 514_350);
const deletedPhoto = overlaySpreadsheetPictures(
  resized,
  movedContract,
  new Map()
);
const restoredPhoto = await prepareSpreadsheetOperation(
  metadata("save-draft"),
  deletedPhoto,
  heartbeat
);
const restoredWorkbook = readSpreadsheetWorkbook(restoredPhoto);
assert.equal(readSpreadsheetPictures(restoredWorkbook, movedContract).size, 0);
const restoredFrame = readSpreadsheetPictures(restoredWorkbook, movedContract, {
  includePlaceholders: true,
}).get("folio_photo");
assert.equal(restoredFrame?.width, 857_250);
assert.equal(restoredFrame?.height, 514_350);
assert.equal(restoredFrame?.columnOffset, 647_699);
assert.equal(restoredFrame?.rowOffset, 114_299);
await assert.rejects(
  prepareSpreadsheetOperation(metadata("submit"), deletedPhoto, heartbeat),
  (error: unknown) =>
    error instanceof SpreadsheetValidationError &&
    error.errors.some((item) => item.message === "กรุณาใส่รูปภาพในช่อง Photo")
);
const userMoved = mutatePart(userResize, adminDrawingPath, (xml) =>
  xml.replace("<xdr:row>2</xdr:row>", "<xdr:row>3</xdr:row>")
);
await assert.rejects(
  prepareSpreadsheetOperation(metadata("save-draft"), userMoved, heartbeat),
  /outside its field/u
);
const adminOverlap = mutatePart(adminMoved, adminDrawingPath, (xml) =>
  xml
    .replace("<xdr:row>2</xdr:row>", "<xdr:row>3</xdr:row>")
    .replace("<xdr:col>6</xdr:col>", "<xdr:col>0</xdr:col>")
);
await assert.rejects(
  prepareSpreadsheetOperation(
    templateMetadata("publish", pictureBindings),
    trackedTemplateCapture(adminOverlap),
    heartbeat
  ),
  (error: unknown) =>
    error instanceof Error &&
    "code" in error &&
    error.code === "invalid_template" &&
    /overlap/u.test(error.message)
);
const rowOperation = (action: "insert" | "delete", index: number) => ({
  ...metadata("save-draft"),
  spreadsheetRowChange: { action, index },
});
manifestRows = spreadsheetManifestFieldData(bindings);
const deleteSnapshot = (
  sideCells: {
    address: string;
    value?: string;
    formula?: string;
    style?: number;
  }[] = [],
  merges?: string[]
) =>
  fixtureWorkbook({
    cells: [
      { address: "C4", value: "First" },
      { address: "C5", value: "Second" },
      ...sideCells,
      { address: "F10", value: "Footer" },
    ],
    merges,
  });
const blockedDelete = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  error.code === "spreadsheet_row_delete_unsafe" &&
  /แถว/u.test(error.message);
for (const unsafe of [
  deleteSnapshot([{ address: "F5", value: "Side note" }]),
  deleteSnapshot([{ address: "F5", formula: '""' }]),
  deleteSnapshot([], ["A1:B1", "F4:F6"]),
  mutatePart(deleteSnapshot(), "xl/worksheets/sheet1.xml", (xml) =>
    xml.replace(
      "</worksheet>",
      '<hyperlinks><hyperlink ref="F5" location="F10"/></hyperlinks></worksheet>'
    )
  ),
  mutatePart(deleteSnapshot(), "xl/workbook.xml", (xml) =>
    xml.replace("$D$1", "$F$5")
  ),
]) {
  savedBase = unsafe;
  const before: number = calls;
  const operation = rowOperation("delete", 1);
  // oxlint-disable-next-line no-await-in-loop -- Each case sets a different trusted artifact.
  await assert.rejects(
    prepareSpreadsheetOperation(operation, unsafe, heartbeat, () => {
      throw new Error("Unsafe delete reached attachment preparation");
    }),
    blockedDelete
  );
  assert.equal(calls, before);
  assert.equal("data" in operation, false);
}
const drawingOnDeleteRow = mutatePart(adminMoved, adminDrawingPath, (xml) =>
  xml.replace("<xdr:row>2</xdr:row>", "<xdr:row>4</xdr:row>")
);
savedBase = drawingOnDeleteRow;
await assert.rejects(
  prepareSpreadsheetOperation(
    rowOperation("delete", 1),
    drawingOnDeleteRow,
    heartbeat
  ),
  blockedDelete
);
savedBase = deleteSnapshot([{ address: "F5", style: 1 }]);
output = fixtureWorkbook({
  cells: [
    { address: "C4", value: "First" },
    { address: "B4", value: false },
    { address: "D4", formula: "A4*2", value: 0 },
    { address: "F9", value: "Footer" },
  ],
  names: {
    folio_agency: "'Form'!$A$1:$B$1",
    folio_body: "'Form'!$A$4:$D$7",
    folio_date: "'Form'!$D$1",
  },
});
const deleted = readSpreadsheetWorkbook(
  await prepareSpreadsheetOperation(
    rowOperation("delete", 1),
    savedBase,
    heartbeat
  )
);
assert.equal(deleted.cells.get("C4")?.value, "First");
assert.equal(deleted.cells.get("C5")?.value ?? null, null);
assert.equal(deleted.cells.get("F9")?.value, "Footer");

const pickerBindings = spreadsheetBindingSchema.parse({
  ...bindings,
  fields: bindings.fields.map((field) =>
    field.key === "agency"
      ? { ...field, attachment: { category: "Test", mode: "legacy" } }
      : field
  ),
  table: {
    ...bindings.table,
    columns: bindings.table?.columns.map((column) =>
      column.key === "note"
        ? { ...column, source: "pdms-project-name", type: "dropdown" }
        : column
    ),
  },
});
manifestRows = spreadsheetManifestFieldData(pickerBindings);
stubNativeAttachmentButtons = true;
const pickerWorkbook = (
  lastRow: number,
  row: number,
  project: string,
  quantity = 7
) =>
  fixtureWorkbook({
    cells: [
      { address: `A${row}`, value: quantity },
      { address: `B${row}`, value: false },
      { address: `C${row}`, value: project },
      { address: `D${row}`, formula: `A${row}*2`, value: quantity * 2 },
    ],
    names: {
      folio_agency: "'Form'!$A$1:$B$1",
      folio_body: `'Form'!$A$4:$D$${lastRow}`,
      folio_date: "'Form'!$D$1",
    },
  });
savedBase = pickerWorkbook(8, 5, "Established project");
for (const [action, index, lastRow, newRow] of [
  ["insert", 5, 9, 5],
  ["delete", 0, 7, 4],
] as const) {
  output = pickerWorkbook(lastRow, newRow, "Established project");
  const operation: OperationMetadata = rowOperation(action, index);
  const saved = readSpreadsheetWorkbook(
    // oxlint-disable-next-line no-await-in-loop -- Each case sets a different Builder result.
    await prepareSpreadsheetOperation(operation, savedBase, heartbeat)
  );
  assert.equal(saved.cells.get(`C${newRow}`)?.value, "Established project");
  assert.deepEqual(operation.attachmentTransition, {
    fromDocumentKey: pickerDocumentKey,
    newRowCount: lastRow - 3,
    oldRowCount: 5,
    rowMapping: action === "insert" ? [0, 1, 2, 3, 4] : [null, 0, 1, 2, 3],
    tableBindingId: "folio_table",
    toDocumentKey: pickerDocumentKey,
  });
}
const unprovenMapping = (error: unknown) =>
  error instanceof Error &&
  "code" in error &&
  error.code === "attachment_row_mapping_unproven";
for (const wrongOutput of [
  pickerWorkbook(7, 4, "Unselected project"),
  pickerWorkbook(7, 4, "Established project", 8),
  mutatePart(
    pickerWorkbook(7, 4, "Established project"),
    "xl/worksheets/sheet1.xml",
    (xml) =>
      xml.replace(
        /<c r="C4"[^>]*>.*?<\/c>/u,
        '<c r="C4" t="str"><f>"Established project"</f><v>Established project</v></c>'
      )
  ),
]) {
  output = wrongOutput;
  // oxlint-disable-next-line no-await-in-loop -- Each case sets a different Builder result.
  await assert.rejects(
    prepareSpreadsheetOperation(
      rowOperation("delete", 0),
      savedBase,
      heartbeat
    ),
    unprovenMapping
  );
}
const pickerSelection: OperationMetadata = {
  ...rowOperation("delete", 0),
  pdmsCatalogSessionId: pickerSessionId,
  pdmsSelection: {
    actorId: pickerSession.actorId,
    bindingId: "folio_note",
    documentKey: pickerDocumentKey,
    leaseId: pickerLeaseId,
    name: "Replacement project",
    row: { documentKey: pickerDocumentKey, index: 1 },
    sessionId: pickerSessionId,
  },
};
output = pickerWorkbook(7, 4, "Replacement project");
const replacedProject = readSpreadsheetWorkbook(
  await prepareSpreadsheetOperation(pickerSelection, savedBase, heartbeat)
);
assert.equal(replacedProject.cells.get("C4")?.value, "Replacement project");
assert.ok(
  (
    workerOptions.values as {
      address: string;
      text?: boolean;
      value: unknown;
    }[]
  ).some(
    (cell) =>
      cell.address === "C5" && cell.text && cell.value === "Replacement project"
  )
);
await assert.rejects(
  prepareSpreadsheetOperation(
    rowOperation("delete", 0),
    pickerWorkbook(8, 5, "Unselected client project"),
    heartbeat
  ),
  /protected cell was changed: C5/u
);
await assert.rejects(
  prepareSpreadsheetOperation(
    { ...pickerSelection, pdmsCatalogSessionId: "stale" },
    savedBase,
    heartbeat
  ),
  (error: unknown) =>
    error instanceof Error &&
    "code" in error &&
    error.code === "pdms_selection_stale"
);

process.stdout.write("operations boundary passed\n");
