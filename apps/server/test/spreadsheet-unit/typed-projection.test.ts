import { expect, test } from "bun:test";

import { unzipSync } from "fflate";

import { spreadsheetBindingSchema } from "../../src/documents/spreadsheets/contract";
import { extractTypedSpreadsheetAnswers } from "../../src/documents/spreadsheets/typed-answers";
import {
  projectNativeSpreadsheet,
  projectTypedSpreadsheet,
  validateTypedSpreadsheet,
} from "../../src/documents/spreadsheets/typed-projection";
import {
  extractSpreadsheetData,
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "../../src/documents/spreadsheets/workbook";
import { fixtureBindings, fixtureWorkbook, mutatePart } from "./fixture";

test("projects native cell values without importing styles or formula caches", () => {
  const { fields, table } = fixtureBindings();
  const bindings = spreadsheetBindingSchema.parse({
    fields,
    table: {
      ...table,
      columns: table?.columns.map((column) =>
        column.key === "note"
          ? { ...column, options: ["1", "2", "3"], type: "dropdown" }
          : column
      ),
    },
    version: 1,
  });
  const base = fixtureWorkbook({
    cells: [
      { address: "B4", value: true },
      { address: "A6", value: 9 },
      { address: "B6", value: false },
      { address: "D4", formula: "A4*2", value: 0 },
      { address: "D5", formula: "A5*2", value: 0 },
    ],
  });
  const previous = readSpreadsheetWorkbook(base);
  const contract = resolveSpreadsheetContract(bindings, previous);
  const current = readSpreadsheetWorkbook(
    fixtureWorkbook({
      cells: [
        { address: "A1", style: 1, value: "Merged answer" },
        { address: "D1", value: 46_364 },
        { address: "A4", value: -1.25 },
        { address: "C4", value: 2 },
        { address: "D4", formula: "A4*2", value: 999 },
        { address: "B5", value: false },
        { address: "D5", formula: "A5*2", value: 0 },
      ],
    })
  );
  const result = projectNativeSpreadsheet(base, previous, current, contract);
  const { cells } = readSpreadsheetWorkbook(result);
  expect(cells.get("A1")).toMatchObject({ style: 0, value: "Merged answer" });
  expect(cells.get("D1")?.value).toBe(46_364);
  expect(cells.get("A4")?.value).toBe(-1.25);
  expect(cells.get("B4")?.value).toBe(false);
  expect(cells.get("B5")?.value).toBe(false);
  expect(cells.get("B6")?.value).toBeNull();
  expect(cells.get("C4")?.value).toBe("2");
  expect(cells.get("D4")).toMatchObject({ formula: "A4*2", value: 0 });
  expect(extractTypedSpreadsheetAnswers(result, bindings).data.date).toBe(
    "08/12/2569"
  );
});

test("accepts numeric Text on opening and stores it as literal text on the next write", () => {
  const bindings = fixtureBindings();
  const base = fixtureWorkbook({
    cells: [
      { address: "A1", value: 123 },
      { address: "A4", value: 17 },
      { address: "C4", value: "00017" },
      { address: "C5", value: 0 },
    ],
  });
  const previous = readSpreadsheetWorkbook(base);
  const contract = resolveSpreadsheetContract(bindings, previous);
  expect(validateTypedSpreadsheet(base, bindings)).toEqual([]);
  for (const result of [
    projectNativeSpreadsheet(base, previous, previous, contract),
    projectTypedSpreadsheet(base, bindings, []),
  ]) {
    const { cells } = readSpreadsheetWorkbook(result);
    expect(cells.get("A1")).toMatchObject({ formula: null, value: "123" });
    expect(cells.get("A4")?.value).toBe(17);
    expect(cells.get("C4")?.value).toBe("00017");
    expect(cells.get("C5")).toMatchObject({ formula: null, value: "0" });
  }
  const typed = projectTypedSpreadsheet(base, bindings, [
    { fieldId: "folio_agency", rowIndex: null, value: -12.5 },
  ]);
  expect(readSpreadsheetWorkbook(typed).cells.get("A1")?.value).toBe("-12.5");
  const locked = new Set(["agency", "C5"]);
  for (const result of [
    projectNativeSpreadsheet(base, previous, previous, contract, locked),
    projectTypedSpreadsheet(base, bindings, [], locked),
  ]) {
    const { cells } = readSpreadsheetWorkbook(result);
    expect(cells.get("A1")?.value).toBe(123);
    expect(cells.get("C5")?.value).toBe(0);
  }
});

test("leaves formula caches and Excel errors in Text invalid, not literal answers", () => {
  const bindings = fixtureBindings();
  const base = fixtureWorkbook({
    cells: [
      { address: "A1", formula: "1+1", value: 2 },
      { address: "C4", type: "e", value: "#VALUE!" },
    ],
  });
  expect(
    validateTypedSpreadsheet(base, bindings).map((issue) => issue.address)
  ).toEqual(["A1", "C4"]);
  const workbook = readSpreadsheetWorkbook(base);
  expect(() =>
    projectNativeSpreadsheet(
      base,
      workbook,
      workbook,
      resolveSpreadsheetContract(bindings, workbook)
    )
  ).toThrow(
    expect.objectContaining({
      issues: [
        { address: "A1", fieldId: "folio_agency" },
        { address: "C4", fieldId: "folio_note" },
      ],
    })
  );
});

test("aggregates invalid native values, including unchanged legacy values", () => {
  const bindings = fixtureBindings();
  const legacy = { address: "D1", value: "8 ธ.ค. 69" };
  const base = fixtureWorkbook({ cells: [legacy] });
  const previous = readSpreadsheetWorkbook(base);
  const contract = resolveSpreadsheetContract(bindings, previous);
  const current = readSpreadsheetWorkbook(
    fixtureWorkbook({
      cells: [legacy, { address: "B4", value: "FALSE" }],
    })
  );
  expect(() =>
    projectNativeSpreadsheet(base, previous, current, contract)
  ).toThrow(
    expect.objectContaining({
      issues: [
        { address: "D1", fieldId: "folio_date" },
        { address: "B4", fieldId: "folio_active" },
      ],
    })
  );
});

test("rejects protected native edits and formulas before projecting any values", () => {
  const base = fixtureWorkbook({ cells: [] });
  const previous = readSpreadsheetWorkbook(base);
  const contract = resolveSpreadsheetContract(fixtureBindings(), previous);
  for (const { cell, error, locked } of [
    {
      cell: { address: "B1", value: "Merged follower" },
      error: "protected cell",
    },
    {
      cell: { address: "A1", value: "Locked Prefill" },
      error: "protected cell",
      locked: new Set(["agency"]),
    },
    { cell: { address: "A4", formula: "1+1", value: 2 }, error: "formula" },
    { cell: { address: "$A$4", value: 2 }, error: "worksheet cell address" },
  ]) {
    const current = readSpreadsheetWorkbook(fixtureWorkbook({ cells: [cell] }));
    expect(() =>
      projectNativeSpreadsheet(base, previous, current, contract, locked)
    ).toThrow(error);
  }
});

const scalar = (fieldId: string, value: string | number | boolean | null) => ({
  fieldId,
  rowIndex: null,
  value,
});
const date = (value: string | null) => scalar("folio_date", value);

test("projects merged text literally and seeds unchecked flags only on active rows", () => {
  const bindings = fixtureBindings();
  const base = fixtureWorkbook({
    cells: [
      { address: "D4", formula: "A4*2", value: 0 },
      { address: "C5", value: "existing" },
    ],
  });
  const result = projectTypedSpreadsheet(base, bindings, [
    scalar("folio_agency", "=1+1 _x000A__x000D_\n"),
    { fieldId: "folio_quantity", rowIndex: 6, value: 0 },
  ]);
  const { cells } = readSpreadsheetWorkbook(result);
  expect(cells.get("A1")).toMatchObject({
    formula: null,
    value: "=1+1 _x000A__x000D_\n",
  });
  expect(cells.get("B4")).toBeUndefined();
  expect(cells.get("B5")).toMatchObject({ type: "b", value: false });
  expect(cells.get("A7")?.value).toBe(0);
  expect(cells.get("B7")).toMatchObject({ type: "b", value: false });
  expect(cells.get("D4")?.formula).toBe("A4*2");
  expect(readSpreadsheetWorkbook(base).cells.get("A1")).toBeUndefined();
  expect(unzipSync(result)["xl/workbook.xml"]).toEqual(
    unzipSync(base)["xl/workbook.xml"]
  );
});

test("unchecked flags don't create rows, including when the last attachment is removed", () => {
  const fixture = fixtureBindings();
  const bindings = spreadsheetBindingSchema.parse({
    ...fixture,
    table: {
      ...fixture.table,
      columns: fixture.table?.columns.map((column) =>
        column.id === "folio_note"
          ? { ...column, attachment: { category: null } }
          : column
      ),
    },
  });
  const base = fixtureWorkbook({
    cells: [
      { address: "A4", value: 1 },
      { address: "D4", formula: "A4*2", value: 2 },
      { address: "C6", value: "https://attachments.invalid/file" },
      { address: "B7", value: "FALSE" },
      { address: "B8", value: false },
    ],
  });
  const initial = projectTypedSpreadsheet(base, bindings, []);
  expect(readSpreadsheetWorkbook(initial).cells.get("B4")?.value).toBe(false);
  const ticked = projectTypedSpreadsheet(initial, bindings, [
    { fieldId: "folio_active", rowIndex: 4, value: true },
  ]);
  expect(readSpreadsheetWorkbook(ticked).cells.get("B5")?.value).toBe(true);
  const cleared = projectTypedSpreadsheet(ticked, bindings, [
    { fieldId: "folio_quantity", rowIndex: 3, value: null },
    { fieldId: "folio_active", rowIndex: 4, value: false },
    { fieldId: "folio_quantity", rowIndex: 5, value: null },
    { fieldId: "folio_quantity", rowIndex: 6, value: null },
  ]);
  const workbook = readSpreadsheetWorkbook(cleared);
  const { cells } = workbook;
  expect(cells.get("B4")?.value ?? null).toBeNull();
  expect(cells.get("B5")?.value).toBeNull();
  expect(cells.get("B6")?.value).toBe(false);
  expect(cells.get("B7")?.value).toBe("FALSE");
  expect(cells.get("B8")?.value).toBe(false);
  expect(
    extractSpreadsheetData(
      workbook,
      resolveSpreadsheetContract(bindings, workbook),
      false
    ).rowIndices
  ).toEqual([2, 3, 4]);
  const attachmentOnly = projectTypedSpreadsheet(
    cleared,
    bindings,
    [],
    new Set(),
    {
      active: new Set([4]),
      cleared: new Set([5]),
    }
  );
  const attachmentCells = readSpreadsheetWorkbook(attachmentOnly).cells;
  expect(attachmentCells.get("B5")?.value).toBe(false);
  expect(attachmentCells.get("B6")?.value).toBeNull();
});

test("projects actual date serials and reuses its styles across repeated cross-year edits", () => {
  for (const [date1904, serial] of [
    [false, 46_364],
    [true, 44_902],
  ] as const) {
    const base = fixtureWorkbook({
      cells: [{ address: "D1", style: 1 }],
      date1904,
    });
    const bindings = fixtureBindings();
    const first = projectTypedSpreadsheet(base, bindings, [date("08/12/2569")]);
    expect(readSpreadsheetWorkbook(first).cells.get("D1")?.value).toBe(serial);
    const second = projectTypedSpreadsheet(first, bindings, [
      date("01/01/2570"),
    ]);
    expect(readSpreadsheetWorkbook(second).cells.get("D1")?.value).toBe(
      serial + 24
    );
    const styles = new TextDecoder().decode(unzipSync(second)["xl/styles.xml"]);
    expect(styles).toContain('cellXfs count="3"');
    expect(styles).toContain('numFmts count="1"');
    expect(styles).toContain(`[=${serial + 24}]dd/mm/&quot;2570&quot;`);
    expect(styles).toContain('<protection locked="0">');
    const cleared = projectTypedSpreadsheet(second, bindings, [date(null)]);
    expect(readSpreadsheetWorkbook(cleared).cells.get("D1")?.value).toBeNull();
  }
});

test("repairs a wrong-year style even when the selected serial did not change", () => {
  const bindings = fixtureBindings();
  const projected = projectTypedSpreadsheet(fixtureWorkbook(), bindings, [
    date("08/12/2569"),
  ]);
  const stale = mutatePart(projected, "xl/styles.xml", (xml) =>
    xml.replace("&quot;2569&quot;", "&quot;2570&quot;")
  );
  const repaired = projectTypedSpreadsheet(stale, bindings, [
    date("08/12/2569"),
  ]);
  expect(readSpreadsheetWorkbook(repaired).cells.get("D1")?.value).toBe(46_364);
  const styles = new TextDecoder().decode(unzipSync(repaired)["xl/styles.xml"]);
  expect(styles).toContain("[=46364]dd/mm/&quot;2569&quot;");
  expect(styles).not.toContain("&quot;2570&quot;");
});

const field = (key: string, type: string) => ({
  anchor: `folio_${key}`,
  id: `folio_${key}`,
  key,
  label: key,
  type,
});
test("validates exact options and excludes managed field kinds at moved anchors", () => {
  const base = fixtureWorkbook({
    cells: [],
    names: {
      folio_attachment: "Form!$F$1",
      folio_boolean: "Form!$G$3",
      folio_choice: "Form!$G$1",
      folio_picture: "Form!$H$1",
      folio_source: "Form!$I$1",
    },
  });
  const bindings = spreadsheetBindingSchema.parse({
    fields: [
      { ...field("attachment", "text"), attachment: { category: null } },
      field("boolean", "boolean"),
      { ...field("choice", "dropdown"), options: ["=exact", "A"] },
      field("picture", "picture"),
      { ...field("source", "dropdown"), source: "pdms-project-name" },
    ],
    table: null,
    version: 1,
  });
  for (const id of ["folio_attachment", "folio_picture", "folio_source"]) {
    expect(() =>
      projectTypedSpreadsheet(base, bindings, [scalar(id, null)])
    ).toThrow();
  }
  expect(() =>
    projectTypedSpreadsheet(base, bindings, [scalar("folio_choice", "a")])
  ).toThrow();
  const result = projectTypedSpreadsheet(base, bindings, [
    scalar("folio_choice", "=exact"),
  ]);
  const { cells } = readSpreadsheetWorkbook(result);
  expect(cells.get("G1")).toMatchObject({ formula: null, value: "=exact" });
  expect(cells.get("G3")).toMatchObject({ type: "b", value: false });
});

test("rejects unsafe edits and surfaces legacy values without blocking repairs in other cells", () => {
  const base = fixtureWorkbook({
    cells: [
      { address: "D1", value: "2026-12-08" },
      { address: "B4", value: "FALSE" },
    ],
  });
  const bindings = fixtureBindings();
  const bool = { fieldId: "folio_active", rowIndex: 3, value: false };
  for (const edits of [
    [date("29/02/2443")],
    [date("29/02/2568")],
    [date("01/01/2442")],
    [date("08/12/2569\n")],
    [date("08/12/25690")],
    [date("2026-12-08")],
    [{ ...bool, value: null }],
    [{ ...bool, rowIndex: 2 }],
    [{ ...bool, fieldId: "folio_total" }],
    [{ ...bool, fieldId: "folio_stale" }],
    [{ ...bool, fieldId: "folio_quantity", value: Infinity }],
    [bool, bool],
  ]) {
    expect(() => projectTypedSpreadsheet(base, bindings, edits)).toThrow();
  }
  expect(() =>
    projectTypedSpreadsheet(base, bindings, [bool], new Set(["B4"]))
  ).toThrow();
  expect(validateTypedSpreadsheet(base, bindings)).toEqual([
    { address: "D1", fieldId: "folio_date", rowIndex: null },
    { address: "B4", fieldId: "folio_active", rowIndex: 3 },
  ]);
  const repaired = projectTypedSpreadsheet(base, bindings, [
    date("29/02/2567"),
  ]);
  expect(validateTypedSpreadsheet(repaired, bindings)).toEqual([
    { address: "B4", fieldId: "folio_active", rowIndex: 3 },
  ]);
});

test("preserves worksheet protection when projecting server-approved values", () => {
  const base = mutatePart(
    fixtureWorkbook(),
    "xl/worksheets/sheet1.xml",
    (xml) =>
      xml.replace("</sheetData>", '</sheetData><sheetProtection sheet="1"/>')
  );
  const result = projectTypedSpreadsheet(base, fixtureBindings(), [
    date("08/12/2569"),
  ]);
  expect(
    new TextDecoder().decode(unzipSync(result)["xl/worksheets/sheet1.xml"])
  ).toContain('<sheetProtection sheet="1">');
});
