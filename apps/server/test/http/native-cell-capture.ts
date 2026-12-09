import { mutatePart } from "../spreadsheet-unit/fixture";

export const replaceCell = (
  bytes: Uint8Array,
  address: string,
  value: string | boolean | number | null
) =>
  mutatePart(bytes, "xl/worksheets/sheet1.xml", (xml) => {
    const cell = (style = "") => {
      const start = `<c r="${address}"${style}`;
      if (value === null) {
        return `${start}/>`;
      }
      if (typeof value === "string") {
        const escaped = value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
        return `${start} t="inlineStr"><is><t xml:space="preserve">${escaped}</t></is></c>`;
      }
      return typeof value === "boolean"
        ? `${start} t="b"><v>${Number(value)}</v></c>`
        : `${start}><v>${value}</v></c>`;
    };
    const existing = new RegExp(
      `<c\\b(?=[^>]*\\br="${address}")[^>]*?(?:/>|>[\\s\\S]*?</c>)`,
      "u"
    );
    if (existing.test(xml)) {
      return xml.replace(existing, (match) => {
        const attributes = match.slice(0, match.indexOf(">"));
        const style = attributes.match(/\bs="\d+"/u)?.[0];
        return cell(style ? ` ${style}` : "");
      });
    }
    const row = address.replace(/^[A-Z]+/u, "");
    const emptyRow = new RegExp(`(<row\\b(?=[^>]*\\br="${row}")[^>]*?)/>`, "u");
    if (emptyRow.test(xml)) {
      return xml.replace(
        emptyRow,
        (_, start: string) => `${start}>${cell()}</row>`
      );
    }
    const existingRow = new RegExp(
      `(<row\\b(?=[^>]*\\br="${row}")[^>]*>[\\s\\S]*?)(</row>)`,
      "u"
    );
    if (existingRow.test(xml)) {
      return xml.replace(
        existingRow,
        (_, start: string) => `${start}${cell()}</row>`
      );
    }
    return xml.replace(
      "</sheetData>",
      () => `<row r="${row}">${cell()}</row></sheetData>`
    );
  });
