import { unzipSync } from "fflate";

import { templateArchiveText } from "../package";
import { spreadsheetColumnName } from "./contract";
import { processSpreadsheet } from "./engine";
import { withSpreadsheetExportSnapshot } from "./export-snapshot";
import { unprotectSpreadsheet } from "./protection";
import { readSpreadsheetWorkbook } from "./workbook";
import { spreadsheetXmlChildren as children, spreadsheetXmlTree } from "./xml";

const checkboxBagPath = "xl/featurePropertyBag/featurePropertyBag.xml";
const checkboxExtension = "{C7286773-470A-42A8-94C5-96B5CB345126}";

/** Draw only Boolean cells whose XLSX styles explicitly declare an in-cell checkbox. */
export const renderSpreadsheetPdf = async (
  bytes: Uint8Array,
  convert: (key: string) => Promise<Uint8Array>,
  signal: AbortSignal
): Promise<Uint8Array> => {
  const fallback = () => withSpreadsheetExportSnapshot(bytes, convert, signal);
  let hasCheckboxBag = false;
  unzipSync(bytes, {
    filter: ({ name }) => {
      hasCheckboxBag ||= name === checkboxBagPath;
      return false;
    },
  });
  if (!hasCheckboxBag) {
    return fallback();
  }
  const workbook = readSpreadsheetWorkbook(bytes);
  const bag = spreadsheetXmlTree(
    templateArchiveText(workbook.archive, checkboxBagPath)
  );
  if (
    !children(bag, "bag").some(
      ({ attributes }) => attributes.type === "Checkbox"
    )
  ) {
    return fallback();
  }
  const relationships = spreadsheetXmlTree(
    templateArchiveText(workbook.archive, "xl/_rels/workbook.xml.rels")
  );
  const stylesTarget = children(relationships, "Relationship").find(
    ({ attributes }) =>
      attributes.Type ===
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" &&
      attributes.TargetMode !== "External"
  )?.attributes.Target;
  if (!stylesTarget) {
    return fallback();
  }
  const stylesPath = stylesTarget.startsWith("/")
    ? stylesTarget.slice(1)
    : `xl/${stylesTarget}`;
  const styles = spreadsheetXmlTree(
    templateArchiveText(workbook.archive, stylesPath)
  );
  const [cellXfs] = children(styles, "cellXfs");
  if (!cellXfs) {
    return fallback();
  }
  const checkboxStyles = new Set<number>();
  for (const [index, xf] of children(cellXfs, "xf").entries()) {
    const extensions = children(xf, "extLst").flatMap((list) =>
      children(list, "ext")
    );
    if (
      extensions.some(
        (ext) =>
          ext.attributes.uri === checkboxExtension &&
          children(ext, "xfComplement").some(
            (complement) => complement.attributes.i === "0"
          )
      )
    ) {
      checkboxStyles.add(index);
    }
  }
  if (!checkboxStyles.size) {
    return fallback();
  }
  const mergesByAnchor = new Map(
    workbook.merges.map((range) => [
      `${spreadsheetColumnName(range.firstColumn)}${range.firstRow + 1}`,
      range,
    ])
  );
  const targets = [];
  for (const cell of workbook.cells.values()) {
    if (
      cell.type !== "b" ||
      cell.formula !== null ||
      typeof cell.value !== "boolean" ||
      !checkboxStyles.has(cell.style)
    ) {
      continue;
    }
    const merge = mergesByAnchor.get(cell.address);
    targets.push({
      address: merge
        ? `${cell.address}:${spreadsheetColumnName(merge.lastColumn)}${merge.lastRow + 1}`
        : cell.address,
      checked: cell.value,
      column: cell.column,
      row: cell.row,
    });
  }
  if (!targets.length) {
    return fallback();
  }
  signal.throwIfAborted();
  // Only the private render input is unprotected. Nothing is written back.
  const { pdf } = await processSpreadsheet(unprotectSpreadsheet(bytes), {
    pdf: true,
    pdfCheckboxes: { sheet: workbook.sheet, targets },
  });
  signal.throwIfAborted();
  if (!pdf) {
    throw new Error("Spreadsheet Builder returned no PDF");
  }
  return pdf;
};
