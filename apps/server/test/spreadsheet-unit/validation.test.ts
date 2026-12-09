import { describe, expect, test } from "bun:test";

import { protectSpreadsheetOpening } from "../../src/documents/spreadsheets/protection";
import {
  applySpreadsheetValidation,
  mismatchedSpreadsheetDraftValidations,
  prepareCorrectionValidations,
} from "../../src/documents/spreadsheets/validation";
import {
  readSpreadsheetWorkbook,
  resolveSpreadsheetContract,
} from "../../src/documents/spreadsheets/workbook";
import {
  descendants,
  workbookXml,
} from "../spreadsheet-runtime/runtime-fixture";
import { fixtureBindings, fixtureWorkbook, mutatePart } from "./fixture";

const workbookRules = (bytes: Uint8Array) =>
  descendants(workbookXml(bytes).sheet, "dataValidation");
const dates = (bytes: Uint8Array) =>
  workbookRules(bytes)
    .filter((r) => r.attributes.type === "date")
    .map((r) => r.attributes.sqref);
describe("authoritative spreadsheet validation", () => {
  test("stores full dropdown values on a protected hidden helper and maps only the editable sheet", () => {
    const bindings = fixtureBindings();
    const [agency] = bindings.fields;
    if (!agency) {
      throw new Error("Missing fixture field");
    }
    agency.type = "dropdown";
    agency.options = [
      "Comma, in value",
      "Semi;colon",
      'Quote " and & < >',
      ...Array.from({ length: 300 }, (_, index) => `ตัวเลือก ${index}`),
    ];
    const bytes = applySpreadsheetValidation(fixtureWorkbook(), bindings);
    const actual = workbookXml(bytes);
    expect(readSpreadsheetWorkbook(bytes).sheet).toBe("Form");
    const helper = descendants(actual.parse("xl/workbook.xml"), "sheet").find(
      (sheet) => sheet.attributes.name === "_folio_options"
    );
    expect(helper?.attributes.state).toBe("veryHidden");
    const helperXml = actual.parse("xl/worksheets/folio-options.xml");
    expect(descendants(helperXml, "t").map((text) => text.text)).toEqual([
      ...agency.options,
      "TRUE",
      "FALSE",
    ]);
    expect(descendants(helperXml, "sheetProtection")[0]?.attributes.sheet).toBe(
      "1"
    );
    const [formats] = descendants(actual.parse("xl/styles.xml"), "cellXfs");
    const styles = formats ? descendants(formats, "xf") : [];
    expect(
      descendants(helperXml, "c").every((cell) => {
        const style = styles[Number(cell.attributes.s)];
        return (
          style &&
          descendants(style, "protection")[0]?.attributes.locked === "1"
        );
      })
    ).toBe(true);
    const validation = descendants(actual.sheet, "dataValidation");
    const list = validation.find((rule) => rule.attributes.sqref === "A1:B1");
    expect(list?.attributes.type).toBe("list");
    const listName = list ? descendants(list, "formula1")[0]?.text : undefined;
    expect(list?.attributes.errorTitle).toBe("ข้อมูลไม่ถูกต้อง");
    expect(list?.attributes.error).toContain("เลือกค่าจากรายการ");
    expect(list?.attributes.error).toContain("ช่อง: Agency");
    expect(listName).toMatch(/^_folio_options_/u);
    expect(actual.names[listName ?? ""]).toBe("'_folio_options'!$A$1:$A$303");
    expect(
      validation.find((rule) => rule.attributes.sqref === "A4:A8")?.attributes
        .type
    ).toBe("custom");
    expect(
      validation.find((rule) => rule.attributes.sqref === "D1:D1")?.attributes
        .type
    ).toBe("date");
  });

  test("editable opening localizes legacy main and x14 rules without rebuilding their validation", () => {
    const bindings = fixtureBindings();
    const [agency, date] = bindings.fields;
    if (!agency || !date) {
      throw new Error("Missing fixture fields");
    }
    agency.type = "dropdown";
    agency.options = ["Agency", "Other"];
    date.label = "หน่วยงาน😀".repeat(40);
    const bytes = applySpreadsheetValidation(fixtureWorkbook(), bindings);
    const legacy = mutatePart(bytes, "xl/worksheets/sheet1.xml", (xml) =>
      xml
        .replace(
          /<dataValidation (?<attributes>[^>]*sqref="A1:B1"[^>]*)>/u,
          (_tag, attributes: string) =>
            `<dataValidation ${attributes.replace(/error="[^"]*" /u, 'error="Enter a valid value for Agency" ').replace(/errorTitle="[^"]*" /u, "")}>`
        )
        .replace(
          /<dataValidation (?<attributes>[^>]*sqref="B4:B8"[^>]*)>/u,
          (_tag, attributes: string) =>
            `<dataValidation ${attributes.replace(/error="[^"]*" /u, 'error="กรุณากรอกข้อมูลให้ตรงกับชนิดของช่อง" ').replace(/errorTitle="[^"]*" /u, "")}>`
        )
        .replace(
          "</worksheet>",
          '<extLst><ext uri="{CCE6A557-97BC-4B89-ADB6-D9C93CAAB3DF}"><x14:dataValidations xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main" count="2"><x14:dataValidation type="custom" allowBlank="1" showErrorMessage="1" errorTitle="Quantity"><x14:formula1><xm:f>ISNUMBER(A4)</xm:f></x14:formula1><xm:sqref>A4:A8</xm:sqref></x14:dataValidation><x14:dataValidation type="custom" allowBlank="1" showErrorMessage="1" errorTitle="Quantity" error="Template author’s message"><x14:formula1><xm:f>ISNUMBER(A4)</xm:f></x14:formula1><xm:sqref>A4:A8</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst></worksheet>'
        )
    );
    const workbook = readSpreadsheetWorkbook(legacy);
    const contract = resolveSpreadsheetContract(bindings, workbook);
    const opened = workbookXml(
      protectSpreadsheetOpening(workbook, contract, new Set())
    );
    const saved = workbookXml(legacy);
    const savedRules = descendants(saved.sheet, "dataValidation");
    const rules = descendants(opened.sheet, "dataValidation");
    const semantics = (items: typeof rules) =>
      items.map(
        ({
          attributes: { error: _error, errorTitle: _title, ...attributes },
          ...rule
        }) => ({
          ...rule,
          attributes,
        })
      );
    expect(semantics(rules)).toEqual(semantics(savedRules));
    expect(opened.names).toEqual(saved.names);
    expect(opened.cells.get("A1")?.children).toEqual(
      saved.cells.get("A1")?.children
    );
    expect(opened.cell("A7").value).toBe("4");
    expect(
      savedRules.find((rule) => rule.attributes.sqref === "A1:B1")?.attributes
        .error
    ).toBe("Enter a valid value for Agency");
    expect(
      rules.find((rule) => rule.attributes.sqref === "A1:B1")?.attributes.error
    ).toContain("ช่อง: Agency");
    const number = rules.find(
      (rule) =>
        !rule.attributes.sqref && rule.attributes.errorTitle === "ข้อมูลไม่ถูกต้อง"
    );
    expect(number?.attributes.error).toContain("0, -3 หรือ 12.5");
    expect(rules.at(-1)?.attributes.error).toBe("Template author’s message");
    expect(
      rules.find((rule) => rule.attributes.sqref === "B4:B8")?.attributes.error
    ).toContain("TRUE หรือ FALSE");
    const dateError = rules.find((rule) => rule.attributes.type === "date")
      ?.attributes.error;
    expect(dateError).toContain("วันที่");
    expect(dateError?.length).toBeLessThanOrEqual(255);
    expect(dateError).not.toMatch(/\p{Surrogate}|\uFFFD/u);
  });
  test("a placeholder adds an Excel input message, including for plain text fields", () => {
    const bindings = fixtureBindings();
    const [agency, date] = bindings.fields;
    if (!agency || !date) {
      throw new Error("Missing fixture field");
    }
    agency.placeholder = "e.g. Department of Something";
    date.placeholder = "dd/mm/yyyy";
    const bytes = applySpreadsheetValidation(fixtureWorkbook(), bindings);
    const actual = workbookXml(bytes);
    const validation = descendants(actual.sheet, "dataValidation");
    const text = validation.find((rule) => rule.attributes.sqref === "A1:B1");
    expect(text?.attributes.type).toBeUndefined();
    expect(text?.attributes.showInputMessage).toBe("1");
    expect(text?.attributes.prompt).toBe(agency.placeholder);
    expect(text?.attributes.promptTitle).toBe(agency.label);
    const withDate = validation.find(
      (rule) => rule.attributes.sqref === "D1:D1"
    );
    expect(withDate?.attributes.type).toBe("date");
    expect(withDate?.attributes.prompt).toBe(date.placeholder);
    const [, plainDate] = fixtureBindings().fields;
    expect(plainDate?.placeholder).toBeNull();
    const noPlaceholder = applySpreadsheetValidation(
      fixtureWorkbook(),
      fixtureBindings()
    );
    const withoutPlaceholder = workbookXml(noPlaceholder);
    expect(
      descendants(withoutPlaceholder.sheet, "dataValidation").find(
        (rule) => rule.attributes.sqref === "A1:B1"
      )
    ).toBeUndefined();
  });
  test("rebuilding a date leaves a foreign custom formula on unchanged plain text", () => {
    const bindings = fixtureBindings();
    const custom =
      '<dataValidation sqref="A1:B1" type="custom"><formula1>LEN(A1)&lt;50</formula1></dataValidation>';
    const bytes = mutatePart(
      fixtureWorkbook(),
      "xl/worksheets/sheet1.xml",
      (xml) =>
        xml.replace(
          "</worksheet>",
          `<dataValidations count="1">${custom}</dataValidations></worksheet>`
        )
    );
    const saved = applySpreadsheetValidation(bytes, bindings);
    const workbook = readSpreadsheetWorkbook(saved);
    const rules = descendants(workbookXml(saved).sheet, "dataValidation");
    const textRule = rules.find((rule) => rule.attributes.sqref === "A1:B1");
    expect(textRule?.attributes.type).toBe("custom");
    expect(textRule && descendants(textRule, "formula1")[0]?.text).toBe(
      "LEN(A1)<50"
    );
    expect(mismatchedSpreadsheetDraftValidations(workbook, bindings)).toEqual(
      []
    );
  });

  test("a Correction releases old date cells and restores the published picture hint without touching history or foreign rules", () => {
    const bindings = fixtureBindings();
    const [picture] = bindings.fields;
    if (!picture) {
      throw new Error("Missing picture field");
    }
    picture.type = "picture";
    const hint =
      '<dataValidation type="none" error="Enter a valid value for Agency" sqref="A1"/>';
    const published = mutatePart(
      applySpreadsheetValidation(fixtureWorkbook(), bindings),
      "xl/worksheets/sheet1.xml",
      (xml) => xml.replace("</dataValidations>", `${hint}</dataValidations>`)
    );
    const template = readSpreadsheetWorkbook(published);
    const shifted = mutatePart(published, "xl/workbook.xml", (xml) =>
      xml.replace("$D$1", "$D$3").replace("$A$1:$B$1", "$A$2")
    );
    const source = mutatePart(shifted, "xl/worksheets/sheet1.xml", (xml) =>
      xml
        .replace(hint, "")
        .replace(
          "</dataValidations>",
          '<dataValidation type="custom" sqref="D2"><formula1>LEN(D2)&lt;80</formula1></dataValidation></dataValidations>'
        )
    );
    const saved = prepareCorrectionValidations(source, bindings, template);
    expect(dates(saved)).toEqual(["D3"]);
    expect(dates(source)).toEqual(["D1:D1"]);
    expect(
      workbookRules(saved).find((r) => r.attributes.type === "none")?.attributes
        .sqref
    ).toBe("A2");
    expect(
      workbookRules(saved).find((r) => r.attributes.sqref === "D2")?.children[0]
        ?.text
    ).toBe("LEN(D2)<80");
    expect(prepareCorrectionValidations(saved, bindings, template)).toBe(saved);
  });

  test("moves legacy picture rules without a placeholder and preserves unrelated validation", () => {
    const bindings = fixtureBindings();
    const [picture] = bindings.fields;
    if (!picture) {
      throw new Error("Missing fixture field");
    }
    picture.type = "picture";
    const legacy =
      'type="none" errorTitle="Invalid value" error="Enter a valid value for Agency"';
    const custom =
      '<dataValidation sqref="A1:B1 E9:E10" type="custom"><formula1>LEN(A1)&lt;50</formula1></dataValidation>';
    const original = mutatePart(
      fixtureWorkbook(),
      "xl/worksheets/sheet1.xml",
      (xml) =>
        xml.replace(
          "</worksheet>",
          `<dataValidations count="2"><dataValidation ${legacy} sqref="A1"/>${custom}</dataValidations><extLst><ext uri="{CCE6A557-97BC-4B89-ADB6-D9C93CAAB3DF}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"><x14:dataValidations count="1"><x14:dataValidation ${legacy}><xm:sqref>A1 E9</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst></worksheet>`
        )
    );
    const previous = readSpreadsheetWorkbook(original);
    const moved = mutatePart(original, "xl/workbook.xml", (xml) =>
      xml.replace("$A$1:$B$1", "$E$9")
    );
    const inserted = applySpreadsheetValidation(moved, bindings, {
      bindings,
      workbook: previous,
    });
    for (const [bytes, expected] of [
      [inserted, "E9"],
      [
        applySpreadsheetValidation(
          mutatePart(inserted, "xl/workbook.xml", (xml) =>
            xml.replace("$E$9", "$A$1:$B$1")
          ),
          bindings,
          { bindings, workbook: readSpreadsheetWorkbook(inserted) }
        ),
        "A1",
      ],
    ] as const) {
      const rules = descendants(workbookXml(bytes).sheet, "dataValidation");
      const pictures = rules.filter(
        (rule) => (rule.attributes.type ?? "none") === "none"
      );
      expect(pictures.map((rule) => rule.attributes.sqref)).toEqual([expected]);
      const foreign = rules.find(
        (rule) => rule.attributes.sqref === "A1:B1 E9:E10"
      );
      expect(foreign && descendants(foreign, "formula1")[0]?.text).toBe(
        "LEN(A1)<50"
      );
    }
  });

  test("diagnosis rejects the inverted date operator and a bound from the wrong date system", () => {
    const bindings = fixtureBindings();
    const canonical = applySpreadsheetValidation(fixtureWorkbook(), bindings);
    for (const [before, after] of [
      ['operator="between"', 'operator="notBetween"'],
      ["2958465", "2957003"],
    ] as const) {
      const bytes = mutatePart(canonical, "xl/worksheets/sheet1.xml", (xml) =>
        xml.replace(before, after)
      );
      expect(
        mismatchedSpreadsheetDraftValidations(
          readSpreadsheetWorkbook(bytes),
          bindings
        )
      ).toEqual(["folio_date"]);
    }
  });

  test("only accepts the internal helper as a hidden standard worksheet", () => {
    const bytes = applySpreadsheetValidation(
      fixtureWorkbook(),
      fixtureBindings()
    );
    const hidden = mutatePart(bytes, "xl/workbook.xml", (xml) =>
      xml.replace('state="veryHidden"', 'state="hidden"')
    );
    expect(readSpreadsheetWorkbook(hidden).sheet).toBe("Form");
    const visible = mutatePart(bytes, "xl/workbook.xml", (xml) =>
      xml.replace('state="veryHidden"', 'state="visible"')
    );
    expect(() => readSpreadsheetWorkbook(visible)).toThrow();
    const foreign = mutatePart(bytes, "xl/workbook.xml", (xml) =>
      xml.replace('name="_folio_options"', 'name="foreign"')
    );
    expect(() => readSpreadsheetWorkbook(foreign)).toThrow();
    const unsafe = mutatePart(bytes, "xl/_rels/workbook.xml.rels", (xml) =>
      xml.replace(
        'Target="worksheets/folio-options.xml"',
        'Target="../folio-options.xml"'
      )
    );
    expect(() => readSpreadsheetWorkbook(unsafe)).toThrow();
  });
  test("rebuilds tampered validation and stale options from the contract without helper accumulation", () => {
    const bindings = fixtureBindings();
    const once = applySpreadsheetValidation(fixtureWorkbook(), bindings);
    const changed = mutatePart(once, "xl/worksheets/sheet1.xml", (xml) =>
      xml.replaceAll('showErrorMessage="1"', 'showErrorMessage="0"')
    );
    const twice = applySpreadsheetValidation(changed, bindings);
    const actual = workbookXml(twice);
    expect(descendants(actual.parse("xl/workbook.xml"), "sheet")).toHaveLength(
      2
    );
    expect(
      descendants(actual.sheet, "dataValidation").every(
        (rule) => rule.attributes.showErrorMessage === "1"
      )
    ).toBe(true);
    expect(
      descendants(actual.parse("xl/worksheets/folio-options.xml"), "t").map(
        (text) => text.text
      )
    ).toEqual(["TRUE", "FALSE"]);
  });
});
