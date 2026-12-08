// Local acceptance surface: the Folio form owns edits; the native viewer never owns input.
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { TypedSpreadsheetInput } from "../src/features/forms/typed-spreadsheet-fields";
import type { TypedSpreadsheetField } from "../src/features/forms/typed-spreadsheet-fields";

type Value = string | number | boolean | null;
interface Cell {
  address: string;
  field: TypedSpreadsheetField;
  rowIndex: number | null;
  value: Value;
}
interface Snapshot {
  cells: Cell[];
  revision: number;
  viewer: Record<string, unknown>;
}
interface Viewer {
  destroyEditor: () => void;
}
const viewerApi = window as unknown as {
  DocsAPI: {
    DocEditor: new (id: string, config: Record<string, unknown>) => Viewer;
  };
};

const Preview = ({ config }: { config: Snapshot["viewer"] }) => {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = document.createElement("div");
    node.id = `viewer-${crypto.randomUUID()}`;
    host.current?.replaceChildren(node);
    const viewer = new viewerApi.DocsAPI.DocEditor(node.id, config);
    return () => viewer.destroyEditor();
  }, [config]);
  return (
    <div
      aria-label="ตัวอย่างเอกสารแบบอ่านอย่างเดียว"
      ref={host}
      style={{ height: 500 }}
    />
  );
};

const LocalEntry = ({ initial }: { initial: Snapshot }) => {
  const [snapshot, setSnapshot] = useState(initial);
  const [pending, setPending] = useState<Record<string, Value>>({});
  const [invalid, setInvalid] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [viewer, setViewer] = useState(initial.viewer);
  const apply = async (save: boolean) => {
    setBusy(true);
    try {
      const edits = snapshot.cells
        .filter(({ address }) => Object.hasOwn(pending, address))
        .map(({ address, field, rowIndex }) => ({
          fieldId: field.id,
          rowIndex,
          value: pending[address],
        }));
      const response = await fetch(save ? "/draft" : "/preview", {
        body: JSON.stringify({ edits, revision: snapshot.revision }),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      const result: Snapshot = await response.json();
      setViewer(result.viewer);
      if (save) {
        setSnapshot(result);
        setPending({});
      }
      setMessage(save ? "บันทึกร่างแล้ว" : "แสดงตัวอย่างแล้ว ยังไม่ได้บันทึก");
    } catch (error) {
      setMessage(
        `ยังไม่ได้บันทึก: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <main>
      <h1>ทดสอบการกรอก Excel ที่ Local</h1>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && !invalid.size) {
            return apply(true);
          }
        }}
      >
        <fieldset disabled={busy}>
          <legend>คำตอบ</legend>
          {snapshot.cells.map(({ address, field, rowIndex, value }) => (
            <div key={`${field.id}:${rowIndex}`} data-cell={address}>
              <small>{address}</small>{" "}
              <TypedSpreadsheetInput
                field={field}
                value={
                  Object.hasOwn(pending, address)
                    ? (pending[address] ?? null)
                    : value
                }
                onChange={(next) => {
                  setPending((previous) => ({ ...previous, [address]: next }));
                  setMessage("มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก");
                }}
                onValidityChange={(valid) =>
                  setInvalid((previous) => {
                    if (previous.has(address) === !valid) {
                      return previous;
                    }
                    const next = new Set(previous);
                    if (valid) {
                      next.delete(address);
                    } else {
                      next.add(address);
                    }
                    return next;
                  })
                }
              />
            </div>
          ))}
          <button
            type="button"
            disabled={invalid.size > 0}
            onClick={() => apply(false)}
          >
            ดูตัวอย่าง
          </button>
          <button type="submit" disabled={invalid.size > 0}>
            บันทึกร่าง
          </button>
        </fieldset>
      </form>
      <a href="/download" download>
        ดาวน์โหลด Excel ฉบับที่บันทึกแล้ว
      </a>
      <p role="status">{message}</p>
      <Preview config={viewer} />
    </main>
  );
};
const mount = document.querySelector("#root");
if (!mount) {
  throw new Error("Missing root");
}
const response = await fetch("/draft");
if (!response.ok) {
  throw new Error("Cannot load local draft");
}
createRoot(mount).render(<LocalEntry initial={await response.json()} />);
