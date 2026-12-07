import { createSignal } from "solid-js";
import type {
  CaseEvidenceDetail,
  CaseStatus,
  DeliveryExportResult,
  DemoDatasetPreset,
  DemoSqlProbe,
  GroupCaseItem,
  GroupCasesResponse,
  McpClientConfigFormat,
  ProbeQueryResult,
  RawRowsPage,
  RecentRunSummary,
  StudioState,
  StudioTab,
  TamperDrillResult,
  TaskProgress,
  VerifyGateResult,
} from "@shared/types";
import { apiRequest, getStudioToken, setActiveSessionId, setLatencyObserver, subscribeEvents } from "@web/api/client";

export interface ToastMessage {
  id: number;
  text: string;
  kind: "info" | "success" | "error";
}

export interface StagedTableItem {
  id: string;
  kind: "upload" | "path";
  filename: string;
  format: string;
  sizeBytes: number;
  sheets: string[];
  selectedSheet: string;
  // For uploaded files
  stagedRunId?: string;
  storedName?: string;
  // For local path files
  path?: string;
  sourceId?: string;
}

const [studioState, setStudioState] = createSignal<StudioState | null>(null);
const [activeTab, setActiveTab] = createSignal<StudioTab>("launcher");
const [runs, setRuns] = createSignal<RecentRunSummary[]>([]);
const [demoDatasets, setDemoDatasets] = createSignal<DemoDatasetPreset[]>([]);
const [demoSqlProbes, setDemoSqlProbes] = createSignal<DemoSqlProbe[]>([]);

const [stagedTables, setStagedTables] = createSignal<StagedTableItem[]>([]);
const [stagedUploadRunId, setStagedUploadRunId] = createSignal<string | null>(null);

const [groupCases, setGroupCases] = createSignal<GroupCaseItem[]>([]);
const [groupTotalPending, setGroupTotalPending] = createSignal<number>(0);
const [switchingTable, setSwitchingTable] = createSignal(false);

const [activeCaseId, setActiveCaseId] = createSignal<string | null>(null);
const [activeEvidence, setActiveEvidence] = createSignal<CaseEvidenceDetail | null>(null);
const [activeEvidenceRaw, setActiveEvidenceRaw] = createSignal<CaseEvidenceDetail | null>(null);
const [evidenceLoading, setEvidenceLoading] = createSignal(false);
const [evidenceError, setEvidenceError] = createSignal<string | null>(null);
const [revealRaw, setRevealRaw] = createSignal(false);

const [rawRowsPage, setRawRowsPage] = createSignal<RawRowsPage | null>(null);
const [rawMaskedPage, setRawMaskedPage] = createSignal<RawRowsPage | null>(null);
const [rawUnmasked, setRawUnmasked] = createSignal(false);

const [verifyResult, setVerifyResult] = createSignal<VerifyGateResult | null>(null);
const [probeResult, setProbeResult] = createSignal<ProbeQueryResult | null>(null);
const [tamperResult, setTamperResult] = createSignal<TamperDrillResult | null>(null);
const [deliveryResult, setDeliveryResult] = createSignal<DeliveryExportResult | null>(null);
const [mcpConfigs, setMcpConfigs] = createSignal<McpClientConfigFormat[]>([]);

const [progress, setProgress] = createSignal<TaskProgress | null>(null);
const [settingsOpen, setSettingsOpen] = createSignal(false);
const [busyAction, setBusyAction] = createSignal<string | null>(null);

const [theme, setTheme] = createSignal<"light" | "dark">(
  (localStorage.getItem("dc-next-theme") as "light" | "dark") || "light",
);
const [presenter, setPresenter] = createSignal(false);
const [lastLatencyMs, setLastLatencyMs] = createSignal<number>(0);
const [lastCacheStatus, setLastCacheStatus] = createSignal<string>("READY");
const [toasts, setToasts] = createSignal<ToastMessage[]>([]);

const evidenceCache = new Map<string, CaseEvidenceDetail>();
let toastSeq = 0;

setLatencyObserver((ms, status) => {
  setLastLatencyMs(ms);
  setLastCacheStatus(status);
});

export function pushToast(text: string, kind: "info" | "success" | "error" = "info"): void {
  toastSeq += 1;
  const id = toastSeq;
  setToasts((prev) => [...prev, { id, text, kind }]);
  setTimeout(() => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, 3400);
}

