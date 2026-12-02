// oxlint-disable unicorn/filename-case -- TanStack Router requires this dynamic route filename.
// oxlint-disable complexity -- Form editor coordinates loading, publishing, and editor state.
import {
  createFileRoute,
  Link,
  useBlocker,
  useNavigate,
  useParams,
} from "@tanstack/react-router";
import {
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  FileText,
  Globe2,
  Save,
  Send,
} from "lucide-react";
import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";

import { OnlyOfficeEditor } from "@/components/onlyoffice-editor";
import { Badge, Button, Notice, Spinner } from "@/components/ui";
import { FormMetadataPanel } from "@/features/admin-forms/form-metadata-panel";
import { XlsxPublishRecovery } from "@/features/admin-forms/xlsx-publish-recovery";
import type {
  EditorBridgeMessage,
  OnlyOfficeEditorState,
} from "@/features/onlyoffice/editor-protocol";
import {
  ApiError,
  apiGet,
  apiPatch,
  apiPost,
  waitForOperation,
} from "@/lib/api";
import type { FillMethod, FormDetail, FormSummary } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { useReauthenticationGuard } from "@/lib/use-reauthentication-guard";

interface FormDetailResponse {
  editorConfigUrl: string;
  form: FormSummary;
}

interface FormMutationResponse {
  form: FormSummary;
}

interface AdminEditorConfig {
  bridge?: {
    capabilities?: Partial<
      Record<"publish" | "save-template" | "configure-fields", string>
    >;
  };
  config?: {
    document?: {
      key?: unknown;
    };
  };
}

type OperationViewStatus = "pending" | "processing" | "completed" | "failed";

const formStatusDetails = {
  archived: { label: "เก็บถาวร", tone: "neutral" as const },
  draft: { label: "ร่าง", tone: "warning" as const },
  published: { label: "เผยแพร่แล้ว", tone: "success" as const },
};

const detailErrorMessage = (caughtError: unknown, fallback: string): string => {
  if (caughtError instanceof ApiError) {
    switch (caughtError.code) {
      case "request_timeout":
      case "operation_timeout": {
        return "ยังยืนยันผลการบันทึกไม่ได้ กรุณารอสักครู่แล้วตรวจสอบอีกครั้ง เก็บหน้าตัวแก้ไขนี้ไว้เพื่อรักษาการเปลี่ยนแปลง";
      }
      case "invalid_template":
      case "invalid_spreadsheet":
      case "operation_failed": {
        return (
          caughtError.userMessage ??
          "ตรวจสอบช่องข้อมูล ชื่อรหัสที่ไม่ซ้ำ และช่วงเซลล์ที่กำหนด แล้วลองบันทึกอีกครั้ง"
        );
      }
      case "editor_in_use": {
        return "เอกสารนี้กำลังถูกแก้ไขโดยผู้ใช้รายอื่น กรุณารอแล้วลองใหม่";
      }
      case "document_unavailable": {
        return "ยังไม่มีเอกสารต้นแบบสำหรับดำเนินการ กรุณาตรวจสอบต้นแบบของแบบฟอร์ม";
      }
      case "stale_document": {
        return "เอกสารมีการเปลี่ยนแปลงแล้ว กรุณาลองใหม่เพื่อใช้เอกสารปัจจุบัน";
      }
      case "editor_lease_inactive": {
        return "เซสชันตัวแก้ไขหมดอายุ กรุณาลองใหม่";
      }
      case "operation_in_progress": {
        return "มีการบันทึกเอกสารกำลังดำเนินการ กรุณารอแล้วลองใหม่";
      }
      case "form_not_published": {
        return "เก็บถาวรหรือยกเลิกเก็บถาวรได้เฉพาะแบบฟอร์มที่เผยแพร่แล้ว";
      }
      case "native_fill_unsupported": {
        return "Native ใช้ได้เมื่อ Field ที่เผยแพร่ทุกช่องเป็น Text, Checkbox, Date, Dropdown หรือ Combo และไม่มี Picture";
      }
      case "form_unavailable": {
        return "แบบฟอร์มนี้ยังไม่พร้อมรับคำตอบใหม่";
      }
      case "invalid_request": {
        return "ข้อมูลชื่อหรือคำอธิบายไม่ถูกต้อง กรุณาตรวจสอบความยาวแล้วลองใหม่";
      }
      case "not_found": {
        return "ไม่พบแบบฟอร์มนี้ อาจถูกลบไปแล้ว";
      }
      case "unauthorized": {
        return "เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่";
      }
      case "forbidden": {
        return "คุณไม่มีสิทธิ์ดำเนินการนี้";
      }
      case "password_change_required": {
        return "กรุณาเปลี่ยนรหัสผ่านก่อนแก้ไขแบบฟอร์ม";
      }
      case "published_immutable": {
        return "แบบฟอร์มนี้เผยแพร่แล้ว สัญญาเอกสารและการตั้งค่า Field ไม่สามารถแก้ไขในที่เดิมได้";
      }
      case "internal_error": {
        return "ระบบไม่สามารถดำเนินการได้ กรุณาลองใหม่อีกครั้ง";
      }
      default: {
        return caughtError.userMessage ?? fallback;
      }
    }
  }
  return fallback;
};

