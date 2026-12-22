// oxlint-disable unicorn/filename-case -- TanStack Router requires this dynamic route filename.
import {
  createFileRoute,
  Link,
  Navigate,
  useBlocker,
  useNavigate,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  Download,
  FilePlus2,
  Monitor,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import { LegacySsoSwitchButton } from "@/components/legacy-sso-switch-button";
import { ListPagination } from "@/components/list-pagination";
import { NativeForm } from "@/components/native-form";
import { OnlyOfficeEditor } from "@/components/onlyoffice-editor";
import { SubmittedResponse } from "@/components/submitted-response";
import { Button, Notice, Spinner } from "@/components/ui";
import {
  downloadDraftArtifact,
  draftSaveSuccessMessage,
  nativeSaveErrorMessage,
  nativeValuesFromConfig,
  submitNativeResponse,
} from "@/features/forms/native-response";
import type {
  ExportFormat,
  NativeEditorConfig,
} from "@/features/forms/native-response";
import type {
  CaptureWorkbook,
  EditorBridgeMessage,
} from "@/features/onlyoffice/editor-protocol";
import {
  ApiError,
  apiGet,
  apiPost,
  downloadArtifact,
  formatDateTime,
  safeReturnPath,
} from "@/lib/api";
import type { FillMethod, Operation } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import {
  createDeferred,
  isSaveFlowBusy,
  saveThenDownload,
  shouldBlockDirtyNavigation,
} from "@/lib/form-lifecycle";
import { paginateItems } from "@/lib/pagination";

const formRequestError = (error: unknown, fallback: string) => {
  if (error instanceof ApiError) {
    if (error.code === "handoff_unavailable") {
      return "ลิงก์เปิดแบบฟอร์มหมดอายุหรือใช้ไม่ได้ กรุณากลับไปยังระบบต้นทางแล้วลองใหม่";
    }
    if (error.code === "prefill_required") {
      return "แบบฟอร์มนี้ต้องเปิดจากระบบต้นทาง กรุณากลับไปยังระบบต้นทางแล้วลองใหม่";
    }
    if (error.status === 401) {
      return "เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่";
    }
    if (error.code === "form_unavailable") {
      return "แบบฟอร์มนี้เก็บถาวรแล้วและยังไม่รับคำตอบใหม่";
    }
    if (error.code === "fill_method_changed") {
      return "วิธีกรอกแบบฟอร์มเปลี่ยนแล้ว กรุณาโหลดแบบฟอร์มใหม่ก่อนบันทึก";
    }
  }
  return fallback;
};

const isHandoffError = (error: unknown): error is ApiError =>
  error instanceof ApiError &&
  (error.code === "handoff_unavailable" || error.code === "prefill_required");

const returnToSource = () => {
  if (typeof window === "undefined") {
    return;
  }
  if (window.history.length > 1) {
    window.history.back();
    return;
  }
  window.location.assign("/");
};
type ExitIntent = "dashboard" | "navigation" | "reauth";

interface ReauthenticationRequest {
  handled: boolean;
  resolve: (allowed: boolean) => void;
}
class DraftSaveError extends Error {
  constructor() {
    super("Draft save failed");
    this.name = "DraftSaveError";
  }
}

interface PublicForm {
  documentKind?: "docx" | "xlsx";
  title: string;
  description?: string;
  fillMethod: FillMethod;
}

// Forms whose native fill page shows a history table of the user's own
// past submissions below the submit button. Add titles here to opt in.
const NATIVE_SUBMISSION_HISTORY_FORM_TITLES = new Set([
  "แบบฟอร์มรายงานผลการปฏิบัติงาน (พลังงานจังหวัด)",
]);

interface SubmissionHistoryEntry {
  id: string;
  createdAt: string;
}

// oxlint-disable-next-line complexity -- Coordinates the public form editor, draft lifecycle, and exit confirmation.
const FillRoute = () => {
  const { publicId } = useParams({ from: "/forms/$publicId/fill" });
  const { responseId } = useSearch({ from: "/forms/$publicId/fill" });
  const { user, loading: authLoading, signedOut } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState<PublicForm | null>(null);
  const [editorConfigUrl, setEditorConfigUrl] = useState<string | null>(null);
  // Set while the latest Submission replaces the editor on this page.
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const [nativeConfig, setNativeConfig] = useState<NativeEditorConfig | null>(
    null
  );
  const [nativeValues, setNativeValues] = useState<Record<string, unknown>>({});
  const [nativePictureFiles, setNativePictureFiles] = useState<
    Record<string, File>
  >({});
  const [pictureInputKey, setPictureInputKey] = useState(0);
  const [nativeSaving, setNativeSaving] = useState(false);
  const [editorCommandReady, setEditorCommandReady] = useState(false);
  const [editorRevision, setEditorRevision] = useState(0);
  const [activeResponseId, setActiveResponseId] = useState(responseId);
  const [loading, setLoading] = useState(true);
  const [startBusy, setStartBusy] = useState(false);
  const [startAttempt, setStartAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [handoffError, setHandoffError] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [submitConfirmation, setSubmitConfirmation] = useState(false);
  const [draftSavedDialog, setDraftSavedDialog] = useState(false);
  const [resetConfirmation, setResetConfirmation] = useState(false);
  const [resettingDraft, setResettingDraft] = useState(false);
  const directDraftSaveRef = useRef(false);
  const [dirty, setDirty] = useState(false);
  const [exitIntent, setExitIntent] = useState<ExitIntent | null>(null);
  const [saveBeforeExit, setSaveBeforeExit] = useState(false);
  const [editorAction, setEditorAction] = useState<"save-draft" | "submit">(
    "save-draft"
  );
  const [saveRequest, setSaveRequest] = useState(0);
  const [editorUnresolved, setEditorUnresolved] = useState(false);
  const editorActionInFlightRef = useRef(false);
  const [exportAfterSave, setExportAfterSave] = useState<ExportFormat | null>(
    null
  );
  const [workbookDownloadPhase, setWorkbookDownloadPhase] = useState<
    "capturing" | "downloading" | null
  >(null);
  const [workbookDownloadError, setWorkbookDownloadError] = useState<
    string | null
  >(null);
  const captureWorkbookRef = useRef<CaptureWorkbook>(null);
  const workbookDownloadRef = useRef<{
    capturing: boolean;
    controller: AbortController;
  } | null>(null);
  useEffect(() => () => workbookDownloadRef.current?.controller.abort(), []);
  const [submissionHistory, setSubmissionHistory] = useState<
    SubmissionHistoryEntry[]
  >([]);
  const [historyPage, setHistoryPage] = useState(1);
  const { items: visibleHistory, pagination: historyPagination } =
    paginateItems({
      items: submissionHistory,
      page: historyPage,
    });
  const [exportingSubmissions, setExportingSubmissions] = useState(false);
  const startErrorRef = useRef<HTMLDivElement>(null);
  const exitDialogRef = useRef<HTMLDialogElement>(null);
  const exportSaveResolverRef = useRef<{
    reject: (reason?: unknown) => void;
    resolve: (value: boolean | PromiseLike<boolean>) => void;
  } | null>(null);
  const nativeSaveGuardRef = useRef(false);
  const reauthResolverRef = useRef<((allowed: boolean) => void) | null>(null);
  const allowNavigationRef = useRef(false);
  const navigationBlockerRef = useRef<{
    proceed: () => void;
    reset: () => void;
  } | null>(null);
  const hasUnsavedChanges =
    dirty ||
    nativeSaving ||
    editorUnresolved ||
    operation?.status === "pending" ||
    operation?.status === "processing";
  const navigationBlocker = useBlocker({
    disabled: !hasUnsavedChanges,
    enableBeforeUnload: hasUnsavedChanges,
    shouldBlockFn: () =>
      shouldBlockDirtyNavigation(hasUnsavedChanges, allowNavigationRef.current),
    withResolver: true,
  });
  useEffect(() => {
    if (navigationBlocker.status === "blocked") {
      navigationBlockerRef.current = navigationBlocker;
      setExitIntent("navigation");
      setSaveBeforeExit(false);
      setOperationError(null);
      return;
    }
    navigationBlockerRef.current = null;
  }, [navigationBlocker]);

  useEffect(() => {
    if (authLoading) {
      return;
    }
    if (!user) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setForm(null);
    setEditorConfigUrl(null);
    setSubmittedId(null);
    setNativeConfig(null);
    setNativeValues({});
    setNativePictureFiles({});
    setError(null);
    setHandoffError(false);
    const loadForm = async () => {
      try {
        const payload = await apiGet<{ form: PublicForm } | PublicForm>(
          `/api/forms/${publicId}`
        );
        if (!cancelled) {
          setForm("form" in payload ? payload.form : payload);
        }
      } catch (caughtError) {
        if (!cancelled) {
          setError(
            formRequestError(
              caughtError,
              "ไม่พบแบบฟอร์มนี้ หรือแบบฟอร์มยังไม่พร้อมใช้งาน"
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
  }, [authLoading, publicId, user]);

  useEffect(() => {
    const handleReauthentication = (event: Event) => {
      const { detail } = event as CustomEvent<ReauthenticationRequest>;
      if (!detail || !dirty || !activeResponseId) {
        return;
      }
      detail.handled = true;
      reauthResolverRef.current = detail.resolve;
      setExitIntent("reauth");
      setSaveBeforeExit(false);
      setError(null);
      setOperationError(null);
    };
    window.addEventListener("folio:before-reauth", handleReauthentication);
    return () =>
      window.removeEventListener("folio:before-reauth", handleReauthentication);
  }, [activeResponseId, dirty]);
  useEffect(() => {
    const dialog = exitDialogRef.current;
    if (!dialog) {
      return;
    }
    if (exitIntent && !dialog.open) {
      dialog.showModal();
    } else if (!exitIntent && dialog.open) {
      dialog.close();
    }
  }, [exitIntent]);
  useEffect(() => {
    if (error) {
      startErrorRef.current?.focus();
    }
  }, [error]);
  useEffect(() => {
    if (authLoading || !user || !form || editorConfigUrl || submittedId) {
      return;
    }

    let cancelled = false;
    const startResponse = async () => {
      setLoading(true);
      setStartBusy(true);
      setError(null);
      setHandoffError(false);
      try {
        const result = await apiPost<{
          editorConfigUrl?: string;
          fillMethod: FillMethod;
          response?: { id: string };
          submissionId?: string;
        }>(`/api/forms/${publicId}/start`, {
          responseId: activeResponseId,
        });
        if (cancelled) {
          return;
        }
        if (result.submissionId) {
          setForm((current) =>
            current ? { ...current, fillMethod: result.fillMethod } : current
          );
          setSubmittedId(result.submissionId);
          return;
        }
        if (result.fillMethod === "native" && !result.editorConfigUrl) {
          throw new Error("Native form configuration is unavailable");
        }
        const config =
          result.fillMethod === "native" && result.editorConfigUrl
            ? await apiGet<NativeEditorConfig | { fillMethod: "onlyoffice" }>(
                result.editorConfigUrl
              )
            : null;
        if (cancelled) {
          return;
        }
        const fillMethod = config?.fillMethod ?? result.fillMethod;
        setActiveResponseId(result.response?.id ?? activeResponseId);
        setForm((current) => (current ? { ...current, fillMethod } : current));
        if (config?.fillMethod === "native") {
          setNativeConfig(config);
          setNativeValues(nativeValuesFromConfig(config));
        } else {
          setNativeConfig(null);
          setNativeValues({});
          setNativePictureFiles({});
        }
        setEditorConfigUrl(result.editorConfigUrl ?? null);
      } catch (caughtError) {
        if (!cancelled) {
          setHandoffError(isHandoffError(caughtError));
          setError(
            formRequestError(caughtError, "ไม่สามารถเริ่มคำตอบนี้ได้ กรุณาลองใหม่")
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
          setStartBusy(false);
        }
      }
    };

    void startResponse();
    return () => {
      cancelled = true;
    };
  }, [
    activeResponseId,
    authLoading,
    editorConfigUrl,
    form,
    publicId,
    startAttempt,
    submittedId,
    user,
  ]);
  const showSubmissionHistory =
    form !== null &&
    form.fillMethod === "native" &&
    NATIVE_SUBMISSION_HISTORY_FORM_TITLES.has(form.title);
  useEffect(() => {
    if (!(user && showSubmissionHistory)) {
      return;
    }
    let cancelled = false;
    const loadSubmissionHistory = async () => {
      try {
        const payload = await apiGet<{ submissions: SubmissionHistoryEntry[] }>(
          `/api/forms/${publicId}/my-submissions`
        );
        if (!cancelled) {
          setSubmissionHistory(payload.submissions);
          setHistoryPage(1);
        }
      } catch {
        if (!cancelled) {
          setSubmissionHistory([]);
        }
      }
    };
    void loadSubmissionHistory();
    return () => {
      cancelled = true;
    };
  }, [publicId, showSubmissionHistory, submittedId, user]);
  const handleExportSubmissions = async () => {
    setExportingSubmissions(true);
    setError(null);
    try {
      await downloadArtifact(
        `/api/forms/${publicId}/my-submissions/export`,
        `${publicId}-submissions.json`
      );
    } catch {
      setError("ไม่สามารถดาวน์โหลดข้อมูลที่ส่งได้ กรุณาลองใหม่");
    } finally {
      setExportingSubmissions(false);
    }
  };
  const resolveReauthentication = (allowed: boolean): void => {
    reauthResolverRef.current?.(allowed);
    reauthResolverRef.current = null;
  };
  const forgetEditorCommand = (): void => {
    // The next editor would run a command that is already counted when it opens.
    setSaveRequest(0);
    setEditorAction("save-draft");
    directDraftSaveRef.current = false;
  };
  const showSubmission = (submissionId: string): void => {
    // A Submission stays readable; only an explicit new round reopens editing.
    setNativeConfig(null);
    setNativeValues({});
    setEditorCommandReady(false);
    forgetEditorCommand();
    setEditorConfigUrl(null);
    setSubmittedId(submissionId);
  };
  const startNewRound = async (): Promise<void> => {
    await apiPost(`/api/forms/${publicId}/start`, { newRound: true });
    // Clearing the Submission lets the start effect open the new Draft.
    setSuccess(null);
    setOperation(null);
    setOperationError(null);
    setSubmittedId(null);
  };
  const resetDraft = async (): Promise<void> => {
    setResetConfirmation(false);
    setResettingDraft(true);
    setOperationError(null);
    setSuccess(null);
    try {
      await apiPost(`/api/forms/${publicId}/start`, { resetDraft: true });
      // Unmounting the old editor drops its edits; the start effect then opens
      // the cleared Draft.
      setDirty(false);
      setOperation(null);
      setWorkbookDownloadError(null);
      setNativeConfig(null);
      setNativeValues({});
      setNativePictureFiles({});
      setPictureInputKey((key) => key + 1);
      setEditorCommandReady(false);
      forgetEditorCommand();
      setEditorConfigUrl(null);
    } catch (caughtError) {
      setOperationError(
        formRequestError(
          caughtError,
          "สร้างแบบฟอร์มใหม่ไม่สำเร็จ ข้อมูลที่กรอกยังอยู่ กรุณาลองใหม่"
        )
      );
    } finally {
      setResettingDraft(false);
    }
  };
  // oxlint-disable-next-line complexity -- Applies bridge updates, operation state, and save/export transitions.
  const handleBridgeMessage = async (message: EditorBridgeMessage) => {
    if (message.type === "dirty-state") {
      setDirty(message.dirty);
      return;
    }
    if (message.type !== "operation") {
      return;
    }
    const recoveredCheckpoint = message.requestedAction !== undefined;
    if (recoveredCheckpoint) {
      exportSaveResolverRef.current?.reject(new DraftSaveError());
      exportSaveResolverRef.current = null;
      setSaveBeforeExit(false);
      setExportAfterSave(null);
      if (exitIntent === "reauth") {
        resolveReauthentication(false);
      }
      setExitIntent(null);
      setSuccess(null);
    }
    const { status } = message;
    editorActionInFlightRef.current = status === "pending";
    if (status !== "pending") {
      setEditorUnresolved(message.attachmentCommitUnresolved === true);
    }
    setOperation(
      message.operationId || status === "pending"
        ? {
            error: message.error,
            id: message.operationId ?? "editor-action",
            status,
          }
        : null
    );
    if (status === "failed") {
      directDraftSaveRef.current = false;
      if (message.action === "save-draft") {
        exportSaveResolverRef.current?.reject(new DraftSaveError());
        exportSaveResolverRef.current = null;
      }
      setSaveBeforeExit(false);
      setExportAfterSave(null);
      setOperationError(
        message.error ??
          (message.action === "save-draft"
            ? "บันทึกฉบับร่างไม่สำเร็จ กรุณาลองใหม่"
            : "การดำเนินการกับเอกสารไม่สำเร็จ กรุณาลองใหม่")
      );
      setSuccess(null);
      if (message.action === "save-draft" && exitIntent === "reauth") {
        setExitIntent(null);
        resolveReauthentication(false);
      }
      return;
    }

    if (status !== "completed") {
      return;
    }

    const hasLaterChanges =
      message.hasPendingAttachments === true ||
      message.hasUnsavedDocumentChanges === true;
    const resultId = message.operation?.result?.submissionId;
    const confirmedSubmission =
      message.action === "submit" && typeof resultId === "string"
        ? resultId
        : null;
    if (confirmedSubmission) {
      setError(null);
      setOperationError(null);
      setSuccess(
        recoveredCheckpoint
          ? "ตรวจพบว่ารอบก่อนส่งแบบฟอร์มสำเร็จแล้ว"
          : "ส่งแบบฟอร์มเรียบร้อยแล้ว"
      );
    }
    setDirty(hasLaterChanges);
    if (message.action === "save-draft" && message.editorRemountSafe) {
      setEditorRevision((value) => value + 1);
    }
    if (hasLaterChanges) {
      setSaveBeforeExit(false);
      setExportAfterSave(null);
      setOperationError(
        "บันทึกรอบก่อนสำเร็จแล้ว แต่มีไฟล์ที่เลือกใหม่ยังไม่อยู่ในรอบนั้น กรุณารักษาหน้านี้ไว้ก่อน"
      );
      return;
    }
    if (message.action === "save-draft" && !message.editorRemountSafe) {
      setEditorRevision((value) => value + 1);
    }
    if (confirmedSubmission) {
      setEditorUnresolved(false);
      setOperation(null);
      showSubmission(confirmedSubmission);
      return;
    }

    if (message.action === "save-draft" && exportSaveResolverRef.current) {
      const resolver = exportSaveResolverRef.current;
      exportSaveResolverRef.current = null;
      resolver.resolve(true);
      return;
    }
    setError(null);
    setOperationError(null);
    let successMessage = "ดำเนินการกับเอกสารเรียบร้อยแล้ว";
    if (message.action === "save-draft") {
      successMessage = "บันทึกฉบับร่างคำตอบแล้ว";
      if (directDraftSaveRef.current && !recoveredCheckpoint) {
        setDraftSavedDialog(true);
      }
    }
    directDraftSaveRef.current = false;
    if (recoveredCheckpoint) {
      successMessage =
        "ตรวจผลการบันทึกฉบับร่างรอบก่อนสำเร็จแล้ว หากต้องการส่งคำตอบ กรุณากดส่งอีกครั้ง";
    }
    setSuccess(successMessage);
    if (
      message.action === "save-draft" &&
      saveBeforeExit &&
      !recoveredCheckpoint
    ) {
      const intent = exitIntent;
      setSaveBeforeExit(false);
      if (intent === "reauth") {
        setExitIntent(null);
        resolveReauthentication(true);
      } else if (intent === "dashboard") {
        allowNavigationRef.current = true;
        setExitIntent(null);
        await navigate({ to: "/dashboard" });
      } else {
        allowNavigationRef.current = true;
        navigationBlockerRef.current?.proceed();
        setExitIntent(null);
      }
    }
  };
  const loadLatestNativeConfig = async (
    currentConfig: NativeEditorConfig,
    configUrl: string
  ): Promise<NativeEditorConfig> => {
    const latestConfig = await apiGet<
      NativeEditorConfig | { fillMethod: "onlyoffice" }
    >(configUrl);
    if (latestConfig.fillMethod !== "native") {
      setForm((current) =>
        current ? { ...current, fillMethod: "onlyoffice" } : current
      );
      setNativeConfig(null);
      setNativePictureFiles({});
      setNativeValues({});
      throw new Error("The form Fill Method changed");
    }
    if (latestConfig.documentKey !== currentConfig.documentKey) {
      setNativeConfig(latestConfig);
      if (!dirty) {
        setNativeValues(nativeValuesFromConfig(latestConfig));
      }
      throw new Error("The saved response changed in another session");
    }
    setNativeConfig(latestConfig);
    return latestConfig;
  };

  const refreshNativeResponse = async (configUrl: string): Promise<void> => {
    const refreshedConfig = await apiGet<
      NativeEditorConfig | { fillMethod: "onlyoffice" }
    >(configUrl);
    setForm((current) =>
      current ? { ...current, fillMethod: refreshedConfig.fillMethod } : current
    );
    setNativePictureFiles({});
    setPictureInputKey((key) => key + 1);
    if (refreshedConfig.fillMethod === "native") {
      setNativeConfig(refreshedConfig);
      setNativeValues(nativeValuesFromConfig(refreshedConfig));
    } else {
      setNativeConfig(null);
      setNativeValues({});
    }
    setDirty(false);
    setOperationError(null);
  };

  const finishNativeSaveExit = async (): Promise<void> => {
    const intent = exitIntent;
    setSaveBeforeExit(false);
    setExitIntent(null);
    if (intent === "reauth") {
      resolveReauthentication(true);
      return;
    }
    allowNavigationRef.current = true;
    if (intent === "dashboard") {
      await navigate({ to: "/dashboard" });
      return;
    }
    navigationBlockerRef.current?.proceed();
  };
  const finishNativeResponse = async (
    action: "save-draft" | "submit",
    completed: Operation,
    options: { exitAfterSave?: boolean; exportFormat?: ExportFormat },
    configUrl: string,
    savedResponseId: string
  ): Promise<void> => {
    if (action === "submit") {
      const submissionId = completed.result?.submissionId;
      if (typeof submissionId !== "string") {
        throw new TypeError("The submitted response is unavailable");
      }
      setOperation(null);
      setSuccess("ส่งแบบฟอร์มเรียบร้อยแล้ว");
      showSubmission(submissionId);
      return;
    }
    await refreshNativeResponse(configUrl);
    setSuccess(draftSaveSuccessMessage(options.exportFormat));
    if (!(options.exportFormat || options.exitAfterSave)) {
      setDraftSavedDialog(true);
    }
    if (options.exportFormat) {
      await downloadDraftArtifact(savedResponseId, options.exportFormat);
      setExportAfterSave(null);
    }
    if (options.exitAfterSave) {
      await finishNativeSaveExit();
    }
  };

  const nativeResponseSaveBlocked = (): boolean =>
    nativeSaveGuardRef.current ||
    operation?.status === "pending" ||
    operation?.status === "processing" ||
    Boolean(exportAfterSave) ||
    saveBeforeExit;

  const saveNativeResponse = async (
    action: "save-draft" | "submit",
    options: { exitAfterSave?: boolean; exportFormat?: ExportFormat } = {}
  ): Promise<void> => {
    if (!activeResponseId || !nativeConfig || !editorConfigUrl) {
      return;
    }
    if (nativeResponseSaveBlocked()) {
      return;
    }
    nativeSaveGuardRef.current = true;
    setNativeSaving(true);
    setSaveBeforeExit(options.exitAfterSave ?? false);
    setExportAfterSave(options.exportFormat ?? null);
    setOperationError(null);
    setSuccess(null);
    setError(null);
    let saved = false;
    try {
      const latestConfig = await loadLatestNativeConfig(
        nativeConfig,
        editorConfigUrl
      );
      const completed = await submitNativeResponse({
        action,
        config: latestConfig,
        onOperation: setOperation,
        pictureFiles: nativePictureFiles,
        publicId,
        values: nativeValues,
      });
      saved = true;
      if (action === "submit") {
        setNativePictureFiles({});
        setPictureInputKey((key) => key + 1);
        setDirty(false);
      }
      await finishNativeResponse(
        action,
        completed,
        options,
        editorConfigUrl,
        activeResponseId
      );
    } catch (caughtError) {
      setSaveBeforeExit(false);
      setExportAfterSave(null);
      setOperationError(
        formRequestError(
          caughtError,
          nativeSaveErrorMessage(action, saved, options.exportFormat)
        )
      );
      setSuccess(null);
      if (options.exitAfterSave && exitIntent === "reauth") {
        setExitIntent(null);
        resolveReauthentication(false);
      }
    } finally {
      nativeSaveGuardRef.current = false;
      setNativeSaving(false);
    }
  };

  const fillPath = safeReturnPath(
    `/forms/${publicId}/fill${
      responseId ? `?responseId=${encodeURIComponent(responseId)}` : ""
    }`
  );

  // Until start answers, neither the editor nor the Submission may flash.
  const awaitingStart =
    user && form && !error && !editorConfigUrl && !submittedId;
  if (authLoading || loading || awaitingStart) {
    return (
      <div className="grid min-h-screen place-items-center">
        <Spinner />
      </div>
    );
  }

  if (!user) {
    return (
      <Navigate
        to="/login"
        search={{ returnTo: signedOut ? undefined : (fillPath ?? undefined) }}
        replace
      />
    );
  }

  if (error || !form) {
    return (
      <div className="mx-auto max-w-xl px-5 py-16">
        <div ref={startErrorRef} tabIndex={-1}>
          <Notice tone="danger">
            {error ?? "ไม่พบแบบฟอร์มนี้ หรือแบบฟอร์มยังไม่พร้อมใช้งาน"}
          </Notice>
        </div>
        {handoffError ? (
          <div className="mt-5 flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setStartAttempt((attempt) => attempt + 1)}
              disabled={startBusy}
            >
              {startBusy ? <Spinner /> : null}
              {startBusy ? "กำลังลองใหม่…" : "ลองใหม่"}
            </Button>
            <Button type="button" variant="ghost" onClick={returnToSource}>
              <ArrowLeft size={16} />
              กลับไปยังระบบต้นทาง
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  const operationBusy =
    operation?.status === "pending" || operation?.status === "processing";
  const saveFlowBusy = isSaveFlowBusy(
    operationBusy || nativeSaving || resettingDraft,
    exportAfterSave,
    saveBeforeExit
  );
  const downloadingWorkbook = workbookDownloadPhase !== null;
  const capturingWorkbook = workbookDownloadPhase === "capturing";
  const editorActionDisabled =
    !editorCommandReady ||
    saveFlowBusy ||
    editorUnresolved ||
    capturingWorkbook;
  const handleExit = async () => {
    if (saveFlowBusy) {
      return;
    }
    if (!dirty && !editorUnresolved) {
      workbookDownloadRef.current?.controller.abort();
      allowNavigationRef.current = true;
      await navigate({ to: "/dashboard" });
      return;
    }
    setExitIntent("dashboard");
    setSaveBeforeExit(false);
    setOperationError(null);
  };
  const saveAndExit = () => {
    if (
      !activeResponseId ||
      saveFlowBusy ||
      workbookDownloadRef.current?.capturing
    ) {
      return;
    }
    if (nativeConfig) {
      void saveNativeResponse("save-draft", { exitAfterSave: true });
      return;
    }
    if (!editorCommandReady) {
      setOperationError("ตัวแก้ไขยังไม่พร้อม กรุณารอให้เชื่อมต่อแล้วลองใหม่");
      return;
    }
    workbookDownloadRef.current?.controller.abort();
    setSaveBeforeExit(true);
    setOperationError(null);
    setSuccess(null);
    setEditorAction("save-draft");
    setSaveRequest((value) => value + 1);
  };
  const saveAndExport = (format: ExportFormat) => {
    if (!activeResponseId || saveFlowBusy || exportSaveResolverRef.current) {
      return;
    }
    if (nativeConfig) {
      void saveNativeResponse("save-draft", { exportFormat: format });
      return;
    }
    if (!editorCommandReady) {
      setOperationError("ตัวแก้ไขยังไม่พร้อม กรุณารอให้เชื่อมต่อแล้วลองใหม่");
      return;
    }
    const saveCompletion = createDeferred<boolean>();
    exportSaveResolverRef.current = {
      reject: saveCompletion.reject,
      resolve: saveCompletion.resolve,
    };
    setExportAfterSave(format);
    setOperationError(null);
    setSuccess(null);
    const completeExport = async () => {
      try {
        await saveThenDownload(
          () => saveCompletion.promise,
          () => downloadDraftArtifact(activeResponseId, format)
        );
        setExportAfterSave(null);
        setError(null);
        setOperationError(null);
        setSuccess(draftSaveSuccessMessage(format));
      } catch (caughtError: unknown) {
        setExportAfterSave(null);
        setOperationError(
          formRequestError(
            caughtError,
            caughtError instanceof DraftSaveError
              ? "บันทึกฉบับร่างไม่สำเร็จ กรุณาลองใหม่"
              : "ดาวน์โหลดไฟล์ไม่สำเร็จ กรุณาลองใหม่"
          )
        );
      }
    };
    completeExport();
    setEditorAction("save-draft");
    setSaveRequest((value) => value + 1);
  };
  const downloadWorkbook = async (format: "xlsx" | "pdf") => {
    const capture = captureWorkbookRef.current;
    if (
      !capture ||
      !activeResponseId ||
      editorActionDisabled ||
      workbookDownloadRef.current
    ) {
      return;
    }
    const download = { capturing: true, controller: new AbortController() };
    const { controller } = download;
    workbookDownloadRef.current = download;
    setWorkbookDownloadError(null);
    setWorkbookDownloadPhase("capturing");
    try {
      const { capability, refreshCapability, snapshotUrl } = await capture();
      controller.signal.throwIfAborted();
      download.capturing = false;
      setWorkbookDownloadPhase("downloading");
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(210_000),
      ]);
      const downloadSnapshot = (editorCapability: string) =>
        downloadArtifact(
          `/api/responses/${activeResponseId}/editor-export/${format}`,
          `response-${activeResponseId}.${format}`,
          {
            body: JSON.stringify({ snapshotUrl }),
            headers: {
              "Content-Type": "application/json",
              "X-Editor-Capability": editorCapability,
            },
            method: "POST",
            signal,
          }
        );
      try {
        await downloadSnapshot(capability);
      } catch (requestError: unknown) {
        if (
          !(requestError instanceof ApiError) ||
          (requestError.code !== "invalid_editor_capability" &&
            requestError.code !== "editor_lease_inactive")
        ) {
          throw requestError;
        }
        signal.throwIfAborted();
        await downloadSnapshot(await refreshCapability(signal));
      }
    } catch (caughtError: unknown) {
      if (!controller.signal.aborted) {
        setWorkbookDownloadError(
          formRequestError(
            caughtError,
            "ดาวน์โหลดไฟล์ไม่สำเร็จ กรุณาตรวจค่าที่กรอกแล้วลองใหม่"
          )
        );
      }
    } finally {
      workbookDownloadRef.current = null;
      setWorkbookDownloadPhase(null);
    }
  };
  const runSpreadsheetAction = (action: "save-draft" | "submit") => {
    if (
      editorActionInFlightRef.current ||
      editorActionDisabled ||
      !activeResponseId ||
      workbookDownloadRef.current?.capturing
    ) {
      return;
    }
    editorActionInFlightRef.current = true;
    setOperationError(null);
    setSuccess(null);
    setOperation({ id: "editor-action", status: "pending" });
    setEditorAction(action);
    setSaveRequest((value) => value + 1);
  };
  const requestSubmit = () => {
    setSubmitConfirmation(true);
  };
  const confirmSubmit = () => {
    setSubmitConfirmation(false);
    if (nativeConfig) {
      void saveNativeResponse("submit");
      return;
    }
    runSpreadsheetAction("submit");
  };
  const saveDraftDirectly = () => {
    if (editorActionDisabled || editorActionInFlightRef.current) {
      return;
    }
    directDraftSaveRef.current = true;
    runSpreadsheetAction("save-draft");
  };
  const cancelExit = () => {
    navigationBlockerRef.current?.reset();
    navigationBlockerRef.current = null;
    resolveReauthentication(false);
    setSaveBeforeExit(false);
    setExitIntent(null);
  };
  const discardAndExit = async () => {
    if (saveFlowBusy || workbookDownloadRef.current?.capturing) {
      return;
    }
    workbookDownloadRef.current?.controller.abort();
    allowNavigationRef.current = true;
    if (exitIntent === "dashboard") {
      await navigate({ to: "/dashboard" });
    } else {
      navigationBlockerRef.current?.proceed();
    }
    setExitIntent(null);
  };

  let exitDescription =
    "ทิ้งเฉพาะไฟล์ การนำออก และการแก้ไขที่ยังไม่บันทึก โดยไม่ลบคำตอบที่บันทึกแล้ว การออกไม่ยกเลิกคำขอที่ส่งไปแล้ว และไม่กู้ไฟล์ที่ยังไม่บันทึกหลังเปิดใหม่";
  if (exitIntent === "reauth") {
    exitDescription = "บันทึกฉบับร่างก่อนเข้าสู่ระบบเดิม หรืออยู่ต่อเพื่อยกเลิก";
  } else if (saveFlowBusy) {
    exitDescription = "กำลังบันทึก กรุณารอผลก่อนออกจากหน้านี้";
  }

  const exitPrompt = (
    <dialog
      ref={exitDialogRef}
      aria-labelledby="unsaved-title"
      className="m-auto w-full max-w-lg rounded-[var(--radius)] border border-[var(--line)] bg-[var(--paper)] p-6 text-[var(--ink)] shadow-xl backdrop:bg-black/35"
      onCancel={(event) => {
        event.preventDefault();
        cancelExit();
      }}
    >
      <h2 id="unsaved-title" className="text-lg font-semibold">
        มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก
      </h2>
      <p className="mt-2 text-sm text-[var(--ink-soft)]">{exitDescription}</p>
      {operationError ? (
        <div className="mt-4">
          <Notice tone="danger">{operationError}</Notice>
        </div>
      ) : null}
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button
          id="unsaved-cancel"
          autoFocus
          variant="secondary"
          type="button"
          onClick={cancelExit}
        >
          อยู่หน้านี้ต่อ
        </Button>
        {exitIntent === "reauth" ? (
          <Button
            type="button"
            onClick={saveAndExit}
            disabled={saveFlowBusy || capturingWorkbook}
          >
            {saveBeforeExit ? <Spinner /> : null}
            {saveBeforeExit ? "กำลังบันทึก…" : "บันทึกแล้วออก"}
          </Button>
        ) : (
          <Button
            variant="danger"
            type="button"
            onClick={discardAndExit}
            disabled={saveFlowBusy || capturingWorkbook}
          >
            ทิ้งการเปลี่ยนแปลงและออก
          </Button>
        )}
      </div>
    </dialog>
  );

  const submissionHistoryTable = showSubmissionHistory ? (
    <div className="mt-6 overflow-hidden rounded-[10px] border border-[var(--line)] bg-[var(--paper)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-3 text-sm font-semibold">
        ประวัติการส่งแบบฟอร์มของคุณ
        <Button
          disabled={exportingSubmissions || submissionHistory.length === 0}
          onClick={handleExportSubmissions}
          size="sm"
          variant="secondary"
        >
          <Download size={15} />
          {exportingSubmissions ? "กำลังดาวน์โหลด…" : "ดาวน์โหลดข้อมูลที่ส่งทั้งหมด"}
        </Button>
      </div>
      {submissionHistory.length === 0 ? (
        <div className="px-4 py-6 text-center text-sm text-[var(--ink-soft)]">
          ยังไม่มีประวัติการส่งแบบฟอร์ม
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">ประวัติการส่งแบบฟอร์มของคุณ</caption>
            <thead className="border-b border-[var(--line)] bg-[var(--paper-soft)] text-xs uppercase tracking-[0.12em] text-[var(--ink-soft)]">
              <tr>
                <th className="px-4 py-3" scope="col">
                  ลำดับ
                </th>
                <th className="px-4 py-3" scope="col">
                  วันที่ส่ง
                </th>
                <th className="px-4 py-3" scope="col">
                  <span className="sr-only">ดูใบรับคำตอบ</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleHistory.map((entry, index) => (
                <tr
                  className="border-b border-[var(--line)] last:border-0"
                  key={entry.id}
                >
                  <td className="px-4 py-3 text-[var(--ink-soft)]">
                    {submissionHistory.length -
                      (historyPagination.page - 1) *
                        historyPagination.pageSize -
                      index}
                  </td>
                  <td className="px-4 py-3">
                    {formatDateTime(entry.createdAt)}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Link
                      className="inline-flex items-center gap-1 font-semibold text-[var(--accent)] underline-offset-4 hover:underline"
                      params={{ submissionId: entry.id }}
                      to="/receipt/$submissionId"
                    >
                      ดูใบรับคำตอบ <ArrowUpRight size={15} />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ListPagination
        className="border-t border-[var(--line)] px-4 py-3"
        label="แบ่งหน้าประวัติการส่งแบบฟอร์ม"
        pagination={historyPagination}
        onPageChange={setHistoryPage}
      />
    </div>
  ) : null;

  return (
    <div className="min-h-screen bg-[var(--canvas)]">
      {exitPrompt}
      <ConfirmDialog
        cancelLabel="ยกเลิก"
        confirmLabel="ยืนยัน"
        description="แบบฟอร์มของท่านจะถูกส่งไปที่ ส.กทอ. หากส่งแล้วจะไม่สามารถแก้ไขคำตอบในฟอร์มนี้ได้"
        onCancel={() => setSubmitConfirmation(false)}
        onConfirm={confirmSubmit}
        open={submitConfirmation}
        title="ยืนยันการส่งคำตอบ"
      />
      <ConfirmDialog
        cancelLabel="ปิด"
        description="ระบบได้บันทึกข้อมูลฉบับร่างของท่านเรียบร้อยแล้ว"
        onCancel={() => setDraftSavedDialog(false)}
        open={draftSavedDialog}
        title="บันทึกฉบับร่างสำเร็จ"
      />
      <ConfirmDialog
        cancelLabel="ยกเลิก"
        confirmLabel="สร้าง"
        description="ท่านยังไม่ได้ส่งคำตอบ หากสร้างแบบฟอร์มใหม่ข้อมูลที่กรอกจะถูกลบ ต้องการสร้างแบบฟอร์มใหม่หรือไม่?"
        onCancel={() => setResetConfirmation(false)}
        onConfirm={resetDraft}
        open={resetConfirmation}
        title="ยืนยันการสร้างแบบฟอร์มใหม่"
      />

      <header className="border-b border-[var(--line)] bg-[var(--paper)]">
        <div className="mx-auto flex max-w-[1240px] items-center justify-between px-5 py-4 lg:px-8">
          <Button
            variant="ghost"
            size="sm"
            onClick={handleExit}
            disabled={saveFlowBusy}
          >
            <ArrowLeft />
            ออกจากแบบฟอร์ม
          </Button>
          <div className="flex items-center gap-2 text-sm font-semibold">
            <span className="grid size-7 place-items-center rounded-lg bg-[var(--ink)] text-[var(--accent)]">
              F
            </span>
            Folio Forms
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="max-w-40 truncate text-xs text-[var(--ink-soft)]">
              {user.email}
            </span>
            <LegacySsoSwitchButton compact />
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[1240px] px-5 py-8 lg:px-8 lg:py-10">
        <div className="mb-7 flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <h1 className="text-3xl font-bold tracking-[-0.04em]">
              {form.title}
            </h1>
            <p className="mt-2 max-w-2xl text-[var(--ink-soft)]">
              {form.description ||
                (submittedId
                  ? "คุณส่งคำตอบแล้ว ดูคำตอบล่าสุดได้ด้านล่าง"
                  : "กรอกข้อมูลด้านล่าง แล้วบันทึกฉบับร่างหรือส่งแบบฟอร์ม")}
            </p>
          </div>
          {form.fillMethod === "native" ? (
            <span className="text-sm text-[var(--ink-soft)]">
              แบบฟอร์ม Native
            </span>
          ) : (
            <div className="flex items-center gap-2 text-sm text-[var(--ink-soft)]">
              <Monitor />
              แนะนำให้ใช้ตัวแก้ไขบนคอมพิวเตอร์
            </div>
          )}
        </div>
        {error ? (
          <div className="mb-4">
            <Notice tone="danger">{error}</Notice>
          </div>
        ) : null}
        {operationError ? (
          <div className="mb-4">
            <Notice tone="danger">{operationError}</Notice>
          </div>
        ) : null}
        {workbookDownloadError ? (
          <div className="mb-4">
            <Notice tone="danger">{workbookDownloadError}</Notice>
          </div>
        ) : null}
        {downloadingWorkbook ? (
          <div className="mb-4">
            <Notice>
              <span className="inline-flex items-center gap-2">
                <Spinner />
                กำลังเตรียมไฟล์ดาวน์โหลด…
              </span>
            </Notice>
          </div>
        ) : null}
        {success ? (
          <div className="mb-4">
            <Notice tone="success">
              <span className="inline-flex items-center gap-2">
                <CheckCircle2 />
                {success}
              </span>
            </Notice>
          </div>
        ) : null}
        {operationBusy || nativeSaving ? (
          <div className="mb-4">
            <Notice>
              <span className="inline-flex items-center gap-2">
                <Spinner />
                {operation?.status === "processing"
                  ? "กำลังเตรียมไฟล์…"
                  : "กำลังบันทึกคำตอบ…"}
              </span>
            </Notice>
          </div>
        ) : null}
        {submittedId ? null : (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-[10px] border border-[var(--line)] bg-[var(--paper)] px-4 py-3">
            <div className="text-sm text-[var(--ink-soft)]">
              สถานะ: {dirty ? "มีการเปลี่ยนแปลงที่ยังไม่ได้บันทึก" : "บันทึกแล้ว"}
            </div>
          </div>
        )}
        {submittedId ? (
          <SubmittedResponse
            fillMethod={form.fillMethod}
            key={submittedId}
            onStartNewRound={startNewRound}
            submissionId={submittedId}
            title={form.title}
          />
        ) : null}
        {!submittedId && nativeConfig ? (
          <NativeForm
            fields={nativeConfig.fields}
            lockedFields={nativeConfig.lockedFields}
            operationBusy={
              operationBusy ||
              nativeSaving ||
              resettingDraft ||
              Boolean(exportAfterSave) ||
              saveBeforeExit
            }
            values={nativeValues}
            pictures={nativeConfig.pictures}
            pictureFiles={nativePictureFiles}
            pictureInputKey={pictureInputKey}
            onChange={(tag, value) => {
              setNativeValues((current) => ({ ...current, [tag]: value }));
              setDirty(true);
              setOperationError(null);
            }}
            onPictureChange={(tag, file) => {
              setNativePictureFiles((current) => {
                if (file) {
                  return { ...current, [tag]: file };
                }
                return Object.fromEntries(
                  Object.entries(current).filter(
                    ([currentTag]) => currentTag !== tag
                  )
                );
              });
              setDirty(true);
              setOperationError(null);
            }}
            onExportDocx={() => saveAndExport("docx")}
            onExportPdf={() => saveAndExport("pdf")}
            onReset={() => setResetConfirmation(true)}
            onSave={() => saveNativeResponse("save-draft")}
            onSubmit={requestSubmit}
          />
        ) : null}
        {submittedId || nativeConfig ? null : (
          <div>
            <div className="mb-4 flex flex-wrap items-center justify-end gap-3 rounded-[10px] border border-[var(--line)] bg-[var(--paper)] px-4 py-3">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={saveDraftDirectly}
                disabled={editorActionDisabled}
              >
                บันทึกฉบับร่าง
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={requestSubmit}
                disabled={editorActionDisabled}
              >
                ส่งคำตอบ
              </Button>
              {editorUnresolved ? (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!editorCommandReady || saveFlowBusy}
                  onClick={() => {
                    if (editorActionInFlightRef.current) {
                      return;
                    }
                    editorActionInFlightRef.current = true;
                    setOperation({
                      id: "editor-action",
                      status: "pending",
                    });
                    setEditorAction("save-draft");
                    setSaveRequest((value) => value + 1);
                  }}
                >
                  ตรวจผลคำขอเดิม
                </Button>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() =>
                  form.documentKind === "xlsx"
                    ? downloadWorkbook("xlsx")
                    : saveAndExport("docx")
                }
                disabled={editorActionDisabled || downloadingWorkbook}
              >
                {exportAfterSave === "docx" ? <Spinner /> : null}
                {form.documentKind === "xlsx"
                  ? "ดาวน์โหลด Excel"
                  : "บันทึกและดาวน์โหลด DOCX"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() =>
                  form.documentKind === "xlsx"
                    ? downloadWorkbook("pdf")
                    : saveAndExport("pdf")
                }
                disabled={editorActionDisabled || downloadingWorkbook}
              >
                {exportAfterSave === "pdf" ? <Spinner /> : null}
                {form.documentKind === "xlsx"
                  ? "ดาวน์โหลด PDF"
                  : "บันทึกและดาวน์โหลด PDF"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setResetConfirmation(true)}
                disabled={editorActionDisabled || downloadingWorkbook}
              >
                {resettingDraft ? <Spinner /> : <FilePlus2 size={15} />}
                สร้างแบบฟอร์มใหม่
              </Button>
            </div>
            <div className="overflow-hidden rounded-[var(--radius)] border border-[var(--line-strong)] bg-[var(--muted)] shadow-inner">
              <OnlyOfficeEditor
                captureWorkbookRef={
                  form.documentKind === "xlsx" ? captureWorkbookRef : undefined
                }
                configUrl={editorConfigUrl ?? undefined}
                onBridgeMessage={handleBridgeMessage}
                onDirtyChange={setDirty}
                onCommandReadyChange={setEditorCommandReady}
                revision={editorRevision}
                saveAction={editorAction}
                saveRequest={saveRequest}
                title={`กรอกแบบฟอร์ม ${form.title}`}
              />
            </div>
          </div>
        )}
        {submissionHistoryTable}
      </main>
    </div>
  );
};
export const Route = createFileRoute("/forms/$publicId/fill")({
  component: FillRoute,
  validateSearch: (search) => ({
    responseId:
      typeof search.responseId === "string" ? search.responseId : undefined,
  }),
});
