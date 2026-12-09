import { prisma } from "@onlyoffice/db";

import { planSpreadsheetRowSequence } from "../documents/spreadsheets/builder-script";
import type { SpreadsheetBuilderJob } from "../documents/spreadsheets/builder-script";
import { decorateSpreadsheetCheckboxes } from "../documents/spreadsheets/checkbox-export";
import {
  spreadsheetCellPosition,
  spreadsheetColumnName,
  spreadsheetRangesOverlap,
} from "../documents/spreadsheets/contract";
import type {
  SpreadsheetBindings,
  SpreadsheetField,
  SpreadsheetRange,
  SpreadsheetContract,
} from "../documents/spreadsheets/contract";
import { validatePreservedSpreadsheetEditorSave } from "../documents/spreadsheets/editor-save-proof";
import { processSpreadsheet } from "../documents/spreadsheets/engine";
import { compactSpreadsheetDraftOptions } from "../documents/spreadsheets/helper-storage";
import type { SpreadsheetHyperlink } from "../documents/spreadsheets/hyperlinks";
import { drawingParts } from "../documents/spreadsheets/picture-reader";
import {
  resetSpreadsheetPicturePlaceholders,
  readSpreadsheetPictures,
  overlaySpreadsheetPictures,
  synchronizeSpreadsheetPictureAnchors,
  restoreSpreadsheetPictureFrames,
} from "../documents/spreadsheets/pictures";
import {
  protectSpreadsheet,
  unprotectSpreadsheet,
} from "../documents/spreadsheets/protection";
import { validateSpreadsheetSaveSnapshot } from "../documents/spreadsheets/save-snapshot";
import { extractTypedSpreadsheetAnswers } from "../documents/spreadsheets/typed-answers";
import {
  projectNativeSpreadsheet,
  restoreTypedSpreadsheetDateDisplay,
  typedSpreadsheetRoundtripMatches,
  TypedSpreadsheetValueError,
} from "../documents/spreadsheets/typed-projection";
import {
  normalizeSpreadsheetUploadPocAnchors,
  spreadsheetUploadPocTargets,
  stripSpreadsheetUploadPoc,
  validateSpreadsheetAttachmentButtons,
} from "../documents/spreadsheets/upload-poc";
import {
  applySpreadsheetValidation,
  mismatchedSpreadsheetDraftValidations,
} from "../documents/spreadsheets/validation";
import { describeInvalidSpreadsheetValues } from "../documents/spreadsheets/validation-message";
import type { SpreadsheetWorkbook } from "../documents/spreadsheets/workbook";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "../documents/spreadsheets/workbook";
import { spreadsheetXmlChildren } from "../documents/spreadsheets/xml";
import {
  spreadsheetContractForTemplate,
  spreadsheetDraftBindings,
  storedSpreadsheetBindings,
  validateSpreadsheetPublication,
} from "../forms/spreadsheet-fields";
import { spreadsheetPictureFramesForTemplate } from "../forms/spreadsheet-picture-frames";
import { fail } from "../http/errors";
import { pdmsSelectionValue } from "../pdms/selection";
import {
  attachmentSlotKey,
  canonicalAttachment,
  canonicalTableAttachments,
  spreadsheetAttachmentSlots,
  hasSpreadsheetAttachments,
  checkAttachmentJsonBytes,
} from "../responses/attachment-data";
import type { TableAttachment } from "../responses/attachment-data";
import { readObject } from "../storage";
import type { OperationMetadata } from "./model";
import { validateXlsxDraftCapture } from "./xlsx-draft";

interface SpreadsheetIssue {
  address: string;
  message: string;
  fieldId?: string;
  label?: string;
  expectedType?: string;
  tableRow?: number | null;
}

export class SpreadsheetValidationError extends Error {
  readonly errors: SpreadsheetIssue[];
  constructor(errors: SpreadsheetIssue[]) {
    super(errors.map((error) => error.message).join("\n"));
    this.name = "SpreadsheetValidationError";
    this.errors = errors;
  }
}