export function applyTheme(next: "light" | "dark"): void {
  setTheme(next);
  document.documentElement.dataset.theme = next;
  localStorage.setItem("dc-next-theme", next);
}

export function togglePresenter(): void {
  const next = !presenter();
  setPresenter(next);
  document.documentElement.dataset.presenter = next ? "1" : "0";
}

export async function refreshState(opts?: { autoRoute?: boolean }): Promise<void> {
  const { data } = await apiRequest<StudioState>("/api/state");
  setStudioState(data);
  setActiveSessionId(data.sessionId);

  if (opts?.autoRoute && data.hasSession && activeTab() === "launcher") {
    setActiveTab("overview");
  }

  // Keep active case valid
  if (data.hasSession && data.cases.length > 0) {
    const current = activeCaseId();
    if (!current || !data.cases.some((c) => c.caseId === current)) {
      const firstPending =
        data.cases.find((c) => c.status === "AWAITING_HUMAN" || c.status === "RULE_DRAFTED") ??
        data.cases[0];
      setActiveCaseId(firstPending.caseId);
    }
  } else if (!data.hasSession) {
    setGroupCases([]);
    setGroupTotalPending(0);
  }

  if (data.hasSession) {
    await refreshGroupCases();
  }
}

export async function refreshGroupCases(): Promise<void> {
  try {
    const { data } = await apiRequest<GroupCasesResponse>("/api/v2/group-cases");
    setGroupCases(data.cases ?? []);
    setGroupTotalPending(data.totalPendingCount ?? 0);
  } catch {
    const st = studioState();
    const fallback: GroupCaseItem[] = (st?.cases ?? []).map((c) => ({
      ...c,
      runId: st?.runId ?? "",
      fileName: st?.sourceFile ?? "",
      isActiveTable: true,
    }));
    setGroupCases(fallback);
    setGroupTotalPending(st?.pendingCount ?? 0);
  }
}

export async function refreshLauncherMeta(): Promise<void> {
  const [runsRes, presetsRes] = await Promise.allSettled([
    apiRequest<{ runs: RecentRunSummary[] }>("/api/runs"),
    apiRequest<{ datasets: DemoDatasetPreset[]; sqlProbes: DemoSqlProbe[] }>("/api/demo-presets"),
  ]);
  if (runsRes.status === "fulfilled") {
    setRuns(runsRes.value.data.runs ?? []);
  }
  if (presetsRes.status === "fulfilled") {
    setDemoDatasets(presetsRes.value.data.datasets ?? []);
    setDemoSqlProbes(presetsRes.value.data.sqlProbes ?? []);
  }
}

let evidenceReqSeq = 0;

function normalizeEvidencePayload(raw: unknown): CaseEvidenceDetail {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const view = (obj.view && typeof obj.view === "object" ? obj.view : obj) as CaseEvidenceDetail;
  if (!view.columnSummary && obj.columnSummary && typeof obj.columnSummary === "object") {
    return { ...view, columnSummary: obj.columnSummary as CaseEvidenceDetail["columnSummary"] };
  }
  return view;
}

