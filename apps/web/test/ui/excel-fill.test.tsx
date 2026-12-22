// oxlint-disable require-await -- HTTP fixtures use fetch's asynchronous contract.
import type * as RouterModule from "@tanstack/react-router";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType, Ref } from "react";
import { useEffect, useImperativeHandle } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EditorBridgeMessage } from "@/features/onlyoffice/editor-protocol";
import { createDeferred } from "@/lib/form-lifecycle";
import { Route } from "@/routes/forms/$publicId/fill";

const bridge = vi.hoisted(() => ({
  captureWorkbook: vi.fn(),
  onDirtyChange: undefined as ((dirty: boolean) => void) | undefined,
  onMessage: undefined as
    | ((message: EditorBridgeMessage) => Promise<void>)
    | undefined,
}));
const auth = vi.hoisted(() => ({
  commandReady: true,
  user: { email: "user@example.test", id: "user", role: "user" },
}));
const navigation = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  roleFor: () => "user",
  useAuth: () => ({ loading: false, user: auth.user }),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof RouterModule>()),
  Link: ({ children }: { children: React.ReactNode }) => (
    <a href="/dashboard">{children}</a>
  ),
  useBlocker: () => ({ status: "idle" }),
  useNavigate: () => navigation.navigate,
  useParams: () => ({ publicId: "excel" }),
  useSearch: () => ({ responseId: "response" }),
}));
vi.mock("@/components/onlyoffice-editor", () => ({
  OnlyOfficeEditor: ({
    captureWorkbookRef,
    configUrl,
    readOnly,
    saveAction,
    saveRequest,
    onCommandReadyChange,
    onDirtyChange,
    openingRevision = 0,
    onBridgeMessage,
  }: {
    captureWorkbookRef?: Ref<() => Promise<unknown>>;
    configUrl?: string;
    readOnly?: boolean;
    openingRevision?: number;
    onBridgeMessage: (message: EditorBridgeMessage) => Promise<void>;
    onDirtyChange: (dirty: boolean) => void;
    saveAction: string;
    saveRequest: number;
    onCommandReadyChange?: (ready: boolean) => void;
  }) => {
    bridge.onMessage = onBridgeMessage;
    bridge.onDirtyChange = onDirtyChange;
    useImperativeHandle(captureWorkbookRef, () => bridge.captureWorkbook, []);
    useEffect(
      () => onCommandReadyChange?.(auth.commandReady),
      [onCommandReadyChange, openingRevision]
    );
    return readOnly ? (
      <div data-config={configUrl} data-testid="submitted-document" />
    ) : (
      <div
        data-testid="editor"
        data-opening={openingRevision}
        data-action={saveAction}
        data-request={saveRequest}
      />
    );
  },
}));
beforeEach(() => {
  auth.commandReady = true;
  bridge.captureWorkbook.mockReset();
  navigation.navigate.mockReset();
  // JSDOM omits dialog methods; these tests do not prove native modality.
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    },
  });
});
const Fill = Route.options.component as ComponentType;
const mount = (
  exportWorkbook?: (init?: RequestInit) => Promise<Response>,
  startResponse?: () => Promise<Response>
) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      if (input.includes("/editor-export/") && exportWorkbook) {
        return exportWorkbook(init);
      }
      if (input.endsWith("/start") && startResponse) {
        return startResponse();
      }
      if (init?.method === "POST") {
        return Response.json({
          editorConfigUrl: "/editor-config",
          fillMethod: "onlyoffice",
          response: { id: "response" },
        });
      }
      return Response.json({
        form: {
          documentKind: "xlsx",
          fillMethod: "onlyoffice",
          title: "Excel form",
        },
      });
    })
  );
  return render(<Fill />);
};

const waitForEditorAction = async (name: string) => {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
};

