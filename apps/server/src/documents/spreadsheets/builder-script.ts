// oxlint-disable complexity -- Validate every executable builder boundary before generating the script.
import { drawSpreadsheetPdfCheckboxes } from "./checkbox-pdf-command";
import { spreadsheetColumnName } from "./contract";
import type { SpreadsheetContract } from "./contract";
import type { SpreadsheetFormulaBinding } from "./formula-bindings";
import { isSpreadsheetWebUrl } from "./hyperlinks";
import { spreadsheetProjectDropdownIndicatorCommand } from "./project-dropdown-indicators";
import type { ProjectDropdownIndicatorTarget } from "./project-dropdown-indicators";
import {
  spreadsheetUploadPocCommand,
  uploadPocGuid,
  uploadPocPreview,
} from "./upload-poc";
import type { UploadPocTarget } from "./upload-poc";
import type { SpreadsheetWorkbook } from "./workbook";

export interface SpreadsheetRowChange {
  action: "insert" | "delete";
  bodyName: string;
  /** Zero-based index within the body, including the append position. */
  index: number;
  inputColumns: number[];
  sequence?: { column: number; rows: number[] };
}

export const planSpreadsheetRowSequence = (
  workbook: SpreadsheetWorkbook,
  contract: SpreadsheetContract,
  change: Pick<SpreadsheetRowChange, "action" | "index">,
  locked: ReadonlySet<string>
) => {
  const { table } = contract;
  if (table?.key !== "field_4") {
    return;
  }
  const body = contract.locations[table.anchor];
  const field = table.columns.find(
    (column) =>
      column.key === "seq_no" &&
      column.type === "text" &&
      !column.computed &&
      !column.attachment &&
      !column.source &&
      !locked.has(column.id)
  );
  if (!body || !field) {
    return;
  }
  const column = spreadsheetColumnName(body.firstColumn + field.offset);
  const address = (index: number) => `${column}${body.firstRow + index + 1}`;
  const writes = new Map<string, string>();
  const rows: number[] = [];
  const record = (index: number) => {
    const target = address(index);
    if (!locked.has(target)) {
      rows.push(index);
      writes.set(target, String(index + 1));
    }
  };
  const isOrdinal = (index: number) => {
    const cell = workbook.cells.get(address(index));
    return (
      cell?.formula === null &&
      (cell.value === index + 1 || cell.value === String(index + 1))
    );
  };
  const count = body.lastRow - body.firstRow + 1;
  if (change.action === "insert") {
    record(change.index);
    if (change.index === count) {
      // Repair legacy blank appends only after an uninterrupted canonical prefix.
      let suffix = count;
      while (suffix > 0) {
        const cell = workbook.cells.get(address(suffix - 1));
        if (
          cell &&
          (cell.formula !== null || (cell.value !== null && cell.value !== ""))
        ) {
          break;
        }
        suffix -= 1;
      }
      if (suffix > 0 && suffix < count) {
        let prefix = 0;
        while (prefix < suffix && isOrdinal(prefix)) {
          prefix += 1;
        }
        if (prefix === suffix) {
          for (let index = suffix; index < count; index += 1) {
            record(index);
          }
        }
      }
    }
  }
  const shift = change.action === "insert" ? 1 : -1;
  for (
    let index = change.index + (shift === -1 ? 1 : 0);
    index < count;
    index += 1
  ) {
    if (!locked.has(address(index)) && isOrdinal(index)) {
      record(index + shift);
    }
  }
  return rows.length
    ? { sequence: { column: field.offset, rows }, writes }
    : undefined;
};

export interface SpreadsheetBuilderJob {
  inputUrl: string;
  outputName?: string;
  rowChange?: SpreadsheetRowChange;
  pdfName?: string;
  pdfCheckboxes?: {
    sheet: string;
    targets: {
      address: string;
      checked: boolean;
      column: number;
      row: number;
    }[];
  };
  values?: {
    address: string;
    value: string | number | boolean | null;
    text?: true;
    hyperlink?: { target: string; tooltip?: string };
  }[];
  clearRanges?: string[];
  formulaBindings?: SpreadsheetFormulaBinding[];
  restorePrototypeValidation?: boolean;
  uploadPocTargets?: UploadPocTarget[];
  projectDropdownTargets?: ProjectDropdownIndicatorTarget[];
}