export async function loadCaseEvidence(caseId: string, unmasked = revealRaw()): Promise<void> {
  const key = `${caseId}:${unmasked ? "raw" : "safe"}`;
  const cached = evidenceCache.get(key);
  if (cached) {
    setEvidenceError(null);
    setEvidenceLoading(false);
    setActiveEvidence(cached);
    prefetchNeighborCase(caseId);
    return;
  }

  evidenceReqSeq += 1;
  const seq = evidenceReqSeq;
  setEvidenceError(null);
  setEvidenceLoading(true);
  try {
    const url = `/api/cases/${encodeURIComponent(caseId)}/evidence${unmasked ? "?revealRaw=1" : ""}`;
    const { data } = await apiRequest<unknown>(url);
    const detail = normalizeEvidencePayload(data);
    evidenceCache.set(key, detail);
    if (seq === evidenceReqSeq) {
      setActiveEvidence(detail);
    }
    prefetchNeighborCase(caseId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "加载案卷详情失败";
    if (seq === evidenceReqSeq) {
      setEvidenceError(msg);
    }
    pushToast(msg, "error");
  } finally {
    if (seq === evidenceReqSeq) {
      setEvidenceLoading(false);
    }
  }
}

export async function loadCaseEvidencePair(caseId: string): Promise<void> {
  const safeKey = `${caseId}:safe`;
  const rawKey = `${caseId}:raw`;
  const cachedSafe = evidenceCache.get(safeKey);
  const cachedRaw = evidenceCache.get(rawKey);
  if (cachedSafe && cachedRaw) {
    setEvidenceError(null);
    setEvidenceLoading(false);
    setActiveEvidence(cachedSafe);
    setActiveEvidenceRaw(cachedRaw);
    return;
  }

  evidenceReqSeq += 1;
  const seq = evidenceReqSeq;
  setEvidenceError(null);
  setEvidenceLoading(true);
  try {
    const baseUrl = `/api/cases/${encodeURIComponent(caseId)}/evidence`;
    const [safeRes, rawRes] = await Promise.all([
      cachedSafe ? Promise.resolve({ data: cachedSafe }) : apiRequest<unknown>(baseUrl),
      cachedRaw ? Promise.resolve({ data: cachedRaw }) : apiRequest<unknown>(`${baseUrl}?revealRaw=1`),
    ]);
    const safeDetail = cachedSafe ?? normalizeEvidencePayload(safeRes.data);
    const rawDetail = cachedRaw ?? normalizeEvidencePayload(rawRes.data);
    evidenceCache.set(safeKey, safeDetail);
    evidenceCache.set(rawKey, rawDetail);
    if (seq === evidenceReqSeq) {
      setActiveEvidence(safeDetail);
      setActiveEvidenceRaw(rawDetail);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "加载脱敏前后对比数据失败";
    if (seq === evidenceReqSeq) {
      setEvidenceError(msg);
    }
    pushToast(msg, "error");
  } finally {
    if (seq === evidenceReqSeq) {
      setEvidenceLoading(false);
    }
  }
}

function prefetchNeighborCase(currentId: string): void {
  const list = studioState()?.cases ?? [];
  const idx = list.findIndex((c) => c.caseId === currentId);
  const next = idx >= 0 ? list[idx + 1] : undefined;
  if (!next) return;
  const key = `${next.caseId}:safe`;
  if (evidenceCache.has(key)) return;
  void apiRequest<unknown>(`/api/cases/${encodeURIComponent(next.caseId)}/evidence`)
    .then(({ data }) => evidenceCache.set(key, normalizeEvidencePayload(data)))
    .catch(() => {});
}

export function selectCase(caseId: string): void {
  setActiveCaseId(caseId);
  void loadCaseEvidence(caseId, revealRaw());
}

export function clearActiveEvidence(): void {
  evidenceReqSeq += 1;
  setActiveEvidence(null);
  setActiveEvidenceRaw(null);
  setEvidenceLoading(false);
  setEvidenceError(null);
}

export async function selectGroupCase(runId: string, caseId: string): Promise<void> {
  const st = studioState();
  if (!runId || st?.runId === runId) {
    setActiveCaseId(caseId);
    return;
  }
  setSwitchingTable(true);
  clearActiveEvidence();
  setRawRowsPage(null);
  setRawMaskedPage(null);
  setVerifyResult(null);
  setProbeResult(null);
  setTamperResult(null);
  setDeliveryResult(null);
  setMcpConfigs([]);
  try {
    await apiRequest("/api/session/open", {
      method: "POST",
      body: { mode: "run", runId },
    });
    evidenceCache.clear();
    setActiveCaseId(caseId);
    await refreshState();
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "切换数据表案卷失败", "error");
  } finally {
    setSwitchingTable(false);
  }
}

export async function decideCase(
  caseId: string,
  to: CaseStatus,
  reason?: string,
  privacyDecision?: "allow_expose" | "force_exclude",
): Promise<boolean> {
  const st = studioState();
  const target = st?.cases.find((c) => c.caseId === caseId);
  if (!st || !target) return false;

  setBusyAction(`decide:${caseId}`);
  try {
    await apiRequest(`/api/cases/${encodeURIComponent(caseId)}/decide`, {
      method: "POST",
      body: {
        to,
        caseVersion: target.caseVersion,
        sourceSha256: st.sourceSha256,
        ...(reason ? { reason } : {}),
        ...(privacyDecision ? { privacyDecision } : {}),
      },
    });
    evidenceCache.clear();
    await refreshState();
    pushToast(`已更新案卷状态为 ${to}`, "success");
    return true;
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "裁决失败", "error");
    return false;
  } finally {
    setBusyAction(null);
  }
}

