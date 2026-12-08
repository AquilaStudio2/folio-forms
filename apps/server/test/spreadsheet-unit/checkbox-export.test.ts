import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";

import { strToU8, unzipSync, zipSync } from "fflate";

import { templateArchiveText } from "../../src/documents/package";
import { decorateSpreadsheetCheckboxes } from "../../src/documents/spreadsheets/checkbox-export";
import { readSpreadsheetWorkbook } from "../../src/documents/spreadsheets/workbook";
import {
  spreadsheetXmlChildren,
  spreadsheetXmlTree,
} from "../../src/documents/spreadsheets/xml";
import { fixtureBindings, fixtureWorkbook, mutatePart } from "./fixture";

const sheet = "xl/worksheets/sheet1.xml";
const styles = "xl/styles.xml";
const rels = "xl/_rels/workbook.xml.rels";
const bag = "xl/featurePropertyBag/featurePropertyBag.xml";
// Generated with XlsxWriter 3.2.9: insert_checkbox("A1", True), insert_checkbox("A2", False).
const reference =
  '<FeaturePropertyBags xmlns="http://schemas.microsoft.com/office/spreadsheetml/2022/featurepropertybag"><bag type="Checkbox"/><bag type="XFControls"><bagId k="CellControl">0</bagId></bag><bag type="XFComplement"><bagId k="XFControls">1</bagId></bag><bag type="XFComplements" extRef="XFComplementsMapperExtRef"><a k="MappedFeaturePropertyBags"><bagId>2</bagId></a></bag></FeaturePropertyBags>';

const fixture = () =>
  fixtureWorkbook({
    cells: [
      { address: "B2", value: true },
      { address: "A4", value: 0 },
      { address: "B4", style: 1, value: true },
      { address: "B5", style: 1, value: false },
      { address: "B7", value: "FALSE" },
      { address: "B8", formula: "A4=0", value: true },
      { address: "B9", value: true },
      { address: "C4", value: true },
      { address: "D1", value: false },
    ],
  });

test("writes XlsxWriter-compatible checkbox metadata without modifying canonical cell values", () => {
  const base = mutatePart(fixture(), sheet, (xml) =>
    xml.replace("<sheetData>", "<sheetData><!--keep me-->")
  );
  const bindings = fixtureBindings();
  const result = decorateSpreadsheetCheckboxes(base, bindings);
  const before = unzipSync(base);
  const after = unzipSync(result);
  const get = (name: string) => templateArchiveText(after, name);
  expect(get(bag)).toBe(reference);
  expect(get(rels)).toContain(
    'Type="http://schemas.microsoft.com/office/2022/11/relationships/FeaturePropertyBag" Target="featurePropertyBag/featurePropertyBag.xml"'
  );
  expect(get("[Content_Types].xml")).toContain(
    'PartName="/xl/featurePropertyBag/featurePropertyBag.xml" ContentType="application/vnd.ms-excel.featurepropertybag+xml"'
  );
  const [xfs] = spreadsheetXmlChildren(
    spreadsheetXmlTree(get(styles)),
    "cellXfs"
  );
  ok(xfs);
  const [defaultStyle, baseStyle, checkbox] = spreadsheetXmlChildren(xfs, "xf");
  expect(defaultStyle?.children).toEqual([]);
  expect(checkbox?.attributes).toEqual(baseStyle?.attributes);
  expect(checkbox?.children[0]).toEqual(baseStyle?.children[0]);
  ok(checkbox);
  const [extensions] = spreadsheetXmlChildren(checkbox, "extLst");
  ok(extensions);
  const [extension] = spreadsheetXmlChildren(extensions, "ext");
  ok(extension);
  expect(extension?.attributes.uri).toBe(
    "{C7286773-470A-42A8-94C5-96B5CB345126}"
  );
  expect(
    spreadsheetXmlChildren(extension, "xfComplement")[0]?.attributes
  ).toEqual({
    i: "0",
    "xmlns:xfpb":
      "http://schemas.microsoft.com/office/spreadsheetml/2022/featurepropertybag",
  });
  const { cells } = readSpreadsheetWorkbook(result);
  expect(cells.get("B4")).toMatchObject({ style: 2, type: "b", value: true });
  expect(cells.get("B5")).toMatchObject({ style: 2, type: "b", value: false });
  expect(get(sheet)).toBe(
    templateArchiveText(before, sheet).replaceAll(
      /r="B(?<row>[45])" t="b" s="1"/gu,
      'r="B$<row>" t="b" s="2"'
    )
  );
  for (const [path, data] of Object.entries(before)) {
    if (![sheet, styles, rels, "[Content_Types].xml"].includes(path)) {
      expect(after[path]).toEqual(data);
    }
  }
  expect(decorateSpreadsheetCheckboxes(result, bindings)).toBe(result);
});

test("retains verified bytes when an existing feature bag or incompatible style cannot be merged", () => {
  const base = fixture();
  const bindings = fixtureBindings();
  const withForeignBag = zipSync({
    ...unzipSync(base),
    [bag]: strToU8(reference.replace('type="Checkbox"', 'type="Unknown"')),
  });
  expect(decorateSpreadsheetCheckboxes(withForeignBag, bindings)).toBe(
    withForeignBag
  );
  const ambiguous = mutatePart(base, styles, (xml) =>
    xml.replace(
      '<protection locked="0"/></xf>',
      '<protection locked="0"/><extLst><ext uri="foreign"/></extLst></xf>'
    )
  );
  expect(decorateSpreadsheetCheckboxes(ambiguous, bindings)).toBe(ambiguous);
});

test("decorates a moved merged scalar anchor and uses the default style when no explicit style exists", () => {
  const base = mutatePart(
    fixtureWorkbook({
      cells: [
        { address: "F3", value: false },
        { address: "G3", value: true },
      ],
      merges: ["F3:G3"],
      names: { folio_agency: "Form!$F$3:$G$3" },
    }),
    sheet,
    (xml) => xml.replace('r="F3" t="b" s="0"', 'r="F3" t="b"')
  );
  const [scalar] = fixtureBindings().fields;
  ok(scalar);
  const result = decorateSpreadsheetCheckboxes(base, {
    fields: [{ ...scalar, type: "boolean" }],
    table: null,
    version: 1,
  });
  const { cells } = readSpreadsheetWorkbook(result);
  expect(cells.get("F3")).toMatchObject({ style: 2, type: "b", value: false });
  expect(cells.get("G3")).toMatchObject({ style: 0, type: "b", value: true });
});

test("does not decorate potentially locked prefill, but allows editable prefill", () => {
  const bytes = fixtureWorkbook({
    cells: [{ address: "A1", value: true }],
    merges: [],
    names: { folio_agency: "Form!$A$1" },
  });
  const [scalar] = fixtureBindings().fields;
  ok(scalar);
  const field = {
    ...scalar,
    prefillPointer: "/flag",
    type: "boolean" as const,
  };
  const locked = decorateSpreadsheetCheckboxes(bytes, {
    fields: [{ ...field, prefillPolicy: "lock_when_available" }],
    table: null,
    version: 1,
  });
  expect(locked).toBe(bytes);
  const editable = decorateSpreadsheetCheckboxes(bytes, {
    fields: [{ ...field, prefillPolicy: "editable" }],
    table: null,
    version: 1,
  });
  expect(readSpreadsheetWorkbook(editable).cells.get("A1")).toMatchObject({
    style: 2,
    type: "b",
    value: true,
  });
});