const describeSpreadsheetIssues = (
  contract: SpreadsheetContract,
  issues: readonly SpreadsheetIssue[],
  locked: ReadonlySet<string>
): SpreadsheetIssue[] => {
  const { table } = contract;
  const body = table ? contract.locations[table.anchor] : undefined;
  return issues.map((issue) => {
    const { column, row } = spreadsheetCellPosition(issue.address);
    const tableRow =
      body && row >= body.firstRow && row <= body.lastRow
        ? row - body.firstRow + 1
        : null;
    const tableField =
      tableRow === null || !body
        ? undefined
        : table?.columns.find(
            (field) => body.firstColumn + field.offset === column
          );
    const field =
      tableField ??
      contract.fields.find((item) => {
        const range = contract.locations[item.anchor];
        return range?.firstColumn === column && range.firstRow === row;
      });
    if (!field) {
      return issue;
    }
    const isLocked =
      field.computed ||
      locked.has(field.id) ||
      (!tableField && locked.has(field.key)) ||
      locked.has(issue.address);
    return {
      ...issue,
      expectedType: field.type,
      fieldId: field.id,
      label: field.label,
      message: isLocked ? `${issue.message} · กรุณาติดต่อผู้ดูแล` : issue.message,
      tableRow: tableField ? tableRow : null,
    };
  });
};

const rangeAddress = (range: SpreadsheetRange): string =>
  `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}:${spreadsheetColumnName(range.lastColumn)}${range.lastRow + 1}`;

export type PrepareAttachments = (
  contract: SpreadsheetContract,
  savedData: Record<string, unknown>,
  workbook: SpreadsheetWorkbook
) => Promise<Record<string, unknown>>;

const validateAttachmentProjection = (
  workbook: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  expectedLinks: ReadonlyMap<string, string>
): void => {
  const singleLinks = new Map<string, SpreadsheetHyperlink>();
  const rangeLinks = [...workbook.localHyperlinks];
  for (const link of workbook.hyperlinks) {
    const { range } = link;
    const address = rangeAddress(range);
    if (
      range.firstRow !== range.lastRow ||
      range.firstColumn !== range.lastColumn ||
      singleLinks.has(address)
    ) {
      rangeLinks.push(range);
    } else {
      singleLinks.set(address, link);
    }
  }
  for (const slot of spreadsheetAttachmentSlots(contract)) {
    const cell = workbook.cells.get(slot.address);
    const { row, column } = spreadsheetCellPosition(slot.address);
    const range =
      "anchor" in slot.field
        ? contract.locations[slot.field.anchor]
        : undefined;
    const cellRange = {
      firstColumn: column,
      firstRow: row,
      lastColumn: column,
      lastRow: row,
      sheet: workbook.sheet,
    };
    const expectedLink = expectedLinks.get(slot.key) ?? "";
    const link = singleLinks.get(rangeAddress(cellRange));
    if (
      (cell?.value ?? "") !== expectedLink ||
      cell?.formula ||
      (link?.target ?? "") !== expectedLink ||
      rangeLinks.some((item) =>
        spreadsheetRangesOverlap(item, range ?? cellRange)
      ) ||
      (range &&
        rangeAddress(range) !== rangeAddress(cellRange) &&
        workbook.hyperlinks.some(
          (item) => item !== link && spreadsheetRangesOverlap(item.range, range)
        ))
    ) {
      fail(
        409,
        "attachment_projection_unproven",
        `ยืนยันไฟล์แนบในเอกสารที่สร้างเสร็จไม่ได้ (${slot.address})`
      );
    }
  }
};

const usesManagedValidation = (
  field: Pick<SpreadsheetField, "computed" | "source" | "placeholder" | "type">
): boolean =>
  !field.computed &&
  !field.source &&
  (field.placeholder !== null ||
    (field.type !== "text" && field.type !== "picture"));

const hasManagedValidation = (bindings: SpreadsheetBindings): boolean =>
  bindings.fields.some(
    (field) => !field.unbound && usesManagedValidation(field)
  ) ||
  Boolean(
    !bindings.table?.unbound &&
    bindings.table?.columns.some(usesManagedValidation)
  );