const SUPPORTED_UPLOAD_EXTS = [".csv", ".tsv", ".xlsx", ".xls", ".parquet", ".jsonl", ".json"];

function resetSessionDerivedState(): void {
  evidenceCache.clear();
  setActiveCaseId(null);
  setActiveEvidence(null);
  setActiveEvidenceRaw(null);
  setRawRowsPage(null);
  setRawMaskedPage(null);
  setVerifyResult(null);
  setProbeResult(null);
  setTamperResult(null);
  setDeliveryResult(null);
  setMcpConfigs([]);
}

export async function openTablePath(filePath: string, sheetName?: string): Promise<void> {
  setBusyAction("open");
  resetSessionDerivedState();
  try {
    await apiRequest("/api/session/open", {
      method: "POST",
      body: {
        mode: "path",
        path: filePath,
        ...(sheetName ? { sheet: sheetName } : {}),
      },
    });
    await Promise.all([refreshState({ autoRoute: true }), refreshLauncherMeta()]);
    setActiveTab("overview");
    pushToast("数据表体检完成", "success");
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "打开数据表失败", "error");
  } finally {
    setBusyAction(null);
  }
}

export async function openExistingRun(
  runId: string,
  sheetName?: string,
  opts?: { keepTab?: boolean },
): Promise<void> {
  setBusyAction(`run:${runId}`);
  resetSessionDerivedState();
  try {
    await apiRequest("/api/session/open", {
      method: "POST",
      body: {
        mode: "run",
        runId,
        ...(sheetName ? { sheet: sheetName } : {}),
      },
    });
    await refreshState();
    if (!opts?.keepTab || activeTab() === "launcher") {
      setActiveTab("overview");
    }
    pushToast(
      sheetName
        ? `已切换工作表：${sheetName}`
        : opts?.keepTab
          ? "已切换数据表"
          : "已恢复历史治数任务",
      "success",
    );
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "恢复历史任务失败", "error");
  } finally {
    setBusyAction(null);
  }
}