describe("Excel response actions", () => {
  it("disables Excel actions until the editor bridge is ready", async () => {
    auth.commandReady = false;
    mount();
    expect(
      await screen.findByRole("button", { name: "ส่งคำตอบ" })
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "บันทึกฉบับร่าง" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "ดาวน์โหลด Excel" })
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "ดาวน์โหลด PDF" })).toBeDisabled();
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "0");
  });
  it("shows XLSX/PDF exports and a direct draft save action", async () => {
    mount();
    const save = await screen.findByRole("button", { name: "บันทึกฉบับร่าง" });
    expect(
      screen.getByRole("button", { name: "ดาวน์โหลด Excel" })
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "ดาวน์โหลด PDF" })
    ).toBeInTheDocument();
    expect(screen.queryByText(/ใช้แท็บ Form/u)).not.toBeInTheDocument();
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() =>
      expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "1")
    );
    expect(screen.getByTestId("editor")).toHaveAttribute(
      "data-action",
      "save-draft"
    );
  });
  it("accepts the keyboard download command before the first Draft save", async () => {
    const pending = createDeferred<never>();
    bridge.captureWorkbook.mockReturnValue(pending.promise);
    mount();
    const excel = await screen.findByRole("button", { name: "ดาวน์โหลด Excel" });
    const pdf = screen.getByRole("button", { name: "ดาวน์โหลด PDF" });
    await waitFor(() => expect(excel).toBeEnabled());
    excel.focus();
    await userEvent.keyboard("{Enter}");

    expect(bridge.captureWorkbook).toHaveBeenCalledOnce();
    expect(screen.getByText("กำลังเตรียมไฟล์ดาวน์โหลด…")).toBeInTheDocument();
    expect(excel).toBeDisabled();
    expect(pdf).toBeDisabled();
    expect(screen.getByRole("button", { name: "บันทึกฉบับร่าง" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "ส่งคำตอบ" })).toBeDisabled();
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "0");
    await act(async () =>
      pending.reject(new Error("Unable to capture workbook"))
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "ดาวน์โหลดไฟล์ไม่สำเร็จ"
    );
    expect(excel).toBeEnabled();
  });
  it.each([
    { action: "save-draft", label: "บันทึกฉบับร่าง" },
    { action: "submit", label: "ส่งคำตอบ" },
  ])(
    "allows $action while the captured workbook is converting to PDF",
    async ({ action, label }) => {
      bridge.captureWorkbook.mockResolvedValue({
        capability: "test-capability",
        snapshotUrl: "https://office.test/snapshot",
      });
      const pendingConversion = createDeferred<Response>();
      const convert = vi.fn(() => pendingConversion.promise);
      mount(convert);

      const pdf = await waitForEditorAction("ดาวน์โหลด PDF");
      await userEvent.click(pdf);
      await waitFor(() => expect(convert).toHaveBeenCalledOnce());
      expect(pdf).toBeDisabled();
      expect(
        screen.getByRole("button", { name: "ดาวน์โหลด Excel" })
      ).toBeDisabled();

      await userEvent.click(screen.getByRole("button", { name: label }));
      if (action === "submit") {
        await userEvent.click(screen.getByRole("button", { name: "ยืนยัน" }));
      }
      expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "1");
      expect(screen.getByTestId("editor")).toHaveAttribute(
        "data-action",
        action
      );

      await act(async () =>
        pendingConversion.resolve(new Response(null, { status: 502 }))
      );
    }
  );
  it("discards only local edits during PDF conversion without saving or deleting the response", async () => {
    bridge.captureWorkbook.mockResolvedValue({
      capability: "test-capability",
      snapshotUrl: "https://office.test/snapshot",
    });
    const pendingConversion = createDeferred<Response>();
    const convert = vi.fn((_init?: RequestInit) => pendingConversion.promise);
    mount(convert);
    const pdf = await waitForEditorAction("ดาวน์โหลด PDF");
    act(() => bridge.onDirtyChange?.(true));
    await userEvent.click(pdf);
    await waitFor(() => expect(convert).toHaveBeenCalledOnce());
    const signal = convert.mock.calls[0]?.[0]?.signal;
    await userEvent.click(
      screen.getByRole("button", { name: "ออกจากแบบฟอร์ม" })
    );
    expect(signal?.aborted).toBe(false);
    expect(screen.queryByRole("button", { name: "บันทึกแล้วออก" })).toBeNull();
    const callsBeforeDiscard = vi.mocked(fetch).mock.calls.length;
    await userEvent.click(
      screen.getByRole("button", { name: "ทิ้งการเปลี่ยนแปลงและออก" })
    );
    expect(signal?.aborted).toBe(true);
    await waitFor(() =>
      expect(navigation.navigate).toHaveBeenCalledWith({ to: "/dashboard" })
    );
    expect(vi.mocked(fetch).mock.calls).toHaveLength(callsBeforeDiscard);
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "0");
    await act(async () =>
      pendingConversion.resolve(new Response(null, { status: 502 }))
    );
  });
  it.each(["cancel", "escape"])(
    "keeps local work when exit is canceled with %s",
    async (action) => {
      mount();
      await screen.findByTestId("editor");
      act(() => bridge.onDirtyChange?.(true));
      await userEvent.click(
        screen.getByRole("button", { name: "ออกจากแบบฟอร์ม" })
      );
      const callsBeforeCancel = vi.mocked(fetch).mock.calls.length;
      if (action === "escape") {
        fireEvent(
          screen.getByRole("dialog"),
          new Event("cancel", { cancelable: true })
        );
      } else {
        await userEvent.click(screen.getByRole("button", { name: "อยู่หน้านี้ต่อ" }));
      }
      expect(navigation.navigate).not.toHaveBeenCalled();
      expect(vi.mocked(fetch).mock.calls).toHaveLength(callsBeforeCancel);
      await userEvent.click(
        screen.getByRole("button", { name: "ออกจากแบบฟอร์ม" })
      );
      expect(screen.getByRole("dialog")).toBeVisible();
    }
  );
  it("retries PDF conversion with a fresh capture and keeps unsaved edits", async () => {
    bridge.captureWorkbook
      .mockResolvedValueOnce({
        capability: "test-capability",
        snapshotUrl: "https://office.test/first",
      })
      .mockResolvedValueOnce({
        capability: "test-capability",
        snapshotUrl: "https://office.test/retry",
      });
    const pendingConversion = createDeferred<Response>();
    const convert = vi
      .fn<(init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        Response.json({ error: "pdf_conversion_failed" }, { status: 502 })
      )
      .mockReturnValueOnce(pendingConversion.promise);
    mount(convert);
    const pdf = await waitForEditorAction("ดาวน์โหลด PDF");
    act(() => bridge.onDirtyChange?.(true));

    await userEvent.click(pdf);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "ดาวน์โหลดไฟล์ไม่สำเร็จ"
    );
    await userEvent.click(pdf);
    await waitFor(() => expect(convert).toHaveBeenCalledTimes(2));
    expect(convert.mock.calls[1]?.[0]?.body).toBe(
      JSON.stringify({ snapshotUrl: "https://office.test/retry" })
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "0");
    expect(
      screen.getByText(/สถานะ: มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก/u)
    ).toBeInTheDocument();
    await act(async () =>
      pendingConversion.resolve(new Response(null, { status: 502 }))
    );
    await userEvent.click(
      screen.getByRole("button", { name: "ออกจากแบบฟอร์ม" })
    );
    expect(
      screen.getByRole("dialog", { name: "มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก" })
    ).toBeInTheDocument();
  });
  it.each([
    { code: "editor_lease_inactive", status: 409 },
    { code: "invalid_editor_capability", status: 401 },
  ])(
    "retries the captured workbook once after $code",
    async ({ code, status }) => {
      const snapshotUrl = "https://office.test/snapshot";
      const refreshCapability = vi.fn().mockResolvedValue("new-capability");
      bridge.captureWorkbook.mockResolvedValue({
        capability: "old-capability",
        refreshCapability,
        snapshotUrl,
      });
      const convert = vi
        .fn<(init?: RequestInit) => Promise<Response>>()
        .mockImplementation(async () =>
          Response.json({ error: code }, { status })
        );
      mount(convert);

      const pdf = await waitForEditorAction("ดาวน์โหลด PDF");
      await userEvent.click(pdf);
      await screen.findByRole("alert");

      expect(bridge.captureWorkbook).toHaveBeenCalledOnce();
      expect(refreshCapability).toHaveBeenCalledOnce();
      expect(convert).toHaveBeenCalledTimes(2);
      expect(
        convert.mock.calls.map(([request]) => ({
          body: request?.body,
          capability: new Headers(request?.headers).get("X-Editor-Capability"),
        }))
      ).toEqual([
        { body: JSON.stringify({ snapshotUrl }), capability: "old-capability" },
        { body: JSON.stringify({ snapshotUrl }), capability: "new-capability" },
      ]);
      expect(pdf).toBeEnabled();
    }
  );
  it("sends submit through the authenticated editor command bridge", async () => {
    mount();
    const submit = await screen.findByRole("button", { name: "ส่งคำตอบ" });
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    const confirmation = screen.getByRole("dialog", {
      name: "ยืนยันการส่งคำตอบ",
    });
    expect(confirmation).toHaveTextContent(
      "แบบฟอร์มของท่านจะถูกส่งไปที่ ส.กทอ. หากส่งแล้วจะไม่สามารถแก้ไขคำตอบในฟอร์มนี้ได้"
    );
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "0");
    fireEvent.click(screen.getByRole("button", { name: "ยืนยัน" }));
    await waitFor(() =>
      expect(screen.getByTestId("editor")).toHaveAttribute(
        "data-action",
        "submit"
      )
    );
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "1");
    expect(screen.getByRole("button", { name: "ส่งคำตอบ" })).toBeDisabled();
  });
  it("keeps the workbook unsent when submit confirmation is canceled", async () => {
    mount();
    const submit = await waitForEditorAction("ส่งคำตอบ");
    await userEvent.click(submit);
    await userEvent.click(screen.getByRole("button", { name: "ยกเลิก" }));
    expect(
      screen.queryByRole("dialog", { name: "ยืนยันการส่งคำตอบ" })
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "0");
    expect(submit).toBeEnabled();
  });
  it("acknowledges a direct draft save in a dialog", async () => {
    mount();
    await userEvent.click(await waitForEditorAction("บันทึกฉบับร่าง"));
    await act(async () => {
      await bridge.onMessage?.({
        action: "save-draft",
        bridgeId: "test-bridge",
        operation: { result: { documentKey: "saved-document" } },
        operationId: "saved",
        source: "form-bridge",
        status: "completed",
        type: "operation",
      });
    });
    const saved = screen.getByRole("dialog", { name: "บันทึกฉบับร่างสำเร็จ" });
    expect(saved).toBeVisible();
    expect(saved).toHaveAccessibleDescription(
      "ระบบได้บันทึกข้อมูลฉบับร่างของท่านเรียบร้อยแล้ว"
    );
    await userEvent.click(screen.getByRole("button", { name: "ปิด" }));
    expect(
      screen.queryByRole("dialog", { name: "บันทึกฉบับร่างสำเร็จ" })
    ).not.toBeInTheDocument();
  });
});