const loadFormDetail = async (publicId: string): Promise<FormDetail> => {
  const payload = await apiGet<FormDetailResponse>(
    `/api/admin/forms/${publicId}`,
    { timeoutMs: 30_000 }
  );
  return {
    ...payload.form,
    editorConfigUrl: payload.editorConfigUrl,
  };
};

const FormEditorRoute = () => {
  const { formId: publicId } = useParams({
    from: "/admin/forms/$formId",
  });
  const navigate = useNavigate();
  const { user } = useAuth();
  const [form, setForm] = useState<FormDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [metadataBusy, setMetadataBusy] = useState<
    "archive" | "fill-method" | "save" | "duplicate" | null
  >(null);
  const [busy, setBusy] = useState<"save" | "publish" | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [copied, setCopied] = useState(false);
  const [publishPrompt, setPublishPrompt] = useState(false);
  const [editorState, setEditorState] =
    useState<OnlyOfficeEditorState>("loading");
  const [operationStatus, setOperationStatus] =
    useState<OperationViewStatus | null>(null);
  const [editorRevision, setEditorRevision] = useState(0);
  const [commandReady, setCommandReady] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [templatePanelPending, setTemplatePanelPending] = useState(false);
  const [wordPolicySaving, setWordPolicySaving] = useState(false);
  const wordPolicyBlockedRef = useRef(false);
  const [wordUnresolved, setWordUnresolved] = useState<{
    action: "save" | "publish";
    operationId?: string;
  } | null>(null);
  const [editorDraftUnresolved, setEditorDraftUnresolved] = useState(false);
  const [saveRequest, setSaveRequest] = useState(0);
  const [saveAction, setSaveAction] = useState<"save-template" | "publish">(
    "save-template"
  );
  const [reloadToken, setReloadToken] = useState(0);
  const busyGuardRef = useRef(false);
  const metadataGuardRef = useRef(false);
  const feedbackRef = useRef<HTMLDivElement>(null);
  const restorePublishFocusRef = useRef(false);
  const exitDialogRef = useRef<HTMLDialogElement>(null);
  const operationBusy =
    operationStatus === "pending" || operationStatus === "processing";
  const authoringBusy = busy !== null || operationBusy;
  const hasLocalChanges =
    editorDirty ||
    templatePanelPending ||
    Boolean(form && (title !== form.title || description !== form.description));
  const shouldWarnBeforeExit =
    hasLocalChanges ||
    authoringBusy ||
    wordPolicySaving ||
    wordUnresolved !== null ||
    metadataBusy !== null ||
    editorDraftUnresolved;
  const exitBlocker = useBlocker({
    disabled: !shouldWarnBeforeExit,
    enableBeforeUnload: shouldWarnBeforeExit,
    shouldBlockFn: () =>
      hasLocalChanges ||
      authoringBusy ||
      wordPolicySaving ||
      wordUnresolved !== null ||
      metadataGuardRef.current ||
      editorDraftUnresolved,
    withResolver: true,
  });
  useEffect(() => {
    const dialog = exitDialogRef.current;
    if (exitBlocker.status === "blocked" && dialog && !dialog.open) {
      dialog.showModal();
    } else if (exitBlocker.status === "idle" && dialog?.open) {
      dialog.close();
    }
  }, [exitBlocker.status]);
  useReauthenticationGuard(shouldWarnBeforeExit, () => {
    setError("กรุณาบันทึกการเปลี่ยนแปลงและรอให้บันทึกสำเร็จก่อนเปลี่ยนเซสชัน");
    setNotice(null);
  });
  useEffect(() => {
    if (!publishPrompt) {
      if (restorePublishFocusRef.current) {
        restorePublishFocusRef.current = false;
        document.querySelector<HTMLElement>("#publish-trigger")?.focus();
      }
      return;
    }
    document.querySelector<HTMLElement>("#publish-cancel")?.focus();
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        restorePublishFocusRef.current = true;
        setPublishPrompt(false);
      }
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [publishPrompt]);

  useEffect(() => {
    if (error || notice || operationStatus === "pending") {
      feedbackRef.current?.focus();
    }
  }, [error, notice, operationStatus]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setForm(null);
    setTitle("");
    setDescription("");
    setError(null);
    setNotice(null);
    setOperationStatus(null);
    setMetadataBusy(null);
    setEditorState("loading");
    setEditorDirty(false);
    setTemplatePanelPending(false);
    setWordPolicySaving(false);
    wordPolicyBlockedRef.current = false;
    setWordUnresolved(null);
    // A new editor must not replay a command issued for the previous form.
    setSaveRequest(0);

    const loadForm = async () => {
      try {
        const payload = await loadFormDetail(publicId);
        if (!cancelled) {
          setForm(payload);
          setTitle(payload.title);
          setDescription(payload.description);
        }
      } catch (caughtError) {
        if (!cancelled) {
          setError(
            detailErrorMessage(
              caughtError,
              "ไม่สามารถโหลดแบบฟอร์มได้ กรุณาลองใหม่อีกครั้ง"
            )
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void loadForm();
    return () => {
      cancelled = true;
    };
  }, [publicId, reloadToken]);

  useEffect(() => {
    if (
      (form?.documentKind === "docx" && busy !== null) ||
      (operationStatus !== "pending" && operationStatus !== "processing")
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      setOperationStatus("failed");
      if (form?.documentKind === "xlsx") {
        setBusy(null);
        busyGuardRef.current = false;
      }
      setError(
        "ยังยืนยันผลการบันทึกไม่ได้ กรุณารอสักครู่แล้วตรวจสอบอีกครั้ง เก็บหน้าตัวแก้ไขนี้ไว้เพื่อรักษาการเปลี่ยนแปลง"
      );
    }, 330_000);
    return () => window.clearTimeout(timer);
  }, [busy, operationStatus, form?.documentKind]);

  if (loading) {
    return (
      <div
        className="grid min-h-64 place-items-center gap-3"
        aria-busy="true"
        role="status"
      >
        <Spinner />
        <span className="text-sm text-[var(--ink-soft)]">กำลังโหลดแบบฟอร์ม…</span>
      </div>
    );
  }

  const loadedForm = form;
  if (!loadedForm) {
    return (
      <div ref={feedbackRef} className="space-y-4" tabIndex={-1}>
        <Notice tone="danger">{error ?? "ไม่พบแบบฟอร์มนี้"}</Notice>
        <Button
          variant="secondary"
          type="button"
          onClick={() => setReloadToken((value) => value + 1)}
        >
          ลองโหลดอีกครั้ง
        </Button>
      </div>
    );
  }

  const canEditTemplate = loadedForm.status === "draft";
  const wordFieldPolicyPending =
    loadedForm.documentKind === "docx" && templatePanelPending;
  const shareUrl = `${window.location.origin}/forms/${publicId}/fill`;
  const { activeDraftCount } = loadedForm;
  const { editorConfigUrl } = loadedForm;
  const canAct =
    canEditTemplate &&
    editorState === "ready" &&
    (loadedForm.documentKind !== "xlsx" || commandReady) &&
    !busy &&
    !metadataBusy &&
    !wordPolicySaving &&
    !operationBusy;
  const canCheckWord =
    Boolean(wordUnresolved?.operationId) &&
    !authoringBusy &&
    !wordPolicySaving &&
    !metadataBusy;
  const metadataCanAct = !authoringBusy && !metadataBusy && !wordUnresolved;
  const canDuplicate =
    loadedForm.status === "draft" || loadedForm.status === "published";
  let fillMethodHelp =
    "Native supports text, checkbox, date, dropdown, and combo Fields; Pictures remain ONLYOFFICE-only.";
  if (loadedForm.status === "draft") {
    fillMethodHelp = "Fill Method can be changed after publishing.";
  } else if (loadedForm.nativeFillAvailable) {
    fillMethodHelp = "This method applies to new and existing Draft responses.";
  }

  const refreshFormAfterOperation = async (action: "save" | "publish") => {
    if (action === "publish") {
      setForm((current) =>
        current ? { ...current, status: "published" } : current
      );
    }
    try {
      setForm(await loadFormDetail(publicId));
    } catch {
      setNotice(null);
      setError(
        action === "publish"
          ? "เผยแพร่แบบฟอร์มสำเร็จแล้ว แต่โหลดข้อมูลล่าสุดไม่สำเร็จ กรุณาโหลดหน้าใหม่เพื่อตรวจสอบ"
          : "บันทึกแบบร่างสำเร็จแล้ว แต่โหลดข้อมูลล่าสุดไม่สำเร็จ กรุณาโหลดหน้าใหม่เพื่อตรวจสอบ"
      );
    }
  };
  const perform = async (action: "save" | "publish", checking = false) => {
    if (
      busyGuardRef.current ||
      !editorConfigUrl ||
      (checking ? !canCheckWord : !canAct || wordUnresolved !== null)
    ) {
      return;
    }
    if (!checking && wordFieldPolicyPending) {
      setError(
        "มีการตั้งค่าฟิลด์ Word ที่ยังไม่ได้บันทึก กรุณาบันทึกหรือทิ้งการตั้งค่าในแผงฟิลด์ก่อนบันทึกแบบร่างหรือเผยแพร่"
      );
      setNotice(null);
      return;
    }
    busyGuardRef.current = true;
    setBusy(checking ? "save" : action);
    setOperationStatus("pending");
    setError(null);
    setNotice(null);
    if (loadedForm.documentKind === "xlsx") {
      // Excel must flush native changes and capture its named ranges before saving.
      setSaveAction(action === "save" ? "save-template" : "publish");
      setSaveRequest((value) => value + 1);
      return;
    }
    let operationId = checking ? wordUnresolved?.operationId : undefined;
    let dispatched = checking;
    let terminalFailure = false;
    try {
      if (!checking) {
        const editorConfig = await apiGet<AdminEditorConfig>(editorConfigUrl, {
          timeoutMs: 30_000,
        });
        const documentKey = editorConfig.config?.document?.key;
        if (typeof documentKey !== "string" || !documentKey) {
          throw new Error("document_key_unavailable");
        }
        const capabilityAction =
          action === "save" ? "save-template" : "publish";
        const capability =
          editorConfig.bridge?.capabilities?.[capabilityAction];
        if (!capability) {
          throw new Error("editor_capability_unavailable");
        }
        if (wordPolicyBlockedRef.current) {
          setOperationStatus("failed");
          setError(
            "กรุณารอให้การตั้งค่าฟิลด์ Word บันทึกเสร็จ หรือนำการตั้งค่าที่ค้างอยู่ไปใช้ก่อนลองอีกครั้ง"
          );
          return;
        }
        dispatched = true;
        const result = await apiPost<{ operationId?: string }>(
          `/api/admin/forms/${publicId}/${action}`,
          { documentKey },
          capability,
          { timeoutMs: 30_000 }
        );
        ({ operationId } = result);
      }
      if (!operationId) {
        throw new Error("operation_id_unavailable");
      }
      await waitForOperation(operationId, (operation) => {
        terminalFailure = operation.status === "failed";
        setOperationStatus(operation.status);
      });
      setWordUnresolved(null);
      if (action === "save") {
        setEditorState("loading");
        setEditorRevision((value) => value + 1);
      }
      setOperationStatus("completed");
      setEditorDirty(false);
      setNotice(
        action === "publish"
          ? "เผยแพร่แบบฟอร์มแล้ว คำตอบใหม่จะใช้เอกสารฉบับนี้"
          : "บันทึกแบบร่างเรียบร้อยแล้ว"
      );
      await refreshFormAfterOperation(action);
    } catch (caughtError) {
      setOperationStatus("failed");
      const rejected =
        !operationId &&
        caughtError instanceof ApiError &&
        caughtError.status >= 400 &&
        caughtError.status < 500 &&
        caughtError.status !== 408;
      if (dispatched && !terminalFailure && !rejected) {
        setWordUnresolved({ action, operationId });
        setError(
          operationId
            ? "ยังยืนยันผลคำขอเดิมไม่ได้ กรุณากดตรวจผลรอบเดิมโดยไม่ส่งคำขอใหม่"
            : "ยังยืนยันผลคำขอเดิมไม่ได้และไม่มีรหัสตรวจผล ไม่สามารถส่งคำขอใหม่จากหน้านี้ได้ หากต้องออก ให้เปิดแบบฟอร์มใหม่เพื่อตรวจสอบผลก่อนดำเนินการต่อ"
        );
        return;
      }
      setWordUnresolved(null);
      setError(
        detailErrorMessage(
          caughtError,
          action === "publish"
            ? "เผยแพร่แบบฟอร์มไม่สำเร็จ กรุณาลองใหม่"
            : "บันทึกแบบร่างไม่สำเร็จ กรุณาลองใหม่"
        )
      );
    } finally {
      setBusy(null);
      busyGuardRef.current = false;
    }
  };
  const requestAction = (action: "save" | "publish") => {
    if (wordUnresolved) {
      if (action === "save" && wordUnresolved.operationId) {
        void perform(wordUnresolved.action, true);
      }
      return;
    }
    if (!canAct || busyGuardRef.current) {
      return;
    }
    if (
      action === "publish" &&
      activeDraftCount > 0 &&
      !wordFieldPolicyPending
    ) {
      setPublishPrompt(true);
      return;
    }
    void perform(action);
  };

  const updateMetadata = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!metadataCanAct || metadataGuardRef.current) {
      return;
    }
    const nextTitle = title.trim();
    if (!nextTitle) {
      setError("กรุณากรอกชื่อแบบฟอร์ม");
      setNotice(null);
      return;
    }
    metadataGuardRef.current = true;
    setMetadataBusy("save");
    setError(null);
    setNotice(null);
    setOperationStatus(null);
    try {
      const payload = await apiPatch<FormMutationResponse>(
        `/api/admin/forms/${publicId}`,
        {
          description: description.trim() || null,
          title: nextTitle,
        }
      );
      setForm((currentForm) =>
        currentForm ? { ...currentForm, ...payload.form } : currentForm
      );
      setTitle(payload.form.title);
      setDescription(payload.form.description);
      setNotice("บันทึกข้อมูลแบบฟอร์มเรียบร้อยแล้ว");
    } catch (caughtError) {
      setError(
        detailErrorMessage(
          caughtError,
          "บันทึกข้อมูลแบบฟอร์มไม่สำเร็จ กรุณาลองใหม่อีกครั้ง"
        )
      );
    } finally {
      setMetadataBusy(null);
      metadataGuardRef.current = false;
    }
  };
  const updateFillMethod = async (fillMethod: FillMethod) => {
    if (
      !metadataCanAct ||
      metadataGuardRef.current ||
      fillMethod === loadedForm.fillMethod
    ) {
      return;
    }
    metadataGuardRef.current = true;
    setMetadataBusy("fill-method");
    setError(null);
    setNotice(null);
    setOperationStatus(null);
    try {
      const payload = await apiPatch<FormMutationResponse>(
        `/api/admin/forms/${publicId}`,
        { fillMethod }
      );
      setForm((currentForm) =>
        currentForm ? { ...currentForm, ...payload.form } : currentForm
      );
      setNotice(
        fillMethod === "native"
          ? "เปลี่ยนเป็นแบบฟอร์ม Native แล้ว"
          : "เปลี่ยนเป็น ONLYOFFICE แล้ว"
      );
    } catch (caughtError) {
      setError(
        detailErrorMessage(
          caughtError,
          "เปลี่ยนวิธีกรอกแบบฟอร์มไม่สำเร็จ กรุณาลองใหม่อีกครั้ง"
        )
      );
    } finally {
      setMetadataBusy(null);
      metadataGuardRef.current = false;
    }
  };
  const toggleArchive = async () => {
    if (
      !metadataCanAct ||
      metadataGuardRef.current ||
      (loadedForm.status !== "published" && loadedForm.status !== "archived")
    ) {
      return;
    }
    const nextStatus =
      loadedForm.status === "archived" ? "published" : "archived";
    metadataGuardRef.current = true;
    setMetadataBusy("archive");
    setError(null);
    setNotice(null);
    setOperationStatus(null);
    try {
      const payload = await apiPatch<FormMutationResponse>(
        `/api/admin/forms/${publicId}`,
        { status: nextStatus }
      );
      setForm((currentForm) =>
        currentForm ? { ...currentForm, ...payload.form } : currentForm
      );
      setNotice(
        nextStatus === "archived"
          ? "เก็บแบบฟอร์มเรียบร้อยแล้ว คำตอบเดิมยังเปิดได้"
          : "ยกเลิกเก็บถาวรเรียบร้อยแล้ว แบบฟอร์มรับคำตอบใหม่ได้"
      );
    } catch (caughtError) {
      setError(
        detailErrorMessage(
          caughtError,
          nextStatus === "archived"
            ? "เก็บแบบฟอร์มไม่สำเร็จ กรุณาลองใหม่อีกครั้ง"
            : "ยกเลิกเก็บถาวรไม่สำเร็จ กรุณาลองใหม่อีกครั้ง"
        )
      );
    } finally {
      setMetadataBusy(null);
      metadataGuardRef.current = false;
    }
  };

  const duplicateForm = async () => {
    if (!canDuplicate || !metadataCanAct || metadataGuardRef.current) {
      return;
    }
    metadataGuardRef.current = true;
    setMetadataBusy("duplicate");
    setError(null);
    setNotice(null);
    setOperationStatus(null);
    try {
      const payload = await apiPost<FormMutationResponse>(
        `/api/admin/forms/${publicId}/duplicate`,
        {}
      );
      // The copy is now stored. Block only if the original still has local work.
      metadataGuardRef.current = false;
      navigate({
        params: { formId: payload.form.publicId },
        to: "/admin/forms/$formId",
      });
    } catch (caughtError) {
      setError(
        detailErrorMessage(
          caughtError,
          "สร้างสำเนาแบบฟอร์มไม่สำเร็จ กรุณาลองใหม่อีกครั้ง"
        )
      );
    } finally {
      setMetadataBusy(null);
      metadataGuardRef.current = false;
    }
  };

  const handleEditorBridgeMessage = async (message: EditorBridgeMessage) => {
    if (message.type === "template-panel-pending") {
      if (canEditTemplate) {
        setTemplatePanelPending(message.pending);
        if (loadedForm.documentKind === "docx") {
          wordPolicyBlockedRef.current =
            message.pending || message.saving === true;
          setWordPolicySaving(message.saving === true);
        }
      }
      return;
    }
    if (
      loadedForm.documentKind === "docx" &&
      (busyGuardRef.current || wordUnresolved)
    ) {
      return;
    }
    if (
      message.type !== "operation" ||
      (message.action !== "save-template" && message.action !== "publish")
    ) {
      return;
    }
    if (loadedForm.documentKind === "xlsx" && message.status !== "pending") {
      setEditorDraftUnresolved(message.attachmentCommitUnresolved === true);
    }
    setOperationStatus(
      message.status === "pending" ? "pending" : message.status
    );
    if (message.status === "failed") {
      if (loadedForm.documentKind === "xlsx") {
        setBusy(null);
        busyGuardRef.current = false;
      }
      setError(
        message.error ??
          (message.action === "publish"
            ? "เผยแพร่แบบฟอร์มไม่สำเร็จ กรุณาลองใหม่"
            : "บันทึกแบบร่างไม่สำเร็จ กรุณาลองใหม่")
      );
      setNotice(null);
      return;
    }
    if (message.status !== "completed") {
      return;
    }
    if (
      message.action === "save-template" &&
      !(
        loadedForm.documentKind === "xlsx" &&
        message.operation?.result?.editorSessionPreserved === true
      )
    ) {
      setEditorState("loading");
      setEditorRevision((value) => value + 1);
    }
    setOperationStatus("completed");
    setEditorDirty(false);
    setError(null);
    if (message.requestedAction) {
      setNotice("ตรวจผลคำขอบันทึกหรือเผยแพร่รอบเดิมแล้ว ยังไม่ได้เริ่มคำขอใหม่");
    } else {
      setNotice(
        message.action === "publish"
          ? "เผยแพร่แบบฟอร์มแล้ว คำตอบใหม่จะใช้เอกสารฉบับนี้"
          : "บันทึกแบบร่างเรียบร้อยแล้ว"
      );
    }
    await refreshFormAfterOperation(
      message.action === "publish" ? "publish" : "save"
    );
    if (loadedForm.documentKind === "xlsx") {
      setBusy(null);
      busyGuardRef.current = false;
    }
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setError(null);
      setNotice("คัดลอกลิงก์แบบฟอร์มแล้ว");
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("คัดลอกลิงก์ไม่สำเร็จ กรุณาลองใหม่");
      setNotice(null);
    }
  };
  const archiveLabel =
    loadedForm.status === "archived" ? "ยกเลิกเก็บถาวร" : "เก็บแบบฟอร์ม";
  const archiveButtonLabel =
    metadataBusy === "archive" ? "กำลังเปลี่ยนสถานะ…" : archiveLabel;

  const status = formStatusDetails[loadedForm.status];

  const busyDraftActionLabel =
    editorDraftUnresolved || wordUnresolved ? "กำลังตรวจผล…" : "กำลังบันทึก…";
  const draftActionLabel =
    editorDraftUnresolved || wordUnresolved?.operationId
      ? "ตรวจผลรอบเดิม"
      : "บันทึกแบบร่าง";
  const exitBusy = authoringBusy || wordPolicySaving || metadataBusy !== null;
  let exitDescription =
    "การออกจะทิ้งเฉพาะการแก้ไขที่ยังไม่บันทึกในหน้านี้ ฉบับที่บันทึกแล้วจะไม่เปลี่ยน";
  if (exitBusy) {
    exitDescription = "กำลังบันทึกหรือเปลี่ยนแปลงข้อมูล กรุณารอผลก่อนออกจากหน้านี้";
  } else if (wordUnresolved || editorDraftUnresolved) {
    exitDescription =
      "ยังยืนยันผลคำขอเดิมไม่ได้ การออกไม่ยกเลิกคำขอเดิม การแก้ไขที่ยังไม่บันทึกในหน้านี้จะหาย";
    if (wordUnresolved) {
      exitDescription += " หากออก กรุณาเปิดแบบฟอร์มใหม่เพื่อตรวจสอบผลก่อนดำเนินการต่อ";
    }
  }

  return (
    <div>
      <dialog
        ref={exitDialogRef}
        aria-labelledby="admin-authoring-exit-title"
        aria-describedby="admin-authoring-exit-description"
        className="m-auto w-full max-w-lg rounded-[var(--radius)] border border-[var(--line)] bg-[var(--paper)] p-6 text-[var(--ink)] shadow-xl backdrop:bg-black/35"
        onCancel={(event) => {
          event.preventDefault();
          exitBlocker.reset?.();
        }}
      >
        <h2 id="admin-authoring-exit-title" className="text-lg font-semibold">
          มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก
        </h2>
        <p
          id="admin-authoring-exit-description"
          className="mt-2 text-sm text-[var(--ink-soft)]"
        >
          {exitDescription}
        </p>
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <Button
            autoFocus
            variant="secondary"
            onClick={() => exitBlocker.reset?.()}
          >
            อยู่หน้านี้ต่อ
          </Button>
          <Button
            disabled={exitBusy}
            variant="danger"
            onClick={() => exitBlocker.proceed?.()}
          >
            ทิ้งการเปลี่ยนแปลงและออก
          </Button>
        </div>
      </dialog>
      <div className="mb-7 flex flex-wrap items-center justify-between gap-4">
        <button
          className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--ink-soft)] hover:text-[var(--ink)]"
          type="button"
          onClick={() => navigate({ to: "/admin" })}
        >
          <ArrowLeft size={15} />
          กลับไปยังรายการแบบฟอร์ม
        </button>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            size="sm"
            type="button"
            onClick={duplicateForm}
            disabled={!canDuplicate || !metadataCanAct}
          >
            {metadataBusy === "duplicate" ? <Spinner /> : <Copy size={15} />}
            {metadataBusy === "duplicate" ? "กำลังสร้างสำเนา…" : "สร้างสำเนา"}
          </Button>
          {loadedForm.status === "published" ||
          loadedForm.status === "archived" ? (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={toggleArchive}
              disabled={!metadataCanAct}
              aria-label={
                loadedForm.status === "archived"
                  ? "ยกเลิกเก็บถาวรแบบฟอร์ม"
                  : "เก็บแบบฟอร์ม"
              }
            >
              {metadataBusy === "archive" ? <Spinner /> : null}
              {archiveButtonLabel}
            </Button>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            type="button"
            onClick={() => requestAction("save")}
            disabled={wordUnresolved ? !canCheckWord : !canAct}
          >
            {busy === "save" ? <Spinner /> : <Save size={15} />}
            {busy === "save" ? busyDraftActionLabel : draftActionLabel}
          </Button>
          <Button
            id="publish-trigger"
            size="sm"
            type="button"
            onClick={() => requestAction("publish")}
            disabled={
              !canAct || editorDraftUnresolved || wordUnresolved !== null
            }
          >
            {busy === "publish" ? <Spinner /> : <Send size={15} />}
            {busy === "publish" ? "กำลังเผยแพร่…" : "เผยแพร่"}
          </Button>
        </div>
      </div>
      {publishPrompt ? (
        <div
          className="mb-5 flex flex-wrap items-center justify-between gap-4 rounded-[var(--radius)] border border-[var(--warning)] bg-[var(--warning-soft)] p-4"
          aria-labelledby="publish-warning-title"
          role="alertdialog"
        >
          <div>
            <p id="publish-warning-title" className="font-semibold">
              การเผยแพร่จะยกเลิกฉบับร่างที่กำลังแก้ไข {activeDraftCount} รายการ
            </p>
            <p className="mt-1 text-sm text-[var(--ink-soft)]">
              คำตอบที่ส่งแล้วจะไม่เปลี่ยนแปลง
            </p>
          </div>
          <div className="flex gap-2">
            <Button
              id="publish-cancel"
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => {
                restorePublishFocusRef.current = true;
                setPublishPrompt(false);
              }}
            >
              ยกเลิก
            </Button>
            <Button
              size="sm"
              type="button"
              onClick={() => {
                setPublishPrompt(false);
                void perform("publish");
              }}
            >
              เผยแพร่ต่อ
            </Button>
          </div>
        </div>
      ) : null}
      <div className="mb-7 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div>
          <div className="mb-2 flex items-center gap-2">
            <Badge tone={status.tone}>{status.label}</Badge>
            <span className="text-sm text-[var(--ink-soft)]">
              ตัวแก้ไขสำหรับผู้ดูแล
            </span>
          </div>
          <h1 className="text-3xl font-bold tracking-[-0.04em]">
            {loadedForm.title}
          </h1>
          <p className="mt-2 max-w-2xl text-[var(--ink-soft)]">
            {loadedForm.description || "จัดรูปแบบเอกสาร แล้วเผยแพร่เมื่อพร้อม"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <Link
            to="/admin/results"
            search={{ form: publicId }}
            className="inline-flex items-center gap-2 text-sm font-semibold underline underline-offset-4"
          >
            ดูคำตอบ <ExternalLink size={15} />
          </Link>
          <Link
            to="/admin/forms/$formId/submissions"
            params={{ formId: publicId }}
            className="inline-flex items-center gap-2 text-sm font-semibold underline underline-offset-4"
          >
            ดูประวัติการส่งทั้งหมดของทุกคน <ExternalLink size={15} />
          </Link>
        </div>
      </div>
      {error || notice || operationBusy ? (
        <div ref={feedbackRef} className="mb-4 space-y-2" tabIndex={-1}>
          {error ? <Notice tone="danger">{error}</Notice> : null}
          {notice ? <Notice tone="success">{notice}</Notice> : null}
          {operationBusy ? (
            <Notice>
              <span className="inline-flex items-center gap-2">
                <Spinner />
                {operationStatus === "processing"
                  ? "กำลังประมวลผลเอกสาร…"
                  : "กำลังบันทึกการเปลี่ยนแปลง…"}
              </span>
            </Notice>
          ) : null}
        </div>
      ) : null}
      {canEditTemplate ? null : (
        <Notice>
          {loadedForm.status === "archived"
            ? "แบบฟอร์มนี้เก็บถาวรแล้ว คำตอบเดิมยังเปิดดูและดำเนินการต่อได้"
            : "แบบฟอร์มนี้เผยแพร่แล้ว สัญญาเอกสารและการตั้งค่า Field ไม่สามารถแก้ไขในที่เดิมได้ หากต้องการเปลี่ยนโครงสร้างให้สร้าง Form ใหม่"}
        </Notice>
      )}
      {!canEditTemplate && loadedForm.documentKind === "xlsx" && user ? (
        <XlsxPublishRecovery
          key={JSON.stringify([user.id, publicId])}
          actorId={user.id}
          publicId={publicId}
        />
      ) : null}
      <FormMetadataPanel
        documentKind={loadedForm.documentKind ?? "docx"}
        title={title}
        description={description}
        metadataBusy={metadataBusy}
        metadataCanAct={metadataCanAct}
        fillMethod={loadedForm.fillMethod}
        status={loadedForm.status}
        nativeFillAvailable={loadedForm.nativeFillAvailable === true}
        fillMethodHelp={fillMethodHelp}
        setTitle={setTitle}
        setDescription={setDescription}
        updateMetadata={updateMetadata}
        updateFillMethod={updateFillMethod}
      />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--paper)] p-4">
        <div className="flex min-w-0 items-center gap-3">
          <Globe2 className="shrink-0 text-[var(--success)]" size={18} />
          <div className="min-w-0">
            <p className="text-sm font-semibold">ลิงก์แบบฟอร์ม</p>
            <p className="truncate text-xs text-[var(--ink-soft)]">
              {shareUrl}
            </p>
          </div>
        </div>
        <Button
          variant="secondary"
          size="sm"
          type="button"
          onClick={copyLink}
          disabled={loadedForm.status !== "published"}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied ? "คัดลอกแล้ว" : "คัดลอกลิงก์"}
        </Button>
      </div>
      <div className="mb-4 flex items-center gap-2 text-sm text-[var(--ink-soft)]">
        <FileText size={16} />
        ตัวแก้ไขเอกสาร
        <span className="text-xs">· แนะนำให้ใช้คอมพิวเตอร์</span>
      </div>
      {canEditTemplate ? (
        <div
          className="overflow-hidden rounded-[var(--radius)] border border-[var(--line-strong)] bg-[var(--muted)] shadow-inner"
          inert={
            loadedForm.documentKind === "docx" &&
            (busy !== null || wordUnresolved !== null)
          }
        >
          <OnlyOfficeEditor
            key={publicId}
            onBridgeMessage={handleEditorBridgeMessage}
            onDirtyChange={setEditorDirty}
            trackNativeDirty
            onStateChange={setEditorState}
            {...(loadedForm.documentKind === "xlsx"
              ? {
                  onCommandReadyChange: setCommandReady,
                  saveAction,
                  saveRequest,
                }
              : {})}
            configUrl={editorConfigUrl}
            revision={editorRevision}
            title={`ตัวแก้ไขเอกสาร ${loadedForm.title}`}
          />
        </div>
      ) : null}
    </div>
  );
};

export const Route = createFileRoute("/admin/forms/$formId/")({
  component: FormEditorRoute,
});