const hasDrawingOnRow = (workbook: SpreadsheetWorkbook, row: number) =>
  drawingParts(workbook).some(({ tree }) =>
    tree.children.some((anchor) => {
      if (typeof anchor === "string") {
        return false;
      }
      const [from] = spreadsheetXmlChildren(anchor, "from");
      const [to] = spreadsheetXmlChildren(anchor, "to");
      const [first] = from ? spreadsheetXmlChildren(from, "row") : [];
      const [last] = to ? spreadsheetXmlChildren(to, "row") : [];
      const [offset] = to ? spreadsheetXmlChildren(to, "rowOff") : [];
      if (!first) {
        return false;
      }
      const firstRow = Number(first.children.join(""));
      const lastRow = last ? Number(last.children.join("")) : firstRow;
      // A two-cell anchor ending at the row's top edge does not touch it.
      return (
        firstRow <= row &&
        (firstRow === row ||
          lastRow > row ||
          (lastRow === row && Number(offset?.children.join("") ?? 0) > 0))
      );
    })
  );

const validateSpreadsheetRowDelete = (
  baseBytes: Uint8Array,
  workbook: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  body: SpreadsheetRange,
  row: number
): void => {
  const crossesRow = (range: SpreadsheetRange) =>
    range.firstRow <= row && row <= range.lastRow;
  const outsideTable = (range: SpreadsheetRange) =>
    range.firstColumn < body.firstColumn || range.lastColumn > body.lastColumn;
  const blocked = () =>
    fail(
      409,
      "spreadsheet_row_delete_unsafe",
      `ลบแถว ${row + 1} ไม่ได้ เนื่องจากจะกระทบข้อมูลหรือการจัดวางในแบบฟอร์ม ข้อมูลเดิมยังอยู่`
    );
  for (const cell of workbook.cells.values()) {
    if (
      cell.row === row &&
      (cell.column < body.firstColumn || cell.column > body.lastColumn) &&
      (cell.formula !== null || (cell.value !== null && cell.value !== ""))
    ) {
      blocked();
    }
  }
  if (
    contract.fields.some((field) => {
      const range = contract.locations[field.anchor];
      return range && crossesRow(range);
    }) ||
    workbook.merges.some(
      (range) =>
        crossesRow(range) &&
        (outsideTable(range) || range.firstRow !== range.lastRow)
    ) ||
    workbook.localHyperlinks.some(
      (range) => crossesRow(range) && outsideTable(range)
    ) ||
    workbook.hyperlinks.some(
      ({ range }) => crossesRow(range) && outsideTable(range)
    )
  ) {
    blocked();
  }
  if (hasDrawingOnRow(workbook, row)) {
    // Builder removes managed upload previews before changing rows.
    const stripped = stripSpreadsheetUploadPoc(baseBytes);
    if (
      stripped === baseBytes ||
      hasDrawingOnRow(readSpreadsheetWorkbook(stripped), row)
    ) {
      blocked();
    }
  }
};