/** Only server-created jobs are accepted; user text is never executable code. */
export const spreadsheetBuilderScript = (
  job: SpreadsheetBuilderJob
): string => {
  if (!/^https?:\/\//u.test(job.inputUrl)) {
    throw new Error("Spreadsheet input must be an HTTP(S) URL");
  }
  const outputName = job.outputName ?? "canonical.xlsx";
  if (!/^[a-zA-Z0-9_-]+\.xlsx$/u.test(outputName)) {
    throw new Error("Invalid spreadsheet output name");
  }
  if (job.pdfName && !/^[a-zA-Z0-9_-]+\.pdf$/u.test(job.pdfName)) {
    throw new Error("Invalid PDF output name");
  }
  const change = job.rowChange;
  if (
    job.formulaBindings?.some(
      (binding) =>
        !/^_folio_dyn_[a-f0-9]{16}_\d+_\d+$/u.test(binding.name) ||
        !Number.isSafeInteger(binding.firstColumnOffset) ||
        !Number.isSafeInteger(binding.lastColumnOffset) ||
        binding.firstColumnOffset < 0 ||
        binding.lastColumnOffset < binding.firstColumnOffset
    )
  ) {
    throw new Error("Invalid internal formula binding");
  }
  if (
    job.values?.some(
      (cell) =>
        !/^[A-Z]+[1-9]\d*$/u.test(cell.address) ||
        (cell.text !== undefined &&
          (cell.text !== true || typeof cell.value !== "string"))
    ) ||
    job.clearRanges?.some(
      (range) => !/^[A-Z]+[1-9]\d*(?::[A-Z]+[1-9]\d*)?$/u.test(range)
    )
  ) {
    throw new Error("Invalid spreadsheet input address");
  }
  if (
    job.values?.some(
      (cell) => cell.hyperlink && !isSpreadsheetWebUrl(cell.hyperlink.target)
    )
  ) {
    throw new Error("Excel hyperlinks must use an absolute HTTP or HTTPS URL");
  }
  if (
    change &&
    (!/^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(change.bodyName) ||
      !Number.isSafeInteger(change.index) ||
      change.index < 0 ||
      !["insert", "delete"].includes(change.action) ||
      change.inputColumns.some(
        (column) => !Number.isSafeInteger(column) || column < 0
      ) ||
      (change.sequence &&
        (!change.inputColumns.includes(change.sequence.column) ||
          change.sequence.rows.some(
            (row) => !Number.isSafeInteger(row) || row < 0
          ))))
  ) {
    throw new Error("Invalid spreadsheet row operation");
  }
  if (
    job.projectDropdownTargets?.some(
      (target) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(target.anchor) ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(target.id) ||
        (target.kind === "column" &&
          (!Number.isSafeInteger(target.offset) || target.offset < 0))
    )
  ) {
    throw new Error("Invalid project dropdown indicator target");
  }
  // ONLYOFFICE 9.4 ClearContents drops the style of emptied input cells.
  // Assigning an empty value preserves borders, formats, and the blank value.
  return `builder.OpenFile(${JSON.stringify(job.inputUrl)});
var sheet = Api.GetActiveSheet();
var change = ${JSON.stringify(change ?? null)};
if (change) {
  var name = Api.GetDefName(change.bodyName);
  if (!name) throw new Error("Missing table body binding");
  var body = name.GetRefersToRange();
  if (!body) throw new Error("Invalid table body binding");
  var count = body.GetRowsCount();
  if (change.action === "delete" && count <= 1) {
    throw new Error("ต้องมีอย่างน้อย 1 แถว ไม่สามารถลบแถวสุดท้ายได้");
  }
  if (change.index > count || (change.action === "delete" && change.index >= count)) {
    throw new Error("The selected row no longer exists");
  }
}
var clearRanges = ${JSON.stringify(job.clearRanges ?? [])};
for (var c = 0; c < clearRanges.length; c++) {
  sheet.GetRange(clearRanges[c]).SetValue("");
  sheet.GetRange(clearRanges[c]).ClearHyperlinks();
}
var inputValues = ${JSON.stringify(job.values ?? [])};
for (var v = 0; v < inputValues.length; v++) {
  var input = inputValues[v];
  sheet.GetRange(input.address).ClearHyperlinks();
  if (input.text === true) {
    if (sheet.GetRange(input.address).SetNumberFormat("@") !== true) throw new Error("Cannot preserve picker text");
    sheet.GetRange(input.address).SetValue(input.value);
  }
  else if (input.value === null) sheet.GetRange(input.address).SetValue("");
  else sheet.GetRange(input.address).SetValue(typeof input.value === "string" && input.value.charAt(0) === "=" ? "'" + input.value : input.value);
  if (input.hyperlink && input.value !== null && input.value !== "") {
    var literal = typeof input.value === "string" && input.value.charAt(0) === "=" ? "'" + input.value : input.value;
    if (sheet.SetHyperlink(input.address, input.hyperlink.target, null, input.hyperlink.tooltip || "", String(literal)) !== true) throw new Error("Cannot preserve Excel hyperlink");
    sheet.GetRange(input.address).SetValue(literal);
  }
}
if (change) {
  var sheet = body.GetWorksheet();
  var firstRow = body.GetRow() - 1;
  var firstColumn = body.GetCol() - 1;
  var width = body.GetColumnsCount();
  var row = firstRow + change.index;
  var address = function(column, rowNumber) {
    var result = "";
    for (var value = column + 1; value > 0; value = Math.floor((value - 1) / 26)) {
      result = String.fromCharCode(65 + (value - 1) % 26) + result;
    }
    return result + (rowNumber + 1);
  };
  var rangeAtRow = function(rowNumber) {
    return sheet.GetRange(address(firstColumn, rowNumber) + ":" + address(firstColumn + width - 1, rowNumber));
  };
  var prototypeValidations = [];
  for (var column = 0; ${job.restorePrototypeValidation !== false} && column < width; column++) {
    var validation = sheet.GetRange(address(firstColumn + column, firstRow)).GetValidation();
    var validationType = validation.GetType();
    if (validationType && validationType !== "xlValidateInputOnly") prototypeValidations.push({column: column, type: validationType, alert: validation.GetAlertStyle(), operator: validation.GetOperator(), formula1: validation.GetFormula1(), formula2: validation.GetFormula2(), ignoreBlank: validation.GetIgnoreBlank(), showError: validation.GetShowError(), errorTitle: validation.GetErrorTitle(), errorMessage: validation.GetErrorMessage()});
  }
  if (change.action === "insert") {
    sheet.GetRange((row + 1) + ":" + (row + 1)).Insert("down");
    var sourceRow = change.index === 0 ? row + 1 : firstRow;
    rangeAtRow(sourceRow).Copy(rangeAtRow(row));
    for (var i = 0; i < change.inputColumns.length; i++) {
      if (change.inputColumns[i] >= width) throw new Error("Invalid input column");
      sheet.GetRange(address(firstColumn + change.inputColumns[i], row)).SetValue("");
      sheet.GetRange(address(firstColumn + change.inputColumns[i], row)).ClearHyperlinks();
    }
    name.SetRefersTo("'" + sheet.GetName().replace(/'/g, "''") + "'!$" + address(firstColumn, firstRow).replace(/(\\d+)$/, "$$$1") + ":$" + address(firstColumn + width - 1, firstRow + count).replace(/(\\d+)$/, "$$$1"));
  } else {
    sheet.GetRange((row + 1) + ":" + (row + 1)).Delete("up");
    name.SetRefersTo("'" + sheet.GetName().replace(/'/g, "''") + "'!$" + address(firstColumn, firstRow).replace(/(\\d+)$/, "$$$1") + ":$" + address(firstColumn + width - 1, firstRow + count - 2).replace(/(\\d+)$/, "$$$1"));
  }
  var nextCount = count + (change.action === "insert" ? 1 : -1);
  if (change.sequence) {
    for (var sequenceIndex = 0; sequenceIndex < change.sequence.rows.length; sequenceIndex++) {
      var offset = change.sequence.rows[sequenceIndex];
      if (change.sequence.column >= width || offset >= nextCount) throw new Error("Invalid spreadsheet sequence position");
      var sequenceCell = sheet.GetRange(address(firstColumn + change.sequence.column, firstRow + offset));
      if (sequenceCell.SetNumberFormat("@") !== true) throw new Error("Cannot preserve spreadsheet sequence text");
      sequenceCell.SetValue(String(offset + 1));
    }
  }
  for (var validationIndex = 0; validationIndex < prototypeValidations.length; validationIndex++) {
    var rule = prototypeValidations[validationIndex];
    var targetValidation = sheet.GetRange(address(firstColumn + rule.column, firstRow) + ":" + address(firstColumn + rule.column, firstRow + nextCount - 1)).GetValidation();
    targetValidation.Delete();
    targetValidation.Add(rule.type, rule.alert, rule.operator, rule.formula1, rule.formula2);
    targetValidation.SetIgnoreBlank(rule.ignoreBlank);
    targetValidation.SetShowError(rule.showError);
    targetValidation.SetErrorTitle(rule.errorTitle);
    targetValidation.SetErrorMessage(rule.errorMessage);
  }
  var formulaBindings = ${JSON.stringify(job.formulaBindings ?? [])};
  for (var bindingIndex = 0; bindingIndex < formulaBindings.length; bindingIndex++) {
    var binding = formulaBindings[bindingIndex];
    if (binding.lastColumnOffset >= width) throw new Error("Invalid internal formula binding column");
    var defined = Api.GetDefName(binding.name);
    if (!defined) throw new Error("Missing internal formula binding");
    defined.SetRefersTo("'" + sheet.GetName().replace(/'/g, "''") + "'!$" + address(firstColumn + binding.firstColumnOffset, firstRow).replace(/(\\d+)$/, "$$$1") + ":$" + address(firstColumn + binding.lastColumnOffset, firstRow + nextCount - 1).replace(/(\\d+)$/, "$$$1"));
  }
}
${
  job.uploadPocTargets?.length
    ? `var uploadProjection = JSON.parse((${spreadsheetUploadPocCommand.toString()})(${JSON.stringify({ guid: uploadPocGuid, mark: true, preview: uploadPocPreview, targets: job.uploadPocTargets })}));
if (!uploadProjection.ok) throw new Error(uploadProjection.error);`
    : ""
}
Api.RecalculateAllFormulas();
${
  job.projectDropdownTargets
    ? `(${spreadsheetProjectDropdownIndicatorCommand.toString()})(${JSON.stringify({ targets: job.projectDropdownTargets })});`
    : ""
}
builder.SaveFile("xlsx", ${JSON.stringify(outputName)});
${
  job.pdfName && job.pdfCheckboxes?.targets.length
    ? `var restoreCheckboxPrint = (${drawSpreadsheetPdfCheckboxes.toString()})(${JSON.stringify(job.pdfCheckboxes.sheet)}, ${JSON.stringify(job.pdfCheckboxes.targets)});`
    : ""
}
${job.pdfName ? `builder.SaveFile("pdf", ${JSON.stringify(job.pdfName)});` : ""}
${job.pdfName && job.pdfCheckboxes?.targets.length ? "restoreCheckboxPrint();" : ""}
builder.CloseFile();
`;
};