const submittedMessage: EditorBridgeMessage = {
  action: "submit",
  bridgeId: "test-bridge",
  operation: { result: { submissionId: "immutable-submission" } },
  operationId: "submitted",
  source: "form-bridge",
  status: "completed",
  type: "operation",
};

const mountSubmitted = ({
  fillMethod = "onlyoffice",
  newRoundAvailable = true,
  newRoundStatus = 200,
  revision = 0,
  submitted = true,
}: {
  fillMethod?: "native" | "onlyoffice";
  newRoundAvailable?: boolean;
  newRoundStatus?: number;
  revision?: number;
  submitted?: boolean;
} = {}) => {
  let drafting = !submitted;
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    if (input.endsWith("/start")) {
      if (String(init?.body).includes("newRound")) {
        drafting = newRoundStatus === 200;
        return Response.json({}, { status: newRoundStatus });
      }
      return Response.json(
        drafting
          ? {
              editorConfigUrl: "/editor-config",
              fillMethod,
              response: { id: "response" },
            }
          : { fillMethod, submissionId: "immutable-submission" }
      );
    }
    if (input.includes("/corrections")) {
      return Response.json({
        latestRevision: revision,
        revisions: [{ data: {}, pictures: null, revision }],
      });
    }
    if (input.includes("/data?")) {
      return Response.json({
        data: { name: "Submitted answer" },
        documentKind: "xlsx",
        fields: [{ label: "Name", options: [], tag: "name", type: "text" }],
        newRoundAvailable,
        revision,
        spreadsheetContract: null,
        submission: {
          createdAt: "2026-12-01T00:00:00.000Z",
          id: "immutable-submission",
        },
      });
    }
    return Response.json({
      form: { documentKind: "xlsx", fillMethod, title: "Excel form" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<Fill />);
  return fetchMock;
};
const startBodies = (fetchMock: ReturnType<typeof mountSubmitted>) =>
  fetchMock.mock.calls
    .filter(([url]) => url.endsWith("/start"))
    .map(([, init]) => JSON.parse(String(init?.body)) as unknown);

describe("Submitted response on the fill page", () => {
  it("stays on the page and shows the submitted document after submit", async () => {
    const fetchMock = mountSubmitted({ submitted: false });
    await screen.findByTestId("editor");
    await act(async () => {
      await bridge.onMessage?.(submittedMessage);
    });
    expect(await screen.findByTestId("submitted-document")).toHaveAttribute(
      "data-config",
      "/api/submissions/immutable-submission/viewer-config?revision=0"
    );
    expect(screen.getByText("ส่งแบบฟอร์มเรียบร้อยแล้ว")).toBeVisible();
    expect(screen.queryByTestId("editor")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "ส่งคำตอบ" })
    ).not.toBeInTheDocument();
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(startBodies(fetchMock)).toHaveLength(1);
  });

  it("reopens the latest correction read-only without starting a round", async () => {
    const fetchMock = mountSubmitted({ revision: 2 });
    expect(await screen.findByTestId("submitted-document")).toHaveAttribute(
      "data-config",
      "/api/submissions/immutable-submission/viewer-config?revision=2"
    );
    expect(screen.getByText(/ผู้ดูแลแก้ไขครั้งที่ 2/u)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "ดาวน์โหลด Excel" })
    ).toBeEnabled();
    expect(screen.getByRole("button", { name: "ดาวน์โหลด PDF" })).toBeEnabled();
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(startBodies(fetchMock)).toHaveLength(1);
  });

  it("shows native answers as read-only fields", async () => {
    mountSubmitted({ fillMethod: "native" });
    expect(await screen.findByText("Submitted answer")).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByTestId("submitted-document")).not.toBeInTheDocument();
  });

  it("hides the new-round action when the server does not offer it", async () => {
    mountSubmitted({ newRoundAvailable: false });
    await screen.findByTestId("submitted-document");
    expect(
      screen.queryByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    ).not.toBeInTheDocument();
  });

  it("starts nothing when the new-round confirmation is canceled", async () => {
    const fetchMock = mountSubmitted();
    await userEvent.click(
      await screen.findByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    );
    const dialog = screen.getByRole("dialog", {
      name: "ยืนยันการสร้างแบบฟอร์มใหม่",
    });
    expect(dialog).toHaveAccessibleDescription("ต้องการสร้างแบบฟอร์มใหม่หรือไม่?");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "ยกเลิก" })
    );
    expect(startBodies(fetchMock)).toHaveLength(1);
    expect(screen.getByTestId("submitted-document")).toBeVisible();
  });

  it("opens the next draft on the same page after confirmation", async () => {
    const fetchMock = mountSubmitted();
    await userEvent.click(
      await screen.findByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    );
    await userEvent.click(screen.getByRole("button", { name: "สร้าง" }));
    expect(await screen.findByTestId("editor")).toBeVisible();
    expect(screen.queryByTestId("submitted-document")).not.toBeInTheDocument();
    expect(startBodies(fetchMock)).toEqual([
      { responseId: "response" },
      { newRound: true },
      { responseId: "response" },
    ]);
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it("never replays the finished submit into the next round's editor", async () => {
    mountSubmitted({ submitted: false });
    await userEvent.click(await waitForEditorAction("ส่งคำตอบ"));
    await userEvent.click(screen.getByRole("button", { name: "ยืนยัน" }));
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "1");
    await act(async () => {
      await bridge.onMessage?.(submittedMessage);
    });
    await userEvent.click(
      await screen.findByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    );
    await userEvent.click(
      within(
        screen.getByRole("dialog", { name: "ยืนยันการสร้างแบบฟอร์มใหม่" })
      ).getByRole("button", { name: "สร้าง" })
    );
    const editor = await screen.findByTestId("editor");
    expect(editor).toHaveAttribute("data-request", "0");
    expect(editor).toHaveAttribute("data-action", "save-draft");
  });

  it("keeps the submitted answers when the next round cannot start", async () => {
    mountSubmitted({ newRoundStatus: 500 });
    await userEvent.click(
      await screen.findByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    );
    await userEvent.click(screen.getByRole("button", { name: "สร้าง" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "สร้างแบบฟอร์มใหม่ไม่สำเร็จ กรุณาลองใหม่"
    );
    expect(screen.getByTestId("submitted-document")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    ).toBeEnabled();
  });
});

const mountDraft = (
  fillMethod: "native" | "onlyoffice",
  resetDraft: () => Promise<Response> = async () => Response.json({})
) => {
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    if (input.endsWith("/start")) {
      return String(init?.body).includes("resetDraft")
        ? resetDraft()
        : Response.json({
            editorConfigUrl: "/editor-config",
            fillMethod,
            response: { id: "response" },
          });
    }
    if (input.endsWith("/editor-config")) {
      return Response.json({
        data: { name: "Prefilled" },
        documentKey: "draft",
        fields: [
          {
            label: "Name",
            options: [],
            pictureMaxBytes: null,
            pictureMaxHeight: null,
            pictureMaxWidth: null,
            placeholder: null,
            position: 0,
            required: false,
            tag: "name",
            type: "text",
          },
        ],
        fillMethod: "native",
        lockedFields: {},
        pictures: {},
      });
    }
    return Response.json({
      form: { documentKind: "xlsx", fillMethod, title: "Excel form" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<Fill />);
  return fetchMock;
};
const askToClear = async () => {
  await userEvent.click(await waitForEditorAction("สร้างแบบฟอร์มใหม่"));
  return screen.getByRole("dialog", { name: "ยืนยันการสร้างแบบฟอร์มใหม่" });
};
const confirmClear = async () =>
  userEvent.click(
    within(await askToClear()).getByRole("button", { name: "สร้าง" })
  );

describe("Clearing an unsent draft", () => {
  it("warns that unsent answers are deleted and changes nothing on cancel", async () => {
    const fetchMock = mountDraft("onlyoffice");
    const dialog = await askToClear();
    expect(dialog).toHaveAccessibleDescription(
      "ท่านยังไม่ได้ส่งคำตอบ หากสร้างแบบฟอร์มใหม่ข้อมูลที่กรอกจะถูกลบ ต้องการสร้างแบบฟอร์มใหม่หรือไม่?"
    );
    await userEvent.click(
      within(dialog).getByRole("button", { name: "ยกเลิก" })
    );
    expect(startBodies(fetchMock)).toHaveLength(1);
    expect(screen.getByTestId("editor")).toBeVisible();
  });

  it("replaces the editor with the cleared draft and forgets unsaved edits", async () => {
    const fetchMock = mountDraft("onlyoffice");
    const editor = await screen.findByTestId("editor");
    act(() => bridge.onDirtyChange?.(true));
    await confirmClear();
    await waitFor(() =>
      expect(startBodies(fetchMock)).toEqual([
        { responseId: "response" },
        { resetDraft: true },
        { responseId: "response" },
      ])
    );
    expect(await screen.findByTestId("editor")).not.toBe(editor);
    expect(screen.getByText("สถานะ: บันทึกแล้ว")).toBeVisible();
  });

  it("never replays an earlier command into the cleared draft's editor", async () => {
    mountDraft("onlyoffice");
    await userEvent.click(await waitForEditorAction("ส่งคำตอบ"));
    await userEvent.click(screen.getByRole("button", { name: "ยืนยัน" }));
    const editor = screen.getByTestId("editor");
    expect(editor).toHaveAttribute("data-request", "1");
    await act(async () => {
      await bridge.onMessage?.({
        action: "submit",
        bridgeId: "test-bridge",
        error: "กรุณากรอกช่องที่จำเป็น",
        source: "form-bridge",
        status: "failed",
        type: "operation",
      });
    });
    await confirmClear();
    await waitFor(() => expect(screen.getByTestId("editor")).not.toBe(editor));
    expect(screen.getByTestId("editor")).toHaveAttribute("data-request", "0");
  });

  it("blocks every action while clearing and keeps the draft when it fails", async () => {
    const pending = createDeferred<Response>();
    mountDraft("onlyoffice", () => pending.promise);
    const editor = await screen.findByTestId("editor");
    act(() => bridge.onDirtyChange?.(true));
    await confirmClear();
    for (const name of [/บันทึกฉบับร่าง/u, /ส่งคำตอบ/u, /สร้างแบบฟอร์มใหม่/u]) {
      expect(screen.getByRole("button", { name })).toBeDisabled();
    }
    await act(async () => pending.resolve(Response.json({}, { status: 409 })));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "สร้างแบบฟอร์มใหม่ไม่สำเร็จ ข้อมูลที่กรอกยังอยู่ กรุณาลองใหม่"
    );
    expect(screen.getByTestId("editor")).toBe(editor);
    expect(screen.getByText("สถานะ: มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก")).toBeVisible();
  });

  it("offers no clear action while a save is running", async () => {
    mountDraft("onlyoffice");
    await userEvent.click(await waitForEditorAction("บันทึกฉบับร่าง"));
    expect(
      screen.getByRole("button", { name: "สร้างแบบฟอร์มใหม่" })
    ).toBeDisabled();
  });

  it("returns a native form to its prefilled values", async () => {
    mountDraft("native");
    const name = await screen.findByRole("textbox");
    await userEvent.type(name, " typed");
    expect(name).toHaveValue("Prefilled typed");
    await confirmClear();
    await waitFor(() =>
      expect(screen.getByRole("textbox")).toHaveValue("Prefilled")
    );
    expect(screen.getByText("สถานะ: บันทึกแล้ว")).toBeVisible();
  });
});

it("keeps later workbook edits when the earlier submission is confirmed", async () => {
  mount();
  const editor = await screen.findByTestId("editor");
  await act(async () => {
    await bridge.onMessage?.({
      action: "submit",
      bridgeId: "test-bridge",
      hasUnsavedDocumentChanges: true,
      operation: { result: { submissionId: "immutable-submission" } },
      operationId: "submitted",
      source: "form-bridge",
      status: "completed",
      type: "operation",
    });
  });
  expect(screen.getByText(/ส่งแบบฟอร์มเรียบร้อยแล้ว/u)).toBeVisible();
  expect(screen.getByText(/สถานะ: มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก/u)).toBeVisible();
  expect(editor).toBeVisible();
  expect(editor).toHaveAttribute("data-opening", "0");
  expect(navigation.navigate).not.toHaveBeenCalled();
  expect(
    vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).endsWith("/start"))
  ).toHaveLength(1);
});
