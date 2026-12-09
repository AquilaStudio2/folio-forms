// oxlint-disable no-await-in-loop -- Each Builder iteration reopens the previous output.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { spreadsheetBuddhistDate } from "../../src/documents/spreadsheets/calendar";
import { decorateSpreadsheetCheckboxes } from "../../src/documents/spreadsheets/checkbox-export";
import { extractTypedSpreadsheetAnswers } from "../../src/documents/spreadsheets/typed-answers";
import {
  projectNativeSpreadsheet,
  projectTypedSpreadsheet,
  restoreTypedSpreadsheetDateDisplay,
  typedSpreadsheetRoundtripMatches,
} from "../../src/documents/spreadsheets/typed-projection";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "../../src/documents/spreadsheets/workbook";
import { fixtureBindings, fixtureWorkbook } from "../spreadsheet-unit/fixture";
import { SpreadsheetRuntime } from "./runtime-fixture";

const runtime = new SpreadsheetRuntime();
const suite =
  process.env.RUN_SPREADSHEET_RUNTIME === "1" ? describe : describe.skip;

suite("typed projection date display in ONLYOFFICE 9.4", () => {
  beforeAll(() => runtime.start(), 20_000);
  afterAll(() => runtime.stop(), 20_000);

  test("reopens a genuine serial with the matching Buddhist year across year and epoch changes", async () => {
    const bindings = fixtureBindings();
    for (const date1904 of [false, true]) {
      let bytes = fixtureWorkbook({
        cells: [{ address: "D1", style: 1 }],
        date1904,
      });
      for (const value of ["08/12/2569", "01/01/2570"]) {
        bytes = projectTypedSpreadsheet(bytes, bindings, [
          { fieldId: "folio_date", rowIndex: null, value },
        ]);
        await runtime.write("date-input.xlsx", bytes);
        await runtime.run(`builder.OpenFile("/work/date-input.xlsx");
var sheet = Api.GetActiveSheet();
sheet.GetRange("D:D").SetColumnWidth(22);
sheet.GetRange("Z1").SetValue("display:" + sheet.GetRange("D1").GetText());
builder.SaveFile("xlsx", "/work/date-output.xlsx");
builder.CloseFile();`);
        bytes = await runtime.read("date-output.xlsx");
        const reopened = readSpreadsheetWorkbook(bytes);
        const serial = reopened.cells.get("D1")?.value;
        expect(typeof serial).toBe("number");
        expect(
          spreadsheetBuddhistDate(serial as number, reopened.date1904)
        ).toBe(value);
        expect(reopened.cells.get("Z1")?.value).toBe(`display:${value}`);
      }
    }
  }, 45_000);

  test("reopens native numeric Text answers as exact literal strings after recalculation", async () => {
    const bindings = fixtureBindings();
    const base = fixtureWorkbook({
      cells: [
        { address: "A1", value: 123 },
        { address: "A4", value: 5 },
        { address: "C4", value: "00017" },
        { address: "D4", formula: "A4*2", value: 0 },
      ],
    });
    const before = readSpreadsheetWorkbook(base);
    const contract = resolveSpreadsheetContract(bindings, before);
    const native = readSpreadsheetWorkbook(
      fixtureWorkbook({
        cells: [
          { address: "A1", value: 123 },
          { address: "A4", value: 5 },
          { address: "C4", value: "00017" },
          { address: "C5", value: -2.5 },
          { address: "D4", formula: "A4*2", value: 10 },
        ],
      })
    );
    const projected = projectNativeSpreadsheet(base, before, native, contract);
    await runtime.write("text-projected.xlsx", projected);
    await runtime.runJob("text-projected.xlsx", {});
    const { cells } = readSpreadsheetWorkbook(
      await runtime.read("canonical.xlsx")
    );
    expect(cells.get("A1")).toMatchObject({ formula: null, value: "123" });
    expect(cells.get("C4")?.value).toBe("00017");
    expect(cells.get("C5")).toMatchObject({ formula: null, value: "-2.5" });
    expect(cells.get("A4")?.value).toBe(5);
    expect(cells.get("D4")).toMatchObject({ formula: "A4*2", value: 10 });
  });

  test("recalculates projected values after moving a physical data row", async () => {
    const bindings = fixtureBindings();
    const projected = projectTypedSpreadsheet(fixtureWorkbook(), bindings, [
      { fieldId: "folio_date", rowIndex: null, value: "08/12/2569" },
      { fieldId: "folio_quantity", rowIndex: 5, value: 3 },
      { fieldId: "folio_note", rowIndex: 5, value: "=literal" },
    ]);
    const before = readSpreadsheetWorkbook(projected);
    const rowChange = {
      action: "delete" as const,
      bodyName: "folio_body",
      index: 1,
      inputColumns: [0, 1, 2],
    };
    const decoratedInput = decorateSpreadsheetCheckboxes(projected, bindings);
    const propertyBag = "xl/featurePropertyBag/featurePropertyBag.xml";
    expect(
      readSpreadsheetWorkbook(decoratedInput).archive[propertyBag]
    ).toBeDefined();
    await runtime.write("projected.xlsx", decoratedInput);
    await runtime.runJob("projected.xlsx", { rowChange });
    const calculated = await runtime.read("canonical.xlsx");
    const after = readSpreadsheetWorkbook(calculated);
    const contract = resolveSpreadsheetContract(bindings, after);
    expect(
      typedSpreadsheetRoundtripMatches(
        before,
        after,
        resolveSpreadsheetContract(bindings, before),
        contract,
        rowChange
      )
    ).toBe(true);
    const dated =
      restoreTypedSpreadsheetDateDisplay(after, contract) ?? calculated;
    const final = decorateSpreadsheetCheckboxes(dated, bindings);
    expect(readSpreadsheetWorkbook(final).archive[propertyBag]).toBeDefined();
    const answers = extractTypedSpreadsheetAnswers(final, bindings);
    expect(answers.errors).toEqual([]);
    expect(answers.data).toEqual({
      activities: [
        { active: false, note: "First", quantity: 0, total: 0 },
        { active: false, note: "=literal", quantity: 3, total: 6 },
        { active: true, note: "Last", quantity: 4, total: 8 },
      ],
      agency: "Agency",
      date: "08/12/2569",
    });
  }, 15_000);
});