// oxlint-disable-next-line complexity -- Actions share the trusted-workbook processing boundary.
export const prepareSpreadsheetOperation = async (
  metadata: OperationMetadata,
  openingDocumentKey: string | null,
  snapshot: Uint8Array,
  heartbeat: () => Promise<unknown>,
  prepareAttachments?: PrepareAttachments
): Promise<Uint8Array> => {
  const form = await prisma.form.findUnique({
    include: { templateDraft: true },
    where: { id: metadata.formId },
  });
  if (!form || form.documentKind !== "xlsx") {
    throw new Error("Spreadsheet form is unavailable");
  }
  const current = readSpreadsheetWorkbook(snapshot);
  if (metadata.action === "save-template" || metadata.action === "publish") {
    const candidate = metadata.xlsxDraft;
    if (!candidate || candidate.version !== 1) {
      fail(
        409,
        "xlsx_draft_upgrade_required",
        "This Excel save predates the atomic draft protocol"
      );
    }
    if (
      !form.templateDraft ||
      form.templateDraft.bindingRevision !== candidate.revision ||
      form.templateDraft.objectKey !== candidate.baseObjectKey ||
      form.templateDraft.contentHash !== candidate.baseContentHash
    ) {
      fail(
        409,
        "stale_operation",
        "Spreadsheet configuration changed while saving"
      );
    }
    const previous = await spreadsheetDraftBindings(form.templateDraft.id);
    const { bindings, saved } = await validateXlsxDraftCapture(
      candidate,
      previous,
      current
    );
    if (metadata.spreadsheetAnchors) {
      validateSpreadsheetSaveSnapshot(
        metadata.spreadsheetAnchors,
        bindings,
        current
      );
    }
    // Incomplete business configuration can be saved, but placement must match.
    if (metadata.action === "save-template") {
      if (metadata.preserveEditorSession) {
        validatePreservedSpreadsheetEditorSave(snapshot, bindings, metadata);
      }
      const targets = spreadsheetUploadPocTargets(snapshot, bindings);
      const stripped = stripSpreadsheetUploadPoc(
        snapshot,
        new Set(targets.map((target) => target.bindingId))
      );
      if (metadata.preserveEditorSession && stripped !== snapshot) {
        fail(
          422,
          "invalid_template",
          "Obsolete attachment buttons require a normal template save before preserving the editor session"
        );
      }
      validateSpreadsheetAttachmentButtons(stripped, bindings, true);
      const normalized = normalizeSpreadsheetUploadPocAnchors(stripped);
      const needsRewrite =
        hasManagedValidation(bindings) || hasManagedValidation(previous);
      const fields = bindings.fields.filter((field) => !field.unbound);
      const table = bindings.table?.unbound ? null : bindings.table;
      // Keep persisted validation authoritative even if capture omitted a native rule.
      const validated = needsRewrite
        ? applySpreadsheetValidation(
            normalized,
            { ...bindings, fields, table },
            { bindings: previous, workbook: saved }
          )
        : normalized;
      const mismatches = mismatchedSpreadsheetDraftValidations(
        validated === snapshot ? current : readSpreadsheetWorkbook(validated),
        { ...bindings, fields, table }
      );
      if (mismatches.length) {
        fail(
          422,
          "invalid_template",
          "Excel validation conflicts with the saved Field Rules"
        );
      }
      return compactSpreadsheetDraftOptions(validated);
    }
    validateSpreadsheetPublication(bindings);
    validateSpreadsheetAttachmentButtons(snapshot, bindings);
    let synchronized: Uint8Array;
    try {
      synchronized = synchronizeSpreadsheetPictureAnchors(snapshot, bindings);
      resolveSpreadsheetContract(
        bindings,
        readSpreadsheetWorkbook(synchronized)
      );
    } catch (error) {
      fail(
        422,
        "invalid_template",
        error instanceof Error ? error.message : "ตรวจสอบช่วงเซลล์และคอลัมน์ของฟอร์ม"
      );
    }
    const result = await processSpreadsheet(
      unprotectSpreadsheet(synchronized),
      {
        bindings,
        heartbeat,
      }
    );
    try {
      const workbook = readSpreadsheetWorkbook(result.workbook);
      const contract = resolveSpreadsheetContract(bindings, workbook);
      return protectSpreadsheet(
        resetSpreadsheetPicturePlaceholders(result.workbook, contract),
        contract
      );
    } catch (error) {
      fail(
        422,
        "invalid_template",
        error instanceof Error
          ? error.message
          : "ตรวจสอบกรอบรูปและช่วงเซลล์ของฟอร์ม"
      );
    }
  }

  const response = metadata.responseId
    ? await prisma.response.findUnique({
        include: { prefillSnapshot: true },
        where: { id: metadata.responseId },
      })
    : null;
  if (!response) {
    throw new Error("Spreadsheet response is unavailable");
  }
  const correction =
    metadata.action === "save-correction" ||
    metadata.action === "save-correction-workspace";
  let baseObjectKey = response.draftObjectKey;
  let currentDocumentKey = response.draftDocumentKey;
  if (correction) {
    const workspace = await prisma.editorLease.findFirst({
      where: {
        id: metadata.workspaceLeaseId,
        targetId: response.id,
        targetType: "correction",
        workspaceBaseDocumentKey: metadata.baseDocumentKey,
        workspaceBaseRevision: metadata.baseRevision,
        workspaceDocumentKey: metadata.workspaceDocumentKey,
        workspaceObjectKey: metadata.workspaceObjectKey,
      },
    });
    if (!metadata.workspaceLeaseId || !workspace) {
      fail(
        409,
        "stale_operation",
        "The correction workspace is no longer current"
      );
    }
    baseObjectKey = workspace.workspaceObjectKey;
    currentDocumentKey = workspace.workspaceDocumentKey;
  }
  if (!openingDocumentKey || openingDocumentKey !== currentDocumentKey) {
    fail(
      409,
      "stale_operation",
      "The spreadsheet opening is no longer current"
    );
  }

  if (!baseObjectKey) {
    throw new Error("Spreadsheet base artifact is unavailable");
  }
  const baseBytes = await readObject(baseObjectKey);
  const previous = readSpreadsheetWorkbook(baseBytes);
  // Resolve positions from the trusted saved artifact before checking client edits.
  const contract = await spreadsheetContractForTemplate(
    response.publishedTemplateId,
    previous
  );
  const rowChange = metadata.spreadsheetRowChange as
    | { action: "insert" | "delete"; index: number }
    | undefined;
  if (
    rowChange &&
    (!contract.table ||
      metadata.action !== "save-draft" ||
      !["insert", "delete"].includes(rowChange.action) ||
      !Number.isSafeInteger(rowChange.index) ||
      rowChange.index < 0)
  ) {
    throw new Error("Invalid spreadsheet row operation");
  }
  const tableBody = contract.table
    ? contract.locations[contract.table.anchor]
    : undefined;
  if (
    rowChange?.action === "delete" &&
    tableBody &&
    tableBody.lastRow - tableBody.firstRow + 1 <= 1
  ) {
    fail(
      409,
      "spreadsheet_minimum_rows",
      "ต้องมีอย่างน้อย 1 แถว ไม่สามารถลบแถวสุดท้ายได้"
    );
  }
  if (
    rowChange &&
    tableBody &&
    rowChange.index >
      tableBody.lastRow -
        tableBody.firstRow +
        (rowChange.action === "insert" ? 1 : 0)
  ) {
    fail(
      409,
      "attachment_row_mapping_unproven",
      "ยืนยันตำแหน่งแถวหลังเปลี่ยนตารางไม่ได้ ข้อมูลและไฟล์เดิมยังอยู่"
    );
  }
  if (rowChange?.action === "delete" && tableBody) {
    validateSpreadsheetRowDelete(
      baseBytes,
      previous,
      contract,
      tableBody,
      tableBody.firstRow + rowChange.index
    );
  }
  const lockedRecord = (response.prefillSnapshot?.lockedFields ?? {}) as Record<
    string,
    unknown
  >;
  const locked = new Set(
    correction
      ? []
      : Object.keys(lockedRecord).filter((key) => lockedRecord[key] === true)
  );
  const bindings = storedSpreadsheetBindings(contract);
  let projectedBytes: Uint8Array;
  try {
    if (
      Array.isArray(metadata.spreadsheetTypedEdits) &&
      metadata.spreadsheetTypedEdits.length
    ) {
      fail(
        409,
        "spreadsheet_opening_outdated",
        "กรุณาเปิดเอกสารใหม่ แล้วกรอกคำตอบในเซลล์ก่อนบันทึกอีกครั้ง"
      );
    }
    projectedBytes = projectNativeSpreadsheet(
      baseBytes,
      previous,
      current,
      contract,
      locked
    );
  } catch (error) {
    if (error instanceof TypedSpreadsheetValueError) {
      throw new SpreadsheetValidationError(
        describeSpreadsheetIssues(
          contract,
          describeInvalidSpreadsheetValues(contract, error.issues),
          locked
        )
      );
    }
    throw error;
  }
  let projected =
    projectedBytes === baseBytes
      ? previous
      : readSpreadsheetWorkbook(projectedBytes);
  const pictures = readSpreadsheetPictures(current, contract, {
    includePlaceholders: true,
  });
  const frames = contract.fields.some((field) => field.type === "picture")
    ? await spreadsheetPictureFramesForTemplate(response.publishedTemplateId)
    : [];
  let sourceData = response.draftData;
  if (correction && hasSpreadsheetAttachments(contract)) {
    if (!metadata.submissionId || !metadata.baseDocumentKey) {
      fail(409, "stale_operation", "ไม่พบข้อมูลไฟล์ของฉบับที่กำลังแก้ไข");
    }
    const source = metadata.baseRevision
      ? await prisma.correction.findFirst({
          select: { data: true },
          where: {
            documentKey: metadata.baseDocumentKey,
            responseId: response.id,
            revision: metadata.baseRevision,
            submissionId: metadata.submissionId,
          },
        })
      : await prisma.submission.findFirst({
          select: { data: true },
          where: {
            documentKey: metadata.baseDocumentKey,
            id: metadata.submissionId,
            responseId: response.id,
          },
        });
    if (!source) {
      fail(409, "stale_operation", "ไม่พบข้อมูลไฟล์ของฉบับที่กำลังแก้ไข");
    }
    sourceData = source.data;
  }
  const savedData =
    sourceData && typeof sourceData === "object" && !Array.isArray(sourceData)
      ? (sourceData as Record<string, unknown>)
      : {};
  if (hasSpreadsheetAttachments(contract)) {
    validateSpreadsheetAttachmentButtons(
      baseBytes,
      storedSpreadsheetBindings(contract)
    );
    validateSpreadsheetAttachmentButtons(
      snapshot,
      storedSpreadsheetBindings(contract)
    );
  }
  const values: NonNullable<SpreadsheetBuilderJob["values"]> = [];
  const selectedProject = await pdmsSelectionValue(metadata, contract, {
    documentKey: currentDocumentKey,
    targetId: response.id,
    targetType: correction ? "correction" : "response",
  });
  if (selectedProject) {
    values.push(selectedProject);
  }
  if (
    rowChange?.action === "insert" &&
    contract.table &&
    spreadsheetUploadPocTargets(
      baseBytes,
      storedSpreadsheetBindings(contract)
    ).some((target) => target.kind === "column")
  ) {
    const body = contract.locations[contract.table.anchor];
    if (!body || rowChange.index !== body.lastRow - body.firstRow + 1) {
      throw new Error("Upload POC supports appending table rows only");
    }
  }
  let attachmentData = savedData;
  if (prepareAttachments) {
    const withNativePictures = overlaySpreadsheetPictures(
      projectedBytes,
      contract,
      pictures
    );
    const preflight =
      withNativePictures === projectedBytes
        ? projected
        : readSpreadsheetWorkbook(withNativePictures);
    if (selectedProject) {
      const { address, value } = selectedProject;
      const cells = new Map(preflight.cells);
      const style = cells.get(address)?.style ?? 0;
      cells.set(address, {
        ...spreadsheetCellPosition(address),
        address,
        formula: null,
        hasCachedValue: true,
        style,
        type: "str",
        value,
      });
      attachmentData = await prepareAttachments(contract, savedData, {
        ...preflight,
        cells,
      });
    } else {
      attachmentData = await prepareAttachments(contract, savedData, preflight);
    }
  }
  const attachedRows =
    contract.table && tableBody
      ? canonicalTableAttachments(
          attachmentData,
          contract.table.key,
          contract.table.columns
            .filter((column) => column.attachment)
            .map((column) => column.key),
          tableBody.lastRow - tableBody.firstRow + 1
        )
      : new Map<number, Record<string, TableAttachment>>();
  if (
    tableBody &&
    contract.table?.columns.some(
      (column) => column.type === "boolean" && !column.computed
    )
  ) {
    const { table } = contract;
    const attachmentColumns = table.columns
      .filter((column) => column.attachment)
      .map((column) => column.key);
    const active = new Set<number>();
    const cleared = new Set<number>();
    for (const index of attachedRows.keys()) {
      active.add(tableBody.firstRow + index);
    }
    if (attachmentColumns.length) {
      const priorRows = canonicalTableAttachments(
        savedData,
        table.key,
        attachmentColumns,
        tableBody.lastRow - tableBody.firstRow + 1
      );
      for (const index of priorRows.keys()) {
        if (!attachedRows.has(index)) {
          cleared.add(tableBody.firstRow + index);
        }
      }
    }
    if (selectedProject) {
      const { row } = spreadsheetCellPosition(selectedProject.address);
      if (row >= tableBody.firstRow && row <= tableBody.lastRow) {
        active.add(row);
      }
    }
    if (active.size || cleared.size) {
      projectedBytes = projectNativeSpreadsheet(
        baseBytes,
        previous,
        current,
        contract,
        locked,
        { active, cleared }
      );
      projected =
        projectedBytes === baseBytes
          ? previous
          : readSpreadsheetWorkbook(projectedBytes);
    }
  }
  const attachmentWrites = [...spreadsheetAttachmentSlots(contract)].map(
    (slot) => ({
      link:
        (slot.rowIndex === null
          ? canonicalAttachment(attachmentData[slot.field.key])
          : attachedRows.get(slot.rowIndex)?.[slot.field.key]
        )?.file_link ?? "",
      slot,
    })
  );
  for (const { slot, link } of attachmentWrites) {
    values.push({
      address: slot.address,
      value: link,
      ...(link ? { hyperlink: { target: link, tooltip: undefined } } : {}),
    });
  }
  const plannedSequence = rowChange
    ? planSpreadsheetRowSequence(projected, contract, rowChange, locked)
    : undefined;
  const result = await processSpreadsheet(
    unprotectSpreadsheet(projectedBytes),
    {
      bindings,
      clearRanges: attachmentWrites.map(({ slot }) => slot.address),
      heartbeat,
      values,
      ...(rowChange && contract.table
        ? {
            rowChange: {
              action: rowChange.action,
              bodyName: contract.table.anchor,
              index: rowChange.index,
              inputColumns: contract.table.columns
                .filter((column) => !column.computed)
                .map((column) => column.offset),
              ...(plannedSequence
                ? { sequence: plannedSequence.sequence }
                : {}),
            },
          }
        : {}),
    }
  );
  const workbook = readSpreadsheetWorkbook(result.workbook);
  const nextContract = resolveSpreadsheetContract(
    storedSpreadsheetBindings(contract),
    workbook
  );
  const nextBody = nextContract.table
    ? nextContract.locations[nextContract.table.anchor]
    : undefined;
  const oldRowCount = tableBody
    ? tableBody.lastRow - tableBody.firstRow + 1
    : 0;
  const newRowCount = nextBody ? nextBody.lastRow - nextBody.firstRow + 1 : 0;
  if (
    rowChange &&
    (!tableBody ||
      !nextBody ||
      rowChange.index > oldRowCount ||
      (rowChange.action === "delete" && rowChange.index >= oldRowCount) ||
      newRowCount !== oldRowCount + (rowChange.action === "insert" ? 1 : -1))
  ) {
    fail(
      409,
      "attachment_row_mapping_unproven",
      "ยืนยันตำแหน่งแถวหลังเปลี่ยนตารางไม่ได้ ข้อมูลและไฟล์เดิมยังอยู่"
    );
  }
  if (!rowChange && newRowCount !== oldRowCount) {
    fail(
      409,
      "attachment_row_mapping_unproven",
      "จำนวนแถวเปลี่ยนโดยไม่มีคำสั่งที่รองรับ"
    );
  }
  if (
    !typedSpreadsheetRoundtripMatches(
      projected,
      workbook,
      contract,
      nextContract,
      rowChange,
      plannedSequence?.writes
    )
  ) {
    fail(
      409,
      "attachment_row_mapping_unproven",
      "ยืนยันข้อมูลในเอกสารหลังคำนวณไม่ได้ ข้อมูลเดิมยังอยู่"
    );
  }
  const expectedLinks = new Map<string, string>();
  if (hasSpreadsheetAttachments(contract)) {
    validateSpreadsheetAttachmentButtons(
      result.workbook,
      storedSpreadsheetBindings(nextContract)
    );
    const rowMapping = Array.from({ length: oldRowCount }, (_, index) => {
      if (!rowChange) {
        return index;
      }
      if (rowChange.action === "insert") {
        return index >= rowChange.index ? index + 1 : index;
      }
      if (index === rowChange.index) {
        return null;
      }
      return index > rowChange.index ? index - 1 : index;
    });
    for (const { slot, link } of attachmentWrites) {
      if (slot.rowIndex === null) {
        expectedLinks.set(slot.key, link);
      } else {
        const nextIndex = rowMapping[slot.rowIndex];
        if (nextIndex !== null && nextIndex !== undefined) {
          expectedLinks.set(attachmentSlotKey(slot.field.id, nextIndex), link);
        }
      }
    }
    const changedRow =
      tableBody && rowChange
        ? tableBody.firstRow + rowChange.index
        : Number.POSITIVE_INFINITY;
    const shift = rowChange?.action === "delete" ? -1 : 1;
    for (const field of contract.fields) {
      if (!field.attachment) {
        continue;
      }
      const before = contract.locations[field.anchor];
      const after = nextContract.locations[field.anchor];
      if (
        !before ||
        !after ||
        before.sheet !== after.sheet ||
        before.firstColumn !== after.firstColumn ||
        before.lastColumn !== after.lastColumn ||
        before.firstRow + (before.firstRow >= changedRow ? shift : 0) !==
          after.firstRow ||
        before.lastRow + (before.lastRow >= changedRow ? shift : 0) !==
          after.lastRow
      ) {
        fail(
          409,
          "attachment_projection_unproven",
          "ตำแหน่งช่องแนบเปลี่ยนในเอกสารที่สร้างเสร็จ"
        );
      }
    }
    if (tableBody && nextBody && contract.table && nextContract.table) {
      const expected = new Map(
        values.map((value) => [value.address, value.value])
      );
      for (const column of contract.table.columns.filter(
        (candidate) => !candidate.computed
      )) {
        const nextColumn = nextContract.table.columns.find(
          (candidate) => candidate.id === column.id
        );
        if (
          !nextColumn ||
          nextColumn.offset !== column.offset ||
          tableBody.firstColumn !== nextBody.firstColumn ||
          tableBody.firstRow !== nextBody.firstRow
        ) {
          fail(
            409,
            "attachment_row_mapping_unproven",
            "ตำแหน่งคอลัมน์เปลี่ยนระหว่างเปลี่ยนแถว"
          );
        }
        for (let oldIndex = 0; oldIndex < oldRowCount; oldIndex += 1) {
          const newIndex = rowMapping[oldIndex];
          if (newIndex === null || newIndex === undefined) {
            continue;
          }
          const before = `${spreadsheetColumnName(tableBody.firstColumn + column.offset)}${tableBody.firstRow + oldIndex + 1}`;
          const after = `${spreadsheetColumnName(nextBody.firstColumn + nextColumn.offset)}${nextBody.firstRow + newIndex + 1}`;
          const expectedValue =
            plannedSequence?.writes.get(after) ??
            expected.get(before) ??
            projected.cells.get(before)?.value ??
            null;
          const actual = workbook.cells.get(after);
          const actualValue = actual?.value ?? null;
          if (
            (column.source === "pdms-project-name" &&
              (actual?.formula ?? null) !== null) ||
            (expectedValue === "" ? null : expectedValue) !==
              (actualValue === "" ? null : actualValue)
          ) {
            fail(
              409,
              "attachment_row_mapping_unproven",
              `ยืนยันข้อมูลแถว ${oldIndex + 1} หลังเปลี่ยนตารางไม่ได้`
            );
          }
        }
      }
      if (rowChange) {
        attachmentData = {
          ...attachmentData,
          [contract.table.key]: [...attachedRows].flatMap(([oldIndex, row]) => {
            const newIndex = rowMapping[oldIndex];
            return newIndex === null || newIndex === undefined
              ? []
              : [
                  Object.fromEntries(
                    Object.entries(row).map(([key, value]) => [
                      key,
                      { ...value, row_index: newIndex },
                    ])
                  ),
                ];
          }),
        };
      }
    }
    metadata.attachmentTransition = {
      fromDocumentKey: currentDocumentKey,
      newRowCount,
      oldRowCount,
      rowMapping,
      tableBindingId: contract.table?.id ?? null,
      toDocumentKey: metadata.nextDocumentKey ?? currentDocumentKey,
    };
  }
  const withPictures = overlaySpreadsheetPictures(
    restoreTypedSpreadsheetDateDisplay(workbook, nextContract) ??
      result.workbook,
    nextContract,
    restoreSpreadsheetPictureFrames(pictures, frames),
    { lockPosition: true }
  );
  const finalBytes = protectSpreadsheet(withPictures, nextContract, locked);
  const finalWorkbook = readSpreadsheetWorkbook(finalBytes);
  if (hasSpreadsheetAttachments(contract)) {
    validateAttachmentProjection(finalWorkbook, nextContract, expectedLinks);
  }
  const extracted = extractTypedSpreadsheetAnswers(
    finalBytes,
    nextContract,
    metadata.action === "submit" || metadata.action === "save-correction",
    attachmentData
  );
  if (extracted.errors.length) {
    throw new SpreadsheetValidationError(
      describeSpreadsheetIssues(nextContract, extracted.errors, locked)
    );
  }
  if (hasSpreadsheetAttachments(contract)) {
    checkAttachmentJsonBytes(extracted.data);
  }
  metadata.data = extracted.data;
  metadata.spreadsheetErrors = extracted.errors;
  return decorateSpreadsheetCheckboxes(
    finalBytes,
    storedSpreadsheetBindings(nextContract)
  );
};