export async function deleteRun(runId: string): Promise<void> {
  try {
    const { data } = await apiRequest<{ deletedRunIds?: string[]; closedActiveSession?: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}`,
      { method: "DELETE" },
    );
    const closedActive = Boolean(data?.closedActiveSession || studioState()?.runId === runId);
    if (closedActive) {
      resetSessionDerivedState();
      setActiveSessionId(null);
      setActiveTab("launcher");
    }
    await Promise.all([refreshState(), refreshLauncherMeta()]);
    pushToast(closedActive ? "已关闭当前任务并删除历史记录" : "已删除历史记录", "info");
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "删除失败", "error");
  }
}

const MAX_STAGED_TABLES = 11;
let stagedItemSeq = 0;

export async function stageUploadedFiles(fileInput: File[] | FileList): Promise<void> {
  const incoming = Array.from(fileInput);
  if (incoming.length === 0) return;

  const validFiles: File[] = [];
  for (const file of incoming) {
    const lower = file.name.toLowerCase();
    if (!SUPPORTED_UPLOAD_EXTS.some((ext) => lower.endsWith(ext))) {
      pushToast(`已跳过不支持的格式：${file.name}`, "error");
      continue;
    }
    if (file.size === 0) {
      pushToast(`已跳过空文件：${file.name}`, "error");
      continue;
    }
    validFiles.push(file);
  }
  if (validFiles.length === 0) return;

  const remainingSlots = MAX_STAGED_TABLES - stagedTables().length;
  if (remainingSlots <= 0) {
    pushToast(`单批次最多支持暂存 ${MAX_STAGED_TABLES} 张表，请先提交或移除部分表`, "error");
    return;
  }
  const batch = validFiles.slice(0, remainingSlots);
  if (validFiles.length > remainingSlots) {
    pushToast(`单批次最多 ${MAX_STAGED_TABLES} 张表，已截取前 ${remainingSlots} 张`, "info");
  }

  if (activeTab() !== "launcher") {
    setActiveTab("launcher");
  }

  setBusyAction("stage-upload");
  let added = 0;
  let currentRunId = stagedUploadRunId();
  try {
    for (const file of batch) {
      const headers: Record<string, string> = {
        "Content-Type": "application/octet-stream",
        "X-Upload-Role": "table",
        "X-Filename": encodeURIComponent(file.name),
      };
      if (currentRunId) {
        headers["X-Run-Id"] = currentRunId;
      }
      const uploadRes = await apiRequest<{
        runId: string;
        sourceId?: string;
        storedName?: string;
        filename: string;
        format: string;
        sheets?: string[];
        defaultSheet?: string | null;
        sizeBytes: number;
      }>("/api/sources/upload", {
        method: "POST",
        rawBody: file,
        headers,
      });
      const d = uploadRes.data;
      currentRunId = d.runId;
      setStagedUploadRunId(d.runId);
      const sheets = Array.isArray(d.sheets) ? d.sheets : [];
      stagedItemSeq += 1;
      setStagedTables((prev) => [
        ...prev,
        {
          id: `stg-${stagedItemSeq}`,
          kind: "upload",
          filename: d.filename,
          storedName: d.storedName || d.filename,
          stagedRunId: d.runId,
          sourceId: d.sourceId,
          format: d.format,
          sizeBytes: d.sizeBytes,
          sheets,
          selectedSheet: d.defaultSheet || sheets[0] || "",
        },
      ]);
      added += 1;
    }
    if (added > 0) {
      const total = stagedTables().length;
      pushToast(
        total > 1
          ? `已加入待体检队列（共 ${total} 张表），可继续添加或点击「开始统一体检」`
          : `已加入待体检队列：${batch[0].name}，可继续拖入其他表或点击「开始体检」`,
        "success",
      );
    }
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "暂存上传失败", "error");
  } finally {
    setBusyAction(null);
  }
}

export async function stageLocalPath(filePath: string): Promise<boolean> {
  const p = filePath.trim();
  if (!p) return false;
  if (stagedTables().length >= MAX_STAGED_TABLES) {
    pushToast(`单批次最多支持暂存 ${MAX_STAGED_TABLES} 张表`, "error");
    return false;
  }
  if (stagedTables().some((t) => t.kind === "path" && t.path === p)) {
    pushToast("该路径已在待体检队列中", "info");
    return false;
  }

  setBusyAction("stage-path");
  try {
    const res = await apiRequest<{
      sourceId?: string;
      filename: string;
      format: string;
      sheets?: string[];
      defaultSheet?: string | null;
      sizeBytes: number;
    }>("/api/sources/inspect-path", {
      method: "POST",
      body: { path: p },
    });
    const d = res.data;
    const sheets = Array.isArray(d.sheets) ? d.sheets : [];
    stagedItemSeq += 1;
    setStagedTables((prev) => [
      ...prev,
      {
        id: `stg-${stagedItemSeq}`,
        kind: "path",
        path: p,
        sourceId: d.sourceId,
        filename: d.filename,
        format: d.format,
        sizeBytes: d.sizeBytes,
        sheets,
        selectedSheet: d.defaultSheet || sheets[0] || "",
      },
    ]);
    pushToast(`已加入待体检队列：${d.filename}（共 ${stagedTables().length} 张表）`, "success");
    return true;
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "识别路径失败", "error");
    return false;
  } finally {
    setBusyAction(null);
  }
}

export function updateStagedTableSheet(id: string, sheet: string): void {
  setStagedTables((prev) =>
    prev.map((item) => (item.id === id ? { ...item, selectedSheet: sheet } : item)),
  );
}

export function removeStagedTable(id: string): void {
  setStagedTables((prev) => {
    const next = prev.filter((item) => item.id !== id);
    if (!next.some((item) => item.kind === "upload")) {
      setStagedUploadRunId(null);
    }
    return next;
  });
}

export function clearStagedTables(): void {
  setStagedTables([]);
  setStagedUploadRunId(null);
}

export async function submitStagedTables(): Promise<void> {
  const items = stagedTables();
  if (items.length === 0) return;

  setBusyAction("open");
  resetSessionDerivedState();
  try {
    const allUploads = items.every((t) => t.kind === "upload");
    const runId = stagedUploadRunId();

    if (allUploads && runId) {
      await apiRequest("/api/session/open", {
        method: "POST",
        body: {
          mode: "upload",
          runId,
          tables: items.map((t) => ({
            storedName: t.storedName || t.filename,
            filename: t.filename,
            ...(t.selectedSheet ? { sheet: t.selectedSheet } : {}),
          })),
        },
      });
    } else {
      await apiRequest("/api/session/open", {
        method: "POST",
        body: {
          mode: "path",
          paths: items.map((t) =>
            t.kind === "upload"
              ? {
                  stagedRunId: t.stagedRunId,
                  storedName: t.storedName || t.filename,
                  filename: t.filename,
                  ...(t.selectedSheet ? { sheet: t.selectedSheet } : {}),
                }
              : {
                  path: t.path,
                  ...(t.selectedSheet ? { sheet: t.selectedSheet } : {}),
                },
          ),
        },
      });
    }

    const count = items.length;
    clearStagedTables();
    await Promise.all([refreshState({ autoRoute: true }), refreshLauncherMeta()]);
    setActiveTab("overview");
    pushToast(count > 1 ? `已完成 ${count} 张表的联合体检` : "数据表体检完成", "success");
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "提交体检失败", "error");
  } finally {
    setBusyAction(null);
  }
}

export async function uploadFileAndOpen(file: File): Promise<void> {
  await stageUploadedFiles([file]);
}

export async function loadRawRows(offset = 0, limit = 200, unmasked = rawUnmasked()): Promise<void> {
  try {
    const { data } = await apiRequest<RawRowsPage>(
      `/api/session/raw-rows?offset=${offset}&limit=${limit}${unmasked ? "&unmasked=1" : ""}`,
    );
    if (unmasked) {
      setRawRowsPage(data);
    } else {
      setRawMaskedPage(data);
      setRawRowsPage(data);
    }
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "读取原始行失败", "error");
  }
}

export async function loadRawRowsPair(offset = 0, limit = 200): Promise<void> {
  try {
    const [maskedRes, rawRes] = await Promise.all([
      apiRequest<RawRowsPage>(`/api/session/raw-rows?offset=${offset}&limit=${limit}`),
      apiRequest<RawRowsPage>(`/api/session/raw-rows?offset=${offset}&limit=${limit}&unmasked=1`),
    ]);
    setRawMaskedPage(maskedRes.data);
    setRawRowsPage(rawRes.data);
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "读取脱敏前后对比数据失败", "error");
  }
}

export async function compileGate(allowPending = false): Promise<void> {
  setBusyAction("compile");
  try {
    await apiRequest("/api/compile", {
      method: "POST",
      body: { allowPending },
    });
    await refreshState();
    await refreshDeliveryMeta();
    pushToast("可信数据闸门编译成功", "success");
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "闸门编译失败", "error");
  } finally {
    setBusyAction(null);
  }
}

export async function refreshDeliveryMeta(): Promise<void> {
  const st = studioState();
  if (!st?.gateAvailable) {
    setVerifyResult(null);
    setMcpConfigs([]);
    return;
  }
  const [verifyRes, mcpRes, presetsRes] = await Promise.allSettled([
    apiRequest<VerifyGateResult>("/api/verify"),
    apiRequest<{
      format?: string;
      formats?: McpClientConfigFormat[];
      clients?: Record<string, string>;
      snippet?: unknown;
    }>("/api/mcp-config"),
    apiRequest<{ datasets: DemoDatasetPreset[]; sqlProbes: DemoSqlProbe[] }>("/api/demo-presets"),
  ]);
  if (verifyRes.status === "fulfilled") setVerifyResult(verifyRes.value.data);
  if (mcpRes.status === "fulfilled") {
    const d = mcpRes.value.data;
    if (Array.isArray(d.formats) && d.formats.length > 0) {
      setMcpConfigs(d.formats);
    } else if (d.clients && Object.keys(d.clients).length > 0) {
      setMcpConfigs(
        Object.entries(d.clients).map(([id, content]) => ({
          id,
          label: id,
          fileName: `mcp.${id}.json`,
          language: "json",
          hint: "",
          content,
        })),
      );
    } else if (d.snippet) {
      setMcpConfigs([
        {
          id: "generic",
          label: "通用 MCP JSON",
          fileName: "mcp.json",
          language: "json",
          hint: "",
          content: JSON.stringify(d.snippet, null, 2),
        },
      ]);
    } else {
      setMcpConfigs([]);
    }
  }
  if (presetsRes.status === "fulfilled") {
    setDemoSqlProbes(presetsRes.value.data.sqlProbes ?? []);
  }
}

export async function runSqlProbe(sql: string): Promise<void> {
  setBusyAction("probe");
  try {
    const start = performance.now();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Studio-Token": getStudioToken(),
    };
    const sessionId = studioState()?.sessionId;
    if (sessionId) headers["X-Studio-Session-Id"] = sessionId;
    const res = await fetch("/api/probe-query", {
      method: "POST",
      headers,
      body: JSON.stringify({ sql }),
    });
    const elapsedMs = Number((performance.now() - start).toFixed(1));
    const json = (await res.json()) as {
      ok?: boolean;
      columns?: string[];
      rows?: Array<Record<string, unknown>>;
      returned_rows?: number;
      astGates?: ProbeQueryResult["astPipeline"];
      error?: {
        code?: string;
        stage?: string;
        message?: string;
        humanReason?: string;
        bareTableRisk?: string;
        suggestedSafeSql?: string;
      };
    };
    const astPipeline = Array.isArray(json.astGates) ? json.astGates : [];
    if (res.ok && json.ok) {
      setProbeResult({
        allowed: true,
        columns: json.columns ?? [],
        rows: json.rows ?? [],
        rowCount: json.returned_rows ?? (json.rows?.length ?? 0),
        elapsedMs,
        astPipeline,
      });
      return;
    }
    if (astPipeline.length > 0 || json.error?.humanReason) {
      setProbeResult({
        allowed: false,
        code: json.error?.code ?? "QUERY_REJECTED",
        stage: json.error?.stage,
        message: json.error?.message,
        humanReason: json.error?.humanReason ?? json.error?.message,
        bareTableRisk: json.error?.bareTableRisk,
        suggestedSafeSql: json.error?.suggestedSafeSql,
        elapsedMs,
        astPipeline,
      });
      return;
    }
    pushToast(json.error?.message || `SQL 探针执行失败 (${res.status})`, "error");
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "SQL 探针执行失败", "error");
  } finally {
    setBusyAction(null);
  }
}

export async function runTamperDrill(): Promise<void> {
  setBusyAction("tamper");
  try {
    const { data } = await apiRequest<TamperDrillResult>("/api/tamper-drill", {
      method: "POST",
      body: {},
    });
    setTamperResult(data);
    pushToast(data.tamperedDetected ? "防篡改演练通过：篡改已被精确拦截" : "防篡改演练完成", "success");
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "防篡改演练失败", "error");
  } finally {
    setBusyAction(null);
  }
}

export async function exportDelivery(format: "xlsx" | "csv" | "both" | "all"): Promise<void> {
  setBusyAction("export");
  try {
    const { data } = await apiRequest<DeliveryExportResult>("/api/export-delivery", {
      method: "POST",
      body: { format },
    });
    setDeliveryResult(data);
    pushToast("交付包已生成，可立即下载", "success");
  } catch (err) {
    pushToast(err instanceof Error ? err.message : "导出交付包失败", "error");
  } finally {
    setBusyAction(null);
  }
}

export function bootStore(): () => void {
  applyTheme(theme());
  void Promise.all([refreshState({ autoRoute: true }), refreshLauncherMeta()]);
  const unsub = subscribeEvents({
    onStateChange: () => {
      evidenceCache.clear();
      void refreshState();
      void refreshLauncherMeta();
    },
    onProgress: (payload) => {
      setProgress(payload as TaskProgress);
    },
  });
  return unsub;
}

export {
  studioState,
  activeTab,
  setActiveTab,
  runs,
  demoDatasets,
  demoSqlProbes,
  stagedTables,
  groupCases,
  groupTotalPending,
  switchingTable,
  activeCaseId,
  activeEvidence,
  activeEvidenceRaw,
  evidenceLoading,
  evidenceError,
  revealRaw,
  setRevealRaw,
  rawRowsPage,
  rawMaskedPage,
  rawUnmasked,
  setRawUnmasked,
  verifyResult,
  probeResult,
  tamperResult,
  deliveryResult,
  mcpConfigs,
  progress,
  setProgress,
  settingsOpen,
  setSettingsOpen,
  busyAction,
  theme,
  presenter,
  lastLatencyMs,
  lastCacheStatus,
  toasts,
};
