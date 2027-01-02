import "@tabler/core/dist/css/tabler.min.css";
import "./styles.css";
import "./legacy-operational.css";
import "./legacy-transplant/style.css";
import "./legacy-transplant/workflow-dashboard-v5.css";
import "./legacy-transplant/warehouse-ui-v2.css";
import "./legacy-transplant/ops-console.css";
import "./legacy-transplant/workflow-v3-overrides.css";
import "./legacy-transplant/workflow-v4-ux.css";
import "./legacy-transplant/web-fast-ui.css";
import "./legacy-transplant/web-unified-ui.css";
import "./legacy-transplant/web-professional-v2.css";
import "./legacy-transplant/d167-web-layout-density.css";
import "./legacy-transplant/d167-sku-provenance.css";
import "./legacy-transplant/d167-web-compact-accounts.css";
import "./legacy-transplant/d167-web-ux-recovery.css";
import "./d173-tabler.css";
import "./d173-overview.css";
import { firebaseReady } from "./firebase";
import QRCode from "qrcode";
import { createZip, encodeJson, sha256HexBytes, sha256HexText, type ZipFile } from "./zip-export";
import {
  applyHrPickerSync,
  applyHrWebInput,
  previewHrWebInput,
  confirmHrEventSync,
  recheckHrEventSync,
  changeMyPassword,
  clearSession,
  createManagedUser,
  deleteManagedUsers,
  getAdminDashboard,
  getAdminOverview,
  getD167AreaSummary,
  getAdminOperationalInsights,
  getAdminReporting,
  getAdminReportingDetail,
  getAdminAuditHistory,
  getAgentAppRelease,
  getAndroidAlertWindow,
  getD167MealState,
  getD167ShiftHistory,
  confirmD167Meal,
  editD167Meal,
  getAdminSla,
  getPdaAppRelease,
  getRuntimeLogDetail,
  getRuntimeLogs,
  getRootR2LogBounds,
  getRootR2LogRecord,
  getRootR2Logs,
  createRootR2AiGrant,
  listRootR2AiGrants,
  revokeRootR2AiGrant,
  rotateRootR2AiGrant,
  type RootR2AiGrant,
} from "./api";
import { JOURNAL_MAX_WINDOW_MS, journalHalveWindow, journalLoadPage, journalPageWindows, journalWindows, type JournalPage } from "./journal-range";
import {
  createRootR2LogExport,
  getRootR2LogExportChunk,
  revokeRootR2LogExport,
  getLauncherLogDiagnostics,
  getSystemResetPreview,
  requestSystemResetChallenge,
  executeSystemReset,
  getHrSource,
  getHrEventSyncState,
  getMyProfile,
  getSkuCatalogInfo,
  getSkuCatalogProvenance,
  getReporterBatchTickets,
  getReporterCounters,
  getReporterQueue,
  getReporterOverdue,
  getReporterRecent,
  getStoredProfile,
  hasSession,
  importSkuChunk,
  importSkuFullReplace,
  listManagedUsers,
  listContractors,
  changeContractor,
  loginWithPassword,
  logoutInteractiveSession,
  requestPasswordReset,
  confirmPasswordReset,
  updateMyAuthEmail,
  ApiError,
  previewHrPickerSync,
  resolveReporterBatch,
  correctReporterBatch,
  saveAdminSla,
  saveDashboardPreference,
  saveHrSource,
  searchSkus,
  setManagedUserPassword,
  setRootEffectiveRole,
  updateManagedUser,
  updatePickerAccounts,
  type AppProfile,
  type AdminAuditItem,
  type AdminDashboard,
  type AdminOverview,
  type AdminReportingRow,
  type AdminReportingDetailRow,
  type AgentAppRelease,
  type AndroidAlertWindowState,
  type D167MealState,
  type D167ShiftHistory,
  type AutoSkipMode,
  type BatchPickerTicket,
  type HrSourceResponse,
  type HrSyncPreview,
  type HrEventSyncState,
  type ManagedUser,
  type ContractorItem,
  type OperationalInsights,
  type PdaAppRelease,
  type RuntimeLogDetail,
  type RuntimeLogItem,
  type RootR2LogRecord,
  type LauncherLogDiagnostics,
  type SystemStatusSnapshot,
  type SystemResetPreview,
  type SystemResetScope,
  type ReporterBatch,
  type ReporterOverdueBatch,
  type ReporterRecentBatch,
  type SkuCatalogInfo,
  type SkuCatalogProvenance,
  type SkuCatalogProvenanceEvent,
  type SkuItem,
  type SlaResponse,
  type SlaState,
} from "./api";
import { parseSkuExcel, type ParsedSkuWorkbook } from "./sku-excel";
import { parseHrWorkbook, downloadHrExample, type HrEmployeeInput } from "./hr-excel";
import { renderHrWeb } from "./hr-web-panel";
import { downloadReportWorkbook } from "./report-excel";
import { registerRealtimeApplier, type RealtimeEventFrame } from "./realtime-client";
import { getWebRuntimeDiagnosticSnapshot, initWebRuntimeLogging, queueWebSupportLogRequest, runtimeLogEvent, runtimeLogMetric, sendWebRuntimeLog } from "./runtime-logger";
import { WEB_VERSION, WEB_VERSION_LABEL } from "./web-version";
import { mutationReadModel, readModelSnapshot, readModelMatches, type D173ReadModelRequest } from "./d173-read-model";
import {
  createPickerReport,
  getPickerReportsV2,
  getPickerResultsV2,
  getPickerReadModelV2,
  getServiceHealth,
  markPickerResult,
  withdrawPickerReport,
  type PickerReportV2,
  type PickerResultV2,
} from "./operational-api";

const app = document.querySelector<HTMLDivElement>("#app")!;
const PRODUCT_CREDIT = "Phát triển hệ thống · tamnv2 | Pick Pack 1291";
const SKU_CHUNK_SIZE = 1000;

function privilegedOneTimeLogin(value: string | null | undefined): boolean {
  const raw = String(value || "").trim().toLowerCase();
  const tail = raw.includes(":") ? raw.split(":").pop() || "" : raw;
  return tail === "root" || tail === "admin" || tail === "tamnv2";
}

function privilegedOneTimeProfile(value: AppProfile | null | undefined): boolean {
  return Boolean(value && (privilegedOneTimeLogin(value.employee_code) || privilegedOneTimeLogin(value.user_id)));
}

function privilegedOneTimeManagedUser(value: ManagedUser | null | undefined): boolean {
  return Boolean(value && (privilegedOneTimeLogin(value.employee_code) || privilegedOneTimeLogin(value.user_id)));
}

type Section =
  | "picker"
  | "operations"
  | "overdue"
  | "results"
  | "shift"
  | "sku"
  | "hr"
  | "users"
  | "sla"
  | "dashboard"
  | "reports"
  | "system"
  | "devices"
  | "logs"
  | "tools"
  | "system-reset"
  | "versions"
  | "account";

type NoticeType = "success" | "error" | "warning";
type Notice = { id: number; type: NoticeType; text: string; createdAt: number } | null;
type ToastItem = NonNullable<Notice>;
type ThemeMode = "AUTO" | "LIGHT" | "DARK";
type SectionHistoryMode = "push" | "replace" | "none";

const THEME_KEY = "supra_inventory_web_theme_v1";
const UI_ZOOM_KEY = "supra_inventory_web_zoom_v1";
const WEB_TEXT_BASE_SCALE = 1.05;
const SKIP_DELAY_KEY_PREFIX = "supra_inventory_skip_delay_v1";
const SKIP_CONFIRM_DELAY_MS = 5_000;
const DEADLINE_NOTICE_KEY_PREFIX = "supra_inventory_deadline_notices_v1";
const DASHBOARD_RANGE_KEY_PREFIX = "supra_inventory_dashboard_range_v1";
const REMEMBER_LOGIN_KEY = "supra_inventory_login_username_v1";

function loadUiZoom(): number {
  const stored = Number(localStorage.getItem(UI_ZOOM_KEY) || 100);
  if (!Number.isFinite(stored)) return 100;
  return Math.max(70, Math.min(140, Math.round(stored / 10) * 10));
}

let uiZoom = loadUiZoom();

function applyUiZoom(): void {
  const effectiveScale = WEB_TEXT_BASE_SCALE * (uiZoom / 100);
  document.body.style.setProperty("--supra-ui-zoom-factor", effectiveScale.toFixed(3));
  document.body.style.setProperty("zoom", effectiveScale.toFixed(3));
  document.body.dataset.logicalUiZoom = String(uiZoom);
  const label = document.querySelector<HTMLElement>("#ui-zoom-value");
  if (label) label.textContent = `${uiZoom}%`;
}

function skipDelayStorageKey(userId = profile?.user_id || "anonymous"): string {
  return `${SKIP_DELAY_KEY_PREFIX}:${userId}`;
}

function loadSkipDelayEnabled(userId = profile?.user_id || "anonymous"): boolean {
  return localStorage.getItem(skipDelayStorageKey(userId)) !== "0";
}

function loadThemeMode(): ThemeMode {
  const raw = String(localStorage.getItem(THEME_KEY) || "AUTO").toUpperCase();
  return raw === "LIGHT" || raw === "DARK" ? raw : "AUTO";
}

function autoThemeIsDark(): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const hour = Number(parts.find((part) => part.type === "hour")?.value || 0);
  return hour >= 18 || hour < 6;
}

let themeMode: ThemeMode = loadThemeMode();

function applyTheme(): void {
  const resolved = themeMode === "AUTO" ? (autoThemeIsDark() ? "dark" : "light") : themeMode.toLowerCase();
  document.body.dataset.theme = resolved;
  document.documentElement.style.colorScheme = resolved;
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute("content", resolved === "dark" ? "#0f172a" : "#087443");
}

applyTheme();

const ROUTABLE_SECTIONS: Section[] = [
  "picker", "operations", "overdue", "results", "shift", "sku", "hr", "users", "sla", "dashboard", "reports", "logs", "tools", "system-reset", "account",
];

function defaultSectionForProfile(value: AppProfile): Section {
  if (value.role === "PICKER") return "picker";
  return "operations";
}

function canAccessSection(section: Section, value: AppProfile): boolean {
  if (value.role === "OBPP_COORDINATOR") return false;
  if (value.role === "PICKER") return ["picker", "account"].includes(section);
  if (value.role === "REPORTER") return ["operations", "overdue", "results", "shift", "account"].includes(section);
  if (value.role === "PICKPACK_ADMIN") {
    return ["operations", "overdue", "results", "shift", "sku", "hr", "users", "dashboard", "reports", "account"].includes(section);
  }
  if (section === "system-reset") return value.role === "ROOT" && value.base_role === "ROOT";
  return section !== "picker";
}

function legacyRoleLabel(value: AppProfile["role"]): string {
  if (value === "ROOT") return "Quản trị hệ thống";
  if (value === "ADMIN") return "Quản trị Invent";
  if (value === "PICKPACK_ADMIN") return "Quản trị Pick Pack";
  if (value === "REPORTER") return "Người xử lý báo hàng";
  return "Người lấy hàng";
}

function rootRoleOptionLabel(role: AppProfile["role"]): string {
  if (role === "ROOT") return "Quản trị hệ thống";
  if (role === "ADMIN") return "Quản trị Invent";
  if (role === "PICKPACK_ADMIN") return "Quản trị Pick Pack";
  if (role === "OBPP_COORDINATOR") return "Điều phối Pick Pack";
  if (role === "REPORTER") return "Người xử lý báo hàng";
  return "Người lấy hàng";
}

function businessRoleLabel(role: string): string {
  if (role === "ROOT") return "Quản trị hệ thống";
  if (role === "ADMIN") return "Quản trị Invent";
  if (role === "PICKPACK_ADMIN") return "Quản trị Pick Pack";
  if (role === "OBPP_COORDINATOR") return "Điều phối Pick Pack";
  if (role === "REPORTER") return "Người xử lý báo hàng";
  if (role === "PICKER") return "Người lấy hàng";
  return role || "—";
}

function clearRoleScopedViewState(): void {
  invalidateRecentViewCache();
  queueRows = [];
  queueBadgeCount = 0;
  queueBadgeInitialized = false;
  recentBadgeCount = 0;
  recentBadgeInitialized = false;
  reporterBadgeLoadGeneration += 1;
  overdueRows = [];
  overdueBadgeCount = 0;
  overdueBadgeInitialized = false;
  perPickerOverdueEnabled = false;
  recentRows = [];
  recentLoadedViewKey = "";
  recentOffset = 0;
  recentTotal = 0;
  recentLoadError = "";
  recentFrom = dateDaysAgo(0);
  recentTo = recentFrom;
  recentTotals = { has_stock: 0, skip_allowed: 0, automatic_skipped: 0, withdrawn: 0, ack_target_count: 0, acknowledged_count: 0, displayed_count: 0 };
  batchDetails.clear();
  expandedRecentPickerBatches.clear();
  resultTabAutoSkipCount = 0;
  opsSkuSuffix = "";
  if (opsSkuInputTimer !== null) window.clearTimeout(opsSkuInputTimer);
  opsSkuInputTimer = null;
  overdueSearchOffset = 0;
  overdueSearchTotal = 0;
  expandedBatchDetails.clear();
  batchDetailLoads.clear();
  pendingReporterResolutions.clear();
  operationsLoadQueued = false;
  stockConfirm = null;
  skipConfirm = null;
  pickerReports = [];
  pickerReportOffset = 0;
  pickerReportTotal = 0;
  pickerResults = [];
  pickerSuggestions = [];
  pickerSelected = null;
  managedUsers = [];
  selectedUserIds.clear();
  selectedManagedUserIds.clear();
  excludedPickerIds.clear();
  allPickerSelection = false;
  hrPreview = null;
  skuCatalogInfo = null;
  skuCatalogProvenance = null;
  skuProvenanceUnavailable = false;
  skuProvenanceLoadedAt = 0;
  skuExcelExpanded = false;
  skuAdminQuery = "";
  skuAdminItems = [];
  skuAdminOffset = 0;
  skuAdminTotal = 0;
  dashboardData = null;
  reportRows = [];
  reportBatchDetails.clear();
  expandedReportBatches.clear();
  reportDetailLoads.clear();
  reportTotal = 0;
  slaResponse = null;
  slaFormDirty = false;
  slaLoadGeneration += 1;
  operationalInsights = null;
  reportSummary = null;
  reportInsights = null;
  serviceHealth = null;
  systemStatus = null;
  systemResetPreview = null;
  systemResetChallenge = null;
  systemResetSelected.clear();
  runtimeLogs = [];
  runtimeLogDetail = null;
  launcherLogDiagnostics = null;
  runtimeLogPageTokens = [""];
  runtimeLogPageIndex = 0;
  runtimeLogNextPageToken = "";
  auditRows = [];
  auditTotal = 0;
  auditOffset = 0;
  auditRole = "";
  auditQuery = "";
  pdaAppRelease = null;
  agentAppRelease = null;
  androidAlertWindow = null;
  pdaQrDataUrl = "";
  selectedBatchId = null;
}

function sectionFromHash(): Section | null {
  const raw = window.location.hash.replace(/^#/, "").trim().toLowerCase();
  return ROUTABLE_SECTIONS.includes(raw as Section) ? (raw as Section) : null;
}

function resolveInitialSection(value: AppProfile): Section {
  const requested = sectionFromHash();
  return requested && canAccessSection(requested, value) ? requested : defaultSectionForProfile(value);
}

function sectionUrl(section: Section): string {
  return `${window.location.pathname}${window.location.search}#${section}`;
}

function syncSectionHistory(section: Section, mode: SectionHistoryMode = "replace"): void {
  if (mode === "none") return;
  const url = sectionUrl(section);
  if (mode === "push") {
    if (window.location.hash !== `#${section}`) window.history.pushState({ section }, "", url);
    return;
  }
  window.history.replaceState({ section }, "", url);
}

let profile: AppProfile | null = getStoredProfile();
let activeSection: Section = profile ? resolveInitialSection(profile) : "operations";
let notice: Notice = null;
let toastItems: ToastItem[] = [];
let toastSerial = 0;
let busy = false;
let realtimeState = "connecting";
let realtimeLastSeq = 0;
let realtimeStreamEpoch = "";
let serviceReachable = false;
let lastWebUpdateAt: Date | null = null;
let queueRows: ReporterBatch[] = [];
let queueBadgeCount = 0;
let queueBadgeInitialized = false;
let overdueRows: ReporterOverdueBatch[] = [];
let overdueBadgeCount = 0;
let overdueBadgeInitialized = false;
let perPickerOverdueEnabled = false;
let reporterOverdueLoadGeneration = 0;
let recentBadgeCount = 0;
let recentBadgeInitialized = false;
let reporterBadgeLoadGeneration = 0;
let queueServerOffsetMs = 0;
let recentRows: ReporterRecentBatch[] = [];
let recentLoadedViewKey = "";
let recentOffset = 0;
let recentTotal = 0;
let recentLoadError = "";
const RECENT_PAGE_SIZE = 200;
let recentTotals = { has_stock: 0, skip_allowed: 0, automatic_skipped: 0, withdrawn: 0, ack_target_count: 0, acknowledged_count: 0, displayed_count: 0 };
let resultTabBadgeCounts = { HAS_STOCK: 0, SKIP_ALLOWED: 0, CLOSED: 0 };
let resultTabAutoSkipCount = 0;
// In-memory only: complete result views are scoped to the current signed-in session.
const recentViewCache = new Map<string, { rows: ReporterRecentBatch[]; total: number; totals: typeof recentTotals }>();
let recentViewCacheEpoch = 0;
let batchDetails = new Map<string, BatchPickerTicket[]>();
let recentFilter: "HAS_STOCK" | "SKIP_ALLOWED" | "CLOSED" | "ALL" = "HAS_STOCK";
let opsSkuSuffix = "";
let opsSkuInputTimer: number | null = null;
let overdueSearchOffset = 0;
let overdueSearchTotal = 0;
const expandedRecentPickerBatches = new Set<string>();
let recentFrom = dateDaysAgo(0);
let recentTo = dateDaysAgo(0);
let queueFilter: "ALL" | "WARNING" | "ESCALATED" = "ALL";
let skipConfirm: ReporterBatch | null = null;
let stockConfirm: ReporterBatch | null = null;
let skipConfirmOpenedAt = 0;
let skipDelayEnabled = loadSkipDelayEnabled();
let expandedBatchDetails = new Set<string>();
let batchDetailLoads = new Set<string>();
let pendingReporterResolutions = new Map<string, "HAS_STOCK" | "SKIP_ALLOWED">();
let operationsLoadPromise: Promise<void> | null = null;
let operationsLoadQueued = false;
let reporterQueueLoadGeneration = 0;
let reporterRecentLoadGeneration = 0;
let slaResponse: SlaResponse | null = null;
let slaFormDirty = false;
let slaDraftMode: AutoSkipMode | null = null;
let slaSaveBusy = false;
let operationalInsights: OperationalInsights | null = null;
let managedUsers: ManagedUser[] = [];
let selectedUserIds = new Set<string>();
let selectedManagedUserIds = new Set<string>();
let excludedPickerIds = new Set<string>();
let hrSource: HrSourceResponse | null = null;
let hrPreview: HrSyncPreview | null = null;
let hrEventSync: HrEventSyncState | null = null;
let hrWebRows: HrEmployeeInput[] = [];
let hrWebPreview: HrSyncPreview | null = null;
let hrWebFilename = "";
let hrWebRequestSeq = 0;
let pendingWorkbook: ParsedSkuWorkbook | null = null;
let skuImportFullReplace = false;
let skuCatalogInfo: SkuCatalogInfo | null = null;
let skuCatalogProvenance: SkuCatalogProvenance | null = null;
let skuProvenanceUnavailable = false;
let skuProvenanceLoadedAt = 0;
let skuExcelExpanded = false;

// Server-confirmed FULL membership is required; PATCH changes never unlock a new day.
function skuDayReady(): boolean {
  return skuCatalogInfo?.sku_day_ready === true && skuCatalogInfo.sku_day_vn === dateDaysAgo(0);
}
function skuDayBanner(): string {
  if (skuDayReady()) return "";
  const message = skuCatalogInfo?.sku_day_warning ||
    "Đang xác nhận danh sách SKU của ngày hôm nay. Chưa thể tạo báo thiếu mới.";
  return `<div class="notice warning" role="alert" data-d167-sku-day-warning>${esc(message)}</div>`;
}

let skuAdminQuery = "";
let skuAdminItems: SkuItem[] = [];
let skuAdminOffset = 0;
let skuAdminTotal = 0;
const SKU_PAGE_SIZE = 100;
let skuConflictChoices = new Map<string, string>();
let skuImportProgress = "";
let dashboardData: AdminDashboard | null = null;
let dashboardPendingItems: AdminOverview["pending_items"] = [];
let dashboardTrendHours: AdminOverview["trend_7d_hours"] = [];
let dashboardGeneratedAt = "";
let dashboardLastLoadedAt = 0;
let dashboardEventRefreshTimer: number | null = null;
let d167DashboardAreas: Awaited<ReturnType<typeof getD167AreaSummary>> | null = null;
let d167ReportAreas: Awaited<ReturnType<typeof getD167AreaSummary>> | null = null;
let reportRows: AdminReportingRow[] = [];
let reportBatchDetails = new Map<string, AdminReportingDetailRow[]>();
let expandedReportBatches = new Set<string>();
let reportDetailLoads = new Set<string>();
let reportSummary: AdminDashboard | null = null;
let reportInsights: OperationalInsights | null = null;
let reportTotal = 0;
let reportOffset = 0;
const REPORT_PAGE_SIZE = 100;
let dashboardFrom = dateDaysAgo(0);
let dashboardTo = dateDaysAgo(0);
let reportFrom = dateDaysAgo(0);
let reportTo = dateDaysAgo(0);
let reportStatus = "";
let reportArea: "" | "LTA" | "SHELVING" | "UNKNOWN" = "";
let reportQuery = "";
let serviceHealth: Record<string, unknown> | null = null;
let systemStatus: SystemStatusSnapshot | null = null;
let systemResetPreview: SystemResetPreview | null = null;
let systemResetChallenge: { id: string; expiresAt: string; emailHint: string } | null = null;
let systemResetSelected = new Set<SystemResetScope>();
type JournalSource = "WEB" | "ANDROID" | "LAUNCHER" | "AGENT" | "MANAGER";
type LogView = JournalSource | "AUDIT" | "AI";
const JOURNAL_SOURCES: JournalSource[] = ["WEB", "ANDROID", "LAUNCHER", "AGENT", "MANAGER"];
const JOURNAL_TAB_LABEL: Record<LogView, string> = {
  WEB: "Log web inventory R2",
  ANDROID: "Log apk báo hàng R2",
  LAUNCHER: "Log apk launcher R2",
  AGENT: "Log exe Agent báo hàng R2",
  MANAGER: "Log exe Manager PDA R2",
  AUDIT: "Log thao tác",
  AI: "Quyền AI đọc log",
};
// One R2 query is capped at 31 days server-side, so a longer range is fetched as
// consecutive windows that join to exactly [from, to) with no gap or overlap.
// The journal has no 90-day cap: "all" walks every stored record through the
// index, and a browse pass freezes its range/filters until they are applied again.
// Server caps one R2 read at 2.000 records and one page at 200; a window that
// cannot fit is split by time, and a window that still cannot fit is reported.
const ROOT_R2_MAX_RECORDS = 2_000;
const ROOT_R2_MAX_EXPORT_BYTES = 10 * 1024 * 1024;
const JOURNAL_LIST_LIMIT = 200;
let logView: LogView = "WEB";
let logDateMode: "DAY" | "RANGE" | "ALL" = "DAY";
let logDay = dateDaysAgo(0);
let logDays = 30;
let logFrom = dateDaysAgo(0);
let logTo = dateDaysAgo(0);
let runtimeLogSource: "WEB" | "ANDROID" = "WEB";
let runtimeLogs: RuntimeLogItem[] = [];
let runtimeLogDetail: RuntimeLogDetail | null = null;
let launcherLogDiagnostics: LauncherLogDiagnostics | null = null;
let rootR2Logs: RootR2LogRecord[] = [];
let rootR2LogDetail: unknown | null = null;
let rootR2LogStatus = "Chưa tải kho lưu trữ R2.";
let rootR2SourceFilter = "";
let rootR2SeverityFilter = "";
let rootR2DeviceFilter = "";
let rootR2AppVersionFilter = "";
let rootR2ShiftFilter = "";
let rootR2ExportStatus = "Chưa xuất ZIP.";
let rootR2LogSelected: RootR2LogRecord | null = null;
let rootR2Pages: JournalPage[] = [{ window: 0, cursor: "" }];
let rootR2CursorIndex = 0;
let rootR2NextPage: JournalPage | null = null;
let rootR2WindowCount = 1;
// One counter for the current journal query. Switching tab, source, date span or a
// filter bumps it so a slower response from the previous query is dropped instead
// of repainting the wrong list.
let journalLoadGeneration = 0;
let journalFrozen: JournalFrozen | null = null;
let aiGrants: RootR2AiGrant[] = [];
let aiGrantStatus = "Chưa tải danh sách quyền AI.";
let aiGrantOneTimeToken = "";
let aiGrantOneTimeLabel = "";
const RUNTIME_LOG_PAGE_SIZE = 50;
let runtimeLogPageTokens: string[] = [""];
let runtimeLogPageIndex = 0;
let runtimeLogNextPageToken = "";
let auditRows: AdminAuditItem[] = [];
let auditTotal = 0;
let auditOffset = 0;
let auditRole = "";
let auditQuery = "";
const AUDIT_PAGE_SIZE = 100;
let pdaAppRelease: PdaAppRelease | null = null;
let agentAppRelease: AgentAppRelease | null = null;
let androidAlertWindow: AndroidAlertWindowState | null = null;
let d167MealState: D167MealState | null = null;
let d167ShiftHistory: D167ShiftHistory | null = null;
let shiftHistoryDays = 7;
let pdaQrDataUrl = "";
const reportNoticeBySku = new Map<string, number>();
let pickerQuery = "";
let pickerSuggestions: SkuItem[] = [];
let pickerSelected: SkuItem | null = null;
let pickerReports: PickerReportV2[] = [];
let pickerReportOffset = 0;
let pickerReportTotal = 0;
const PICKER_REPORT_PAGE_SIZE = 50;
let pickerResults: PickerResultV2[] = [];
let markedResultEvents = new Set<string>();
let displayedResultEvents = new Set<string>();
// This is not a server ACK. Web dismissal is private to the authenticated Picker.
const displayFlushRunning = new Set<string>();
const resultLocalKey = (userId: string, suffix: string): string =>
  "supra_result_local_v1_" + encodeURIComponent(userId) + "_" + suffix;
function readLocalResultIds(userId: string, suffix: string): string[] {
  if (!userId) return [];
  try {
    const items: unknown = JSON.parse(localStorage.getItem(resultLocalKey(userId, suffix)) || "[]");
    return Array.isArray(items) ? items.filter((x): x is string => typeof x === "string").slice(-256) : [];
  } catch { return []; }
}
function saveLocalResultIds(userId: string, suffix: string, items: string[]): void {
  if (!userId) return;
  try { localStorage.setItem(resultLocalKey(userId, suffix), JSON.stringify(items.slice(-256))); } catch { }
}
function webResultDismissed(userId: string, eventId: string): boolean {
  return readLocalResultIds(userId, "dismissed").includes(eventId);
}
function dismissWebResult(userId: string, eventId: string): void {
  if (!userId || !eventId) return;
  saveLocalResultIds(userId, "dismissed", [...readLocalResultIds(userId, "dismissed").filter(x => x !== eventId), eventId]);
}
function queueWebDisplayed(userId: string, result: PickerResultV2): void {
  if (!userId || !result.result_event_id) return;
  const payload = JSON.stringify([result.result_event_id, result.batch_id, result.batch_version]);
  const old = readLocalResultIds(userId, "pending_displayed");
  if (!old.includes(payload)) saveLocalResultIds(userId, "pending_displayed", [...old, payload]);
  void flushWebDisplayed(userId);
}
async function flushWebDisplayed(userId: string): Promise<void> {
  if (!userId || displayFlushRunning.has(userId)) return;
  displayFlushRunning.add(userId);
  try {
    for (const item of readLocalResultIds(userId, "pending_displayed")) {
      if (profile?.user_id !== userId) break;
      try {
        const parsed: unknown = JSON.parse(item);
        if (!Array.isArray(parsed) || parsed.length !== 3 ||
            typeof parsed[0] !== "string" || typeof parsed[1] !== "string" ||
            typeof parsed[2] !== "number") continue;
        await markPickerResult(parsed[0], parsed[1], parsed[2], "DISPLAYED");
        saveLocalResultIds(userId, "pending_displayed",
          readLocalResultIds(userId, "pending_displayed").filter(x => x !== item));
      } catch { /* Retain for foreground/realtime retry. Never claim delivery. */ }
    }
  } finally { displayFlushRunning.delete(userId); }
}

let pickerSearchGeneration = 0;
let userQuery = "";
let userRole = "";
let userStatus = "";
let userShortageReporting = "";
let userOffset = 0;
let userTotal = 0;
let allPickerSelection = false;
const USER_FETCH_PAGE_SIZE = 200;
const USER_ROSTER_TTL_MS = 120_000;
let userRosterCache: { scope: string; loadedAt: number; items: ManagedUser[] } | null = null;
let usersBulkMode = false;
let usersView: "list" | "create" | "import" | "contractors" = "list";
let contractors: ContractorItem[] = [];
let contractorsLoaded = false;
let editingContractor: string | null = null;
let usersGlobalTargetCount: number | null = null;
let editUserId: string | null = null;
let passwordUserId: string | null = null;
let selectedBatchId: string | null = null;
let dashboardLoadGeneration = 0;
let reportLoadGeneration = 0;
let slaLoadGeneration = 0;
let sessionViewGeneration = 0;
let dashboardPreferenceLoadedUserId = "";
if (profile?.user_id) restoreDashboardRangeForUser(profile.user_id);

function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function fmt(value: string | null | undefined): string {
  if (!value) return "—";
  // SQLite CURRENT_TIMESTAMP is a UTC datetime without an offset; parse it as UTC.
  const normalized = value.length === 19 && value[10] === " " ? value.replace(" ", "T") + "Z" : value;
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString("vi-VN", {
    hour12: false, timeZone: "Asia/Ho_Chi_Minh",
  });
}

function formatHeaderUpdate(value: Date | null): string {
  if (!value) return "—";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(value);
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${p.hour}:${p.minute} ${p.month}/${p.day}/${p.year}`;
}

function realtimeStatusLabel(): string {
  if (realtimeState === "connected") return "Đã kết nối";
  if (realtimeState === "offline") return "Mất realtime";
  if (realtimeState === "reconnecting") return "Đang kết nối lại";
  return "Đang kết nối";
}

function patchHeaderRuntime(): void {
  const service = document.querySelector<HTMLElement>("#service-state");
  if (service) {
    service.textContent = `Dịch vụ API: ${serviceReachable ? "Sẵn sàng" : "Không truy cập được"}`;
    service.dataset.state = serviceReachable ? "on" : "off";
  }
  const realtime = document.querySelector<HTMLElement>("#realtime-state");
  if (realtime) {
    realtime.textContent = `Dữ liệu trực tiếp: ${realtimeStatusLabel()}`;
    realtime.dataset.state = realtimeState === "connected" ? "on" : realtimeState === "offline" ? "off" : "pending";
  }
  const update = document.querySelector<HTMLElement>("#last-web-update");
  if (update) update.textContent = `Cập nhật: ${formatHeaderUpdate(lastWebUpdateAt)}`;
}

function markWebUpdateReceived(): void {
  lastWebUpdateAt = new Date();
  serviceReachable = true;
  patchHeaderRuntime();
}

function dateDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86_400_000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function dashboardRangeStorageKey(userId = profile?.user_id || "anonymous"): string {
  return `${DASHBOARD_RANGE_KEY_PREFIX}:${userId}`;
}

function restoreDashboardRangeForUser(userId: string): void {
  const today = dateDaysAgo(0);
  dashboardFrom = today;
  dashboardTo = today;
  if (!userId) return;
  try {
    const raw = localStorage.getItem(dashboardRangeStorageKey(userId));
    if (!raw) return;
    const parsed = JSON.parse(raw) as { from?: unknown; to?: unknown };
    const from = String(parsed.from || "");
    const to = String(parsed.to || "");
    const range = apiRange(from, to);
    if (Date.parse(range.to) - Date.parse(range.from) > 60 * 86_400_000) return;
    dashboardFrom = from;
    dashboardTo = to;
  } catch {
    dashboardFrom = today;
    dashboardTo = today;
  }
}

async function persistDashboardRangeForUser(): Promise<void> {
  const userId = profile?.user_id || "";
  if (!userId) return;
  const range = apiRange(dashboardFrom, dashboardTo);
  if (Date.parse(range.to) - Date.parse(range.from) > 60 * 86_400_000) return;
  localStorage.setItem(dashboardRangeStorageKey(userId), JSON.stringify({ from: dashboardFrom, to: dashboardTo }));
  await saveDashboardPreference(dashboardFrom, dashboardTo);
  dashboardPreferenceLoadedUserId = userId;
}

function todayKey(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// A real Asia/Ho_Chi_Minh calendar day: 2026-02-31 must fail, not roll into March.
function isVnDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && todayKey(`${day}T00:00:00+07:00`) === day;
}

function apiRange(from: string, to: string): { from: string; to: string } {
  const a = new Date(`${from}T00:00:00+07:00`);
  const b = new Date(`${to}T00:00:00+07:00`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || a > b) throw new Error("Khoảng ngày không hợp lệ.");
  return { from: a.toISOString(), to: new Date(b.getTime() + 86_400_000).toISOString() };
}

// Calendar day in Asia/Ho_Chi_Minh: 00:00 inclusive to 00:00 next day exclusive.
// This is a log-day, never the 05:00 shift boundary.
function journalRange(): { from: string; to: string } {
  if (logDateMode === "DAY") return apiRange(logDay, logDay);
  if (logDateMode === "RANGE") return apiRange(logFrom, logTo);
  // R2 resolves the real first stored record from the index in freezeJournalView;
  // the audit table is one indexed query, so its "all" starts at the epoch floor.
  return { from: new Date(0).toISOString(), to: new Date().toISOString() };
}

// The server only exposes R2 logs and AI grants to real ROOT; every other role
// renders the audit tab, so data loading must follow the same visible tab.
function journalActiveView(): LogView {
  return roleRealRoot() ? logView : "AUDIT";
}

// One immutable query for a list load or a whole export pass. The range instant,
// the source and every filter are read exactly once here, so a filter change in
// the middle of an export can never mix two different queries into one ZIP.
type JournalQuery = {
  from: string;
  to: string;
  source: JournalSource;
  severity: string;
  device: string;
  appVersion: string;
  shift: string;
};

function journalSnapshot(source: JournalSource, range = journalRange()): JournalQuery {
  return {
    from: range.from,
    to: range.to,
    source,
    severity: rootR2SeverityFilter,
    device: rootR2DeviceFilter,
    appVersion: rootR2AppVersionFilter,
    shift: rootR2ShiftFilter,
  };
}

type JournalFrozen = { view: LogView; from: string; to: string; query: JournalQuery | null };

// Freezes one browse pass. List, previous/next, audit paging and export all reuse
// this object instead of reading Date.now() or the live filters again. "All" asks
// the index for the earliest matching record so the walk never starts from 1970
// and never scans the bucket. Any tab/filter/date apply clears the freeze.
async function freezeJournalView(view: LogView): Promise<JournalFrozen> {
  if (journalFrozen?.view === view) return journalFrozen;
  const generation = journalLoadGeneration;
  const mode = logDateMode;
  const range = journalRange();
  const query = view === "AUDIT" || view === "AI" ? null : journalSnapshot(view, range);
  let from = query?.from ?? range.from;
  let to = query?.to ?? range.to;
  if (query && mode === "ALL") {
    const bounds = await getRootR2LogBounds(query.source, query.severity, query.device, query.appVersion, query.shift);
    if (generation !== journalLoadGeneration || mode !== logDateMode) throw new Error("Bộ lọc đã thay đổi trong lúc tải; hãy tải lại.");
    const earliestMs = Date.parse(bounds.earliest || "");
    const latestMs = Date.parse(bounds.latest || "");
    query.from = Number.isFinite(earliestMs) && earliestMs < Date.parse(query.to) ? new Date(earliestMs).toISOString() : query.to;
    // "All" must include every stored row, even one stamped ahead of this browser's
    // clock; the upper bound is exclusive, so the latest row needs one more ms.
    if (Number.isFinite(latestMs) && latestMs >= Date.parse(query.to)) {
      to = new Date(latestMs + 1).toISOString();
      query.to = to;
    }
    from = query.from;
  }
  if (journalFrozen?.view === view) return journalFrozen;
  journalFrozen = { view, from, to, query };
  return journalFrozen;
}

// Enumerates one window through the stable (received_at, log_id) cursor until the
// server reports the end. The per-page limit and the offset ceiling are unchanged;
// the walk no longer stops at an arbitrary offset. A repeated cursor is treated as
// an incomplete listing so the ZIP can never claim it covered the window.
async function listJournalWindow(range: { from: string; to: string }, query: JournalQuery): Promise<{ records: RootR2LogRecord[]; complete: boolean }> {
  const seen = new Map<string, RootR2LogRecord>();
  const seenCursors = new Set<string>();
  let cursor = "";
  for (;;) {
    const result = await getRootR2Logs(range.from, range.to, query.source, query.severity,
      query.device, query.appVersion, query.shift, cursor, JOURNAL_LIST_LIMIT);
    for (const record of result.records) seen.set(record.id, record);
    const next = result.cursor || "";
    if (!next) return { records: [...seen.values()], complete: true };
    if (next === cursor || seenCursors.has(next)) return { records: [...seen.values()], complete: false };
    seenCursors.add(next);
    cursor = next;
  }
}

// Audit export uses the existing admin audit-history permission and its exact
// frozen range/role/query. The stable (created_at, audit_id) cursor walks every
// page within the existing page limit (500); no R2 capability and no AI grant are
// involved, and AI has no access to this tab. If the walk cannot prove it covered
// the initial total, the ZIP says so instead of reporting success.
const AUDIT_EXPORT_PAGE = 500;
const AUDIT_EXPORT_CHUNK = 500;
async function exportAuditJournalZip(from: string, to: string, dateMode: string, exportGeneration: number): Promise<void> {
  const role = auditRole;
  const search = auditQuery;
  const recordsById = new Map<string, AdminAuditItem>();
  const seenCursors = new Set<string>();
  let cursor = "";
  let expectedTotal = -1;
  rootR2ExportStatus = "Log thao tác: đang tải toàn bộ bản ghi…";
  markWebUpdateReceived();
  for (;;) {
    if (exportGeneration !== journalLoadGeneration || journalActiveView() !== "AUDIT") {
      throw new Error("Bộ lọc hoặc nhật ký đã đổi giữa lượt xuất — đã dừng để ZIP không trộn hai bộ lọc.");
    }
    const page = await getAdminAuditHistory({ role, query: search, from, to, limit: AUDIT_EXPORT_PAGE, offset: 0, ...(cursor ? { cursor } : {}) });
    if (exportGeneration !== journalLoadGeneration || journalActiveView() !== "AUDIT") {
      throw new Error("Bộ lọc hoặc nhật ký đã đổi giữa lượt xuất — đã dừng để ZIP không trộn hai bộ lọc.");
    }
    if (expectedTotal < 0) expectedTotal = page.total;
    for (const item of page.items) {
      if (!recordsById.has(item.audit_id)) recordsById.set(item.audit_id, item);
    }
    const next = page.cursor || "";
    if (!next) break;
    if (next === cursor || seenCursors.has(next)) throw new Error("Cursor log thao tác lặp lại — dừng để không lặp bản ghi.");
    seenCursors.add(next);
    cursor = next;
    rootR2ExportStatus = `Log thao tác: đã lấy ${recordsById.size}/${expectedTotal} bản ghi…`;
    markWebUpdateReceived();
  }
  const records = [...recordsById.values()];
  const missing = Math.max(0, expectedTotal - records.length);
  const chunkFiles: ZipFile[] = [];
  const fileSummaries: Array<{ name: string; records: number; bytes: number; sha256: string }> = [];
  const auditRecords: Array<{ audit_id: string; created_at: string; bytes: number; sha256: string }> = [];
  const summaryByRole: Record<string, number> = {};
  const summaryByAction: Record<string, number> = {};
  let contentBytes = 0;
  let chunkIndex = 0;
  for (let offset = 0; offset < records.length; offset += AUDIT_EXPORT_CHUNK) {
    const rows = records.slice(offset, offset + AUDIT_EXPORT_CHUNK);
    for (const row of rows) {
      const rowBytes = encodeJson(row);
      const rowSha = await sha256HexBytes(rowBytes);
      contentBytes += rowBytes.byteLength;
      auditRecords.push({ audit_id: row.audit_id, created_at: row.created_at, bytes: rowBytes.byteLength, sha256: rowSha });
      summaryByRole[row.actor_role] = (summaryByRole[row.actor_role] || 0) + 1;
      summaryByAction[row.action] = (summaryByAction[row.action] || 0) + 1;
    }
    const data = encodeJson({ window_from: from, window_to: to, records: rows });
    const sha256 = await sha256HexBytes(data);
    chunkFiles.push({ name: `chunk-${chunkIndex}.json`, data });
    fileSummaries.push({ name: `chunk-${chunkIndex}.json`, records: rows.length, bytes: data.byteLength, sha256 });
    chunkIndex += 1;
  }
  const exportId = crypto.randomUUID();
  const generatedAt = new Date().toISOString();
  const failures = missing ? [`Thiếu ${missing} bản ghi so với tổng ${expectedTotal} của bộ lọc`] : [];
  const warnings = [
    "Log thao tác được xuất bằng quyền audit hiện có; không dùng quyền đọc R2.",
    "ZIP được tạo cục bộ tại trình duyệt và không tạo liên kết xuất trên máy chủ.",
    "Bộ lọc, khoảng thời gian và cursor được chốt tại lúc bắt đầu xuất.",
  ];
  const manifestFile = encodeJson({
    version: 2,
    source: "AUDIT",
    export_id: exportId,
    generated_at: generatedAt,
    timezone: "Asia/Ho_Chi_Minh",
    query: { from, to, role, query: search },
    date_mode: dateMode,
    selected_records: records.length + missing,
    exported_records: records.length,
    missing_records: missing,
    content_bytes: contentBytes,
    chunk_count: chunkFiles.length,
    complete: missing === 0,
    failures,
    warnings,
    exported_by: profile?.role === "ROOT" ? "ROOT_WEB" : "ADMIN_WEB",
    generator: "supra-inventory web audit export",
    files: fileSummaries,
    audit_records: auditRecords,
    hash_algorithm: "SHA-256",
    body_encoding: "utf-8",
  });
  const manifestSha256 = await sha256HexBytes(manifestFile);
  const summaryFile = encodeJson({
    version: 2,
    source: "AUDIT",
    export_id: exportId,
    generated_at: generatedAt,
    timezone: "Asia/Ho_Chi_Minh",
    date_mode: dateMode,
    query: { from, to, role, query: search },
    exported_records: records.length,
    missing_records: missing,
    content_bytes: contentBytes,
    chunk_count: chunkFiles.length,
    by_role: summaryByRole,
    by_action: summaryByAction,
    complete: missing === 0,
    failures,
    warnings,
    manifest_sha256: manifestSha256,
    files: fileSummaries,
  });
  const zip = createZip([
    { name: "manifest.json", data: manifestFile },
    { name: "summary.json", data: summaryFile },
    ...chunkFiles,
  ]);
  downloadZipBytes(zip, `supra-audit-${dateMode.toLowerCase()}-${exportId.slice(0, 8)}.zip`);
  rootR2ExportStatus = missing
    ? `Đã tải ${records.length} bản ghi thao tác, ${contentBytes} byte trong ${chunkFiles.length} phần, nhưng THIẾU ${missing} bản ghi.`
    : `Đã tải đủ ${records.length} bản ghi thao tác, ${contentBytes} byte trong ${chunkFiles.length} phần; manifest/summary và SHA-256 từng bản ghi đã kiểm tra.`;
}
let journalReloadPending = false;
function resetJournalViewState(): void {
  journalLoadGeneration += 1;
  journalFrozen = null;
  rootR2Logs = [];
  rootR2LogSelected = null;
  rootR2LogDetail = null;
  rootR2Pages = [{ window: 0, cursor: "" }];
  rootR2CursorIndex = 0;
  rootR2NextPage = null;
  rootR2WindowCount = 1;
  rootR2ExportStatus = "Chưa xuất ZIP.";
  auditRows = [];
  auditTotal = 0;
  auditOffset = 0;
}

function downloadZipBytes(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes.slice()], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ensureToastRoot(): HTMLElement {
  let root = document.querySelector<HTMLElement>("#web-toast-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "web-toast-root";
    root.className = "web-toast-stack";
    root.setAttribute("aria-live", "polite");
    root.setAttribute("aria-atomic", "false");
    document.body.appendChild(root);
  }
  return root;
}

function renderToastItems(): void {
  const root = ensureToastRoot();
  root.innerHTML = toastItems.map((item) => `<div class="web-toast ${item.type}" data-toast-id="${item.id}" role="status">${esc(item.text)}</div>`).join("");
}

function dismissToast(id: number): void {
  toastItems = toastItems.filter((item) => item.id !== id);
  if (notice?.id === id) notice = null;
  renderToastItems();
}

function setNotice(type: NoticeType, text: string): void {
  const item: ToastItem = { id: ++toastSerial, type, text, createdAt: Date.now() };
  notice = item;
  toastItems = [...toastItems, item].slice(-5);
  renderToastItems();
  window.setTimeout(() => dismissToast(item.id), 5_000);
}

function deadlineNoticeStorageKey(userId = profile?.user_id || "anonymous"): string {
  return `${DEADLINE_NOTICE_KEY_PREFIX}:${userId}`;
}

function seenDeadlineNoticeIds(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(deadlineNoticeStorageKey()) || "[]");
    return Array.isArray(parsed) ? parsed.map(String).slice(-200) : [];
  } catch {
    return [];
  }
}

function markDeadlineNoticeSeen(eventIds: string[]): string[] {
  const known = new Set(seenDeadlineNoticeIds());
  const fresh = eventIds.filter((id) => id && !known.has(id));
  for (const id of fresh) known.add(id);
  localStorage.setItem(deadlineNoticeStorageKey(), JSON.stringify([...known].slice(-200)));
  return fresh;
}

function browserBackgroundNotice(title: string, body: string, tag = "supra-inventory-deadline"): void {
  if (document.visibilityState === "visible" || !("Notification" in window) || Notification.permission !== "granted") return;
  try {
    new Notification(title, { body, tag });
  } catch {
    // Browser notification is supplementary; realtime product state remains authoritative.
  }
}

function announceDeadlineEvents(events: RealtimeEventFrame[]): void {
  const relevant = events.filter((row) => [
    "SLA_WARNING",
    "SLA_ESCALATED",
    "TICKET_AUTO_SKIP_ALLOWED",
    "BATCH_AUTO_SKIP_ALLOWED",
  ].includes(String(row.event || "").toUpperCase()));
  if (!relevant.length) return;
  const freshIds = markDeadlineNoticeSeen(relevant.map((row) => String(row.event_id || "")).filter(Boolean));
  if (!freshIds.length) return;
  const fresh = relevant.filter((row) => freshIds.includes(String(row.event_id || "")));
  const count = (name: string) => fresh.filter((row) => String(row.event || "").toUpperCase() === name).length;
  const autoCount = count("TICKET_AUTO_SKIP_ALLOWED") + count("BATCH_AUTO_SKIP_ALLOWED");
  const escalated = count("SLA_ESCALATED");
  const warning = count("SLA_WARNING");

  if (profile?.role === "PICKER") {
    if (autoCount) {
      const text = autoCount === 1 ? "Hệ thống đã cho phép bỏ qua SKU quá thời gian phản hồi." : `${autoCount} SKU đã được hệ thống cho phép bỏ qua.`;
      setNotice("warning", text);
      browserBackgroundNotice("SUPRA Inventory · Được phép bỏ qua", text);
    } else if (escalated) {
      const text = escalated === 1 ? "SKU đang chờ đã quá thời gian xử lý." : `${escalated} SKU đang chờ đã quá thời gian xử lý.`;
      setNotice("warning", text);
      browserBackgroundNotice("SUPRA Inventory · SKU quá hạn", text);
    }
    return;
  }

  if (autoCount) {
    const text = autoCount === 1 ? "Một SKU quá thời gian đã được hệ thống cho phép bỏ qua." : `${autoCount} SKU quá thời gian đã được hệ thống cho phép bỏ qua.`;
    setNotice("warning", text);
    browserBackgroundNotice("SUPRA Inventory · Tự động cho phép bỏ qua", text);
  }
  if (escalated) {
    const text = escalated === 1 ? "Một SKU vừa chuyển sang quá hạn." : `${escalated} SKU vừa chuyển sang quá hạn.`;
    setNotice("warning", text);
    browserBackgroundNotice("SUPRA Inventory · SKU quá hạn", text);
  } else if (warning) {
    const text = warning === 1 ? "Một SKU vừa tới mốc cảnh báo." : `${warning} SKU vừa tới mốc cảnh báo.`;
    setNotice("warning", text);
    browserBackgroundNotice("SUPRA Inventory · SKU sắp quá hạn", text);
  }
}

function announceNewReportEvents(events: RealtimeEventFrame[]): void {
  if (!roleOperate()) return;
  const now = Date.now();
  const grouped = new Map<string, number>();
  for (const row of events) {
    if (String(row.event || "").toUpperCase() !== "REPORT_CREATED") continue;
    const snapshot = row.snapshot || {};
    const metadata = row.metadata || {};
    const sku = String(snapshot.sku || metadata.sku || "").trim();
    if (!sku) continue;
    const previous = reportNoticeBySku.get(sku) || 0;
    if (now - previous < 5_000) continue;
    grouped.set(sku, (grouped.get(sku) || 0) + 1);
    reportNoticeBySku.set(sku, now);
  }
  for (const [sku, count] of grouped) {
    const text = count > 1
      ? `SKU ${sku} vừa được ${count} Picker báo hết hàng.`
      : `SKU ${sku} vừa được báo hết hàng.`;
    setNotice("warning", text);
    browserBackgroundNotice("SUPRA Inventory · Báo hết hàng mới", text, `supra-inventory-report-${sku}`);
  }
  if (reportNoticeBySku.size > 200) {
    for (const [sku, at] of reportNoticeBySku) if (now - at > 60_000) reportNoticeBySku.delete(sku);
  }
}

function roleManage(): boolean {
  return Boolean(profile && ["ADMIN", "PICKPACK_ADMIN", "ROOT"].includes(profile.role));
}

// The R2 journal and its AI grants are ROOT-only: role plus the stored base_role.
// /api/admin/logs stays a separate, existing grant and never widens this one.
function roleRealRoot(): boolean {
  return Boolean(profile && profile.role === "ROOT" && profile.base_role === "ROOT");
}

function rolePickPackManage(): boolean {
  return Boolean(profile && ["ADMIN", "PICKPACK_ADMIN", "ROOT"].includes(profile.role));
}

function roleOperate(): boolean {
  return Boolean(profile && ["REPORTER", "ADMIN", "PICKPACK_ADMIN", "ROOT"].includes(profile.role));
}

function roleCanResolve(): boolean {
  return Boolean(profile && ["REPORTER", "ADMIN", "ROOT"].includes(profile.role));
}

function onlineForMutation(): boolean {
  return navigator.onLine;
}

function normalizeAutoSkipMode(value: unknown): AutoSkipMode | null {
  const mode = String(value || "").toUpperCase();
  return mode === "FIRST_REPORT" || mode === "PER_PICKER" ? mode : null;
}

function autoSkipModeLabel(mode: AutoSkipMode | null): string {
  return mode === "FIRST_REPORT" ? "Theo báo đầu tiên của SKU"
    : mode === "PER_PICKER" ? "Theo từng Picker"
      : "Chưa xác định";
}

function currentSlaServerMode(): AutoSkipMode | null {
  return normalizeAutoSkipMode(slaResponse?.sla?.auto_skip_mode);
}

function patchSlaDraftIndicator(): void {
  const serverMode = currentSlaServerMode();
  const serverNode = document.querySelector<HTMLElement>("#sla-server-mode-value");
  if (serverNode) serverNode.textContent = autoSkipModeLabel(serverMode);
  const node = document.querySelector<HTMLElement>("#sla-draft-value");
  if (!node) return;
  const draftMode = slaDraftMode || serverMode;
  const pending = Boolean(slaFormDirty && draftMode && draftMode !== serverMode);
  node.dataset.pending = pending ? "true" : "false";
  node.textContent = pending
    ? `Thay đổi chưa lưu: ${autoSkipModeLabel(draftMode)}`
    : "Biểu mẫu đang khớp cấu hình máy chủ.";
}

function syncSlaModeControlsFromState(): void {
  if (activeSection !== "sla") return;
  const serverMode = currentSlaServerMode();
  const desiredMode = slaFormDirty ? (slaDraftMode || serverMode) : serverMode;
  if (!desiredMode) return;
  document.querySelectorAll<HTMLInputElement>('input[name="autoSkipMode"]').forEach((input) => {
    const selected = input.value === desiredMode;
    input.checked = selected;
    input.defaultChecked = selected;
    input.autocomplete = "off";
  });
  patchSlaDraftIndicator();
}

function slaLabel(state: string): string {
  if (state === "ESCALATED") return "Quá thời gian";
  if (state === "WARNING") return "Sắp quá thời gian";
  if (state === "NORMAL") return "Trong thời gian";
  return "Chưa thiết lập thời gian";
}

function statusLabel(status: string): string {
  if (status === "HAS_STOCK") return "Đã có hàng";
  if (status === "SKIP_ALLOWED") return "Được phép bỏ qua";
  if (status === "CLOSED") return "Picker đã thu hồi";
  if (status === "PENDING" || status === "OPEN") return "Đang xử lý";
  if (status === "WITHDRAWN") return "Đã thu hồi";
  if (status === "RESOLVED") return "Đã xử lý";
  return status;
}

function resolutionSourceLabel(source: string | null | undefined): string {
  if (source === "SYSTEM_TIMEOUT") return "Hệ thống tự động · quá hạn phản hồi";
  if (source === "SYSTEM_DAY_END") return "Hệ thống tự cho phép Skip · Inventory chưa xử lý lúc 03:00";
  if (source === "REPORTER_CORRECTION") return "Nhân sự sửa kết quả";
  if (source === "REPORTER") return "Nhân sự xác nhận";
  return "—";
}

function resolutionActorLabel(row: {
  resolution_source?: string | null;
  resolved_by_display_name?: string | null;
  resolved_by_employee_code?: string | null;
  resolved_by_user_id?: string | null;
}): string {
  if (["SYSTEM_TIMEOUT","SYSTEM_DAY_END"].includes(String(row.resolution_source || ""))) return "Hệ thống";
  const name = String(row.resolved_by_display_name || "").trim();
  const code = String(row.resolved_by_employee_code || "").trim();
  if (name && code) return `${name} · ${code}`;
  if (name) return name;
  if (code) return code;
  return String(row.resolved_by_user_id || "—");
}

function matchingDatePreset(from: string, to: string): number | null {
  if (to !== dateDaysAgo(0)) return null;
  for (const days of [0, 6, 29, 59]) {
    if (from === dateDaysAgo(days)) return days;
  }
  return null;
}

function renderDatePresets(target: "dashboard" | "reports"): string {
  const from = target === "dashboard" ? dashboardFrom : reportFrom;
  const to = target === "dashboard" ? dashboardTo : reportTo;
  const matched = matchingDatePreset(from, to);
  const button = (days: number, label: string) => {
    const active = matched === days;
    return `<button type="button" class="btn secondary small${active ? " active" : ""}" aria-pressed="${active ? "true" : "false"}" data-date-target="${target}" data-date-days="${days}">${label}</button>`;
  };
  return `<div class="toolbar date-presets compact-date-presets" aria-label="Chọn nhanh khoảng ngày">
    ${button(0, "Hôm nay")}
    ${button(6, "7 ngày")}
    ${button(29, "30 ngày")}
    ${button(59, "60 ngày")}
  </div>`;
}

function renderCompactDateRange(target: "dashboard" | "reports", from: string, to: string): string {
  const custom = matchingDatePreset(from, to) == null;
  return `<div class="compact-date-range${custom ? " custom-range-active" : ""}" role="group" aria-label="Khoảng ngày dữ liệu">
    <label><span>Từ</span><input name="from" type="date" value="${esc(from)}" /></label>
    <span class="compact-date-separator">–</span>
    <label><span>Đến</span><input name="to" type="date" value="${esc(to)}" /></label>
    ${renderDatePresets(target)}
  </div>`;
}

function syncVisibleDateRange(target: "dashboard" | "reports" | "recent", from: string, to: string): void {
  const form = document.querySelector<HTMLFormElement>(
    target === "dashboard" ? "#dashboard-filter" : target === "reports" ? "#report-date-filter" : "#recent-range-form",
  );
  const fromInput = form?.querySelector<HTMLInputElement>('input[name="from"]');
  const toInput = form?.querySelector<HTMLInputElement>('input[name="to"]');
  if (fromInput) fromInput.value = from;
  if (toInput) toInput.value = to;
}


type UiFieldSnapshot = {
  id: string;
  name: string;
  value: string;
  checked: boolean | null;
};

type UiContextSnapshot = {
  section: Section;
  userId: string | null;
  scrollY: number;
  mainScrollTop: number;
  mainScrollLeft: number;
  fields: UiFieldSnapshot[];
  activeId: string;
  activeName: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  scrollBoxes: Array<{ className: string; index: number; top: number; left: number }>;
};

function captureUiContext(): UiContextSnapshot | null {
  const main = document.querySelector<HTMLElement>(".main");
  if (!main) return null;
  const active = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement || document.activeElement instanceof HTMLSelectElement
    ? document.activeElement
    : null;
  const fields = [...main.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")]
    .filter((field) => !(field instanceof HTMLInputElement && field.type === "file"))
    .map((field) => ({
      id: field.id || "",
      name: field.name || "",
      value: field.value,
      checked: field instanceof HTMLInputElement && (field.type === "checkbox" || field.type === "radio") ? field.checked : null,
    }));
  const scrollBoxes = [".table-wrap", ".user-list", ".history-list", ".operation-list", ".fast-list", ".log-list", ".diagnostics", ".suggestions"].flatMap((className) =>
    [...main.querySelectorAll<HTMLElement>(className)].map((node, index) => ({
      className,
      index,
      top: node.scrollTop,
      left: node.scrollLeft,
    })),
  );
  return {
    section: (main.dataset.activeSection as Section) || activeSection,
    userId: profile?.user_id || null,
    scrollY: window.scrollY,
    mainScrollTop: main.scrollTop,
    mainScrollLeft: main.scrollLeft,
    fields,
    activeId: active?.id || "",
    activeName: active?.name || "",
    selectionStart: active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active.selectionStart : null,
    selectionEnd: active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? active.selectionEnd : null,
    scrollBoxes,
  };
}

function restoreUiContext(snapshot: UiContextSnapshot | null): void {
  if (!snapshot || snapshot.section !== activeSection || snapshot.userId !== (profile?.user_id || null)) return;
  const main = document.querySelector<HTMLElement>(".main");
  if (!main) return;
  // D141: SLA has explicit server/draft state. Generic context restoration used to
  // replay stale radio values after an authoritative GET, producing the impossible
  // visual state "radio FIRST_REPORT / Đang áp dụng PER_PICKER". Never restore SLA
  // form controls from a pre-render snapshot; renderSla + slaDraftMode own them.
  if (snapshot.section !== "sla") {
    for (const saved of snapshot.fields) {
      // The SKU filter is controlled by opsSkuSuffix; replaying old DOM text after
      // a tab change can display a SKU while the underlying query is empty.
      if (saved.id === "ops-sku-suffix") continue;
      let field: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null = null;
      if (saved.id) field = document.getElementById(saved.id) as typeof field;
      if (!field && saved.name) {
        field = [...main.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")]
          .find((candidate) => candidate.name === saved.name) || null;
      }
      if (!field) continue;
      field.value = saved.value;
      if (saved.checked != null && field instanceof HTMLInputElement) field.checked = saved.checked;
    }
  }
  main.scrollTop = snapshot.mainScrollTop;
  main.scrollLeft = snapshot.mainScrollLeft;
  for (const saved of snapshot.scrollBoxes) {
    const node = [...main.querySelectorAll<HTMLElement>(saved.className)][saved.index];
    if (node) {
      node.scrollTop = saved.top;
      node.scrollLeft = saved.left;
    }
  }
  let active: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null = null;
  if (snapshot.activeId) active = document.getElementById(snapshot.activeId) as typeof active;
  if (!active && snapshot.activeName) {
    active = [...main.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")]
      .find((candidate) => candidate.name === snapshot.activeName) || null;
  }
  if (active) {
    active.focus({ preventScroll: true });
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && snapshot.selectionStart != null && snapshot.selectionEnd != null) {
      try { active.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd); } catch { /* non-text input */ }
    }
  }
  requestAnimationFrame(() => window.scrollTo({ top: snapshot.scrollY }));
}

function activeContent(): string {
  if (activeSection === "picker") return renderPicker();
  if (activeSection === "operations") return renderOperations();
  if (activeSection === "overdue") return renderOverdue();
  if (activeSection === "results") return renderResults();
  if (activeSection === "shift") return renderShiftOperations();
  if (activeSection === "sku") return renderSku();
  if (activeSection === "hr") return renderHr();
  if (activeSection === "users") return renderUsers();
  if (activeSection === "sla") return renderSla();
  if (activeSection === "dashboard") return renderDashboard();
  if (activeSection === "reports") return renderReports();
  if (activeSection === "system") return renderSystem();
  if (activeSection === "devices") return renderLegacyDevices();
  if (activeSection === "logs") return renderLegacyLogs();
  if (activeSection === "tools") return renderTools();
  if (activeSection === "system-reset") return renderSystemReset();
  if (activeSection === "versions") return renderLegacyVersions();
  return renderAccount();
}

function mainMarkup(): string {
  return activeContent();
}

function patchOverlays(): void {
  const root = document.querySelector<HTMLElement>("#overlay-root");
  if (!root) return;
  root.innerHTML = `${renderStockModal()}${renderSkipModal()}${renderCriticalResult()}${renderUserModals()}${renderD167MealOverlay()}`;
  bindOverlay();
}

function patchActiveSection(preserveContext = true): void {
  const main = document.querySelector<HTMLElement>(".main");
  if (!main) {
    render();
    return;
  }

  // D139: while the operator is editing the SLA form, no generic section refresh
  // may rebuild .main from the last server snapshot. This covers realtime, delayed
  // initial-load completion, network online/offline events, action-finally patches
  // and any other shared repaint path. Successful/stale-authoritative SLA flows
  // explicitly clear slaFormDirty before they need a server-owned rerender.
  if (activeSection === "sla" && slaFormDirty && preserveContext) {
    patchSlaInsightCounts();
    patchOverlays();
    runtimeLogMetric("RENDER", "sla_dirty_patch_skipped", {
      section: activeSection,
      reason: "operator_edit_in_progress",
    }, 0);
    return;
  }

  const started = performance.now();
  const snapshot = preserveContext ? captureUiContext() : null;
  main.innerHTML = mainMarkup();
  main.dataset.activeSection = activeSection;
  bindSection();
  patchOverlays();
  restoreUiContext(snapshot);
  scheduleCorrectionExpiry();
  runtimeLogMetric("RENDER", "patch_active_section", {
    section: activeSection,
    preserve_context: preserveContext,
    html_chars: main.innerHTML.length,
    dom_nodes: main.querySelectorAll("*").length,
    queue_rows: queueRows.length,
  }, performance.now() - started);
}

function syncNavigationSelection(): void {
  document.querySelectorAll<HTMLElement>("[data-section]").forEach((node) => {
    const selected = node.dataset.section === activeSection ||
      (node.dataset.section === "operations" && (activeSection === "overdue" || activeSection === "results"));
    node.classList.toggle("active", selected);
    if (selected) node.setAttribute("aria-current", "page");
    else node.removeAttribute("aria-current");
  });
  syncOperationsNavBadge();
}

function navigateToSection(next: Section, historyMode: SectionHistoryMode = "push"): void {
  if (!profile || !canAccessSection(next, profile)) return;
  if (next === activeSection) {
    syncSectionHistory(next, historyMode === "push" ? "none" : historyMode);
    return;
  }
  const started = performance.now();
  if (activeSection === "sla") {
    slaFormDirty = false;
    slaDraftMode = null;
  }
  activeSection = next;
  syncSectionHistory(next, historyMode);
  pickerSearchGeneration += 1;
  dashboardLoadGeneration += 1;
  reportLoadGeneration += 1;
  editUserId = null;
  passwordUserId = null;
  syncNavigationSelection();
  patchActiveSection(false);
  const displayedMs = Math.max(0, Math.round(performance.now() - started));
  runtimeLogEvent(`Mở ${next}: hiển thị ${displayedMs}ms`);

  const requestedSection = next;
  const loadStarted = performance.now();
  void loadSection(requestedSection)
    .then(() => {
      runtimeLogEvent(`Tải ${requestedSection}: ${Math.max(0, Math.round(performance.now() - loadStarted))}ms`);
      if (activeSection === requestedSection) {
        patchActiveSection(true);
        syncNavigationSelection();
      }
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : "Không tải được dữ liệu.";
      runtimeLogEvent(`Lỗi tải ${requestedSection}: ${message}`, "ERROR");
      setNotice("error", message);
    });
}

function handleSectionHistoryNavigation(): void {
  if (!profile) return;
  const requested = sectionFromHash();
  if (!requested || !canAccessSection(requested, profile) || requested === activeSection) return;
  navigateToSection(requested, "none");
}

function navIcon(key: string): string {
  const paths: Record<string, string> = {
    dashboard: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    operations: '<path d="M5 4h14v16H5z"/><path d="M8 8h8M8 12h8M8 16h5"/>',
    shift: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2M7 3v3M17 3v3"/>',
    results: '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16.5 8.5"/>',
    picker: '<path d="M4 7V4h3M17 4h3v3M20 17v3h-3M7 20H4v-3"/><path d="M7 9v6M10 8v8M13 9v6M16 8v8"/>',
    sku: '<path d="M4 6h16v12H4z"/><path d="M4 10h16M9 6v12"/>',
    hr: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19c.6-3.5 2.5-5.5 5.5-5.5s4.9 2 5.5 5.5M17 8v6M14 11h6"/>',
    users: '<circle cx="9" cy="8" r="3"/><circle cx="17" cy="9" r="2.5"/><path d="M3.5 19c.6-3.5 2.5-5.5 5.5-5.5s4.9 2 5.5 5.5M14.5 14c2.8 0 4.8 1.5 5.5 4.5"/>',
    devices: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
    sla: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    reports: '<path d="M5 20V10M12 20V4M19 20v-7"/><path d="M3 20h18"/>',
    system: '<rect x="4" y="4" width="16" height="6" rx="2"/><rect x="4" y="14" width="16" height="6" rx="2"/><path d="M8 7h.01M8 17h.01M12 7h5M12 17h5"/>',
    logs: '<path d="M6 3h9l3 3v15H6z"/><path d="M15 3v4h4M9 11h6M9 15h6"/>',
    tools: '<path d="M14.7 6.3a4 4 0 0 0-5 5L4 17l3 3 5.7-5.7a4 4 0 0 0 5-5l-2.5 2.5-3-3 2.5-2.5Z"/>',
    versions: '<path d="m12 3 8 4-8 4-8-4 8-4Z"/><path d="m4 12 8 4 8-4M4 17l8 4 8-4"/>',
    account: '<circle cx="12" cy="8" r="3"/><path d="M5 20c.8-4.2 3.1-6.5 7-6.5s6.2 2.3 7 6.5"/>',
    "group-operations": '<path d="M4 12h3l2-5 4 10 2-5h5"/>',
    "group-data": '<ellipse cx="12" cy="5" rx="7" ry="3"/><path d="M5 5v6c0 1.7 3.1 3 7 3s7-1.3 7-3V5M5 11v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6"/>',
    "group-management": '<path d="M12 3 5 6v5c0 4.5 2.8 8.2 7 10 4.2-1.8 7-5.5 7-10V6l-7-3Z"/>',
    "group-reports": '<path d="M4 19V9M10 19V5M16 19v-7M22 19H2"/>',
    "group-system": '<circle cx="12" cy="12" r="3"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/>',
  };
  return `<svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[key] || paths.dashboard}</svg>`;
}

function navButton(section: Section, label: string): string {
  const noticeCount = section === "operations" && roleOperate() ? queueBadgeCount : null;
  const notice = noticeCount == null || noticeCount <= 0 ? "" : `<b class="nav-notice-badge" data-operations-nav-count>${noticeCount > 99 ? "99+" : noticeCount}</b>`;
  const selected = section === activeSection || (section === "operations" && (activeSection === "overdue" || activeSection === "results"));
  return `<button class="nav-button ${selected ? "active" : ""}" data-section="${section}"${selected ? ' aria-current="page"' : ""}>${navIcon(section)}<span>${esc(label)}</span>${notice}</button>`;
}

function syncOperationsNavBadge(): void {
  let node = document.querySelector<HTMLElement>("[data-operations-nav-count]");
  if (queueBadgeCount <= 0) {
    node?.remove();
    return;
  }
  if (!node) {
    const button = document.querySelector<HTMLButtonElement>('.nav-button[data-section="operations"]');
    if (!button) return;
    node = document.createElement("b");
    node.className = "nav-notice-badge";
    node.setAttribute("data-operations-nav-count", "");
    button.appendChild(node);
  }
  node.textContent = queueBadgeCount > 99 ? "99+" : String(queueBadgeCount);
}

function navGroup(title: string, rows: Array<[Section, string]>): string {
  const iconKey = title === "VẬN HÀNH"
    ? "group-operations"
    : title === "QUẢN LÝ"
      ? "group-management"
      : "group-system";
  return `<span class="nav-section-label" data-nav-section="${esc(title)}">${navIcon(iconKey)}<span>${esc(title)}</span></span>${rows.map(([id, label]) => navButton(id, label)).join("")}`;
}

function renderNav(): string {
  if (!profile) return "";
  if (profile.role === "PICKER") {
    return navButton("picker", "Báo thiếu hàng");
  }
  if (profile.role === "REPORTER") {
    return navGroup("VẬN HÀNH", [["operations", "Xử lý báo hàng"], ["shift", "Ca vận hành"]]);
  }
  if (profile.role === "PICKPACK_ADMIN") {
    return [
      navGroup("VẬN HÀNH", [["operations", "Theo dõi báo hàng"], ["dashboard", "Tổng quan & báo cáo"], ["shift", "Ca vận hành"]]),
      navGroup("QUẢN LÝ", [["sku", "Danh mục SKU"], ["users", "Nhân sự & tài khoản"]]),
    ].join("");
  }
  return [
    navGroup("VẬN HÀNH", [["operations", "Xử lý báo hàng"], ["dashboard", "Tổng quan & báo cáo"], ["shift", "Ca vận hành"]]),
    navGroup("QUẢN LÝ", [["sku", "Danh mục SKU"], ["users", "Nhân sự & tài khoản"], ["sla", "Thời gian xử lý"]]),
    navGroup("HỆ THỐNG", profile.role === "ROOT" && profile.base_role === "ROOT"
      ? [["logs", "Nhật ký"], ["tools", "Công cụ"], ["system-reset", "Đặt lại hệ thống"]]
      : [["logs", "Nhật ký"], ["tools", "Công cụ"]]),
  ].join("");
}

function renderLogin(): void {
  document.body.dataset.role = "";
  document.body.dataset.testRole = "";
  const recoveryToken = new URL(window.location.href).searchParams.get("password-reset") || "";
  if (/^[a-f0-9]{128}$/i.test(recoveryToken)) {
    app.innerHTML = `<main class="login-shell"><section class="login-card">
      <div class="login-brand-lockup"><img class="login-app-icon" src="/app-icon.png" alt="" /><div class="login-brand-copy"><p class="login-company">CÔNG TY CỔ PHẦN THE SUPRA - DC HƯNG YÊN</p><h1>Website nghiệp vụ Inventory | ${WEB_VERSION_LABEL}</h1></div></div><h2 class="login-view-title">Đặt lại mật khẩu</h2>
      <p class="muted">Nhập mật khẩu mới cho tài khoản đã yêu cầu khôi phục.</p>
      <form id="confirm-password-reset-form">
        <label>Mật khẩu mới<input name="next" type="password" required minlength="8" maxlength="128" autocomplete="new-password" /></label>
        <label>Nhập lại mật khẩu<input name="confirm" type="password" required minlength="8" maxlength="128" autocomplete="new-password" /></label>
        <button class="primary wide">ĐẶT LẠI MẬT KHẨU</button>
        <div id="confirm-password-reset-result" class="tiny muted"></div>
      </form>
      <div class="oauth-public-links"><a href="/about">Giới thiệu</a><a href="/privacy">Quyền riêng tư</a><a href="/terms">Điều khoản</a></div>
      <p class="security">${PRODUCT_CREDIT}</p>
    </section></main>`;
    document.querySelector<HTMLFormElement>("#confirm-password-reset-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget as HTMLFormElement);
      const next = String(data.get("next") || "");
      const confirm = String(data.get("confirm") || "");
      const result = document.querySelector<HTMLElement>("#confirm-password-reset-result");
      if (next !== confirm) {
        if (result) result.textContent = "Hai lần nhập mật khẩu chưa khớp.";
        return;
      }
      void run(async () => {
        const message = await confirmPasswordReset(recoveryToken, next);
        window.history.replaceState({}, "", window.location.pathname + window.location.hash);
        renderLogin();
        setNotice("success", message);
      }, "none");
    });
    return;
  }
  const rememberedUsername = localStorage.getItem(REMEMBER_LOGIN_KEY) || "";
  app.innerHTML = `<main class="login-shell"><div class="login-stage">
    <div class="login-brand-lockup login-brand-reference"><img class="login-app-icon" src="/app-icon.png" alt="" /><div class="login-brand-copy"><p class="login-company">CÔNG TY CỔ PHẦN THE SUPRA - DC HƯNG YÊN</p><h1>Website nghiệp vụ Inventory | ${WEB_VERSION_LABEL}</h1></div></div>
    <section class="login-card">
      <div class="login-card-heading"><span></span><div><h2>Đăng nhập tài khoản</h2></div></div>
      ${!firebaseReady ? `<div class="message" data-type="error">Hệ thống đăng nhập chưa sẵn sàng. Vui lòng thử lại sau.</div>` : ""}
      <form id="login-form">
        <label>Tài khoản<input name="username" required autocomplete="username" placeholder="Nhập tài khoản" value="${esc(rememberedUsername)}" /></label>
        <label>Mật khẩu<div class="password-input-wrap"><input id="login-password" name="password" type="password" required autocomplete="current-password" placeholder="Nhập mật khẩu" /><button id="toggle-login-password" class="password-eye" type="button" aria-label="Hiện mật khẩu" aria-pressed="false">Hiện</button></div></label>
        <div class="login-options"><label class="remember-login"><input name="rememberLogin" type="checkbox" ${rememberedUsername ? "checked" : ""}/><span>Lưu tên đăng nhập</span></label><button id="forgot-password" type="button" class="login-link">Lấy lại mật khẩu</button></div>
        <button class="primary wide" ${busy ? "disabled" : ""}>${busy ? "Đang đăng nhập..." : "ĐĂNG NHẬP"}</button>
      </form>
      <form id="reset-password-form" class="login-reset-form" hidden>
        <p class="muted">Nhập tài khoản và email đăng ký.</p>
        <label>Tài khoản<input name="username" required autocomplete="username" placeholder="Mã nhân viên / tài khoản" /></label>
        <label>Email đăng ký<input name="email" type="email" required autocomplete="email" placeholder="name@company.com" /></label>
        <button class="secondary wide">GỬI LINK ĐẶT LẠI MẬT KHẨU</button>
        <div id="reset-password-result" class="tiny muted"></div>
      </form>
      <div class="oauth-public-links"><a href="/about">Giới thiệu</a><a href="/privacy">Quyền riêng tư</a><a href="/terms">Điều khoản</a></div>
      <p class="security">${PRODUCT_CREDIT}</p>
    </section>
  </div></main>`;

  document.querySelector<HTMLFormElement>("#login-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const username = String(data.get("username") || "").trim();
    const password = String(data.get("password") || "");
    const rememberLogin = data.get("rememberLogin") === "on";
    void run(async () => {
      try {
        profile = await loginWithPassword(username, password, false);
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.code === "SESSION_ACTIVE_OTHER_DEVICE" &&
          window.confirm(`${error.message}\n\nTiếp tục đăng nhập và đăng xuất phiên Web cũ?`)
        ) {
          profile = await loginWithPassword(username, password, true);
        } else {
          throw error;
        }
      }
      if (rememberLogin) {
        localStorage.setItem(REMEMBER_LOGIN_KEY, username);
        try {
          const PasswordCredentialCtor = (window as unknown as { PasswordCredential?: new (data: { id: string; password: string; name?: string }) => Credential }).PasswordCredential;
          if (!privilegedOneTimeLogin(username) && PasswordCredentialCtor && navigator.credentials?.store) {
            await navigator.credentials.store(new PasswordCredentialCtor({ id: username, password, name: username }));
          }
        } catch {
          // Browser-managed credential storage is best-effort. The app never writes the password to localStorage.
        }
      } else {
        localStorage.removeItem(REMEMBER_LOGIN_KEY);
      }
      markWebUpdateReceived();
      skipDelayEnabled = loadSkipDelayEnabled(profile.user_id);
      restoreDashboardRangeForUser(profile.user_id);
      dashboardPreferenceLoadedUserId = "";
      runtimeLogEvent(`Đăng nhập: ${profile.role}`);
      sessionViewGeneration += 1;
      invalidateRecentViewCache();
      activeSection = resolveInitialSection(profile);
      syncSectionHistory(activeSection, "replace");
      window.dispatchEvent(new CustomEvent("supra:session-changed"));
      await loadSection(activeSection);
      render();
    });
  });

  document.querySelector<HTMLButtonElement>("#toggle-login-password")?.addEventListener("click", (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    const input = document.querySelector<HTMLInputElement>("#login-password");
    if (!input) return;
    const visible = input.type === "text";
    input.type = visible ? "password" : "text";
    button.textContent = visible ? "Hiện" : "Ẩn";
    button.setAttribute("aria-label", visible ? "Hiện mật khẩu" : "Ẩn mật khẩu");
    button.setAttribute("aria-pressed", String(!visible));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });

  document.querySelector<HTMLButtonElement>("#forgot-password")?.addEventListener("click", () => {
    const form = document.querySelector<HTMLFormElement>("#reset-password-form");
    if (form) form.hidden = !form.hidden;
  });
  document.querySelector<HTMLFormElement>("#reset-password-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const result = document.querySelector<HTMLElement>("#reset-password-result");
    void run(async () => {
      const message = await requestPasswordReset(
        String(data.get("username") || "").trim(),
        String(data.get("email") || "").trim(),
      );
      if (result) result.textContent = message;
    }, "none");
  });
}

function renderShell(content: string): void {
  if (!profile) return renderLogin();
  const visualRole = profile.role === "PICKER" ? "PICKER" : profile.role === "REPORTER" ? "INVENT" : "ADMIN";
  document.body.dataset.role = visualRole;
  document.body.dataset.testRole = "";
  app.innerHTML = `<div class="app-shell d173-tabler-shell role-${esc(profile.role.toLowerCase())}">
    <header class="topbar d173-tabler-navbar">
      <div class="header-product">
        <p class="company-name">CÔNG TY CỔ PHẦN THE SUPRA - DC HƯNG YÊN</p>
        <h1>Website nghiệp vụ Inventory | ${WEB_VERSION_LABEL}</h1>
        <div class="header-runtime">
          <span id="service-state" title="Tình trạng kết nối Web đến API xử lý báo hàng" data-state="${serviceReachable ? "on" : "off"}">Dịch vụ API: ${serviceReachable ? "Sẵn sàng" : "Không truy cập được"}</span>
          <span class="header-runtime-separator">|</span>
          <span id="realtime-state" title="Kết nối WebSocket để nhận thay đổi báo hàng ngay khi phát sinh" data-state="${realtimeState === "connected" ? "on" : realtimeState === "offline" ? "off" : "pending"}">Dữ liệu trực tiếp: ${realtimeStatusLabel()}</span>
          <span class="header-runtime-separator">|</span>
          <span id="last-web-update">Cập nhật: ${formatHeaderUpdate(lastWebUpdateAt)}</span>
        </div>
      </div>
      <div class="user header-user">
        <div class="header-user-identity">
          <strong>${esc(profile.display_name)}</strong>
          <span>${esc(legacyRoleLabel(profile.role))}</span>
        </div>
        <div class="header-controls">
          ${profile.base_role === "ROOT" ? `<label class="header-control root-role-control"><span>Kiểm tra quyền</span><select id="root-role-select">${(["ROOT","ADMIN","PICKPACK_ADMIN","REPORTER","PICKER"] as AppProfile["role"][]).map((role) => `<option value="${role}" ${profile?.role === role ? "selected" : ""}>${esc(rootRoleOptionLabel(role))}</option>`).join("")}</select></label>` : ""}
          <label class="header-control theme-control"><span>Giao diện</span><select id="theme-mode"><option value="AUTO" ${themeMode === "AUTO" ? "selected" : ""}>Tự động</option><option value="LIGHT" ${themeMode === "LIGHT" ? "selected" : ""}>Sáng</option><option value="DARK" ${themeMode === "DARK" ? "selected" : ""}>Tối</option></select></label>
          <div class="header-control zoom-control"><span>Cỡ chữ</span><div class="zoom-buttons"><button type="button" class="ghost" data-ui-zoom="-10" aria-label="Giảm cỡ chữ">A−</button><button type="button" class="ghost zoom-value" data-ui-zoom="0" id="ui-zoom-value" aria-label="Đặt cỡ chữ về 100%">${uiZoom}%</button><button type="button" class="ghost" data-ui-zoom="10" aria-label="Tăng cỡ chữ">A+</button></div></div>
          <div class="user-actions"><button type="button" class="ghost header-account-action ${activeSection === "account" ? "active" : ""}" data-section="account">Tài khoản</button><button id="logout" class="ghost">Đăng xuất</button></div>
        </div>
      </div>
    </header>
    <nav class="tabs d173-tabler-sidebar" data-shell-generation="legacy-direct-transplant">${renderNav()}</nav>
    <main id="content" class="content main d173-page-content" data-active-section="${esc(activeSection)}">${content}</main>
    <footer id="appCopyright" class="app-footer"><span>${PRODUCT_CREDIT}</span></footer>
    <div id="overlay-root">${renderStockModal()}${renderSkipModal()}${renderCriticalResult()}${renderUserModals()}${renderD167MealOverlay()}</div>
  </div>`;
  bindShell();
}

function renderStockModal(): string {
  if (!stockConfirm) return "";
  return `<div class="modal"><div class="modal-box action-confirm-box"><h2>XÁC NHẬN ĐÃ CÓ HÀNG?</h2>
    <div class="sku-code">${esc(stockConfirm.sku)}</div><div class="product-name">${esc(stockConfirm.product_name)}</div>
    <p>Xác nhận SKU này đã có hàng. Kết quả sẽ được gửi đến <strong>${Number(stockConfirm.affected_picker_count)} Picker</strong> đang bị ảnh hưởng.</p>
    <div class="modal-actions"><button class="btn secondary" id="cancel-stock">HUỶ</button><button class="btn success" id="confirm-stock">XÁC NHẬN ĐÃ CÓ HÀNG</button></div></div></div>`;
}

function renderSkipModal(): string {
  if (!skipConfirm) return "";
  const waitSeconds = skipDelayEnabled
    ? Math.max(0, Math.ceil((skipConfirmOpenedAt + SKIP_CONFIRM_DELAY_MS - Date.now()) / 1000))
    : 0;
  return `<div class="modal"><div class="modal-box action-confirm-box"><h2>XÁC NHẬN BỎ QUA?</h2>
    <div class="sku-code">${esc(skipConfirm.sku)}</div><div class="product-name">${esc(skipConfirm.product_name)}</div>
    <p>Cho phép <strong>${Number(skipConfirm.affected_picker_count)} Picker</strong> đang bị ảnh hưởng bỏ qua SKU này.</p>
    ${waitSeconds > 0 ? `<p class="confirm-wait">Vui lòng kiểm tra lại thông tin. Có thể xác nhận sau <strong>${waitSeconds} giây</strong>.</p>` : ""}
    <div class="modal-actions"><button class="btn secondary" id="cancel-skip">HUỶ</button><button class="btn danger" id="confirm-skip" ${waitSeconds > 0 ? "disabled" : ""}>${waitSeconds > 0 ? `XÁC NHẬN BỎ QUA (${waitSeconds}s)` : "XÁC NHẬN BỎ QUA"}</button></div></div></div>`;
}

function renderCriticalResult(): string {
  if (profile?.role !== "PICKER") return "";
  const result = pickerResults.find((row) => !row.acknowledged_at && !webResultDismissed(profile?.user_id || "", row.result_event_id));
  if (!result) return "";
  const isSkip = result.resolution === "SKIP_ALLOWED";
  const isPending = result.resolution === "PENDING";
  const from = result.correction_from_status === "SKIP_ALLOWED" ? "Skip" : result.correction_from_status === "HAS_STOCK" ? "Đã có hàng" : "";
  const to = isPending ? "Đang xử lý" : isSkip ? "Skip" : "Đã có hàng";
  const actor = result.resolved_by_display_name || result.resolved_by_employee_code || "Nhân sự Inventory";
  const reason = from && result.resolution_source === "REPORTER_CORRECTION"
    ? `Báo hàng ${result.sku} chuyển trạng thái SKU từ ${from} sang ${to}. Lý do: ${actor} sửa kết quả.`
    : isPending ? "Người xử lý đã chuyển SKU về trạng thái đang xử lý."
    : isSkip ? "Người xử lý đã xác nhận SKU này được phép bỏ qua." : "Người xử lý đã xác nhận SKU này đã có hàng.";
  return `<div class="critical-result"><div class="critical-box ${isSkip ? "skip-result" : ""}">
    <h2>${isPending ? "ĐANG XỬ LÝ LẠI" : isSkip ? "ĐƯỢC PHÉP BỎ QUA" : "ĐÃ CÓ HÀNG"}</h2>
    <div class="critical-sku">${esc(result.sku)}</div><div class="product-name">${esc(result.product_name)}</div>
    <p>${esc(reason)}</p>
    <button class="btn report-button ${isSkip ? "danger" : "success"}" id="ack-result" data-event="${esc(result.result_event_id)}">ĐÓNG THÔNG BÁO</button>
  </div></div>`;
}

function renderUserModals(): string {
  if (activeSection !== "users") return "";
  const editUser = editUserId ? managedUsers.find((row) => row.user_id === editUserId) : null;
  const passwordUser = passwordUserId ? managedUsers.find((row) => row.user_id === passwordUserId) : null;
  if (editUser) {
    return `<div class="modal"><div class="modal-box"><h2>Sửa tài khoản</h2>
      <div class="tiny muted">${esc(editUser.employee_code || editUser.user_id)} · ${esc(editUser.role)}</div>
      <form id="edit-user-form">
        <div class="field"><span>Họ tên</span><input name="displayName" value="${esc(editUser.display_name)}" required /></div>
        ${profile?.role === "ROOT" && editUser.role !== "PICKER" ? `<div class="field" style="margin-top:10px"><span>Quyền tài khoản · chỉ ROOT được thay đổi</span><select name="role"><option value="REPORTER" ${editUser.role === "REPORTER" ? "selected" : ""}>Người xử lý báo hàng</option><option value="OBPP_COORDINATOR" ${editUser.role === "OBPP_COORDINATOR" ? "selected" : ""}>Điều phối Pick Pack</option><option value="PICKPACK_ADMIN" ${editUser.role === "PICKPACK_ADMIN" ? "selected" : ""}>Quản trị Pick Pack</option><option value="ADMIN" ${editUser.role === "ADMIN" ? "selected" : ""}>Quản trị Invent</option></select></div>` : ""}
        <div class="field" style="margin-top:10px"><span>Email đăng ký${editUser.role === "ADMIN" || editUser.role === "PICKPACK_ADMIN" ? " · bắt buộc với tài khoản quản trị" : ""}</span><input name="authEmail" type="email" value="${esc(editUser.auth_email || "")}" /></div>
        <div class="field" style="margin-top:10px"><span>Trạng thái</span><select name="status"><option value="ACTIVE" ${editUser.status === "ACTIVE" ? "selected" : ""}>ACTIVE</option><option value="DISABLED" ${editUser.status === "DISABLED" ? "selected" : ""}>DISABLED</option></select></div>
        <div class="modal-actions"><button type="button" class="btn secondary" id="cancel-user-modal">Huỷ</button><button class="btn">Lưu</button></div>
      </form>
    </div></div>`;
  }
  if (passwordUser) {
    return `<div class="modal"><div class="modal-box"><h2>Đổi mật khẩu</h2>
      <div class="tiny muted">${esc(passwordUser.employee_code || passwordUser.user_id)} · ${esc(passwordUser.display_name)}</div>
      <form id="password-user-form">
        <div class="field"><span>Mật khẩu mới</span><input name="password" type="password" autocomplete="new-password" required /></div>
        <div class="modal-actions"><button type="button" class="btn secondary" id="cancel-user-modal">Huỷ</button><button class="btn">Xác nhận đổi</button></div>
      </form>
    </div></div>`;
  }
  return "";
}

function render(): void {
  if (!profile) return renderLogin();
  const started = performance.now();
  const snapshot = captureUiContext();
  renderShell(activeContent());
  bindSection();
  restoreUiContext(snapshot);
  scheduleCorrectionExpiry();
  runtimeLogMetric("RENDER", "full_shell", {
    section: activeSection,
    dom_nodes: app.querySelectorAll("*").length,
    queue_rows: queueRows.length,
  }, performance.now() - started);
}

function invalidateRecentViewCache(): void {
  recentViewCache.clear();
  recentViewCacheEpoch += 1;
}

function recentPageKey(): string {
  return [recentFilter, recentFrom, recentTo].join("|");
}

function filterOperationalSkuRows(): void {
  if (activeSection !== "results" && activeSection !== "overdue") return;
  const suffix = opsSkuSuffix.length >= 3 ? opsSkuSuffix : "";
  let shown = 0;
  document.querySelectorAll<HTMLTableRowElement>("[data-ops-sku-row]").forEach((row) => {
    const matches = !suffix || (row.dataset.opsSkuRow || "").endsWith(suffix);
    row.style.display = matches ? "" : "none";
    if (matches && row.hasAttribute("data-ops-sku-primary")) shown += 1;
  });
  const empty = document.querySelector<HTMLTableRowElement>("#ops-sku-no-match");
  if (empty) empty.style.display = suffix && shown === 0 ? "" : "none";
  const count = document.querySelector<HTMLElement>("[data-ops-visible-count]");
  if (count) count.textContent = shown.toLocaleString("vi-VN");
}

function renderOperationalTabs(current: "operations" | "overdue" | "results"): string {
  // Five tabs share existing counters; suffix only applies to the active tab.
  const skipBreakdown = `Tổng ${resultTabBadgeCounts.SKIP_ALLOWED}: Tự động ${resultTabAutoSkipCount} - Nhân sự ${Math.max(0, resultTabBadgeCounts.SKIP_ALLOWED - resultTabAutoSkipCount)}`;
  const outcomeTab = (status: "HAS_STOCK" | "SKIP_ALLOWED" | "CLOSED", label: string) =>
    `<button type="button" class="workspace-tab ${current === "results" && recentFilter === status ? "active" : ""}" data-workspace-result-filter="${status}" aria-selected="${current === "results" && recentFilter === status}"${status === "SKIP_ALLOWED" ? ` title="${esc(skipBreakdown)}"` : ""}>${label} <b data-workspace-count="${status}">${resultTabBadgeCounts[status]}</b></button>`;
  const range = current === "results" ? `<div id="recent-range-form" class="d173-result-range">
    <label>Ngày <input type="date" id="recent-day" aria-label="Chọn ngày kết quả báo hàng" value="${esc(recentFrom)}" max="${esc(dateDaysAgo(0))}" /></label>
  </div>` : "";
  return `<div class="d173-ops-toolbar">
    <div class="workspace-tabs" role="tablist" aria-label="Vận hành báo hàng">
      <button type="button" class="workspace-tab ${current === "operations" ? "active" : ""}" data-workspace-section="operations" aria-selected="${current === "operations"}">Đang xử lý <b data-workspace-count="operations">${queueBadgeCount}</b></button>
      <button type="button" class="workspace-tab ${current === "overdue" ? "active" : ""}" data-workspace-section="overdue" aria-selected="${current === "overdue"}">Quá hạn <b data-workspace-count="overdue">${overdueBadgeCount}</b></button>
      ${outcomeTab("HAS_STOCK", "Đã có hàng")}
      ${outcomeTab("SKIP_ALLOWED", "Cho phép skip")}
      ${outcomeTab("CLOSED", "Picker đã thu hồi")}
    </div>
    <div class="d173-ops-toolbar-right">
      ${range}
      <input id="ops-sku-suffix" aria-label="Tìm SKU theo các chữ số cuối" placeholder="Tìm SKU tối thiểu 3 chữ số cuối" inputmode="numeric" autocomplete="off" maxlength="32" value="${esc(opsSkuSuffix)}" />
    </div>
  </div>`;
}

function syncOperationalTabBadges(): void {
  const operations = document.querySelector<HTMLElement>('[data-workspace-count="operations"]');
  const overdue = document.querySelector<HTMLElement>('[data-workspace-count="overdue"]');
  if (operations) operations.textContent = String(queueBadgeCount);
  if (overdue) overdue.textContent = String(overdueBadgeCount);
  for (const status of ["HAS_STOCK", "SKIP_ALLOWED", "CLOSED"] as const) {
    const badge = document.querySelector<HTMLElement>(`[data-workspace-count="${status}"]`);
    if (badge) badge.textContent = String(resultTabBadgeCounts[status]);
  }
}

function filteredQueueRows(): ReporterBatch[] {
  return queueRows.filter((row) =>
    (queueFilter === "ALL" || liveQueueTiming(row).state === queueFilter) &&
    (opsSkuSuffix.length < 3 || row.sku.endsWith(opsSkuSuffix))
  );
}

function pickerDetailMarkup(batchId: string, details: BatchPickerTicket[] | undefined, forceVisible = false): string {
  if (!forceVisible && !expandedBatchDetails.has(batchId)) return "";
  if (!details) return `<div class="detail picker-detail-panel"><div class="picker-detail-title"><strong>Picker ảnh hưởng</strong></div><div class="picker-detail-loading">Đang tải danh sách Picker...</div></div>`;
  return `<div class="detail picker-detail-panel"><div class="picker-detail-title"><strong>Picker ảnh hưởng</strong><span>${details.length.toLocaleString("vi-VN")} người</span></div><div class="picker-detail-list">${details.map((item) => `
    <div class="picker-detail-row">
      <strong>${esc(item.picker_employee_code)}</strong>
      <strong class="picker-display-name">${esc(item.picker_display_name || "—")}</strong>
      <time><strong>${esc(fmt(item.reported_at))}</strong></time>
      <span class="picker-timeout-state">${item.auto_skip_allowed_at ? "Đã được hệ thống cho phép bỏ qua" : item.auto_skip_deadline_at ? `Tự động bỏ qua lúc ${esc(fmt(item.auto_skip_deadline_at))}` : ""}</span>
    </div>`).join("") || `<div class="picker-detail-loading">Không có Picker đang bị ảnh hưởng.</div>`}</div></div>`;
}

function renderFastDetail(selected: ReporterBatch | null): string {
  if (!selected) return `<div class="fast-empty"><strong>Không có SKU trong nhóm đang chọn</strong><span>Chọn nhóm khác để tiếp tục theo dõi.</span></div>`;
  const timing = liveQueueTiming(selected);
  const pendingResolution = pendingReporterResolutions.get(selected.batch_id) || null;
  return `<div class="fast-detail-head"><div><span>SKU đang xử lý</span><h3>${esc(selected.sku)}</h3></div><b class="fast-status ${timing.state === "ESCALATED" ? "danger" : timing.state === "WARNING" ? "open" : "work"}">${esc(slaLabel(timing.state))}</b></div>
    <div class="fast-detail-name">${esc(selected.product_name)}</div>
    <dl class="fast-facts">
      <div><dt>Picker bị ảnh hưởng</dt><dd>${Number(selected.affected_picker_count)}</dd></div>
      <div><dt>Thời gian chờ</dt><dd data-wait-batch="${esc(selected.batch_id)}">${timing.waiting} phút</dd></div>
      <div><dt>Thời điểm báo đầu tiên</dt><dd>${esc(fmt(selected.first_report_at))}</dd></div>
      <div><dt>Báo gần nhất</dt><dd>${esc(fmt(selected.last_report_at || selected.first_report_at))}</dd></div>
      <div><dt>Tự động cho phép bỏ qua</dt><dd>${selected.auto_skip_enabled ? (selected.auto_skip_at ? esc(fmt(selected.auto_skip_at)) : "Chỉ áp dụng báo mới") : "Đang tắt"}</dd></div>
    </dl>
    ${selected.previous_batch_id ? `<div class="fast-warning">SKU này đã phát sinh lại sau lần xử lý trước.</div>` : ""}
    ${pendingResolution ? `<div class="fast-action-pending" role="status">Đang gửi xác nhận ${pendingResolution === "HAS_STOCK" ? "Có hàng" : "Bỏ qua"}…</div>` : ""}
    ${roleCanResolve() ? `<div class="fast-actions"><button class="primary" data-resolve="HAS_STOCK" data-batch="${esc(selected.batch_id)}" ${pendingResolution ? "disabled" : ""}>ĐÃ CÓ HÀNG</button><button class="danger" data-skip-batch="${esc(selected.batch_id)}" ${pendingResolution ? "disabled" : ""}>CHO PHÉP BỎ QUA</button></div>` : `<div class="fast-action-pending" role="status">Chế độ chỉ xem · Quản trị Pick Pack không xử lý kết quả Báo hàng.</div>`}
    ${pickerDetailMarkup(selected.batch_id, batchDetails.get(selected.batch_id), true)}`;
}

function refreshFastDetailOnly(): void {
  if (activeSection !== "operations") return;
  const detail = document.querySelector<HTMLElement>("#fastDetail");
  if (!detail) return;
  const started = performance.now();
  const selected = queueRows.find((row) => row.batch_id === selectedBatchId) || null;
  detail.innerHTML = renderFastDetail(selected);
  bindReporterActionButtons(detail);
  runtimeLogMetric("RENDER", "reporter_detail_only", {
    selected_batch: selected?.batch_id || null,
    picker_detail_loaded: selected ? batchDetails.has(selected.batch_id) : false,
  }, performance.now() - started);
}

function prefetchBatchDetails(batchId: string): void {
  if (!batchId || batchDetails.has(batchId) || batchDetailLoads.has(batchId)) return;
  batchDetailLoads.add(batchId);
  void getReporterBatchTickets(batchId)
    .then((result) => {
      batchDetails.set(batchId, result.items);
      if (activeSection === "operations" && selectedBatchId === batchId) refreshFastDetailOnly();
      if (activeSection === "results" && expandedRecentPickerBatches.has(batchId)) patchActiveSection(true);
    })
    .catch((error) => runtimeLogEvent(`Không tải được danh sách Picker: ${error instanceof Error ? error.message : "unknown"}`, "ERROR"))
    .finally(() => batchDetailLoads.delete(batchId));
}

function renderOperations(): string {
  const visibleRows = filteredQueueRows();
  let selected = visibleRows.find((row) => row.batch_id === selectedBatchId) || null;
  if (!selected && visibleRows.length) {
    selected = visibleRows[0];
    selectedBatchId = selected.batch_id;
  }
  const warningCount = queueRows.filter((row) => liveQueueTiming(row).state === "WARNING").length;
  const overdueCount = queueRows.filter((row) => liveQueueTiming(row).state === "ESCALATED").length;
  const affected = queueRows.reduce((sum, row) => sum + Number(row.affected_picker_count || 0), 0);
  return `<section id="fastEvents" class="fast-events ops-business-workspace">
    ${skuDayBanner()}
    ${renderOperationalTabs("operations")}
    <section class="business-summary-grid queue-summary-grid">
      <button type="button" class="business-summary-card summary-filter-card primary ${queueFilter === "ALL" ? "active" : ""}" data-queue-filter="ALL"><span>SKU đang chờ xử lý</span><strong>${queueRows.length.toLocaleString("vi-VN")}</strong><small>${affected.toLocaleString("vi-VN")} Picker đang bị ảnh hưởng</small></button>
      <button type="button" class="business-summary-card summary-filter-card warning ${queueFilter === "WARNING" ? "active" : ""}" data-queue-filter="WARNING"><span>Sắp quá thời gian</span><strong>${warningCount.toLocaleString("vi-VN")}</strong></button>
      <button type="button" class="business-summary-card summary-filter-card danger ${queueFilter === "ESCALATED" ? "active" : ""}" data-queue-filter="ESCALATED"><span>Đã quá thời gian</span><strong>${overdueCount.toLocaleString("vi-VN")}</strong></button>
    </section>
    <div class="fast-workspace">
      <div class="fast-list" id="fastList" aria-live="polite">
        ${visibleRows.length ? visibleRows.map((row) => {
          const rowTiming = liveQueueTiming(row);
          const tone = rowTiming.state === "ESCALATED" ? "danger" : rowTiming.state === "WARNING" ? "open" : "work";
          return `<button class="fast-issue-row ${selected?.batch_id === row.batch_id ? "selected" : ""}" data-select-batch="${esc(row.batch_id)}">
            <span class="fast-sku">${esc(row.sku)}</span>
            <span class="fast-product">${esc(row.product_name)}</span>
            <span class="fast-meta"><b class="fast-status ${tone}">${esc(slaLabel(rowTiming.state))}</b><em>${Number(row.affected_picker_count)} Picker</em><em>Chờ ${rowTiming.waiting} phút</em></span>
          </button>`;
        }).join("") : `<div class="fast-empty-row">${queueFilter === "ALL" ? "Hiện không có SKU chờ xử lý." : "Không có SKU trong nhóm này."}</div>`}
      </div>
      <aside class="fast-detail" id="fastDetail">${renderFastDetail(selected)}</aside>
    </div>
  </section>`;
}

function liveQueueTiming(row: ReporterBatch): { waiting: number; state: SlaState } {
  const now = Date.now() + queueServerOffsetMs;
  const first = Date.parse(row.first_report_at);
  const waiting = Number.isFinite(first) ? Math.max(0, Math.floor((now - first) / 60_000)) : Number(row.waiting_minutes || 0);
  const escalation = row.escalation_at ? Date.parse(row.escalation_at) : NaN;
  const warning = row.warning_at ? Date.parse(row.warning_at) : NaN;
  const state: SlaState = Number.isFinite(escalation) && now >= escalation
    ? "ESCALATED"
    : Number.isFinite(warning) && now >= warning
      ? "WARNING"
      : row.sla_state === "UNCONFIGURED"
        ? "UNCONFIGURED"
        : "NORMAL";
  return { waiting, state };
}

function renderOperationRow(row: ReporterBatch): string {
  const timing = liveQueueTiming(row);
  const sla_state = timing.state;
  const recurrence = row.previous_batch_id ? `<span class="badge">Tái phát${row.recurrence_minutes != null ? ` · ${Math.round(row.recurrence_minutes / 60)}h` : ""}</span>` : "";
  const details = batchDetails.get(row.batch_id);
  return `<article class="operation-row ${sla_state === "ESCALATED" ? "escalated" : sla_state === "WARNING" ? "warning" : ""}" data-operation-batch="${esc(row.batch_id)}">
    <div><div class="sku-code">${esc(row.sku)}</div><div class="product-name">${esc(row.product_name)}</div></div>
    <div><div class="operation-count">${Number(row.affected_picker_count)} Picker</div><div class="tiny muted">Báo gần nhất ${esc(fmt(row.last_report_at || row.first_report_at))}</div></div>
    <div class="operation-meta"><span data-wait-batch="${esc(row.batch_id)}">${timing.waiting} phút</span><span data-sla-batch="${esc(row.batch_id)}" class="badge ${sla_state === "ESCALATED" ? "escalated" : sla_state === "WARNING" ? "warning" : sla_state === "NORMAL" ? "ok" : ""}">${esc(slaLabel(sla_state))}</span>${recurrence}<span>Báo đầu ${esc(fmt(row.first_report_at))}</span></div>
    <div class="operation-actions">${roleCanResolve() ? `<button class="btn success" data-resolve="HAS_STOCK" data-batch="${esc(row.batch_id)}">CÓ HÀNG</button><button class="btn danger" data-skip-batch="${esc(row.batch_id)}">CHO PHÉP BỎ QUA</button>` : ""}<button class="btn secondary" data-detail="${esc(row.batch_id)}">${expandedBatchDetails.has(row.batch_id) ? "Ẩn Picker" : "Picker"}</button></div>
    ${pickerDetailMarkup(row.batch_id, details)}
  </article>`;
}

// One-shot timer for the next visible expiry, not a timer per SKU and never
// a provider request. The existing server-side deadline remains authoritative.
let correctionExpiryTimer: number | null = null;

function scheduleCorrectionExpiry(): void {
  if (correctionExpiryTimer !== null) {
    window.clearTimeout(correctionExpiryTimer);
    correctionExpiryTimer = null;
  }
  if (activeSection !== "results") return;

  const now = Date.now() + queueServerOffsetMs;
  let nextExpiry = Number.POSITIVE_INFINITY;
  document.querySelectorAll<HTMLElement>("[data-correction-deadline]").forEach((actions) => {
    const expiry = Date.parse(actions.dataset.correctionDeadline || "");
    if (!Number.isFinite(expiry) || expiry <= now) {
      actions.style.display = "none";
    } else {
      nextExpiry = Math.min(nextExpiry, expiry);
    }
  });
  if (Number.isFinite(nextExpiry)) {
    const wait = Math.min(2_147_483_647, Math.max(1, nextExpiry - now + 20));
    correctionExpiryTimer = window.setTimeout(scheduleCorrectionExpiry, wait);
  }
}

function updateQueueClockDom(): void {
  if (activeSection !== "operations") return;
  for (const row of queueRows) {
    const timing = liveQueueTiming(row);
    const wait = document.querySelector<HTMLElement>(`[data-wait-batch="${CSS.escape(row.batch_id)}"]`);
    if (wait) wait.textContent = `${timing.waiting} phút`;
    const badge = document.querySelector<HTMLElement>(`[data-sla-batch="${CSS.escape(row.batch_id)}"]`);
    if (badge) {
      badge.textContent = slaLabel(timing.state);
      badge.className = `badge ${timing.state === "ESCALATED" ? "escalated" : timing.state === "WARNING" ? "warning" : timing.state === "NORMAL" ? "ok" : ""}`;
    }
    const card = document.querySelector<HTMLElement>(`[data-operation-batch="${CSS.escape(row.batch_id)}"]`);
    if (card) card.className = `operation-row ${timing.state === "ESCALATED" ? "escalated" : timing.state === "WARNING" ? "warning" : ""}`;
  }
}

function renderOverdue(): string {
  return `<section class="ops-route ops-business-workspace">
    ${skuDayBanner()}
    ${renderOperationalTabs("overdue")}
    <article class="ops-panel">
      <div class="ops-panel-title"><div><h3>SKU quá hạn</h3></div></div>
      ${!perPickerOverdueEnabled ? `<p class="muted">Tự động cho phép Skip theo từng Picker chưa được bật. Chưa có SKU quá hạn cần xử lý.</p>` : ""}
      <div class="table-wrap"><table><thead><tr><th>SKU / Sản phẩm</th><th>Picker quá hạn</th><th>Picker còn chờ</th><th>Quá hạn đầu tiên</th><th>Thao tác</th></tr></thead><tbody>
        ${overdueRows.map((row) => `<tr data-ops-sku-row="${esc(row.sku)}" data-ops-sku-primary="1">
          <td><strong>${esc(row.sku)}</strong><div class="tiny muted">${esc(row.product_name)}</div></td>
          <td><span class="badge warning">${Number(row.overdue_picker_count || 0)} Picker</span></td>
          <td>${Number(row.waiting_picker_count || 0)} Picker</td>
          <td>${esc(fmt(row.first_overdue_at))}${Number(row.reminder_level || 0) >= 30 ?
            `<div class="badge danger" style="margin-top:6px">CẢNH BÁO ${Number(row.reminder_level || 0) >= 60 ? "LẦN 2 · 60 PHÚT" : "NGHIÊM TRỌNG · 30 PHÚT"}</div>` : ""}</td>
          <td>${roleCanResolve() ? `<div class="user-row-actions"><button class="btn success small" data-overdue-resolve="HAS_STOCK" data-batch="${esc(row.batch_id)}">ĐÃ CÓ HÀNG</button><button class="btn danger small" data-overdue-resolve="SKIP_ALLOWED" data-batch="${esc(row.batch_id)}">CHO PHÉP SKIP</button></div>` : "Chỉ xem"}</td>
        </tr>`).join("") || `<tr><td colspan="5" class="empty">Hiện không có SKU quá hạn.</td></tr>`}
        ${overdueRows.length ? `<tr id="ops-sku-no-match" style="display:none"><td colspan="5" class="empty">Không có SKU phù hợp.</td></tr>` : ""}
      </tbody></table></div>
    </article>
  </section>`;
}

function resultPickerMarkup(batchId: string): string {
  const details = batchDetails.get(batchId);
  if (!details) return '<div class="d173-result-picker-loading">Đang tải Picker đã báo trong đợt này…</div>';
  return `<div class="d173-result-picker-list">
    ${details.length ? details.map((item) => `<div class="d173-result-picker">
      <span>${esc(item.picker_employee_code)}</span>
      <span>${esc(item.picker_display_name || "Chưa có họ tên")}</span>
      <time>${esc(fmt(item.reported_at))}</time>
    </div>`).join("") : "<span>Không có bản ghi picker trong đợt này.</span>"}
  </div>`;
}

function renderResults(): string {
  const loaded = recentLoadedViewKey === recentPageKey();
  const waitingForResults = !loaded && !recentLoadError;
  const visible = loaded ? recentRows : [];
  const showFirstReport = recentFilter === "HAS_STOCK" || recentFilter === "SKIP_ALLOWED";
  const withdrawnOnly = recentFilter === "CLOSED";
  const columnCount = withdrawnOnly ? 3 : 9;
  return `<section class="ops-route ops-business-workspace">
    ${skuDayBanner()}
    ${renderOperationalTabs("results")}
    <article class="ops-panel">
      <div class="table-wrap result-audit-table"><table><thead>${withdrawnOnly
        ? "<tr><th>SKU / Sản phẩm</th><th>Picker thu hồi</th><th>Thời điểm thu hồi</th></tr>"
        : '<tr><th>SKU / Sản phẩm</th><th>Kết quả</th><th>Nguồn xử lý</th><th>Người xử lý</th><th>Picker ảnh hưởng</th><th>Thời gian báo hàng đầu tiên</th><th>Thời điểm xử lý</th><th>Phát sinh lại</th><th>Thao tác</th></tr>'}</thead><tbody>
        ${visible.map((row) => { const correctionEnd = Date.parse(row.correction_deadline_at || "");
          const canCorrect = roleCanResolve() &&
            (row.status === "HAS_STOCK" || row.status === "SKIP_ALLOWED") &&
            row.correction_allowed === true &&
            Number.isFinite(correctionEnd) &&
            correctionEnd > Date.now() + queueServerOffsetMs; const source = row.status === "CLOSED" ? "Picker tự thu hồi" : resolutionSourceLabel(row.resolution_source); const actor = row.status === "CLOSED"
            ? [row.withdrawn_picker_employee_code, row.withdrawn_picker_display_name].filter(Boolean).join(" - ") || "—"
            : resolutionActorLabel(row);
          if (withdrawnOnly) return `<tr data-ops-sku-row="${esc(row.sku)}" data-ops-sku-primary="1"><td><strong>${esc(row.sku)}</strong><div class="tiny muted">${esc(row.product_name)}</div></td><td><strong class="resolution-actor">${esc(actor)}</strong></td><td>${esc(fmt(row.withdrawn_picker_withdrawn_at || row.first_report_at))}</td></tr>`;
          const skipRowTone = row.status === "SKIP_ALLOWED"
            ? (row.resolution_source === "SYSTEM_TIMEOUT" || row.resolution_source === "SYSTEM_DAY_END" ? "d173-skip-auto" : "")
            : "";
          return `<tr class="${skipRowTone}" data-ops-sku-row="${esc(row.sku)}" data-ops-sku-primary="1" ${showFirstReport ? `data-recent-picker-batch="${esc(row.batch_id)}" tabindex="0" title="Nhấp đúp để xem Picker đã báo"` : ""}><td><strong>${esc(row.sku)}</strong><div class="tiny muted">${esc(row.product_name)}</div></td><td><span class="badge ${row.status === "HAS_STOCK" ? "ok" : row.status === "SKIP_ALLOWED" ? "skip" : "closed"}">${esc(statusLabel(row.status))}</span></td><td><span class="resolution-source ${row.resolution_source === "SYSTEM_DAY_END" ? "day-end" : row.resolution_source === "SYSTEM_TIMEOUT" ? "automatic" : "human"}">${esc(source)}</span></td><td><strong class="resolution-actor">${esc(actor)}</strong></td><td>${Number(row.affected_picker_count)}</td>${showFirstReport ? `<td>${esc(fmt(row.first_report_at))}</td>` : ""}<td>${esc(fmt(row.status === "CLOSED" ? row.withdrawn_picker_withdrawn_at || row.first_report_at : row.resolved_at || row.first_report_at))}</td><td>${row.previous_batch_id ? `<span class="badge warning">Có</span>` : "Không"}</td><td>${canCorrect ? `<div class="user-row-actions" data-correction-deadline="${esc(row.correction_deadline_at || "")}"><button class="btn secondary small" data-correct="${esc(row.batch_id)}" data-correct-target="PENDING" data-correct-version="${Number(row.version || 0)}">Sửa - Đang xử lý</button><button class="btn ${row.status === "SKIP_ALLOWED" ? "success" : "danger"} small" data-correct="${esc(row.batch_id)}" data-correct-target="${row.status === "SKIP_ALLOWED" ? "HAS_STOCK" : "SKIP_ALLOWED"}" data-correct-version="${Number(row.version || 0)}">Sửa - ${row.status === "SKIP_ALLOWED" ? "Đã có hàng" : "Cho phép Skip"}</button></div>` : "—"}</td></tr>
          ${showFirstReport && expandedRecentPickerBatches.has(row.batch_id) ? `<tr class="d173-picker-detail-tr" data-ops-sku-row="${esc(row.sku)}"><td colspan="${columnCount}">${resultPickerMarkup(row.batch_id)}</td></tr>` : ""}`; }).join("") || `<tr><td colspan="${columnCount}" class="empty">${waitingForResults ? "Đang tải toàn bộ dữ liệu trong ngày…" : recentLoadError || "Chưa có kết quả trong ngày đã chọn."}</td></tr>`}
      ${!waitingForResults && recentRows.length ? `<tr id="ops-sku-no-match" style="display:none"><td colspan="${columnCount}" class="empty">Không có SKU phù hợp.</td></tr>` : ""}
      </tbody></table></div>
    </article>
  </section>`;
}

function renderPicker(): string {
  const reports = pickerReports;
  const pageFrom = pickerReportTotal ? pickerReportOffset + 1 : 0;
  const pageTo = Math.min(pickerReportTotal, pickerReportOffset + pickerReports.length);
  return `<section class="picker-workspace"><div class="page-head"><div><h1>Báo SKU hết hàng</h1></div></div>
    ${skuDayBanner()}
    <div class="card"><input id="picker-sku-input" class="sku-input picker-input" placeholder="Nhập / quét SKU" value="${esc(pickerQuery)}" autocomplete="off" />
      ${pickerSuggestions.length ? `<div class="suggestions">${pickerSuggestions.slice(0, 12).map((item) => `<button class="suggestion" data-pick-sku="${esc(item.sku)}"><strong>${esc(item.sku)}</strong> · ${esc(item.product_name)}</button>`).join("")}</div>` : ""}
      <div class="selected-sku">${pickerSelected ? `<strong>${esc(pickerSelected.sku)}</strong><span>${esc(pickerSelected.product_name)}</span>` : `<span>Chưa chọn SKU hợp lệ</span>`}</div>
      <button id="picker-report" class="btn report-button" ${!pickerSelected || !skuDayReady() || !onlineForMutation() || busy ? "disabled" : ""}>BÁO HẾT HÀNG</button>
      ${!onlineForMutation() ? `<div class="notice warning">Cần kết nối mạng để báo hàng. Hệ thống không có chế độ offline.</div>` : ""}
    </div>
    <div class="page-head"><div><h1 style="font-size:18px">BÁO HÔM NAY & CHƯA XỬ LÝ</h1><p class="tiny muted">Hôm nay và báo cũ chưa hoàn tất</p></div></div>
    <div class="history-list">${reports.length ? reports.map((row) => { const effectiveStatus = row.resolution === "SKIP_ALLOWED" ? "SKIP_ALLOWED" : row.batch_status || row.status; const state = effectiveStatus === "HAS_STOCK" ? "ok" : effectiveStatus === "SKIP_ALLOWED" ? "skip" : row.status === "WITHDRAWN" || effectiveStatus === "CLOSED" ? "closed" : "pending"; const canWithdraw = row.status === "OPEN" && !row.auto_skip_allowed_at && Date.now() <= Date.parse(row.withdraw_deadline_at); return `<article class="history-card ${state}"><div><strong>${esc(row.sku)}</strong><div class="product-name">${esc(row.product_name)}</div><div class="tiny muted">${esc(fmt(row.reported_at))} · ${esc(statusLabel(effectiveStatus))}${["SYSTEM_TIMEOUT","SYSTEM_DAY_END"].includes(String(row.resolution_source || "")) ? " · Hệ thống tự động do quá hạn" : ""}${row.result_event_id && !row.acknowledged_at ? " · Chưa xác nhận kết quả" : ""}</div>${row.auto_skip_deadline_at && !row.auto_skip_allowed_at ? `<div class="tiny muted">Mốc tự động: ${esc(fmt(row.auto_skip_deadline_at))}</div>` : ""}</div>${canWithdraw ? `<button class="btn secondary small" data-withdraw="${esc(row.ticket_id)}">Thu hồi</button>` : ""}</article>`; }).join("") : `<div class="card empty">Không có báo hàng phù hợp.</div>`}</div>
    <div class="user-pagination"><span>Hiển thị ${pageFrom.toLocaleString("vi-VN")}–${pageTo.toLocaleString("vi-VN")} / ${pickerReportTotal.toLocaleString("vi-VN")}</span><div><button class="secondary" id="picker-history-prev" ${pickerReportOffset <= 0 ? "disabled" : ""}>Trang trước</button><button class="secondary" id="picker-history-next" ${pickerReportOffset + PICKER_REPORT_PAGE_SIZE >= pickerReportTotal ? "disabled" : ""}>Trang sau</button></div></div>
  </section>`;
}

function renderSku(): string {
  const wb = pendingWorkbook;
  const catalogCount = skuCatalogInfo?.count ?? 0;
  const pageFrom = skuAdminTotal ? skuAdminOffset + 1 : 0;
  const pageTo = Math.min(skuAdminTotal, skuAdminOffset + skuAdminItems.length);
  // max_updated_at is the last catalog mutation, NOT an Agent sync receipt.
  const updatedAt = skuCatalogInfo?.max_updated_at ? fmt(skuCatalogInfo.max_updated_at) : "Chưa có dữ liệu";
  const version = skuCatalogInfo?.version || "—";
  const todayReady = skuDayReady();
  const provenance = skuCatalogProvenance;
  const eventTitle = (event: SkuCatalogProvenanceEvent): string => {
    if (event.source === "WEB") return event.mode === "FULL" ? "Web · Thay toàn bộ" : "Web · Nhập Excel (PATCH)";
    return event.mode === "FULL" ? "Agent · Đồng bộ FULL" : "Agent · Đồng bộ DELTA";
  };
  const eventResult = (event: SkuCatalogProvenanceEvent): string =>
    `+${event.created.toLocaleString("vi-VN")} mới · ${event.updated.toLocaleString("vi-VN")} thay đổi · ${event.hidden.toLocaleString("vi-VN")} ẩn · ${event.unchanged.toLocaleString("vi-VN")} giữ nguyên`;
  const latestEvent = (label: string, event: SkuCatalogProvenanceEvent | null | undefined): string =>
    `<div class="sku-provenance-item">
      <span>${esc(label)}</span>
      <strong>${event ? esc(fmt(event.at)) : "Chưa có biên nhận"}</strong>
      <small>${event ? esc(event.actor + " · " + eventResult(event)) : "Chưa xác định nguồn"}</small>
    </div>`;
  const eventRows = provenance?.recent || [];
  const history = skuProvenanceUnavailable
    ? '<p class="notice warning">Chưa đọc được lịch sử có xác thực nguồn. Dữ liệu danh mục vẫn sử dụng bình thường; thử tải lại trang.</p>'
    : eventRows.length
      ? `<div class="table-wrap sku-events-scroll"><table><thead><tr>
          <th>Thời gian</th><th>Nguồn / loại</th><th>Người thực hiện</th><th>Kết quả ghi nhận</th>
        </tr></thead><tbody>${eventRows.map(event => `<tr>
          <td>${esc(fmt(event.at))}</td>
          <td><strong>${esc(eventTitle(event))}</strong><small>${esc(event.note)}</small></td>
          <td>${esc(event.actor)}</td>
          <td>${esc(eventResult(event))}</td>
        </tr>`).join("")}</tbody></table></div>`
      : '<p class="ops-note">Chưa ghi nhận cập nhật thành công.</p>';
  return `<section class="ops-route sku-workspace">
    <section class="business-summary-grid sku-kpi-grid">
      <article class="business-summary-card primary"><span>SKU đang hiệu lực</span><strong>${catalogCount.toLocaleString("vi-VN")}</strong></article>
      <article class="business-summary-card ${todayReady ? "good" : "warning"}"><span>Danh mục hôm nay</span><strong class="sku-summary-time">${esc(skuCatalogInfo?.sku_day_vn || "—")}</strong><small>${todayReady ? "Đã có FULL xác nhận cho ngày này" : "Chưa có FULL hợp lệ cho hôm nay"}</small></article>
      <article class="business-summary-card"><span>Thay đổi danh mục gần nhất</span><strong class="sku-summary-time">${esc(updatedAt)}</strong></article>
    </section>
    ${!todayReady ? `<p class="notice warning">${esc(skuCatalogInfo?.sku_day_warning || "Chưa xác nhận danh mục SKU hôm nay.")}</p>` : ""}
    <details id="sku-import-details" class="ops-panel sku-import-details" ${skuExcelExpanded || wb ? "open" : ""}>
      <summary><strong>Cập nhật danh mục từ Excel</strong></summary>
      <div class="sku-import-inner">
        <p class="ops-note">SKU trùng tên cần xác nhận; Khu vực để trống sẽ giữ vị trí cũ.</p>
        <div class="ops-form-grid"><label class="span">Chọn file Excel .xlsx<input id="sku-file" type="file" accept=".xlsx"/></label></div>
        <label class="ops-note"><input type="checkbox" id="sku-full-replace" ${skuImportFullReplace ? "checked" : ""} ${profile?.role !== "ROOT" && profile?.role !== "ADMIN" ? "disabled" : ""}/> Thay toàn bộ danh mục SKU hiệu lực: SKU không có trong file sẽ bị ẩn, không xóa SKU hoặc lịch sử. Mặc định không bật (PATCH).</label>
        ${skuImportProgress ? `<div class="message">${esc(skuImportProgress)}</div>` : '<div class="ops-note">Chưa xác nhận thì không ghi dữ liệu.</div>'}
        ${wb ? `<section class="ops-status-strip"><span><b>${wb.total_data_rows.toLocaleString("vi-VN")}</b> dòng dữ liệu</span><span><b>${wb.items.length.toLocaleString("vi-VN")}</b> SKU hợp lệ</span><span><b>${wb.conflicts.length}</b> xung đột</span></section>` : ""}
        ${wb && !wb.conflicts.length ? `<div class="ops-form-actions"><button class="primary" id="apply-sku-import" ${busy ? "disabled" : ""}>Kiểm tra & cập nhật danh mục SKU</button></div>` : ""}
      </div>
    </details>
    <article class="ops-panel sku-provenance-panel">
      <div class="ops-panel-title"><div><h3>Nhật ký cập nhật theo nguồn</h3></div></div>
      <div class="sku-provenance-grid">
        ${latestEvent("Web nhập Excel gần nhất", provenance?.latest_web)}
        ${latestEvent("Agent FULL gần nhất", provenance?.latest_agent_full)}
        ${latestEvent("Agent DELTA gần nhất", provenance?.latest_agent_delta)}
      </div>
      ${history}
      <details class="sku-tech-details"><summary>Chi tiết kỹ thuật danh mục</summary>
        <div>Phiên bản: <code>${esc(version)}</code></div>
        <div>Ngày FULL có hiệu lực: ${esc(skuCatalogInfo?.sku_day_last_full || "Chưa ghi nhận")}</div>
      </details>
    </article>
    <article class="ops-panel sku-search-panel">
      <div class="ops-panel-title"><div><h3>Tra cứu danh mục hiện tại</h3></div></div>
      <form id="sku-admin-search-form" class="sku-admin-search">
        <input name="query" value="${esc(skuAdminQuery)}" placeholder="Nhập SKU hoặc tên sản phẩm" autocomplete="off"/>
        <button class="secondary">Tìm kiếm</button>
        <button class="secondary" type="button" id="sku-admin-clear" ${skuAdminQuery ? "" : "disabled"}>Xóa lọc</button>
      </form>
      <div class="table-wrap sku-catalog-table"><table><thead><tr><th>SKU</th><th>Tên sản phẩm</th><th>Khu vực</th><th>Cập nhật dữ liệu</th></tr></thead><tbody>
        ${skuAdminItems.length ? skuAdminItems.map(item => `<tr><td><strong>${esc(item.sku)}</strong></td><td>${esc(item.product_name)}</td><td>${esc(item.area || "Chưa xác định")}</td><td>${item.updated_at ? esc(fmt(item.updated_at)) : "—"}</td></tr>`).join("") : '<tr><td colspan="4" class="ops-empty-cell">Không có SKU phù hợp.</td></tr>'}
      </tbody></table></div>
      <div class="user-pagination sku-pagination"><span>Hiển thị ${pageFrom.toLocaleString("vi-VN")}–${pageTo.toLocaleString("vi-VN")} / ${skuAdminTotal.toLocaleString("vi-VN")} SKU${skuAdminQuery ? " phù hợp" : ""}</span><div><button class="secondary" id="sku-prev" ${skuAdminOffset <= 0 ? "disabled" : ""}>Trang trước</button><button class="secondary" id="sku-next" ${skuAdminOffset + SKU_PAGE_SIZE >= skuAdminTotal ? "disabled" : ""}>Trang sau</button></div></div>
    </article>
    ${wb?.conflicts.length ? `<article class="ops-panel"><div class="ops-panel-title"><div><h3>Xử lý SKU trùng mã khác tên</h3></div></div><div class="ops-form-grid">${wb.conflicts.map(conflict => `<label class="span">${esc(conflict.sku)}<select data-sku-conflict="${esc(conflict.sku)}"><option value="">Chọn tên sản phẩm</option>${conflict.candidates.map(candidate => `<option value="${esc(candidate.product_name)}" ${skuConflictChoices.get(conflict.sku) === candidate.product_name ? "selected" : ""}>${esc(candidate.product_name)} · dòng ${candidate.rows.join(", ")}</option>`).join("")}</select></label>`).join("")}</div><div class="ops-form-actions"><button class="primary" id="apply-sku-import" ${busy ? "disabled" : ""}>Kiểm tra & cập nhật danh mục SKU</button></div></article>` : ""}
  </section>`;
}

function renderHr(): string {
  // Legacy deep link reuses the same People workflow; never renders a second tab system.
  usersView = profile?.role === "ADMIN" || profile?.role === "ROOT" ? "import" : "list";
  return renderUsers();
}

function canManageListedUser(user: ManagedUser): boolean {
  if (!profile || user.role === "ROOT") return false;
  if (profile.role === "ROOT") return ["ADMIN", "PICKPACK_ADMIN", "REPORTER", "OBPP_COORDINATOR", "PICKER"].includes(user.role);
  if (profile.role === "ADMIN") return ["REPORTER", "OBPP_COORDINATOR", "PICKER"].includes(user.role);
  if (profile.role === "PICKPACK_ADMIN") return user.role === "PICKER";
  return false;
}

function userSelectionLabel(): string {
  if (!allPickerSelection) return `${selectedUserIds.size.toLocaleString("vi-VN")} Picker đã chọn`;
  return excludedPickerIds.size
    ? `Tất cả Picker, trừ ${excludedPickerIds.size.toLocaleString("vi-VN")} đã bỏ chọn`
    : "Đã chọn tất cả Picker";
}

function renderUserBulkToolbar(canLifecyclePickerBulk: boolean): string {
  if (!usersBulkMode) return '<div class="user-selection-toolbar"><button type="button" class="secondary" id="users-enable-selection">Chọn tài khoản</button></div>';
  const pickerCount = allPickerSelection ? Math.max(0, (usersGlobalTargetCount || 0) - excludedPickerIds.size) : selectedUserIds.size;
  const managedCount = selectedManagedUserIds.size;
  const pickerActions = pickerCount > 0 ? '<div class="user-bulk-context"><b>' + pickerCount + ' Picker</b>' +
    '<details class="user-bulk-dropdown"><summary>Quyền Báo hàng</summary><div class="user-bulk-dropdown-menu">' +
      '<button type="button" class="secondary" data-picker-action="REPORTING_ENABLE">Bật Báo hàng</button>' +
      '<button type="button" class="secondary" data-picker-action="REPORTING_DISABLE">Tắt Báo hàng</button></div></details>' +
    (canLifecyclePickerBulk ? '<details class="user-bulk-dropdown"><summary>Trạng thái</summary><div class="user-bulk-dropdown-menu">' +
      '<button type="button" class="secondary" data-picker-action="ENABLE">Mở lại</button>' +
      '<button type="button" class="secondary" data-picker-action="DISABLE">Dừng hoạt động</button></div></details>' +
      '<details class="user-bulk-dropdown"><summary>Thao tác khác</summary><div class="user-bulk-dropdown-menu">' +
      '<button type="button" class="danger" data-picker-action="DELETE">Xóa Picker</button></div></details>' : '') + '</div>' : '';
  const managedActions = managedCount && profile?.role === "ROOT" && profile?.base_role === "ROOT"
    ? '<button class="danger" id="delete-selected-managed">Xóa ' + managedCount + ' tài khoản quản lý</button>' : '';
  return '<div class="user-bulk-bar user-bulk-contextual"><div class="user-bulk-select">' +
    '<button type="button" class="secondary" id="select-page-pickers">Chọn Picker trong danh sách</button>' +
    '<button type="button" class="secondary" id="select-all-global-pickers">Chọn toàn bộ Picker hệ thống</button>' +
    '<button type="button" class="secondary" id="users-exit-selection">Thoát chọn</button></div>' +
    pickerActions + managedActions + '<span id="user-selection-status">' + esc(
      managedCount ? managedCount + ' tài khoản quản lý đã chọn' :
      allPickerSelection ? pickerCount + ' Picker toàn hệ thống đã chọn' : pickerCount + ' Picker đã chọn trong danh sách'
    ) + '</span></div>';
}

function renderUsers(): string {
  const canCreateAdmin = profile?.role === "ROOT";
  const canCreateReporter = profile?.role === "ROOT" || profile?.role === "ADMIN";
  const canCreateManaged = canCreateAdmin || canCreateReporter;
  if ((usersView === "create" && !canCreateManaged) ||
      (["import", "contractors"].includes(usersView) && !["ADMIN", "PICKPACK_ADMIN", "ROOT"].includes(profile?.role || ""))) {
    usersView = "list";
  }
  const canLifecyclePickerBulk = profile?.role === "ADMIN" || profile?.role === "ROOT";

  const activeCount = managedUsers.filter((user) => user.status === "ACTIVE").length;
  const pickerCount = managedUsers.filter((user) => user.role === "PICKER").length;
  const reporterCount = managedUsers.filter((user) => user.role === "REPORTER").length;
  const hasVisiblePicker = managedUsers.some((user) => user.role === "PICKER");
  const visibleRoles = profile?.role === "PICKPACK_ADMIN" ? ["PICKER"] :
    profile?.role === "ADMIN" ? ["PICKER", "REPORTER", "OBPP_COORDINATOR"] : ["PICKER", "REPORTER", "OBPP_COORDINATOR", "PICKPACK_ADMIN", "ADMIN"];
  return `<section class="ops-route users-workspace">
    <div class="workspace-tabs users-mode-tabs" role="tablist" aria-label="Quản lý nhân sự">
      <button type="button" role="tab" class="workspace-tab ${usersView === "list" ? "active" : ""}" data-users-mode="list" aria-selected="${usersView === "list"}">Danh sách tài khoản</button>
      ${canCreateManaged ? `<button type="button" role="tab" class="workspace-tab ${usersView === "create" ? "active" : ""}" data-users-mode="create" aria-selected="${usersView === "create"}">Thêm tài khoản</button>` : ""}
      ${["ADMIN", "PICKPACK_ADMIN", "ROOT"].includes(profile?.role || "") ? `<button type="button" role="tab" class="workspace-tab ${usersView === "import" ? "active" : ""}" data-users-mode="import" aria-selected="${usersView === "import"}">Thêm Picker / Excel</button>` : ""}
      ${rolePickPackManage() ? `<button type="button" role="tab" class="workspace-tab ${usersView === "contractors" ? "active" : ""}" data-users-mode="contractors" aria-selected="${usersView === "contractors"}">Danh mục nhà thầu</button>` : ""}
    </div>
    <div class="users-list-summary" ${usersView === "list" ? "" : "hidden"}>
      <span><strong>${userTotal.toLocaleString("vi-VN")}</strong> tài khoản phù hợp</span>
      <span>${activeCount} đang hoạt động</span>
      <span>${pickerCount} Picker · ${reporterCount} người xử lý</span>
    </div>
    <div class="users-top-grid">
      <article class="ops-panel users-create-panel" ${usersView === "create" && canCreateManaged ? "" : "hidden"}>
        <div class="ops-panel-title"><h3>Tạo tài khoản</h3></div>
        ${canCreateManaged ? `<form id="create-user-form" class="users-form-grid users-create-form">
          <label>Mã nhân viên / tên đăng nhập<input name="username" autocomplete="off" required /></label>
          <label>Họ và tên<input name="displayName" autocomplete="off" required /></label>
          <label>Quyền sử dụng<select name="role"><option value="REPORTER">Người xử lý báo hàng</option><option value="OBPP_COORDINATOR">Điều phối Pick Pack</option>${canCreateAdmin ? `<option value="PICKPACK_ADMIN">Quản trị Pick Pack</option><option value="ADMIN">Quản trị Invent</option>` : ""}</select></label>
          <label>Email đăng ký<input name="authEmail" type="email" autocomplete="email" placeholder="Bắt buộc khi tạo Admin" /></label>
          <label>Mật khẩu khởi tạo<input name="password" type="password" autocomplete="new-password" required /></label>
          <div class="ops-form-actions"><button class="primary">Tạo tài khoản</button></div>
        </form>` : `<div class="ops-readonly">Thêm Picker mới qua Nguồn nhân sự và đồng bộ Picker.</div>`}
      </article>
      <article class="ops-panel users-filter-panel" ${usersView === "list" ? "" : "hidden"}>
        <div class="ops-panel-title"><div><h3>Tìm và lọc tài khoản</h3></div></div>
        <form id="user-filter-form" class="users-form-grid users-filter-form">
          <label class="span">Tìm kiếm<input name="query" value="${esc(userQuery)}" placeholder="Mã nhân viên / họ tên / nhà thầu / tài khoản" /></label>
          <label>Quyền<select name="role">${profile?.role === "PICKPACK_ADMIN" ? "" : '<option value="">Tất cả quyền</option>'}${visibleRoles.map((role) => `<option value="${role}" ${userRole === role ? "selected" : ""}>${esc(businessRoleLabel(role))}</option>`).join("")}</select></label>
          <label>Trạng thái<select name="status"><option value="">Tất cả trạng thái</option><option value="ACTIVE" ${userStatus === "ACTIVE" ? "selected" : ""}>Đang hoạt động</option><option value="DISABLED" ${userStatus === "DISABLED" ? "selected" : ""}>Đã dừng</option></select></label>
          <label>Báo hàng<select name="shortageReporting"><option value="">Tất cả</option><option value="ENABLED" ${userShortageReporting === "ENABLED" ? "selected" : ""}>Đang bật</option><option value="DISABLED" ${userShortageReporting === "DISABLED" ? "selected" : ""}>Đang tắt</option></select></label>
          <div class="ops-form-actions"><button class="secondary">Áp dụng bộ lọc</button></div>
        </form>
      </article>
    </div>
    ${usersView === "import" && ["ADMIN", "PICKPACK_ADMIN", "ROOT"].includes(profile?.role || "") ? renderHrWeb(hrWebRows, hrWebPreview, hrWebFilename, "", true, contractors.map((item) => item.name)) : ""}
    ${usersView === "contractors" ? `<article class="ops-panel contractor-catalog-panel">
      <div class="ops-panel-title"><div><h3>Danh mục nhà thầu</h3></div><span>${contractors.length} nhà thầu</span></div>
      <form id="contractor-create-form" class="contractor-create-form">
        <label>Thêm nhà thầu<input name="name" required maxlength="200" placeholder="Tên nhà thầu mới" autocomplete="off"/></label>
        <button class="primary" type="submit">Thêm</button>
      </form>
      <div class="table-wrap contractor-catalog-table"><table><thead><tr><th>Nhà thầu</th><th>Picker</th><th>Thao tác</th></tr></thead><tbody>
        ${contractors.map((item) => `<tr><td>${editingContractor === item.name ? `<form id="contractor-edit-form"><input name="name" value="${esc(item.name)}" required maxlength="200" aria-label="Tên nhà thầu mới"/></form>` : `<strong>${esc(item.name)}</strong>`}</td>
          <td>${item.picker_count.toLocaleString("vi-VN")}</td>
          <td>${editingContractor === item.name
            ? '<button class="secondary" type="submit" form="contractor-edit-form">Lưu</button> <button class="secondary" type="button" id="contractor-cancel-edit">Hủy</button>'
            : `<button type="button" class="secondary" data-contractor-edit="${esc(item.name)}" ${item.picker_count > 0 ? "disabled title='Đang có Picker thuộc nhà thầu'" : ""}>Sửa</button> <button type="button" class="secondary" data-contractor-delete="${esc(item.name)}" ${item.picker_count > 0 ? "disabled title='Đang có Picker thuộc nhà thầu'" : ""}>Xóa</button>`}
          </td></tr>`).join("") || '<tr><td colspan="3">Chưa có nhà thầu.</td></tr>'}
      </tbody></table></div>
      <p class="ops-note">Nhà thầu đang có Picker: không sửa/xóa. Có thể thêm từ Excel đã xác nhận.</p>
    </article>` : ""}
    <article class="ops-panel ops-users-panel" ${usersView === "list" ? "" : "hidden"}>
      <div class="ops-panel-title users-list-title"><strong>Danh sách tài khoản</strong><span>${userTotal.toLocaleString("vi-VN")} kết quả</span></div>
      ${renderUserBulkToolbar(canLifecyclePickerBulk)}
      <div class="table-wrap"><table class="ops-users-table"><thead><tr><th class="user-select-col">Chọn</th><th>Nhân viên</th>${hasVisiblePicker ? "<th>Báo hàng</th>" : ""}<th>Quyền</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>
        ${managedUsers.length ? managedUsers.map((user) => {
          const isPicker = user.role === "PICKER";
          const isChecked = isPicker && (allPickerSelection ? !excludedPickerIds.has(user.user_id) : selectedUserIds.has(user.user_id));
          const rootCanDeleteManaged = profile?.role === "ROOT" && profile?.base_role === "ROOT" && ["ADMIN", "PICKPACK_ADMIN", "REPORTER", "OBPP_COORDINATOR"].includes(user.role) && !privilegedOneTimeManagedUser(user);
          const selectable = !usersBulkMode ? `<span class="bulk-not-applicable">—</span>` : isPicker
            ? `<label class="bulk-picker-check" title="Chọn Picker này"><input type="checkbox" data-user-select="${esc(user.user_id)}" ${isChecked ? "checked" : ""}/><span aria-hidden="true"></span></label>`
            : rootCanDeleteManaged
              ? `<label class="bulk-picker-check" title="Chọn tài khoản để xóa"><input type="checkbox" data-managed-user-select="${esc(user.user_id)}" ${selectedManagedUserIds.has(user.user_id) ? "checked" : ""}/><span aria-hidden="true"></span></label>`
              : `<span class="bulk-not-applicable">—</span>`;
          const restrictedIdentity = privilegedOneTimeManagedUser(user);
          const canDeleteManaged = profile?.role === "ROOT" && profile?.base_role === "ROOT" &&
            ["ADMIN", "PICKPACK_ADMIN", "REPORTER", "OBPP_COORDINATOR"].includes(user.role) && !restrictedIdentity;
          const actionItems = '<button type="button" class="user-menu-item" data-edit-user="' + esc(user.user_id) + '">Chỉnh sửa</button>' +
            (restrictedIdentity ? '' : '<button type="button" class="user-menu-item" data-password-user="' + esc(user.user_id) + '">Đặt lại mật khẩu</button>') +
            (isPicker ? '<button type="button" class="user-menu-item" data-picker-single-action="' +
              (user.shortage_reporting_enabled === false ? 'REPORTING_ENABLE' : 'REPORTING_DISABLE') +
              '" data-user-id="' + esc(user.user_id) + '">' +
              (user.shortage_reporting_enabled === false ? 'Bật Báo hàng' : 'Tắt Báo hàng') + '</button>' : '') +
            (isPicker && canLifecyclePickerBulk ? '<button type="button" class="user-menu-item" data-picker-single-action="' +
              (user.status === "ACTIVE" ? 'DISABLE' : 'ENABLE') + '" data-user-id="' + esc(user.user_id) + '">' +
              (user.status === "ACTIVE" ? 'Dừng hoạt động' : 'Mở lại') + '</button>' +
              '<button type="button" class="user-menu-item user-menu-danger" data-picker-single-action="DELETE" data-user-id="' +
              esc(user.user_id) + '">Xóa Picker</button>' : '') +
            (canDeleteManaged ? '<button type="button" class="user-menu-item user-menu-danger" data-managed-single-delete="' +
              esc(user.user_id) + '">Xóa tài khoản</button>' : '');
          const actions = canManageListedUser(user)
            ? '<details class="user-row-menu"><summary aria-label="Thao tác tài khoản" title="Thao tác">⋯</summary><div class="user-menu-popover">' +
              actionItems + '</div></details>'
            : '<span class="ops-readonly">—</span>';
          const contractor = isPicker ? (user.contractor_name || "—") : "—";
          const reporting = isPicker
            ? `<span class="badge ${user.shortage_reporting_enabled !== false ? "good" : "closed"}">${user.shortage_reporting_enabled !== false ? "Đang bật" : "Đang tắt"}</span>`
            : "—";
          return `<tr><td class="user-select-col">${selectable}</td><td title="${esc(user.last_login_at ? `Đăng nhập: ${fmt(user.last_login_at)} · ${user.last_login_channel || ""}` : "Chưa ghi nhận đăng nhập")}"><b>${esc(user.employee_code || user.user_id)}</b><div class="tiny">${esc(user.display_name)}</div>${isPicker && contractor !== "—" ? `<small class="muted">${esc(contractor)}</small>` : ""}</td>${hasVisiblePicker ? `<td>${reporting}</td>` : ""}<td>${esc(businessRoleLabel(user.role))}</td><td><span class="badge ${user.status === "ACTIVE" ? "good" : "closed"}">${user.status === "ACTIVE" ? "Đang hoạt động" : "Đã dừng"}</span></td><td>${actions}</td></tr>`;
        }).join("") : `<tr><td colspan="${hasVisiblePicker ? 6 : 5}" class="ops-empty">Không có tài khoản phù hợp.</td></tr>`}
      </tbody></table></div>
      <div class="users-list-foot"><span>Toàn bộ ${userTotal.toLocaleString("vi-VN")} tài khoản phù hợp</span><button type="button" class="secondary" id="users-refresh-list">Làm mới danh sách</button></div>
    </article>
  </section>`;
}

function renderSla(): string {
  if (!slaResponse) {
    return `<section class="ops-route sla-workspace">
      <div class="business-page-head"><span class="global-setting-badge">Đang tải cấu hình máy chủ…</span></div>
      <article class="ops-panel sla-loading-panel"><strong>Đang tải cấu hình…</strong></article>
    </section>`;
  }

  const sla = slaResponse.sla;
  const configured = Boolean(slaResponse.configured && sla);
  const insight = operationalInsights?.sla;
  const warningEnabled = configured ? sla!.warning_enabled === true : false;
  const escalationEnabled = configured ? sla!.escalation_enabled === true : false;
  const autoEnabled = configured ? sla!.auto_skip_enabled === true : false;
  const correctionEnabled = configured ? sla!.skip_to_stock_enabled === true : false;
  const serverMode = configured ? normalizeAutoSkipMode(sla!.auto_skip_mode) : null;
  const mode = slaFormDirty ? (slaDraftMode || serverMode) : serverMode;
  const modeInvalid = configured && !serverMode;
  const draftModePending = Boolean(slaFormDirty && mode && mode !== serverMode);
  const revision = Number(sla?.policy_version || 0);
  const updatedBy = sla?.updated_by || "—";
  const updatedAt = sla?.updated_at ? fmt(sla.updated_at) : "Chưa có";
  return `<section class="ops-route sla-workspace sla-professional">
    <div class="business-page-head sla-page-head">
      
      <div class="sla-authority-badges"><span class="sla-revision-badge">${configured ? `Phiên bản ${revision}` : "Chưa cấu hình"}</span></div>
    </div>


    <section class="sla-current-grid" aria-label="Tình trạng hiện tại">
      <article class="sla-current-card warning"><span>SKU đang cảnh báo</span><strong id="sla-warning-count">${warningEnabled ? Number(insight?.warning_count || 0) : "Tắt"}</strong></article>
      <article class="sla-current-card danger"><span>SKU đã quá hạn</span><strong id="sla-escalated-count">${escalationEnabled ? Number(insight?.escalated_count || 0) : "Tắt"}</strong></article>
      <article class="sla-current-card ${autoEnabled ? "auto" : ""}"><span>Tự động bỏ qua</span><strong>${autoEnabled ? "Đang bật" : "Đang tắt"}</strong></article>
      <article class="sla-current-card ${correctionEnabled ? "auto" : ""}"><span>Sửa kết quả Đã có hàng / Skip</span><strong>${correctionEnabled ? `${Number(sla?.skip_to_stock_minutes || 0)} phút` : "Đang tắt"}</strong></article>
    </section>
    <section class="sla-authority-strip">
      <div><span>Trạng thái</span><strong>${configured ? "Đã đồng bộ" : "Chưa thiết lập"}</strong></div>
      <div><span>Cập nhật gần nhất</span><strong>${esc(updatedAt)}</strong></div>
      <div><span>Người cập nhật</span><strong>${esc(updatedBy)}</strong></div>
      <div><span>Phạm vi</span><strong>Toàn hệ thống</strong></div>
    </section>
    ${modeInvalid ? `<div class="sla-config-error" role="alert">Cấu hình máy chủ đang thiếu chính sách Deadline hợp lệ. Không lưu đè; hãy tải lại trang hoặc kiểm tra dịch vụ.</div>` : ""}

    <form id="sla-form" class="ops-panel sla-config-panel sla-config-professional" autocomplete="off">
      <div class="ops-panel-title sla-section-heading"><div><h3>Mốc phản hồi</h3><small>Cảnh báo &lt; Quá hạn &lt; Tự động Skip</small></div></div>
      <div class="sla-threshold-flow">
        <article class="sla-threshold-card warning">
          <div class="sla-card-head"><div><span class="ops-step">01</span><strong>Cảnh báo</strong></div><label class="sla-switch"><input name="warningEnabled" type="checkbox" ${warningEnabled ? "checked" : ""}/><span>${warningEnabled ? "Đang bật" : "Đang tắt"}</span></label></div>
          
          <label class="sla-minute-field"><span>Sau</span><input name="warning" type="number" min="1" max="1440" value="${configured ? esc(sla!.warning_minutes) : ""}" required /><b>phút</b></label>
        </article>
        <span class="sla-flow-arrow" aria-hidden="true">→</span>
        <article class="sla-threshold-card danger">
          <div class="sla-card-head"><div><span class="ops-step">02</span><strong>Quá hạn</strong></div><label class="sla-switch"><input name="escalationEnabled" type="checkbox" ${escalationEnabled ? "checked" : ""}/><span>${escalationEnabled ? "Đang bật" : "Đang tắt"}</span></label></div>
          
          <label class="sla-minute-field"><span>Sau</span><input name="escalation" type="number" min="2" max="2880" value="${configured ? esc(sla!.escalation_minutes) : ""}" required /><b>phút</b></label>
        </article>
        <span class="sla-flow-arrow" aria-hidden="true">→</span>
        <article class="sla-threshold-card automatic">
          <div class="sla-card-head"><div><span class="ops-step">03</span><strong>Tự động bỏ qua</strong></div><label class="sla-switch"><input name="autoSkipEnabled" type="checkbox" ${autoEnabled ? "checked" : ""}/><span>${autoEnabled ? "Đang bật" : "Đang tắt"}</span></label></div>
          
          <label class="sla-minute-field"><span>Sau</span><input name="autoSkip" type="number" min="3" max="10080" value="${configured ? esc(sla!.auto_skip_minutes) : ""}" required /><b>phút</b></label>
        </article>
      </div>

      <div class="ops-panel-title sla-section-heading"><div><h3>Chính sách xử lý</h3></div></div>
      <div class="sla-policy-professional">
        <article class="sla-policy-card">
          <h4>Mốc tự động Skip</h4>
          <div class="sla-choice-list" role="radiogroup" aria-label="Cách tính mốc tự động bỏ qua">
            <label class="sla-radio-row"><input type="radio" name="autoSkipMode" value="FIRST_REPORT" autocomplete="off" ${mode === "FIRST_REPORT" ? "checked" : ""} required/><span><strong>Theo báo đầu tiên của SKU</strong></span></label>
            <label class="sla-radio-row"><input type="radio" name="autoSkipMode" value="PER_PICKER" autocomplete="off" ${mode === "PER_PICKER" ? "checked" : ""} required/><span><strong>Theo từng Picker</strong></span></label>
          </div>
          <div class="sla-server-value">Đang áp dụng: <strong id="sla-server-mode-value">${autoSkipModeLabel(serverMode)}</strong></div>
          <div id="sla-draft-value" class="sla-draft-value" data-pending="${draftModePending ? "true" : "false"}">${draftModePending ? `Chưa lưu: ${autoSkipModeLabel(mode)}` : ""}</div>
        </article>
        <article class="sla-policy-card">
          <h4>Sửa kết quả Đã có hàng / Skip</h4>
          <label class="sla-radio-row"><input name="skipToStockEnabled" type="checkbox" ${correctionEnabled ? "checked" : ""}/><span><strong>Cho phép sửa kết quả</strong><small>Tính từ lúc công bố kết quả</small></span></label>
          <label class="sla-minute-field compact"><span>Cho phép trong</span><input name="skipToStockMinutes" type="number" min="1" max="10080" value="${configured ? esc(sla!.skip_to_stock_minutes) : ""}" required /><b>phút</b></label>
        </article>
      </div>

      <div class="sla-config-footer">
        <div class="sla-save-scope"><strong>Áp dụng toàn hệ thống</strong></div>
        <label class="field"><span>Mật khẩu / mã xác nhận</span><input name="currentPassword" type="password" autocomplete="current-password" required maxlength="128" placeholder="Mật khẩu hiện tại, mã một lần hoặc khẩn cấp" /></label>
        <button id="sla-save-button" class="primary" ${slaSaveBusy ? "disabled" : ""}>${slaSaveBusy ? "Đang lưu…" : "Lưu cấu hình toàn hệ thống"}</button>
      </div>
    </form>

  </section>`;
}

function renderReportTabs(current: "dashboard" | "reports"): string {
  const from = current === "dashboard" ? dashboardFrom : reportFrom;
  const to = current === "dashboard" ? dashboardTo : reportTo;
  return `<div class="d173-report-toolbar"><div class="workspace-tabs" role="tablist" aria-label="Tổng quan và báo cáo">
    <button type="button" class="workspace-tab ${current === "dashboard" ? "active" : ""}" data-workspace-section="dashboard">Tổng quan</button>
    <button type="button" class="workspace-tab ${current === "reports" ? "active" : ""}" data-workspace-section="reports">Báo cáo chi tiết</button>
  </div>
    ${current === "reports" ? `<form id="report-date-filter" class="d173-report-date" aria-label="Chọn ngày báo cáo">${renderCompactDateRange("reports", from, to)}</form>` : `<span class="d173-overview-updated">Dữ liệu lúc ${dashboardGeneratedAt ? esc(fmt(dashboardGeneratedAt)) : "chưa đồng bộ"}</span>`}
  </div>`;
}

function d167AreaSummaryMarkup(data: Awaited<ReturnType<typeof getD167AreaSummary>> | null): string {
  if (!data) return `<article class="ops-panel"><div class="ops-panel-title"><h3>Khu vực tại thời điểm báo thiếu</h3></div><p>Chưa tải được số liệu lịch sử khu vực; các chỉ số vận hành hiện có không bị thay đổi.</p></article>`;
  const byArea = new Map(data.areas.map(entry => [entry.area, entry]));
  return `<article class="ops-panel">
    <div class="ops-panel-title"><div><h3>LTA / Shelving theo lịch sử báo thiếu</h3><p>${esc(data.from_vn)} – ${esc(data.to_vn)}</p></div></div>
    <div class="table-wrap"><table>
      <thead><tr><th>Khu vực</th><th>Đợt báo</th><th>Lượt Picker báo</th><th>SKU khác nhau</th><th>Đã có hàng</th><th>Cho phép Skip</th><th>Thu hồi</th><th>Đang xử lý</th></tr></thead>
      <tbody>${(["LTA","SHELVING","UNKNOWN"] as const).map(area => {
        const item=byArea.get(area);
        const value=(key: "batches" | "picker_reports" | "distinct_skus" | "has_stock" | "skip_allowed" | "closed" | "pending") => Number(item?.[key] || 0).toLocaleString("vi-VN");
        return `<tr><td>${esc(d167AreaLabel(area))}</td><td>${value("batches")}</td><td>${value("picker_reports")}</td><td>${value("distinct_skus")}</td><td>${value("has_stock")}</td><td>${value("skip_allowed")}</td><td>${value("closed")}</td><td>${value("pending")}</td></tr>`;
      }).join("")}</tbody>
    </table></div>
    <p class="ops-subtle">Tổng ${Number(data.totals.batches || 0).toLocaleString("vi-VN")} đợt · ${Number(data.totals.picker_reports || 0).toLocaleString("vi-VN")} lượt.</p>
  </article>`;
}

function renderDashboard(): string{
  const k = dashboardData?.kpis;
  const insights = operationalInsights;
  const recurrence = insights?.recurrence?.top_skus || [];
  const areas = d167DashboardAreas?.areas || [];
  const sources = dashboardData?.resolution_sources || [];
  const topSkus = dashboardData?.top_skus || [];
  const pending = Number(k?.pending_batch_count || 0);
  const pickerOpen = Number(k?.pending_picker_count || 0);
  const num = (n = 0) => Number(n || 0).toLocaleString("vi-VN");
  const sourceCount = (source = "") => Number(sources.find(row => row.status === "SKIP_ALLOWED" && row.resolution_source === source)?.count || 0);
  const systemSkip = sourceCount("SYSTEM_TIMEOUT") + sourceCount("SYSTEM_DAY_END");
  const slaConfigured = insights?.sla?.configured === true;
  const warning = slaConfigured ? Number(insights?.sla.warning_count || 0) : null;
  const overdue = slaConfigured ? Number(insights?.sla.escalated_count || 0) : null;
  const pendingItems = dashboardPendingItems || [];
  const minutesOpen = (iso = "") => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? Math.max(0,Math.floor((Date.now() - ms) / 60_000)) : null;
  };
  const oldestMinutes = pendingItems.length ? minutesOpen(pendingItems[0].first_report_at) : null;
  const today = dateDaysAgo(0);
  const history = dashboardTrendHours || [];
  const days = Array.from({length:7},(_,i) => dateDaysAgo(6-i)).map(day => {
    let reports = 0;
    let resolved = 0;
    for (const row of history) if (row.bucket.startsWith(day)) { reports += Number(row.reports || 0); resolved += Number(row.resolved || 0); }
    return {day,reports,resolved};
  });
  const todayHours = Array.from({length:24},(_,hour) => {
    const prefix = `${today}T${String(hour).padStart(2,"0")}:`;
    const row = history.find(x => x.bucket.startsWith(prefix));
    return {hour,reports:Number(row?.reports || 0),resolved:Number(row?.resolved || 0)};
  });
  const daysMax = Math.max(1,...days.map(row => Math.max(row.reports,row.resolved)));
  const hoursMax = Math.max(1,...todayHours.map(row => Math.max(row.reports,row.resolved)));
  const dailyMarkup = days.map(row => `<div class="d173-overview-bar" title="${esc(row.day)} · ${num(row.reports)} lượt báo · ${num(row.resolved)} đợt hoàn tất">
    <div class="d173-overview-bar-values">${num(row.reports)} <span>/ ${num(row.resolved)}</span></div>
    <span class="d173-overview-bars"><i class="d173-overview-reports" style="height:${row.reports * 100 / daysMax}%"></i><i class="d173-overview-resolved" style="height:${row.resolved * 100 / daysMax}%"></i></span>
    <span>${esc(row.day.slice(8,10))}/${esc(row.day.slice(5,7))}</span>
  </div>`).join("");
  const hourlyMarkup = todayHours.map(row => `<div class="d173-overview-bar" title="${String(row.hour).padStart(2,"0")}:00 · ${num(row.reports)} lượt báo · ${num(row.resolved)} đợt hoàn tất">
    <div class="d173-overview-hour-count">${row.reports || row.resolved ? `${num(row.reports)}/${num(row.resolved)}` : ""}</div>
    <span class="d173-overview-bars"><i class="d173-overview-reports" style="height:${row.reports * 100 / hoursMax}%"></i><i class="d173-overview-resolved" style="height:${row.resolved * 100 / hoursMax}%"></i></span>
    <span>${String(row.hour).padStart(2,"0")}</span>
  </div>`).join("");
  const pendingMarkup = pendingItems.length ? pendingItems.map(item => {
    const elapsed = minutesOpen(item.first_report_at);
    const label = elapsed == null ? "—" : elapsed >= 60 ? `${Math.floor(elapsed / 60)} giờ ${elapsed % 60} phút` : `${elapsed} phút`;
    return `<tr><td><strong>${esc(item.sku)}</strong><small>${esc(item.product_name)}</small></td>
      <td>${esc(d167AreaLabel(item.area_at_first_report))}</td>
      <td>${esc(fmt(item.first_report_at))}</td>
      <td class="d173-overview-elapsed" data-overview-wait-since="${esc(item.first_report_at)}">${esc(label)}</td>
      <td class="d173-overview-number">${num(item.open_picker_count)}</td></tr>`;
  }).join("") : `<tr><td colspan="5">${pending ? "Chưa tải được danh sách đợt đang mở." : "Không có đợt đang chờ xử lý."}</td></tr>`;
  const issues: Array<{ tone: string; title: string; detail: string }> = [];
  if (overdue !== null && overdue > 0) issues.push({tone:"danger",title:`${num(overdue)} đợt vượt SLA`,detail:"Đã vượt mốc SLA hiện hành."});
  if (systemSkip > 0) issues.push({tone:"warning",title:`${num(systemSkip)} đợt Skip tự động hôm nay`,detail:`Quá hạn ${num(sourceCount("SYSTEM_TIMEOUT"))} · Cuối ngày ${num(sourceCount("SYSTEM_DAY_END"))}`});
  if (recurrence.length) {
    const first = recurrence[0];
    issues.push({tone:"warning",title:`SKU ${first.sku} tái phát ${num(first.recurrence_count)} lần`,detail:`Báo lại gần nhất ${fmt(first.latest_first_report_at)}`});
  }
  const unknown = areas.find(row => row.area === "UNKNOWN");
  if (unknown && Number(unknown.batches || 0) > 0) issues.push({tone:"notice",title:`${num(Number(unknown.batches))} đợt thiếu chứng cứ khu vực`,detail:"Chưa xác định LTA/Shelving tại lần báo đầu."});
  if (!slaConfigured) issues.push({tone:"notice",title:"SLA chưa cấu hình",detail:"Chưa có mốc SLA để tính cảnh báo/quá hạn."});
  const issueMarkup = issues.length ? issues.slice(0,4).map(item => `<div class="d173-overview-alert ${item.tone}"><span class="d173-overview-alert-dot"></span><div><b>${esc(item.title)}</b><small>${esc(item.detail)}</small></div></div>`).join("") : `<p class="d173-overview-empty">Chưa có dấu hiệu cần kiểm tra.</p>`;
  const areaMarkup = ["LTA","SHELVING","UNKNOWN"].map(key => {
    const row = areas.find(item => item.area === key);
    return `<tr><td><strong>${esc(d167AreaLabel(key))}</strong></td><td>${num(row?.batches)}</td><td>${num(row?.picker_reports)}</td><td>${num(row?.pending)}</td><td>${num(row?.has_stock)}</td><td>${num(row?.skip_allowed)}</td></tr>`;
  }).join("");
  const skuSignals = recurrence.length ? recurrence.slice(0,4).map(row => {
    const popular = topSkus.find(item => item.sku === row.sku);
    return {sku:row.sku,name:row.product_name,repeats:row.recurrence_count,latest:row.latest_first_report_at,pickers:popular?.picker_count || null};
  }) : topSkus.slice(0,4).map(row => ({sku:row.sku,name:row.product_name,repeats:0,latest:"",pickers:row.picker_count}));
  const skuMarkup = skuSignals.length ? skuSignals.map(row => `<div class="d173-overview-focus-row">
    <strong>${esc(row.sku)}</strong><span>${esc(row.name)}</span>
    <b>${row.repeats ? `${num(row.repeats)} lần tái phát` : `${num(row.pickers || 0)} Picker báo`}</b>
    <small>${row.latest ? `Báo lại ${esc(fmt(row.latest))}` : "SKU báo nhiều trong ngày"}</small>
  </div>`).join("") : `<p class="d173-overview-empty">Chưa ghi nhận SKU nổi bật trong ngày.</p>`;
  return `<section class="v5-root report-workspace d173-dashboard d173-dashboard-triage">
    ${renderReportTabs("dashboard")}
    <div class="d173-report-content"><div class="d173-overview-content">
      <div class="d173-overview-kpis d173-overview-kpis-triage">
        <div class="d173-overview-kpi critical"><span>Đợt chờ xử lý</span><strong>${num(pending)}</strong></div>
        <div class="d173-overview-kpi"><span>Ticket Picker đang chờ</span><strong>${num(pickerOpen)}</strong></div>
        <div class="d173-overview-kpi ${oldestMinutes != null && oldestMinutes > 30 ? "critical" : ""}"><span>Chờ lâu nhất</span><strong data-overview-wait-since="${esc(pendingItems[0]?.first_report_at || "")}">${oldestMinutes == null ? (pending ? "—" : "0 phút") : oldestMinutes < 60 ? num(oldestMinutes)+" phút" : `${Math.floor(oldestMinutes/60)}g ${oldestMinutes%60}p`}</strong></div>
        <div class="d173-overview-kpi"><span>Skip tự động hôm nay</span><strong>${num(systemSkip)}</strong></div>
        <div class="d173-overview-kpi"><span>SLA cảnh báo / quá hạn</span><strong>${slaConfigured ? `${num(warning || 0)} / ${num(overdue || 0)}` : "—"}</strong>${slaConfigured ? "" : "<small>Chưa cấu hình SLA</small>"}</div>
      </div>
      <div class="d173-overview-cols d173-overview-priority">
        <article class="d173-overview-panel"><header><h3>Đợt đang nghẽn</h3><span>${num(pendingItems.length)} / ${num(pending)} đợt</span></header>
          <div class="d173-overview-table-wrap"><table class="d173-overview-pending-table"><thead><tr><th>SKU / Tên hàng</th><th>Khu vực lúc báo</th><th>Báo đầu lúc</th><th>Đã chờ</th><th>Ticket mở</th></tr></thead><tbody>${pendingMarkup}</tbody></table></div>
        </article>
        <article class="d173-overview-panel"><header><h3>Dấu hiệu cần kiểm tra</h3></header>
          <div class="d173-overview-alerts">${issueMarkup}</div></article>
      </div>
      <div class="d173-overview-cols d173-overview-trends">
        <article class="d173-overview-panel"><header><h3>Xu hướng 7 ngày gần nhất</h3></header>
          <div class="d173-overview-legend"><span><i class="d173-overview-reports"></i> Lượt Picker báo</span><span><i class="d173-overview-resolved"></i> Đợt hoàn tất</span></div>
          <div class="d173-overview-chart d173-overview-chart-daily">${dailyMarkup}</div>
        </article>
        <article class="d173-overview-panel"><header><h3>Phát sinh theo giờ hôm nay</h3><span>${num(k?.reports_count)} lượt báo · ${num(k?.resolved_batch_count)} đợt xử lý</span></header>
          <div class="d173-overview-legend"><span><i class="d173-overview-reports"></i> Lượt Picker báo</span><span><i class="d173-overview-resolved"></i> Đợt hoàn tất</span></div>
          <div class="d173-overview-chart d173-overview-chart-hourly">${hourlyMarkup}</div>
        </article>
      </div>
      <div class="d173-overview-cols d173-overview-bottom">
        <article class="d173-overview-panel"><header><h3>Khu vực phát sinh hôm nay</h3></header>
          ${d167DashboardAreas ? `<div class="d173-overview-table-wrap"><table class="d173-overview-area-table"><thead><tr><th>Khu vực</th><th>Đợt</th><th>Lượt báo</th><th>Còn chờ</th><th>Có hàng</th><th>Skip</th></tr></thead><tbody>${areaMarkup}</tbody></table></div>` : `<p class="d173-overview-empty">Chưa có dữ liệu phân loại khu vực.</p>`}
        </article>
        <article class="d173-overview-panel"><header><h3>SKU cần đối chiếu</h3></header>
          <div class="d173-overview-focus">${skuMarkup}</div>
        </article>
      </div>
    </div></div>
  </section>`;
}

function reportPickerOutcome(row: AdminReportingDetailRow): { label: string; tone: string; source: string } {
  if (row.ticket_status === "WITHDRAWN") return { label: "Picker đã thu hồi", tone: "closed", source: "Picker tự thu hồi" };
  const resolution = row.ticket_resolution || row.batch_resolution;
  const source = row.ticket_resolution_source || row.batch_resolution_source || "";
  if (resolution === "HAS_STOCK") {
    return { label: "Đã có hàng", tone: "ok", source: source === "REPORTER_CORRECTION" ? "Invent sửa kết quả" : "Invent xác nhận" };
  }
  if (resolution === "SKIP_ALLOWED") {
    return { label: "Cho phép bỏ qua", tone: "skip", source: ["SYSTEM_TIMEOUT","SYSTEM_DAY_END"].includes(String(source || "")) ? "Hệ thống · tự động" : "Invent xác nhận" };
  }
  return { label: "Đang chờ", tone: "pending", source: "Chưa xử lý" };
}

function reportPickerReceipt(row: AdminReportingDetailRow): string {
  if (row.ticket_status === "WITHDRAWN") return "Không áp dụng";
  if (row.result_acknowledged_at && !row.result_displayed_at) return `Đã hiển thị (client cũ) · ${fmt(row.result_acknowledged_at)}`;
  if (row.result_displayed_at) return `Đã hiển thị · ${fmt(row.result_displayed_at)}`;
  if (row.result_received_at) return `Đã nhận tín hiệu, chưa xác minh overlay · ${fmt(row.result_received_at)}`;
  if (row.ticket_resolution || row.batch_resolution) return "Chưa xác minh hiển thị";
  return "Chưa có kết quả";
}

function reportPickerDetailMarkup(batchId: string): string {
  if (reportDetailLoads.has(batchId)) {
    return `<div class="report-picker-detail-panel loading"><div class="report-picker-detail-head"><div><strong>Picker báo SKU</strong><span>Đang tải chi tiết đúng đợt báo hàng…</span></div></div></div>`;
  }
  const details = reportBatchDetails.get(batchId);
  if (!details) return "";
  if (!details.length) {
    return `<div class="report-picker-detail-panel"><div class="ops-empty">Không có dữ liệu Picker trong đợt này.</div></div>`;
  }
  return `<div class="report-picker-detail-panel">
    <div class="report-picker-detail-head"><div><strong>Picker báo SKU</strong><span>Chi tiết từng Picker trong đúng đợt báo hàng đã chọn.</span></div><b>${details.length.toLocaleString("vi-VN")} lượt</b></div>
    <div class="report-picker-detail-table">
      <div class="report-picker-detail-grid header"><span>Picker</span><span>Báo lúc</span><span>Kết quả</span><span>Thời gian chờ</span><span>Nhận kết quả</span></div>
      ${details.map((item) => {
        const outcome = reportPickerOutcome(item);
        return `<div class="report-picker-detail-grid">
          <span><strong>${esc(item.picker_employee_code || "—")}</strong><small>${esc(item.picker_display_name || "—")}</small></span>
          <span>${esc(fmt(item.reported_at))}<small>${esc(d167AreaLabel(item.area_at_picker_report))}</small></span>
          <span><b class="status ${outcome.tone}">${esc(outcome.label)}</b><small>${esc(outcome.source)}</small></span>
          <span>${item.picker_wait_minutes == null ? "—" : `${Number(item.picker_wait_minutes).toLocaleString("vi-VN")} phút`}</span>
          <span>${esc(reportPickerReceipt(item))}</span>
        </div>`;
      }).join("")}
    </div>
  </div>`;
}

async function loadReportBatchDetails(batchId: string): Promise<void> {
  if (!batchId || reportBatchDetails.has(batchId) || reportDetailLoads.has(batchId)) return;
  reportDetailLoads.add(batchId);
  if (activeSection === "reports") patchActiveSection(true);
  try {
    const range = apiRange(reportFrom, reportTo);
    const page = await getAdminReportingDetail({
      from: range.from,
      to: range.to,
      status: reportStatus,
      area: reportArea || undefined,
      query: reportQuery,
      batchId,
      limit: 500,
      offset: 0,
    });
    reportBatchDetails.set(batchId, page.items.filter((item) => item.batch_id === batchId));
    markWebUpdateReceived();
  } catch (error) {
    expandedReportBatches.delete(batchId);
    runtimeLogEvent(`Không tải được chi tiết Picker báo cáo: ${error instanceof Error ? error.message : "unknown"}`, "ERROR");
    setNotice("error", "Không tải được chi tiết Picker của đợt báo hàng. Vui lòng thử lại.");
  } finally {
    reportDetailLoads.delete(batchId);
    if (activeSection === "reports") patchActiveSection(true);
  }
}

function d167AreaLabel(value: string | null | undefined): string {
  return value === "LTA" ? "LTA" : value === "SHELVING" ? "Shelving" : "Chưa xác định";
}

function renderReports(): string {
  const k = reportSummary?.kpis;
  const outcomes = reportSummary?.outcomes || [];
  const resolutionSources = reportSummary?.resolution_sources || [];
  const count = (status: string) => Number(outcomes.find((row) => row.status === status)?.count || 0);
  const sourceCount = (status: string, source: string) => Number(resolutionSources.find((row) => row.status === status && row.resolution_source === source)?.count || 0);
  const automaticSkipped = sourceCount("SKIP_ALLOWED", "SYSTEM_TIMEOUT");
  const dayEndSkipped = sourceCount("SKIP_ALLOWED", "SYSTEM_DAY_END");
  const humanSkipped = Math.max(0, count("SKIP_ALLOWED") - automaticSkipped - dayEndSkipped);
  const recurrenceCount = reportInsights?.recurrence?.top_skus?.length || 0;
  const reportWarningCount = Number(reportInsights?.sla?.warning_count || 0);
  const reportOverdueCount = Number(reportInsights?.sla?.escalated_count || 0);
  const reportClosedTotal = count("HAS_STOCK") + count("SKIP_ALLOWED") + count("CLOSED");
  const reportOutcomePct = (value: number) => reportClosedTotal > 0 ? Math.round(value * 100 / reportClosedTotal) : 0;
  const pageFrom = reportTotal ? reportOffset + 1 : 0;
  const pageTo = Math.min(reportTotal, reportOffset + reportRows.length);
  return `<section class="ops-route report-workspace">
    ${renderReportTabs("reports")}
    <div class="d173-report-content">
    <div class="business-page-head page-top-actions"><button class="secondary" id="export-reports">Xuất Excel</button></div>
    <article class="ops-panel report-filter-panel">
      <form id="report-filter" class="report-filter-grid report-filter-compact report-filter-detail">
        <label>Kết quả<select name="status"><option value="">Tất cả kết quả</option>${["PENDING","HAS_STOCK","SKIP_ALLOWED","CLOSED"].map((state) => `<option value="${state}" ${reportStatus === state ? "selected" : ""}>${esc(statusLabel(state))}</option>`).join("")}</select></label>
        <label>Khu vực lúc báo<select name="area"><option value="">Tất cả khu vực</option>${(["LTA","SHELVING","UNKNOWN"] as const).map(area => `<option value="${area}" ${reportArea === area ? "selected" : ""}>${esc(d167AreaLabel(area))}</option>`).join("")}</select></label>
        <label class="report-query-field">SKU / tên sản phẩm<input name="query" value="${esc(reportQuery)}" placeholder="Nhập SKU hoặc tên sản phẩm" /></label>
      </form>
    </article>
    ${d167AreaSummaryMarkup(d167ReportAreas)}
    <p class="ops-subtle">Lọc khu vực áp dụng cho danh sách và Excel.</p>
    <p class="ops-subtle">Nguồn Skip: Invent ${humanSkipped.toLocaleString("vi-VN")} · Hệ thống quá hạn ${automaticSkipped.toLocaleString("vi-VN")} · Hệ thống tự chốt 03:00 ${dayEndSkipped.toLocaleString("vi-VN")}.</p>
    <section class="business-summary-grid business-summary-grid-6 pro-report-kpis">
      <article class="business-summary-card primary"><span>Lượt báo hết hàng</span><strong>${Number(k?.reports_count || 0).toLocaleString("vi-VN")}</strong></article>
      <article class="business-summary-card primary-soft"><span>SKU phát sinh</span><strong>${Number(k?.unique_sku_count || 0).toLocaleString("vi-VN")}</strong></article>
      <article class="business-summary-card primary-soft"><span>Picker bị ảnh hưởng</span><strong>${Number(k?.affected_picker_count || 0).toLocaleString("vi-VN")}</strong></article>
      <article class="business-summary-card good"><span>Đợt đã xử lý</span><strong>${Number(k?.resolved_batch_count || 0).toLocaleString("vi-VN")}</strong><small>${k?.avg_resolution_minutes == null ? "Chưa có thời gian bình quân" : `Bình quân ${k.avg_resolution_minutes} phút`}</small></article>
      <article class="business-summary-card warning"><span>Sắp quá thời gian</span><strong>${reportWarningCount.toLocaleString("vi-VN")}</strong><small>Đang cần theo dõi</small></article>
      <article class="business-summary-card danger"><span>Đã quá thời gian</span><strong>${reportOverdueCount.toLocaleString("vi-VN")}</strong><small>Đang cần ưu tiên xử lý</small></article>
    </section>
    <div class="report-layout-two pro-report-analysis">
      <article class="ops-panel"><div class="ops-panel-title"><div><h3>Cơ cấu kết quả</h3></div></div><div class="v5-outcome-bars"><div class="v5-outcome-line"><div><span>Đã có hàng</span><b>${count("HAS_STOCK")}</b></div><div class="v5-track"><i class="green" style="width:${reportOutcomePct(count("HAS_STOCK"))}%"></i></div><small>${reportOutcomePct(count("HAS_STOCK"))}%</small></div><div class="v5-outcome-line"><div><span>Bỏ qua bởi nhân sự</span><b>${humanSkipped}</b></div><div class="v5-track"><i class="red" style="width:${reportOutcomePct(humanSkipped)}%"></i></div><small>${reportOutcomePct(humanSkipped)}%</small></div><div class="v5-outcome-line"><div><span>Tự động bỏ qua quá hạn</span><b>${automaticSkipped}</b></div><div class="v5-track"><i class="amber" style="width:${reportOutcomePct(automaticSkipped)}%"></i></div><small>${reportOutcomePct(automaticSkipped)}%</small></div><div class="v5-outcome-line"><div><span>Picker đã thu hồi</span><b>${count("CLOSED")}</b></div><div class="v5-track"><i class="gray" style="width:${reportOutcomePct(count("CLOSED"))}%"></i></div><small>${reportOutcomePct(count("CLOSED"))}%</small></div></div></article>
      <article class="ops-panel"><div class="ops-panel-title"><div><h3>Điểm cần theo dõi</h3></div></div><div class="pro-watch-grid"><div class="warning"><span>Sắp quá thời gian</span><strong>${reportWarningCount}</strong></div><div class="danger"><span>Đã quá thời gian</span><strong>${reportOverdueCount}</strong></div><div class="automatic"><span>Tự động bỏ qua quá hạn</span><strong>${automaticSkipped}</strong></div><div><span>SKU nổi bật phát sinh lại</span><strong>${recurrenceCount}</strong></div><div><span>Thời gian xử lý bình quân</span><strong>${k?.avg_resolution_minutes == null ? "—" : `${k.avg_resolution_minutes} phút`}</strong></div></div></article>
    </div>
    <article class="ops-panel">
      <div class="ops-panel-title pro-report-table-head"><div><h3>Chi tiết đợt báo hàng</h3></div><div class="user-row-actions"><button class="secondary" id="report-prev" ${reportOffset <= 0 ? "disabled" : ""}>Trang trước</button><button class="secondary" id="report-next" ${reportOffset + REPORT_PAGE_SIZE >= reportTotal ? "disabled" : ""}>Trang sau</button></div></div>
      <div class="table-wrap pro-report-table"><table><thead><tr><th>SKU</th><th>Khu vực lúc báo</th><th>Tên sản phẩm</th><th>Kết quả</th><th>Nguồn xử lý</th><th>Người xử lý</th><th>Báo lần đầu</th><th>Xử lý xong</th><th>Thời gian xử lý</th><th>Đang mở</th><th>Tổng lượt báo</th><th>Chi tiết Picker</th></tr></thead><tbody>${reportRows.map((row) => { const source = row.status === "CLOSED" ? "Picker tự thu hồi" : row.status === "PENDING" ? "—" : resolutionSourceLabel(row.resolution_source); const actor = row.status === "CLOSED" ? "Picker" : row.status === "PENDING" ? "—" : resolutionActorLabel(row); const expanded = expandedReportBatches.has(row.batch_id); return `<tr><td><strong>${esc(row.sku)}</strong></td><td>${esc(d167AreaLabel(row.area_at_first_report))}</td><td>${esc(row.product_name)}</td><td><span class="badge ${row.status === "HAS_STOCK" ? "ok" : row.status === "SKIP_ALLOWED" ? "skip" : row.status === "CLOSED" ? "closed" : "warning"}">${esc(statusLabel(row.status))}</span></td><td><span class="resolution-source ${row.resolution_source === "SYSTEM_DAY_END" ? "day-end" : row.resolution_source === "SYSTEM_TIMEOUT" ? "automatic" : "human"}">${esc(source)}</span></td><td><strong class="resolution-actor">${esc(actor)}</strong></td><td>${esc(fmt(row.first_report_at))}</td><td>${esc(fmt(row.resolved_at))}</td><td>${row.duration_minutes == null ? "—" : `${row.duration_minutes} phút`}</td><td>${Number(row.open_ticket_count || 0).toLocaleString("vi-VN")}</td><td>${Number(row.total_ticket_count || 0).toLocaleString("vi-VN")}</td><td><button type="button" class="secondary small report-picker-toggle" data-report-picker-detail="${esc(row.batch_id)}" aria-expanded="${expanded ? "true" : "false"}">${expanded ? "Ẩn Picker" : "Xem Picker"}</button></td></tr>${expanded ? `<tr class="report-picker-detail-row"><td colspan="12">${reportPickerDetailMarkup(row.batch_id)}</td></tr>` : ""}`; }).join("") || `<tr><td colspan="12" class="ops-empty">Chưa có dữ liệu phù hợp.</td></tr>`}</tbody></table></div>
    </article>
    </div>
  </section>`;
}

function sanitizeDiagnosticValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[TRUNCATED]";
  if (value == null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.slice(0, 300);
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeDiagnosticValue(item, depth + 1));
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      output[key] = /authorization|bearer|token|password|secret|private|credential|api.?key|refresh/i.test(key)
        ? "[REDACTED]"
        : sanitizeDiagnosticValue(item, depth + 1);
    }
    return output;
  }
  return String(value).slice(0, 300);
}

function supportDiagnostics(): Record<string, unknown> {
  return {
    format: "supra-inventory-support-v2",
    generated_at: new Date().toISOString(),
    app: {
      surface: "WEB",
      host: window.location.host,
    },
    runtime: getWebRuntimeDiagnosticSnapshot("download_support_log"),
    service_health: serviceHealth ? sanitizeDiagnosticValue(serviceHealth) : null,
  };
}

function downloadSupportDiagnostics(): void {
  const body = JSON.stringify(supportDiagnostics(), null, 2).slice(0, 180_000);
  const blob = new Blob([body], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().replaceAll(":", "").replaceAll("-", "").slice(0, 15);
  const link = document.createElement("a");
  link.href = url;
  link.download = `supra-inventory-support-${stamp}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function systemObj(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
}

function systemNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function fmtBytes(value: unknown): string {
  const bytes = systemNum(value);
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  let scaled = bytes;
  while (scaled >= 1000 && index < units.length - 1) {
    scaled /= 1000;
    index += 1;
  }
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `${scaled.toFixed(digits)} ${units[index]}`;
}

function usagePercent(used: unknown, limit: unknown): number | null {
  const a = systemNum(used);
  const b = systemNum(limit);
  if (a < 0 || b <= 0) return null;
  return Math.max(0, Math.min(100, a * 100 / b));
}

function usageBar(used: unknown, limit: unknown, label = ""): string {
  const pct = usagePercent(used, limit);
  if (pct == null) return `<div class="system-usage-line"><span>${esc(label || "Đang dùng")}</span><strong>${fmtBytes(used)}</strong></div>`;
  const tone = pct >= 85 ? "danger" : pct >= 65 ? "warning" : "good";
  return `<div class="system-usage"><div class="system-usage-line"><span>${esc(label || "Đang dùng")}</span><strong>${fmtBytes(used)} / ${fmtBytes(limit)} · ${pct.toFixed(pct >= 10 ? 1 : 2)}%</strong></div><div class="system-meter"><i class="${tone}" style="width:${Math.max(.5,pct)}%"></i></div></div>`;
}

function renderSystem(): string {
  const snapshot = systemStatus;
  const core = systemObj(snapshot?.core);
  const sqlite = systemObj(core.sqlite);
  const accounts = systemObj(core.accounts);
  const business = systemObj(core.business);
  const realtime = systemObj(core.realtime);
  const notifications = systemObj(core.notifications);
  const archive = systemObj(core.archive);
  const hr = systemObj(core.hr_source);
  const providers = systemObj(snapshot?.providers);
  const drive = systemObj(providers.google_drive);
  const driveQuota = systemObj(drive.storage_quota);
  const folders = systemObj(drive.folders);
  const logsFolder = systemObj(folders.logs);
  const archiveFolder = systemObj(folders.archive);
  const exportsFolder = systemObj(folders.exports);
  const github = systemObj(providers.github);
  const release = systemObj(github.latest_beta_release);
  const limits = systemObj(snapshot?.limits);
  const workerLimits = systemObj(limits.cloudflare_workers);
  const workerFree = systemObj(workerLimits.free);
  const workerPaid = systemObj(workerLimits.paid);
  const doLimits = systemObj(limits.durable_objects_sqlite);
  const roleCounts = systemObj(accounts.by_role);
  const accountStatus = systemObj(accounts.by_status);
  const batchStatus = systemObj(business.batches_by_status);
  const ticketStatus = systemObj(business.tickets_by_status);
  const delivery = systemObj(notifications.delivery_last_24_hours);
  const devices = systemObj(notifications.active_by_platform);
  const tables = systemObj(sqlite.table_rows);
  const loadTest = systemObj(core.last_load_test);
  const driveLimit = driveQuota.limit_bytes == null ? null : systemNum(driveQuota.limit_bytes);
  const driveUsed = driveQuota.usage_bytes == null ? null : systemNum(driveQuota.usage_bytes);
  const dbSize = systemNum(sqlite.database_size_bytes);
  const doLimit = systemNum(doLimits.storage_per_object_bytes);
  const providerRefresh = String(providers.refreshed_at || "");
  const overallOk = serviceReachable && !core.error;
  const successfulLoad = systemNum(loadTest.successful_reports);

  return `<section class="ops-route system-workspace">
    <div class="business-page-head">
      <div><h2>Trạng thái hệ thống</h2></div>
      <button class="secondary" id="refresh-system">Cập nhật số liệu</button>
    </div>

    <div class="system-refresh-note">
      <span>Số liệu chính tự cập nhật mỗi 60 giây khi đang mở trang.</span>
      <span>Số liệu Google Drive và GitHub cập nhật tối đa mỗi 5 phút.</span>
      <span>Cập nhật gần nhất: <b>${esc(snapshot?.generated_at ? fmt(snapshot.generated_at) : "Chưa tải")}</b></span>
    </div>

    <section class="business-summary-grid business-summary-grid-4">
      <article class="business-summary-card ${overallOk ? "good" : "danger"}"><span>Hệ thống nghiệp vụ</span><strong>${overallOk ? "Hoạt động" : "Cần kiểm tra"}</strong></article>
      <article class="business-summary-card primary"><span>Dữ liệu đang dùng</span><strong>${fmtBytes(dbSize)}</strong><small>${doLimit ? `${(usagePercent(dbSize, doLimit) || 0).toFixed(3)}% giới hạn vùng dữ liệu` : "Đang đo dung lượng"}</small></article>
      <article class="business-summary-card good"><span>Người có kết nối</span><strong>${systemNum(realtime.online_users)}</strong><small>${systemNum(realtime.online_sessions)} WebSocket Web/PDA · không phải số phiên đã đăng nhập</small></article>
      <article class="business-summary-card"><span>Google Drive</span><strong>${driveUsed == null ? "—" : fmtBytes(driveUsed)}</strong><small>${driveLimit ? `Giới hạn ${fmtBytes(driveLimit)}` : "Chưa đọc được giới hạn"}</small></article>
    </section>

    <div class="system-service-grid">
      <article class="ops-panel system-service-card">
        <div class="system-service-head"><div><span class="system-provider">Cloudflare</span><h3>Website & dịch vụ xử lý</h3></div><b class="system-health ${serviceReachable ? "ok" : "bad"}">${serviceReachable ? "Đang hoạt động" : "Mất kết nối"}</b></div>
        <p class="system-service-desc"></p>
        <div class="system-facts">
          <div><span>Kết nối Internet</span><b>${navigator.onLine ? "Bình thường" : "Mất kết nối"}</b></div>
          <div><span>Đồng bộ tức thời</span><b>${realtimeState === "connected" ? "Đã kết nối" : "Đang kết nối lại"}</b></div>
          <div><span>Người có WebSocket</span><b>${systemNum(realtime.online_users).toLocaleString("vi-VN")}</b></div>
          <div><span>Kết nối được ghi nhận</span><b>${systemNum(realtime.online_sessions).toLocaleString("vi-VN")}</b></div>
        </div>
        <div class="system-limit-box"><strong>Giới hạn dịch vụ tham chiếu</strong><div>Gói miễn phí: ${systemNum(workerFree.requests_per_day).toLocaleString("vi-VN")} yêu cầu/ngày · bộ nhớ ${fmtBytes(workerFree.memory_bytes_per_isolate)}.</div><div>Gói trả phí: không giới hạn số yêu cầu/ngày theo mức tham chiếu · bộ nhớ ${fmtBytes(workerPaid.memory_bytes_per_isolate)}.</div><small>Mức tham chiếu · chưa xác nhận gói.</small></div>
      </article>

      <article class="ops-panel system-service-card">
        <div class="system-service-head"><div><span class="system-provider">Cloudflare</span><h3>Cơ sở dữ liệu nghiệp vụ</h3></div><b class="system-health ok">Sẵn sàng</b></div>
        <p class="system-service-desc"></p>
        ${usageBar(dbSize, doLimit, "Dung lượng dữ liệu")}
        <div class="system-facts">
          <div><span>SKU</span><b>${systemNum(business.sku_count).toLocaleString("vi-VN")}</b></div>
          <div><span>Đợt xử lý</span><b>${systemNum(tables.report_batches).toLocaleString("vi-VN")}</b></div>
          <div><span>Lượt báo Picker</span><b>${systemNum(tables.report_tickets).toLocaleString("vi-VN")}</b></div>
          <div><span>Bản ghi cập nhật</span><b>${systemNum(realtime.retained_events).toLocaleString("vi-VN")}</b></div>
        </div>
        <div class="system-limit-box"><strong>Giới hạn lưu trữ tham chiếu</strong><div>10 GB cho mỗi vùng dữ liệu · tổng miễn phí 5 GB · tối đa 5 triệu lượt đọc và 100.000 lượt ghi/ngày ở mức miễn phí.</div><div>Khả năng xử lý tham chiếu khoảng 1.000 yêu cầu/giây cho một vùng dữ liệu.</div></div>
      </article>

      <article class="ops-panel system-service-card">
        <div class="system-service-head"><div><span class="system-provider">Firebase</span><h3>Đăng nhập & tài khoản</h3></div><b class="system-health ${systemNum(accounts.total) ? "ok" : "warn"}">${systemNum(accounts.total) ? "Hoạt động" : "Chưa có dữ liệu"}</b></div>
        <p class="system-service-desc"></p>
        <div class="system-facts">
          <div><span>Tài khoản ứng dụng</span><b>${systemNum(accounts.total).toLocaleString("vi-VN")}</b></div>
          <div><span>Đã liên kết đăng nhập</span><b>${systemNum(accounts.firebase_linked).toLocaleString("vi-VN")}</b></div>
          <div><span>Đang hoạt động</span><b>${systemNum(accountStatus.ACTIVE).toLocaleString("vi-VN")}</b></div>
          <div><span>Đã dừng</span><b>${systemNum(accountStatus.DISABLED).toLocaleString("vi-VN")}</b></div>
        </div>
        <div class="system-role-mini"><span>Picker <b>${systemNum(roleCounts.PICKER)}</b></span><span>Người xử lý <b>${systemNum(roleCounts.REPORTER)}</b></span><span>Quản trị <b>${systemNum(roleCounts.ADMIN)}</b></span><span>Quản trị hệ thống <b>${systemNum(roleCounts.ROOT)}</b></span></div>
        <div class="system-limit-box"><strong>Giới hạn đăng nhập tham chiếu</strong><div>Mức miễn phí tham chiếu: 3.000 người dùng hoạt động/ngày.</div><small>Mức tham chiếu · chưa xác nhận gói.</small></div>
      </article>

      <article class="ops-panel system-service-card">
        <div class="system-service-head"><div><span class="system-provider">Firebase</span><h3>Thông báo ứng dụng</h3></div><b class="system-health ${systemNum(delivery.FAILED) ? "warn" : "ok"}">${systemNum(delivery.FAILED) ? "Có lỗi gửi" : "Bình thường"}</b></div>
        <p class="system-service-desc"></p>
        <div class="system-facts">
          <div><span>Thiết bị Android</span><b>${systemNum(devices.ANDROID).toLocaleString("vi-VN")}</b></div>
          <div><span>Thiết bị Web</span><b>${systemNum(devices.WEB).toLocaleString("vi-VN")}</b></div>
          <div><span>Gửi thành công 24h</span><b>${systemNum(delivery.SENT).toLocaleString("vi-VN")}</b></div>
          <div><span>Gửi lỗi 24h</span><b>${systemNum(delivery.FAILED).toLocaleString("vi-VN")}</b></div>
        </div>
      </article>

      <article class="ops-panel system-service-card">
        <div class="system-service-head"><div><span class="system-provider">Google Drive</span><h3>Lưu trữ file</h3></div><b class="system-health ${drive.status === "ok" ? "ok" : "warn"}">${drive.status === "ok" ? "Đã kết nối" : "Chưa đọc được"}</b></div>
        <p class="system-service-desc"></p>
        ${driveUsed == null ? `<div class="system-usage-line"><span>Dung lượng tài khoản</span><strong>Chưa đọc được</strong></div>` : usageBar(driveUsed, driveLimit, "Dung lượng tài khoản Google")}
        <div class="system-folder-grid">
          <div><span>Nhật ký</span><b>${systemNum(logsFolder.item_count)} file · ${fmtBytes(logsFolder.binary_size_bytes)}</b></div>
          <div><span>Lưu trữ</span><b>${systemNum(archiveFolder.item_count)} file · ${fmtBytes(archiveFolder.binary_size_bytes)}</b></div>
          <div><span>File xuất</span><b>${systemNum(exportsFolder.item_count)} file · ${fmtBytes(exportsFolder.binary_size_bytes)}</b></div>
        </div>
      </article>

      <article class="ops-panel system-service-card">
        <div class="system-service-head"><div><span class="system-provider">Google Sheets</span><h3>Nguồn nhân sự & lưu trữ</h3></div><b class="system-health ${hr.configured ? "ok" : "warn"}">${hr.configured ? "Đã cấu hình" : "Chưa cấu hình"}</b></div>
        <p class="system-service-desc"></p>
        <div class="system-facts">
          <div><span>Nhân sự nguồn</span><b>${systemNum(hr.data_row_count).toLocaleString("vi-VN")} dòng</b></div>
          <div><span>Tab nhân sự</span><b>${esc(String(hr.tab_name || "—"))}</b></div>
          <div><span>Đợt đã lưu trữ</span><b>${systemNum(archive.exported_batches).toLocaleString("vi-VN")}</b></div>
          <div><span>Cập nhật nguồn</span><b>${hr.updated_at ? esc(fmt(String(hr.updated_at))) : "—"}</b></div>
        </div>
      </article>

      <article class="ops-panel system-service-card">
        <div class="system-service-head"><div><span class="system-provider">GitHub</span><h3>Phiên bản ứng dụng</h3></div><b class="system-health ${github.status === "ok" ? "ok" : "warn"}">${github.status === "ok" ? "Đã kết nối" : "Chưa đọc được"}</b></div>
        <p class="system-service-desc"></p>
        <div class="system-facts">
          <div><span>Phiên bản mới nhất</span><b>${esc(String(release.tag || "—").replace(/^beta[-_]?/i, ""))}</b></div>
          <div><span>Ngày phát hành</span><b>${release.published_at ? esc(fmt(String(release.published_at))) : "—"}</b></div>
          <div><span>Cập nhật số liệu</span><b>${providerRefresh ? esc(fmt(providerRefresh)) : "—"}</b></div>
        </div>
      </article>

      <article class="ops-panel system-service-card">
        <div class="system-service-head"><div><span class="system-provider">Kết nối trực tiếp</span><h3>Đồng bộ tức thời</h3></div><b class="system-health ${realtimeState === "connected" ? "ok" : "warn"}">${realtimeState === "connected" ? "Đã kết nối" : "Đang nối lại"}</b></div>
        <p class="system-service-desc"></p>
        <div class="system-facts">
          <div><span>Người có kết nối</span><b>${systemNum(realtime.online_users)}</b></div>
          <div><span>WebSocket đang mở</span><b>${systemNum(realtime.online_sessions)}</b></div>
          <div><span>Mốc đồng bộ</span><b>${systemNum(realtime.max_seq).toLocaleString("vi-VN")}</b></div>
          <div><span>Bản ghi đồng bộ còn lưu</span><b>${systemNum(realtime.retained_events).toLocaleString("vi-VN")}</b></div>
        </div>
      </article>
    </div>

    <div class="report-section-title"><h3>Dữ liệu nghiệp vụ đang lưu</h3><span>Số lượng bản ghi hiện tại</span></div>
    <article class="ops-panel">
      <div class="system-table-grid">
        <div><span>SKU</span><b>${systemNum(tables.sku_master).toLocaleString("vi-VN")}</b></div>
        <div><span>Đợt xử lý</span><b>${systemNum(tables.report_batches).toLocaleString("vi-VN")}</b></div>
        <div><span>Lượt báo Picker</span><b>${systemNum(tables.report_tickets).toLocaleString("vi-VN")}</b></div>
        <div><span>Lịch sử xử lý</span><b>${systemNum(tables.report_events).toLocaleString("vi-VN")}</b></div>
        <div><span>Bản ghi cập nhật</span><b>${systemNum(tables.realtime_events).toLocaleString("vi-VN")}</b></div>
        <div><span>Xác nhận kết quả</span><b>${systemNum(tables.result_acknowledgements).toLocaleString("vi-VN")}</b></div>
        <div><span>Nhật ký thao tác</span><b>${systemNum(tables.audit_log).toLocaleString("vi-VN")}</b></div>
        <div><span>Thiết bị nhận thông báo</span><b>${systemNum(tables.fcm_devices).toLocaleString("vi-VN")}</b></div>
      </div>
      <div class="system-status-strip">
        <span>10 phút gần nhất <b>${systemNum(business.reports_last_10_minutes)} lượt báo</b></span>
        <span>24 giờ gần nhất <b>${systemNum(business.reports_last_24_hours)} lượt báo</b></span>
        <span>Đang chờ xử lý <b>${systemNum(batchStatus.PENDING)} đợt / ${systemNum(ticketStatus.OPEN)} Picker</b></span>
      </div>
    </article>

    <div class="report-section-title"><h3>Bài kiểm tra tải gần nhất</h3></div>
    <article class="ops-panel">
      ${loadTest.test_id ? `
        <div class="system-load-grid">
          <div><span>Lượt báo thành công</span><b>${successfulLoad.toLocaleString("vi-VN")} / ${systemNum(loadTest.requested_reports).toLocaleString("vi-VN")}</b></div>
          <div><span>Picker tham gia</span><b>${systemNum(loadTest.picker_count)}</b></div>
          <div><span>SKU phát sinh</span><b>${systemNum(loadTest.unique_skus_reported)} / ${systemNum(loadTest.sku_count)}</b></div>
          <div><span>Thời gian chạy</span><b>${systemNum(loadTest.duration_seconds).toFixed(1)} giây</b></div>
          <div><span>Phản hồi bình quân</span><b>${systemNum(loadTest.average_ms).toFixed(1)} ms</b></div>
          <div><span>95% yêu cầu dưới</span><b>${systemNum(loadTest.p95_ms).toFixed(1)} ms</b></div>
        </div>
        <p class="system-test-note">Hoàn thành ${esc(String(loadTest.completed_at ? fmt(String(loadTest.completed_at)) : "—"))}.</p>
      ` : `<div class="ops-empty">Chưa có kết quả kiểm tra tải.</div>`}
    </article>
  </section>`;
}

function renderLegacyDevices(): string {
  return renderSystem();
}

function logSourceLabel(source: unknown): string {
  return String(source || "").toUpperCase() === "ANDROID" ? "Android" : "Web";
}

function logSectionLabel(section: unknown): string {
  const labels: Record<string, string> = {
    picker: "Báo thiếu hàng",
    operations: "Xử lý báo hàng",
    results: "Kết quả gần đây",
    shift: "Ca vận hành",
    sku: "Danh mục SKU",
    hr: "Nguồn nhân sự",
    users: "Nhân sự & tài khoản",
    sla: "Thời gian xử lý",
    dashboard: "Tổng quan",
    reports: "Báo cáo chi tiết",
    system: "Trạng thái hệ thống",
    devices: "Trạng thái hệ thống",
    logs: "Nhật ký",
    versions: "Trạng thái hệ thống",
    account: "Tài khoản",
  };
  return labels[String(section || "").toLowerCase()] || "Trang ứng dụng";
}

function renderRuntimeLogSummary(): string {
  if (!runtimeLogDetail) return `<div class="ops-empty">Chưa chọn nhật ký.</div>`;
  const content = systemObj(runtimeLogDetail.content);
  const receipt = systemObj(content.archive_receipt || content.receipt);
  const payload = systemObj(content.payload);
  const browser = systemObj(payload.browser);
  const connection = systemObj(browser.connection);
  const memory = systemObj(browser.memory);
  const performanceInfo = systemObj(payload.performance);
  const navigation = systemObj(performanceInfo.navigation);
  const resources = systemObj(performanceInfo.resources);
  const state = systemObj(payload.state);
  const queueState = systemObj(state.queue);
  const recentResultState = systemObj(state.recent_results);
  const realtime = systemObj(state.realtime);
  const device = systemObj(content.device);
  const dom = systemObj(payload.dom);
  const recentEvents = Array.isArray(payload.recent_events) ? payload.recent_events.map(systemObj) : [];
  const longTasks = Array.isArray(performanceInfo.long_tasks) ? performanceInfo.long_tasks.map(systemObj) : [];
  const slowResources = Array.isArray(resources.slowest) ? resources.slowest.map(systemObj) : [];
  const errorEvents = recentEvents.filter((item) => String(item.level || "").toUpperCase() === "ERROR");
  const apiEvents = recentEvents.filter((item) => String(item.category || "").toUpperCase() === "API");
  const renderEvents = recentEvents.filter((item) => String(item.category || "").toUpperCase() === "RENDER");
  const realtimeEvents = recentEvents.filter((item) => String(item.category || "").toUpperCase() === "REALTIME");
  const sourceLabel = logSourceLabel(content.source || runtimeLogSource);
  const severity = String(content.severity || "").toUpperCase() === "ERROR" ? "Có lỗi" : "Bình thường";
  const receiptStatus = Number(receipt.receipt_version) === 2
    ? (receipt.status === "ARCHIVE_SYNCED" && receipt.durable === true ? "Đã lưu bền vững (R2)" : "Chờ xác nhận R2")
    : content.archive_status === "DRIVE_SYNCED" ? "Đã lưu Drive (tương thích)" : "Chưa có xác nhận lưu trữ";
  const syncState = String(realtime.state || "").toLowerCase() === "connected"
    ? "Đã kết nối"
    : String(realtime.state || "").toLowerCase() === "offline"
      ? "Mất kết nối"
      : "Đang kết nối lại";
  const networkState = browser.online === false ? "Mất kết nối" : "Bình thường";
  const rtt = Number(connection.rtt_ms);
  const usedMemory = Number(memory.used_js_heap_bytes);
  const queueTotal = Number(queueState.total ?? state.queue_count ?? 0);
  const recentTotal = Number(recentResultState.total ?? state.recent_result_count ?? 0);
  const averageDuration = (items: Record<string, any>[]): string => {
    const values = items.map((item) => Number(item.duration_ms)).filter((value) => Number.isFinite(value) && value >= 0);
    if (!values.length) return "—";
    return `${Math.round(values.reduce((sum, value) => sum + value, 0) / values.length)} ms`;
  };
  const recentEventRows = recentEvents.slice(-30).reverse().map((item) => {
    const category = String(item.category || item.level || "APP");
    const name = String(item.name || item.message || "Hoạt động");
    const duration = Number(item.duration_ms);
    return `<div class="diagnostic-event-row"><span>${esc(fmt(String(item.at || "")))}</span><b>${esc(category)}</b><strong>${esc(name)}</strong><em>${Number.isFinite(duration) && duration > 0 ? `${Math.round(duration)} ms` : ""}</em></div>`;
  }).join("");
  const slowResourceRows = slowResources.slice(0, 12).map((item) => `
    <div class="diagnostic-event-row"><span>${esc(String(item.initiator || "resource"))}</span><b>${esc(String(item.path || "—"))}</b><strong>${Math.round(Number(item.duration_ms || 0))} ms</strong><em>${fmtBytes(item.transfer_size_bytes)}</em></div>
  `).join("");
  const longTaskRows = longTasks.slice(-12).reverse().map((item) => `
    <div class="diagnostic-event-row"><span>${esc(fmt(String(item.at || "")))}</span><b>Tác vụ dài</b><strong>${Math.round(Number(item.duration_ms || 0))} ms</strong><em></em></div>
  `).join("");
  return `<div class="log-detail-summary">
    <div class="system-facts diagnostic-facts">
      <div><span>Nguồn</span><b>${esc(sourceLabel)}</b></div>
      <div><span>Thời điểm</span><b>${esc(fmt(String(content.generated_at || runtimeLogDetail.file.created_at || "")))}</b></div>
      <div><span>Tình trạng</span><b>${esc(severity)}</b></div>
      <div><span>Lưu trữ</span><b>${esc(receiptStatus)}</b></div>
      <div><span>Thiết bị</span><b>${esc(String(device.label || device.platform || "—"))}</b></div>
      <div><span>Trang đang mở</span><b>${esc(logSectionLabel(state.section))}</b></div>
      <div><span>Kết nối mạng</span><b>${esc(networkState)}</b></div>
      <div><span>Đồng bộ tức thời</span><b>${esc(syncState)}</b></div>
      <div><span>Độ trễ mạng</span><b>${Number.isFinite(rtt) && rtt >= 0 ? `${Math.round(rtt)} ms` : "—"}</b></div>
      <div><span>Bộ nhớ trình duyệt</span><b>${Number.isFinite(usedMemory) && usedMemory >= 0 ? fmtBytes(usedMemory) : "—"}</b></div>
      <div><span>SKU đang chờ xử lý</span><b>${queueTotal.toLocaleString("vi-VN")}</b></div>
      <div><span>Kết quả gần đây</span><b>${recentTotal.toLocaleString("vi-VN")}</b></div>
      <div><span>Lỗi ghi nhận gần đây</span><b>${errorEvents.length.toLocaleString("vi-VN")}</b></div>
      <div><span>API trung bình</span><b>${averageDuration(apiEvents)}</b></div>
      <div><span>Render trung bình</span><b>${averageDuration(renderEvents)}</b></div>
      <div><span>Sự kiện realtime</span><b>${realtimeEvents.length.toLocaleString("vi-VN")}</b></div>
      <div><span>Tác vụ dài</span><b>${longTasks.length.toLocaleString("vi-VN")}</b></div>
      <div><span>DOM hiện tại</span><b>${systemNum(dom.nodes).toLocaleString("vi-VN")} phần tử</b></div>
      <div><span>Tải trang</span><b>${navigation.duration_ms == null ? "—" : `${Math.round(Number(navigation.duration_ms))} ms`}</b></div>
    </div>
    <section class="diagnostic-section"><h4>Hoạt động gần đây</h4><div class="diagnostic-event-list">${recentEventRows || '<div class="ops-empty">Chưa có sự kiện gần đây.</div>'}</div></section>
    <section class="diagnostic-section"><h4>Tài nguyên tải chậm</h4><div class="diagnostic-event-list">${slowResourceRows || '<div class="ops-empty">Không có dữ liệu tài nguyên.</div>'}</div></section>
    <section class="diagnostic-section"><h4>Tác vụ trình duyệt kéo dài</h4><div class="diagnostic-event-list">${longTaskRows || '<div class="ops-empty">Không ghi nhận tác vụ dài.</div>'}</div></section>
  </div>`;
}

function auditActionLabel(action: string): string {
  const labels: Record<string, string> = {
    SKU_IMPORT: "Cập nhật danh mục SKU",
    BATCH_RESOLVE: "Xử lý báo hàng",
    BATCH_CORRECT: "Sửa kết quả báo hàng",
    SLA_CONFIG_UPDATE: "Cập nhật thời gian xử lý",
    USER_CREATE: "Tạo tài khoản",
    USER_UPDATE: "Cập nhật tài khoản",
    USER_PASSWORD_CHANGE_BY_MANAGER: "Đổi mật khẩu tài khoản",
    PICKER_DELETE: "Xóa Picker",
    PICKER_ENABLE: "Mở lại Picker",
    PICKER_DISABLE: "Dừng Picker",
    PICKER_BULK_ACTION: "Thao tác Picker hàng loạt",
    HR_PICKER_SYNC: "Đồng bộ Picker",
    USER_CREATE_ROLLBACK: "Hoàn tác tạo tài khoản",
    MANAGED_USER_DELETE: "Xóa tài khoản quản trị / Reporter",
    AI_GRANT_CREATE: "Cấp quyền AI đọc log",
    AI_GRANT_ROTATE: "Thay khóa quyền AI đọc log",
    AI_GRANT_REVOKE: "Thu hồi quyền AI đọc log",
  };
  return labels[action] || action.replaceAll("_", " ");
}

function auditTargetLabel(row: AdminAuditItem): string {
  const metadata = row.metadata || {};
  if (row.action === "BATCH_RESOLVE") {
    const result = String(metadata.resolution || "");
    const label = result === "HAS_STOCK" ? "Xác nhận Có hàng" : result === "SKIP_ALLOWED" ? "Cho phép bỏ qua" : "Xử lý báo hàng";
    return metadata.sku ? `${label} · SKU ${String(metadata.sku)}` : label;
  }
  if (row.action === "BATCH_CORRECT") return metadata.sku ? `Sửa Skip thành Có hàng · SKU ${String(metadata.sku)}` : "Sửa Skip thành Có hàng";
  const target = [row.target_type, row.target_id].filter(Boolean).join(" · ");
  return target || "—";
}

// WEB carries two writers: the browser session and the Worker scheduler
// checkpoint. The checkpoint is uploaded with the inventory-worker device id,
// so the label is read from metadata and never inferred from content.
function journalSourceBadge(source: JournalSource, record: RootR2LogRecord): string {
  if (source !== "WEB") return "";
  const alias = String(record.device_alias || "").toUpperCase();
  if (!alias || alias === "UNKNOWN") return `<span class="badge">Không rõ nguồn</span>`;
  return alias.includes("INVENTORY-WORKER")
    ? `<span class="badge">Worker checkpoint</span>`
    : `<span class="badge">Trình duyệt</span>`;
}

function renderJournalDetail(): string {
  if (!rootR2LogSelected) return `<div class="ops-empty">Chọn một bản ghi để xem tóm tắt và nội dung.</div>`;
  const record = rootR2LogSelected;
  const body = rootR2LogDetail === null ? "" : JSON.stringify(rootR2LogDetail, null, 2);
  return `<div class="log-detail-summary">
    <div class="log-detail-filename"><span>Tên file</span><code tabindex="0" title="${esc(record.name)}">${esc(record.name)}</code></div>
    <div class="system-facts diagnostic-facts">
      <div><span>Nguồn</span><b>${esc(record.source)}</b></div>
      <div><span>Mức độ</span><b>${esc(record.severity)}</b></div>
      <div><span>Giờ Việt Nam</span><b>${esc(fmt(record.generated_at || record.received_at))}</b></div>
      <div><span>Đã nhận</span><b>${esc(fmt(record.received_at))}</b></div>
      <div><span>Dung lượng</span><b>${esc(fmtBytes(record.content_size_bytes))}</b></div>
      <div><span>Thiết bị</span><b>${esc(record.device_alias || "UNKNOWN")}</b></div>
      <div><span>Phiên bản</span><b>${esc(record.app_version || "UNKNOWN")}</b></div>
      <div><span>Ca</span><b>${esc(record.shift_code || "UNKNOWN")}</b></div>
      <div><span>Mã bản ghi</span><b class="log-wrap-anywhere" tabindex="0">${esc(record.id)}</b></div>
      <div><span>SHA-256</span><b class="log-wrap-anywhere" tabindex="0">${esc(record.content_sha256)}</b></div>
    </div>
    <section class="diagnostic-section"><h4>Nội dung bản ghi</h4>
      <pre class="log-content">${esc(body || "Đang tải nội dung…")}</pre>
    </section>
  </div>`;
}

function renderLogs(): string {
  const auditPageFrom = auditTotal ? auditOffset + 1 : 0;
  const auditPageTo = Math.min(auditTotal, auditOffset + auditRows.length);
  const rootActive = roleRealRoot();
  // The five R2 sources and their AI grants are ROOT-only; a role without that
  // grant sees only the audit tab instead of a tab that would fail at the server.
  const visibleViews = (Object.keys(JOURNAL_TAB_LABEL) as LogView[]).filter((view) => rootActive || view === "AUDIT");
  const activeView: LogView = journalActiveView();
  const auditActive = activeView === "AUDIT";
  const aiActive = activeView === "AI";
  const sourceActive = !auditActive && !aiActive;
  // The loaded pass owns the window count; rendering never reads the clock.
  const windowCount = rootR2WindowCount;
  const dateHintText = logDateMode === "ALL"
    ? "Tất cả = mọi bản ghi còn lưu"
    : `00:00–24:00 giờ VN${activeView !== "AUDIT" && windowCount > 1 ? ` · ${windowCount} cửa sổ ${JOURNAL_MAX_WINDOW_MS / 86_400_000} ngày` : ""}`;
  return `<section class="ops-route logs-workspace">
    <div class="workspace-tabs" role="tablist" aria-label="Nguồn nhật ký">
      ${visibleViews.map((view) => `<button type="button" class="workspace-tab ${activeView === view ? "active" : ""}" role="tab" aria-selected="${activeView === view}" data-log-view="${view}">${esc(JOURNAL_TAB_LABEL[view])}</button>`).join("")}
    </div>
    ${activeView !== "AI" ? `<div class="journal-top-bar">
      <form id="log-date-range" class="toolbar log-retention-window" aria-label="Khoảng nhật ký">
        <label>Kiểu chọn<select name="mode">
          <option value="DAY" ${logDateMode === "DAY" ? "selected" : ""}>Một ngày</option>
          <option value="RANGE" ${logDateMode === "RANGE" ? "selected" : ""}>Khoảng ngày</option>
          <option value="ALL" ${logDateMode === "ALL" ? "selected" : ""}>Tất cả</option>
        </select></label>
        <label data-date-field="day" ${logDateMode === "DAY" ? "" : "hidden"}>Ngày<input type="date" name="day" value="${esc(logDay)}" max="${esc(dateDaysAgo(0))}" ${logDateMode === "DAY" ? "required" : "disabled"} /></label>
        <label data-date-field="from" ${logDateMode === "RANGE" ? "" : "hidden"}>Từ ngày<input type="date" name="from" value="${esc(logFrom)}" max="${esc(dateDaysAgo(0))}" ${logDateMode === "RANGE" ? "required" : "disabled"} /></label>
        <label data-date-field="to" ${logDateMode === "RANGE" ? "" : "hidden"}>Đến ngày<input type="date" name="to" value="${esc(logTo)}" max="${esc(dateDaysAgo(0))}" ${logDateMode === "RANGE" ? "required" : "disabled"} /></label>
        <button class="secondary" type="submit">Áp dụng</button>
        <span class="muted journal-date-hint" data-date-hint>${esc(dateHintText)}</span>
      </form>
      ${activeView === "WEB" ? `<div class="journal-web-actions" aria-label="Log Web cục bộ"><button type="button" class="secondary" id="send-web-log">Gửi log Web ngay</button><button type="button" class="secondary" id="download-support-log">Tải log Web xuống</button></div>` : ""}
    </div>` : ""}
    ${sourceActive ? `
      <div class="toolbar journal-filter-bar" aria-label="Bộ lọc nhật ký">
        <label>Mức độ<select id="journal-severity-filter"><option value="">Tất cả mức độ</option><option value="INFO" ${rootR2SeverityFilter === "INFO" ? "selected" : ""}>Thông tin</option><option value="ERROR" ${rootR2SeverityFilter === "ERROR" ? "selected" : ""}>Lỗi</option></select></label>
        <label>Thiết bị<input id="journal-device-filter" type="search" value="${esc(rootR2DeviceFilter)}" placeholder="Alias / UNKNOWN" title="Nhập alias thiết bị hoặc UNKNOWN để lọc" maxlength="160" autocomplete="off" /></label>
        <label>Phiên bản<input id="journal-app-version-filter" type="search" value="${esc(rootR2AppVersionFilter)}" placeholder="VD: vc129" maxlength="80" autocomplete="off" /></label>
        <label>Ca<input id="journal-shift-filter" type="search" value="${esc(rootR2ShiftFilter)}" placeholder="VD: CA_1" maxlength="32" autocomplete="off" /></label>
        <div class="journal-filter-actions">
          <button type="button" class="secondary" id="journal-apply-filters">Lọc</button>
          <button type="button" class="secondary" id="refresh-journal-logs">Tải lại</button>
          <button type="button" class="secondary" id="export-journal-logs">Tải toàn bộ kết quả (ZIP)</button>
        </div>
      </div>
      <div class="journal-status-bar">
        <span class="muted" role="status" aria-live="polite">${esc(rootR2LogStatus)}</span>
        <span class="muted" role="status" aria-live="polite">ZIP: ${esc(rootR2ExportStatus)}</span>
      </div>
      <div class="logs-layout">
        <article class="ops-panel log-list-panel">
          <div class="ops-panel-title"><div><h3>${esc(JOURNAL_TAB_LABEL[activeView])}</h3><p>Mới nhất trước · tối đa ${RUNTIME_LOG_PAGE_SIZE} bản ghi/trang · giờ Việt Nam</p></div></div>
          <div class="log-list">${rootR2Logs.length ? rootR2Logs.map((item) => `<button type="button" class="log-row ${rootR2LogSelected?.id === item.id ? "selected" : ""}" data-root-r2-log="${esc(item.id)}" title="${esc(item.name)}"><span class="log-severity ${item.severity === "ERROR" ? "error" : "info"}">${item.severity === "ERROR" ? "Lỗi" : "Thông tin"}</span><div><strong>${esc(item.name)}</strong><small>${esc(fmt(item.generated_at || item.received_at))} · ${Math.max(1, Math.round(item.content_size_bytes / 1024))} KB</small><small>Thiết bị ${esc(item.device_alias || "UNKNOWN")} · Phiên bản ${esc(item.app_version || "UNKNOWN")} · Ca ${esc(item.shift_code || "UNKNOWN")}</small>${journalSourceBadge(activeView as JournalSource, item)}</div></button>`).join("") : `<div class="ops-empty">Chưa có bản ghi trong khoảng đã chọn.</div>`}</div>
          <div class="user-pagination"><span>${rootR2WindowCount ? `Trang ${rootR2CursorIndex + 1} · đang hiển thị ${rootR2Logs.length} bản ghi · cửa sổ ${Math.min(rootR2WindowCount, (rootR2Pages[rootR2CursorIndex]?.window ?? 0) + 1)}/${rootR2WindowCount}` : "Không có cửa sổ dữ liệu"}</span><div><button class="secondary" id="journal-prev" ${rootR2CursorIndex <= 0 ? "disabled" : ""}>Trang trước</button><button class="secondary" id="journal-next" ${rootR2NextPage ? "" : "disabled"}>Trang sau</button></div></div>
        </article>
        <article class="ops-panel log-detail-panel">
          <div class="ops-panel-title"><div><h3>Tóm tắt nhật ký</h3><p>Nội dung chỉ hiển thị sau khi xác minh SHA-256.</p></div>${rootR2LogSelected ? `<button type="button" class="secondary journal-back-btn" id="journal-back-to-list">← Danh sách</button>` : ""}</div>
          ${renderJournalDetail()}
        </article>
      </div>
    ` : ""}
    ${activeView === "LAUNCHER" && rootActive ? `
      <article class="ops-panel">
        <div class="ops-panel-title"><div><h3>Kiểm tra log Launcher trên Service</h3></div>
          <button type="button" class="secondary" id="check-launcher-logs">Kiểm tra service</button>
        </div>
        ${launcherLogDiagnostics ? `
          <div class="ops-summary-grid">
            <div>HTTP POST tới service: <strong>${Number(launcherLogDiagnostics.ingress_http_attempts || 0).toLocaleString("vi-VN")}</strong></div>
            <div>HTTP gần nhất: <strong>${esc(Object.entries(launcherLogDiagnostics.ingress_http_statuses || {}).map(([status,count]) => `${status}: ${count}`).join(" · ") || "Chưa ghi nhận")}</strong></div>
            <div>Đã nhận trong 7 ngày: <strong>${Number(launcherLogDiagnostics.received || 0).toLocaleString("vi-VN")}</strong></div>
            <div>Đã xác nhận Drive: <strong>${Number(launcherLogDiagnostics.drive_synced || 0).toLocaleString("vi-VN")}</strong></div>
            <div>Đang chờ Drive: <strong>${Number(launcherLogDiagnostics.pending_drive || 0).toLocaleString("vi-VN")}</strong></div>
            <div>Chờ Drive có lỗi: <strong>${Number(launcherLogDiagnostics.pending_with_error || 0).toLocaleString("vi-VN")}</strong></div>
          </div>
          <p>Quyền thư mục Drive theo OAuth Worker: <strong>${esc(launcherLogDiagnostics.drive_folder_check?.status || "CHƯA_XÁC_MINH")}</strong>
            ${launcherLogDiagnostics.drive_folder_check?.folder_url && launcherLogDiagnostics.drive_folder_check.status === "ACCESSIBLE_WRITABLE"
              ? ` · <a href="${esc(launcherLogDiagnostics.drive_folder_check.folder_url)}" target="_blank" rel="noopener noreferrer">Mở thư mục Drive</a>` : ""}
          </p>
          <p class="muted">Theo dõi HTTP từ: ${launcherLogDiagnostics.ingress_monitor_started_at ? esc(fmt(launcherLogDiagnostics.ingress_monitor_started_at)) : "Chưa có dữ liệu"} · POST gần nhất: ${launcherLogDiagnostics.ingress_last_at ? esc(fmt(launcherLogDiagnostics.ingress_last_at)) : "Chưa có"}</p>
          <p class="muted">Log được lưu gần nhất: ${launcherLogDiagnostics.last_received_at ? esc(fmt(launcherLogDiagnostics.last_received_at)) : "Chưa có"} · Kiểm tra lúc: ${esc(fmt(launcherLogDiagnostics.checked_at))}</p>
          <p>${launcherLogDiagnostics.received === 0 ? "Service chưa ghi nhận log Launcher trong 7 ngày: kiểm tra lịch gửi, kết nối và DeviceKey trên PDA." : launcherLogDiagnostics.pending_drive > 0 ? "Service đã nhận log Launcher nhưng còn tồn đọng trước bước Drive. Kiểm tra nhóm lỗi lưu trữ bên dưới." : "Service đã nhận log; không còn log Launcher chờ Drive trong cửa sổ 7 ngày."}</p>
          <p class="muted">Nhóm lỗi gần nhất (${Number(launcherLogDiagnostics.recent_failure_sample_count || 0)} mẫu): ${Object.entries(launcherLogDiagnostics.recent_failure_classes || {}).map(([name,count]) => `${esc(name)}: ${Number(count)}`).join(" · ") || "Không ghi nhận lỗi lưu Drive"}</p>
        ` : `<p class="muted">Chưa kiểm tra. Bấm “Kiểm tra service” để đọc trạng thái thực tế.</p>`}
      </article>` : ""}
    ${auditActive ? `
      <article class="ops-panel audit-history-panel">
        <div class="ops-panel-title audit-panel-head">
          <div><h3>Lịch sử thao tác Admin / Reporter / Root</h3><span class="muted">Đang hiển thị ${auditPageFrom}–${auditPageTo} / ${auditTotal.toLocaleString("vi-VN")} bản ghi</span></div>
          <div class="audit-head-actions">
            <button type="button" class="secondary" id="export-journal-logs">Tải toàn bộ kết quả (ZIP)</button>
            <button class="secondary" id="audit-prev" ${auditOffset <= 0 ? "disabled" : ""}>Trang trước</button>
            <button class="secondary" id="audit-next" ${auditOffset + AUDIT_PAGE_SIZE >= auditTotal ? "disabled" : ""}>Trang sau</button>
          </div>
        </div>
        <div class="audit-controls-row">
          <form id="audit-filter" class="report-filter-row audit-filter-row">
            <label>Quyền<select name="role"><option value="">Tất cả</option>${["REPORTER","ADMIN","ROOT"].map((role) => `<option value="${role}" ${auditRole === role ? "selected" : ""}>${esc(businessRoleLabel(role))}</option>`).join("")}</select></label>
            <label class="audit-query-field">Tìm kiếm<input name="query" value="${esc(auditQuery)}" placeholder="Người dùng / thao tác / đối tượng" /></label>
            <button class="secondary" type="submit">Áp dụng</button>
          </form>
          <span class="muted audit-export-status" role="status" aria-live="polite">ZIP: ${esc(rootR2ExportStatus)}</span>
        </div>
        <div class="table-wrap audit-table"><table><thead><tr><th>Thời gian</th><th>Người thao tác</th><th>Quyền</th><th>Thao tác</th><th>Đối tượng / kết quả</th></tr></thead><tbody>
          ${auditRows.length ? auditRows.map((row) => `<tr><td>${esc(fmt(row.created_at))}</td><td><strong>${esc(row.actor_display_name || row.actor_employee_code || row.actor_user_id)}</strong><small class="audit-actor-code">${esc(row.actor_employee_code || row.actor_user_id)}</small></td><td><span class="badge">${esc(businessRoleLabel(row.actor_role))}</span></td><td>${esc(auditActionLabel(row.action))}</td><td class="log-wrap-anywhere">${esc(auditTargetLabel(row))}</td></tr>`).join("") : `<tr><td colspan="5" class="ops-empty">Chưa có thao tác phù hợp.</td></tr>`}
        </tbody></table></div>
      </article>
    ` : ""}
    ${aiActive ? `
      <article class="ops-panel ai-grants-panel" aria-labelledby="journal-ai-title">
        <div class="ops-panel-title"><div><h3 id="journal-ai-title">Quyền AI đọc log</h3><p>Chỉ ROOT thật theo role và base_role đã lưu mới quản trị được quyền này.</p></div></div>
        ${rootActive ? `
          ${aiGrantOneTimeToken ? `<div class="notice success"><strong>Khóa AI của “${esc(aiGrantOneTimeLabel)}” chỉ hiển thị một lần.</strong><p>Lưu khóa vào kho bí mật của máy AI; không đưa vào URL, dòng lệnh, mã nguồn, ảnh hay log.</p><code id="ai-grant-token-value">${esc(aiGrantOneTimeToken)}</code><div class="user-row-actions"><button type="button" class="secondary" id="ai-grant-copy-token">Sao chép khóa</button><button type="button" class="secondary" id="ai-grant-dismiss-token">Đã lưu, ẩn khóa</button></div></div>` : ""}
          <form id="ai-grant-form" class="ops-form-grid ai-grant-form">
            <label>Tên agent<input name="label" required maxlength="80" placeholder="VD: AI phân tích log Beta" /></label>
            <label>Hạn dùng (ngày)<input name="expires_in_days" type="number" min="1" max="30" value="7" required /></label>
            <label>Giới hạn bản ghi<input name="max_records" type="number" min="1" max="200000" value="5000" required /></label>
            <label>Giới hạn lần tải<input name="max_downloads" type="number" min="1" max="20" value="2" required /></label>
            <label>Từ ngày dữ liệu<input name="data_from" type="date" required value="${esc(dateDaysAgo(30))}" /></label>
            <label>Đến ngày dữ liệu<input name="data_to" type="date" required value="${esc(dateDaysAgo(0))}" /></label>
            <fieldset class="span ai-grant-sources"><legend>Nguồn được đọc</legend>
              <div class="ai-grant-sources-grid">
                ${(["WEB", "ANDROID", "LAUNCHER", "AGENT", "MANAGER"] as JournalSource[]).map((source) => `<label class="ai-grant-source-option"><input type="checkbox" name="sources" value="${source}" ${source === "WEB" ? "checked" : ""}/><span>${esc(JOURNAL_TAB_LABEL[source])}</span></label>`).join("")}
              </div>
            </fieldset>
            <div class="ops-form-actions span ai-grant-submit-row"><button type="submit" class="primary">Cấp khóa AI</button><span class="muted" role="status" aria-live="polite">${esc(aiGrantStatus)}</span></div>
          </form>
          <div class="table-wrap ai-grants-table"><table><thead><tr><th>Tên / Mã quyền</th><th>Nguồn</th><th>Dữ liệu</th><th>Đã đọc</th><th>Tải</th><th>Hạn</th><th>Dùng gần nhất</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>
            ${aiGrants.length ? aiGrants.map((grant) => `<tr data-ai-grant="${esc(grant.grant_id)}">
              <td class="ai-grant-name-cell"><strong class="ai-grant-label">${esc(grant.label)}</strong><small class="ai-grant-id" tabindex="0" title="${esc(grant.grant_id)}">${esc(grant.grant_id)}</small></td>
              <td class="ai-grant-sources-cell">${grant.sources.map((source) => esc(JOURNAL_TAB_LABEL[source as JournalSource] || source)).join("<br>")}</td>
              <td><small>${esc(fmt(grant.data_from))} → ${esc(fmt(grant.data_to))}</small></td>
              <td>${Number(grant.used_records).toLocaleString("vi-VN")} / ${Number(grant.max_records).toLocaleString("vi-VN")}</td>
              <td>${Number(grant.used_downloads).toLocaleString("vi-VN")} / ${Number(grant.max_downloads).toLocaleString("vi-VN")}</td>
              <td>${esc(fmt(grant.expires_at))}</td>
              <td>${grant.last_used_at ? esc(fmt(grant.last_used_at)) : "Chưa dùng"}${grant.use_count ? `<small class="ai-grant-use-count">${Number(grant.use_count)} lượt</small>` : ""}</td>
              <td><span class="badge">${esc(grant.status === "ACTIVE" ? "Đang hiệu lực" : grant.status === "REVOKED" ? "Đã thu hồi" : "Hết hạn")}</span></td>
              <td class="user-row-actions ai-grant-actions-cell">${grant.status === "ACTIVE" ? `<button type="button" class="secondary" data-ai-grant-rotate="${esc(grant.grant_id)}">Thay khóa</button><button type="button" class="danger" data-ai-grant-revoke="${esc(grant.grant_id)}">Thu hồi</button>` : `<button type="button" class="secondary" disabled>Hết hiệu lực</button>`}</td>
            </tr>`).join("") : `<tr><td colspan="9" class="ops-empty">Chưa cấp quyền AI đọc log nào.</td></tr>`}
          </tbody></table></div>
          <p class="muted ai-grant-note">Khóa AI chỉ đọc R2 đã che, đúng nguồn và khoảng đã cấp; thu hồi áp cả bản xuất.</p>
        ` : `<p class="notice danger">Chỉ ROOT thực được xem quản trị quyền AI đọc log.</p>`}
      </article>
    ` : ""}
  </section>`;
}

function renderLegacyLogs(): string {
  return renderLogs();
}

function renderLegacyVersions(): string {
  return renderSystem();
}

function renderSystemReset(): string {
  if (!profile || profile.role !== "ROOT" || profile.base_role !== "ROOT") {
    return `<section class="ops-route"><div class="notice danger">Chỉ ROOT thực được truy cập Đặt lại hệ thống.</div></section>`;
  }
  const counts = systemResetPreview?.counts || {};
  const relay = systemResetPreview?.confirmation_relay;
  const relayCount = relay?.status === "ok"
    ? Object.values(relay.counts || {}).reduce((sum, value) => sum + Number(value || 0), 0)
    : null;
  const items: Array<{ scope: SystemResetScope; title: string; detail: string; count: string; tone?: string }> = [
    { scope: "PICKER_ACCOUNTS", title: "Tài khoản Picker", detail: "Xóa Picker trong InventoryCore và Firebase Authentication. Không xóa hoặc sửa Google Sheet nhân sự.", count: Number(counts.picker_accounts || 0).toLocaleString("vi-VN") },
    { scope: "REPORTER_ACCOUNTS", title: "Tài khoản Reporter", detail: "Xóa tài khoản Reporter, phiên và thiết bị liên quan. Lịch sử báo hàng chỉ xóa khi chọn riêng mục Lịch sử.", count: Number(counts.reporter_accounts || 0).toLocaleString("vi-VN") },
    { scope: "ADMIN_ACCOUNTS", title: "Tài khoản Admin", detail: "Xóa Admin trong service, Firebase chính và Firebase alias Agent. Tài khoản ROOT luôn được giữ nguyên.", count: Number(counts.admin_accounts || 0).toLocaleString("vi-VN"), tone: "warning" },
    { scope: "SKU_MASTER", title: "Danh mục SKU", detail: "Đưa SKU Master trong service về 0. Không thay logic import và không tác động Google Sheet/Drive.", count: Number(counts.sku_master || 0).toLocaleString("vi-VN") },
    { scope: "OPEN_REPORTS", title: "Báo hàng đang xử lý", detail: "Xóa các đợt/ticket đang PENDING và dữ liệu đồng bộ liên quan; không tự xóa lịch sử đã kết thúc.", count: `${Number(counts.open_report_batches || 0).toLocaleString("vi-VN")} đợt`, tone: "warning" },
    { scope: "BUSINESS_HISTORY", title: "Lịch sử nghiệp vụ", detail: "Xóa các đợt đã kết thúc, ticket/event/ACK/realtime/archive marker trong service. File archive đã có trên Drive/Sheet không bị xóa.", count: `${Number(counts.history_batches || 0).toLocaleString("vi-VN")} đợt`, tone: "warning" },
    { scope: "SERVICE_LOGS", title: "Log kỹ thuật trong service", detail: "Xóa audit log và delivery-attempt telemetry trong InventoryCore. Không xóa file log đã lưu trên Google Drive.", count: `${Number(counts.audit_log || 0).toLocaleString("vi-VN")} audit` },
    { scope: "SESSIONS_DEVICES", title: "Phiên & thiết bị", detail: "Xóa FCM/presence và phiên Web/App của tài khoản không phải ROOT. ROOT hiện tại được bảo toàn.", count: `${Number(counts.fcm_devices || 0).toLocaleString("vi-VN")} thiết bị` },
    { scope: "RUNTIME_SETTINGS", title: "Cấu hình runtime", detail: "Đưa cấu hình SLA/app runtime và metadata kết nối nguồn nhân sự về mặc định. Không sửa/xóa nội dung Google Sheet nguồn.", count: `${Number(counts.app_config || 0) + Number(counts.hr_source_config || 0)} cấu hình`, tone: "warning" },
    { scope: "CONFIRMATION_RELAY", title: "Dữ liệu Xác nhận đơn Firestore", detail: "Xóa job/rate-limit/coordination/presence/confirmation-guard của luồng PDA ↔ Agent. Hệ thống chặn nếu còn job PENDING để tránh mất yêu cầu WMS đang chờ.", count: relayCount == null ? "Chưa đọc Firestore" : `${relayCount.toLocaleString("vi-VN")} tài liệu`, tone: "danger" },
  ];
  const allSelected = items.every((item) => systemResetSelected.has(item.scope));
  return `<section class="ops-route reset-workspace">
    <div class="business-page-head"><div><p>Chỉ xóa dữ liệu runtime đã chọn; giữ nguyên hệ thống và dữ liệu Google Sheets/Drive.</p></div></div>
    <div class="notice warning"><strong>ROOT được bảo toàn tuyệt đối:</strong> tài khoản ROOT, cơ chế mật khẩu một lần/khẩn cấp, Firebase identity và email khôi phục không nằm trong phạm vi reset.</div>
    <div class="reset-toolbar">
      <label class="reset-all"><input id="reset-select-all" type="checkbox" ${allSelected ? "checked" : ""}/> <strong>Chọn toàn bộ dữ liệu runtime</strong></label>
      <button class="secondary" id="reset-refresh-preview">Cập nhật số lượng</button>
      <button class="secondary" id="reset-read-relay">Đọc số lượng Firestore</button>
    </div>
    <div class="reset-card-grid">
      ${items.map((item) => `<label class="ops-panel reset-card ${item.tone || ""}">
        <input type="checkbox" data-reset-scope="${item.scope}" ${systemResetSelected.has(item.scope) ? "checked" : ""}/>
        <span class="reset-card-copy"><strong>${esc(item.title)}</strong><small>${esc(item.detail)}</small></span>
        <b>${esc(item.count)}</b>
      </label>`).join("")}
    </div>
    <article class="ops-panel reset-security-panel">
      <div class="ops-panel-title"><div><h3>Xác nhận bảo mật 2 lớp</h3><p>Bước 1 xác minh ROOT bằng mật khẩu một lần hoặc mật khẩu khẩn cấp. Bước 2 nhập mã 6 chữ số gửi tới email ROOT đã đăng ký. Mã có hiệu lực 10 phút và tối đa 5 lần thử.</p></div></div>
      <div class="ops-form-grid">
        <label class="span">Mã một lần / mật khẩu khẩn cấp ROOT<input id="reset-root-password" type="password" autocomplete="current-password" ${systemResetChallenge ? "disabled" : ""}/></label>
        ${systemResetChallenge ? `<div class="notice success span">Đã gửi mã tới ${esc(systemResetChallenge.emailHint)}. Hết hạn: ${esc(fmt(systemResetChallenge.expiresAt))}.</div>
          <label class="span">Mã xác nhận 6 chữ số<input id="reset-otp" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="000000" /></label>
          <div class="ops-form-actions"><button class="danger" id="reset-execute">XÁC NHẬN ĐẶT LẠI</button><button class="secondary" id="reset-cancel-challenge">Huỷ mã hiện tại</button></div>`
          : `<div class="ops-form-actions"><button class="danger" id="reset-request-code" ${systemResetSelected.size ? "" : "disabled"}>XÁC MINH MẬT KHẨU & GỬI MÃ</button></div>`}
      </div>
    </article>
    <div class="system-limit-box"><strong>Không bị tác động</strong><div>Tài khoản ROOT, cơ chế xác thực ROOT và email ROOT; Google Sheet nhân sự; dữ liệu Google Drive; mã nguồn GitHub; cấu trúc dữ liệu; logic, giao diện và kịch bản; tài khoản WMS.</div></div>
  </section>`;
}

function renderTools(): string {
  const pdaStableUrl = `${window.location.origin}/downloads/pda/public`;
  const agentStableUrl = `${window.location.origin}${agentAppRelease?.stable_download_path || "/downloads/agent/latest"}`;
  return `<section class="ops-route tools-workspace">
    <div class="tools-grid tools-grid-d112">
      <article class="ops-panel tool-card tool-card-primary pda-tool-card">
        <div class="tool-card-head">
          <img class="tool-icon-image" src="/app-icon.png" alt="" aria-hidden="true" />
          <div><h3>App PDA</h3><p>Android · Picker / Reporter</p></div>
        </div>
        <div class="pda-tool-body">
          <div class="pda-qr-shell">${pdaQrDataUrl ? `<img src="${pdaQrDataUrl}" alt="QR tải App PDA mới nhất" />` : `<div class="pda-qr-loading">Đang tạo QR…</div>`}<small>Quét để tải bản mới nhất</small></div>
          <div class="pda-release-info">
            <div class="tool-facts">
              <div><span>Phiên bản</span><strong>${esc(String(pdaAppRelease?.tag || "Đang tải…").replace(/^beta[-_]?/i, ""))}</strong></div>
              <div><span>Nền tảng</span><strong>Android 11+</strong></div>
              <div><span>Dung lượng</span><strong>${pdaAppRelease ? fmtBytes(pdaAppRelease.size_bytes) : "—"}</strong></div>
              <div><span>Phát hành</span><strong>${pdaAppRelease?.published_at ? esc(fmt(pdaAppRelease.published_at)) : "—"}</strong></div>
              <div><span>Kênh cập nhật</span><strong class="tool-channel-ok">Chính thức · hoạt động</strong></div>
            </div>
            <div class="tool-actions">
              <a class="primary tool-download" href="${esc(pdaStableUrl)}">Tải App PDA</a>
              <button type="button" class="secondary" id="copy-pda-link">Sao chép link</button>
            </div>
          </div>
        </div>
      </article>

      <article class="ops-panel tool-card">
        <div class="tool-card-head">
          <img class="tool-icon-image" src="/app-icon.png" alt="" aria-hidden="true" />
          <div><h3>Agent Windows</h3><p>Agent Auto Confirm Pick Pack</p></div>
        </div>
        <div class="tool-facts">
          <div><span>Phiên bản</span><strong>${esc(agentAppRelease?.tag || "Đang tải…")}</strong></div>
          <div><span>Nền tảng</span><strong>Windows · quyền User</strong></div>
          <div><span>Dung lượng</span><strong>${agentAppRelease ? fmtBytes(agentAppRelease.size_bytes) : "—"}</strong></div>
          <div><span>Phát hành</span><strong>${agentAppRelease?.published_at ? esc(fmt(agentAppRelease.published_at)) : "—"}</strong></div>
          <div><span>Kênh cập nhật</span><strong class="tool-channel-ok">Chính thức · hoạt động</strong></div>
        </div>
        <div class="tool-actions">
          <a class="primary tool-download" href="${esc(agentStableUrl)}">Tải Agent</a>
          <button type="button" class="secondary" id="copy-agent-link">Sao chép link</button>
        </div>
      </article>
    </div>
    <details class="ops-panel tool-guide tool-guide-d112">
      <summary>Hướng dẫn cài đặt</summary>
      <p>App: quét QR hoặc tải APK. Agent: tải EXE, đăng nhập và sử dụng.</p>
    </details>
  </section>`;
}

function renderMealStatusCard(period: "LUNCH" | "DINNER"): string {
  const record = period === "LUNCH" ? d167MealState?.lunch : d167MealState?.dinner;
  const title = period === "LUNCH" ? "Nghỉ trưa" : "Nghỉ tối";
  const early = period === "LUNCH" ? "11:00–11:30" : "18:00–18:30";
  const late = period === "LUNCH" ? "11:30–12:00" : "18:30–19:00";
  const selected = record?.choice === "EARLY" ? early : late;
  // EARLY: edit continuously until 12:00/19:00 VN, including the second
  // half-hour. LATE retains the original 11:00/18:00 VN cutoff.
  const cutoffUtcHour = (period === "LUNCH" ? 4 : 11) +
    (record?.choice === "EARLY" ? 1 : 0);
  const cutoff = d167MealState ? Date.parse(d167MealState.day_vn + "T00:00:00Z") +
    cutoffUtcHour * 60 * 60_000 : 0;
  const mayEdit = Boolean(record && profile &&
    (profile.role === "ADMIN" || profile.role === "ROOT" ||
     (profile.role === "REPORTER" && profile.user_id === record.confirmed_by)) &&
    Date.now() < cutoff);
  return `<article class="ops-panel d167-meal-card">
    <div class="ops-panel-title"><div><h3>${title}</h3></div>
      <span class="badge ${record ? "good" : "warning"}">${record ? "Đã xác nhận" : "Chưa xác nhận"}</span></div>
    ${record ? `<div class="ops-note"><strong>${esc(selected)}</strong> · Người xác nhận ban đầu: ${esc(record.confirmed_name || "Reporter")} · Cập nhật gần nhất: ${esc(fmt(record.confirmed_at))}</div>` :
      `<div class="ops-note">Chưa xác nhận: tự động Skip tạm dừng trong ${period === "LUNCH" ? "11:00–12:00" : "18:00–19:00"}; xử lý thủ công vẫn hoạt động.</div>`}
    ${mayEdit ? `<form class="d167-meal-edit" data-d167-meal-edit="${period}" style="display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;margin-top:14px">
      <label><span>Đổi giờ nghỉ</span><select name="choice" required>
        <option value="EARLY" ${record?.choice === "EARLY" ? "selected" : ""}>${early}</option>
        <option value="LATE" ${record?.choice === "LATE" ? "selected" : ""}>${late}</option>
      </select></label>
      <label><span>Mật khẩu xác nhận</span><input type="password" name="currentPassword" autocomplete="off" required maxlength="128" /></label>
      <button class="secondary" type="submit">Xác nhận đổi giờ</button>
    </form><p class="tiny muted">Cho phép đổi liên tục trước ${period === "LUNCH" ? (record?.choice === "EARLY" ? "12:00" : "11:00") : (record?.choice === "EARLY" ? "19:00" : "18:00")} (giờ Việt Nam).</p>` : ""}
    <form class="d167-meal-form" data-d167-meal-form="${period}" style="display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;margin-top:14px">
      <label><span>Giờ nghỉ</span><select name="choice" ${record ? "disabled" : ""}>
        <option value="EARLY">${early}</option><option value="LATE">${late}</option>
      </select></label>
      <button class="primary" ${record || !roleCanResolve() || !d167MealState || Date.now() >= Date.parse(d167MealState.day_vn + "T00:00:00Z") + (period === "LUNCH" ? 4 : 11) * 3600000 ? "disabled" : ""}>Xác nhận giờ nghỉ</button>
    </form>
  </article>`;
}

function renderD167MealOverlay(): string {
  if (!roleCanResolve() || !d167MealState) return "";
  const period = d167MealState.lunch_prompt_due ? "LUNCH" : d167MealState.dinner_prompt_due ? "DINNER" : null;
  if (!period) return "";
  const first = period === "LUNCH" ? "11:00–11:30" : "18:00–18:30";
  const second = period === "LUNCH" ? "11:30–12:00" : "18:30–19:00";
  return `<div class="modal d167-meal-overlay" role="dialog" aria-modal="true" aria-label="Xác nhận giờ nghỉ">
    <div class="modal-box" style="max-width:520px;text-align:left">
      <p class="muted">CA VẬN HÀNH · ${esc(d167MealState.day_vn)}</p>
      <h2>Chọn giờ ${period === "LUNCH" ? "nghỉ trưa" : "nghỉ tối"}</h2>
      <p>Vui lòng xác nhận khoảng nghỉ của đội Reporter. Trong khoảng đã xác nhận, hệ thống chỉ tạm dừng <strong>đồng hồ tự động Skip</strong>; xử lý báo hàng thủ công vẫn bình thường.</p>
      <form id="d167-meal-overlay-form" data-period="${period}">
        <label class="sla-radio-row"><input type="radio" name="choice" value="EARLY" required checked/><span><strong>${first}</strong></span></label>
        <label class="sla-radio-row"><input type="radio" name="choice" value="LATE" required/><span><strong>${second}</strong></span></label>
        <div class="modal-actions"><button type="submit" class="primary">Xác nhận giờ nghỉ</button></div>
      </form>
      <p class="muted"></p>
    </div></div>`;
}

function renderD167ShiftHistory(): string {
  const history = d167ShiftHistory;
  const options = [7, 30, 60].map(days => '<button type="button" class="secondary' +
    (shiftHistoryDays === days ? ' active' : '') + '" data-shift-history-days="' + days + '">' + days + ' ngày</button>').join("");
  if (!history) return '<article class="ops-panel shift-history-panel"><h3>Lịch sử ca vận hành</h3><p class="muted">Chưa tải được lịch sử.</p></article>';
  const days = new Set<string>();
  for (const row of history.meals) days.add(row.day_vn);
  for (const event of history.events) days.add(event.day_vn);
  const dates = [...days].sort().reverse();
  const slotLabel = (choice: string, period: string): string =>
    period === "LUNCH" ? (choice === "EARLY" ? "11:00–11:30" : "11:30–12:00")
      : (choice === "EARLY" ? "18:00–18:30" : "18:30–19:00");
  const rows = dates.map(day => {
    const meals = history.meals.filter(row => row.day_vn === day);
    const events = history.events.filter(row => row.day_vn === day);
    const meal = (period: "LUNCH" | "DINNER"): string => {
      const found = meals.find(row => row.period === period);
      return found ? slotLabel(found.choice, period) + ' · ' + esc(found.confirmed_name || "Hệ thống") : "Chưa có dữ liệu";
    };
    const schedule = events.filter(event => event.action === "OPERATING_SCHEDULE_CHANGE");
    const scheduleLabel = schedule.length
      ? schedule.map(event => ({
          CONTINUE: "Gia hạn", STOP: "Kết thúc", MANUAL_ADJUST: "Điều chỉnh",
          EARLY_START: "Bật sớm", CANCEL_OVERTIME: "Hủy tăng ca",
        }[event.details.decision] || "Thay đổi ca")).join(", ")
      : "Không ghi nhận thay đổi";
    const detail = events.map(event => '<li>' + esc(fmt(event.at)) + ' · ' +
      esc(event.action === "MEAL_BREAK_EDIT" ? "Sửa giờ nghỉ" :
          event.action === "MEAL_BREAK_CONFIRM" ? "Xác nhận giờ nghỉ" :
          event.action === "MEAL_BREAK_DEFAULT" ? "Giờ nghỉ mặc định" : "Thay đổi ca") +
      ' · ' + esc(event.actor) + '</li>').join("");
    return '<tr><td><details><summary>' + esc(day.split("-").reverse().join("/")) +
      '</summary><ul class="shift-audit-list">' + (detail || '<li>Không có sự kiện chi tiết.</li>') +
      '</ul></details></td><td>' + esc(scheduleLabel) + '</td><td>' +
      meal("LUNCH") + '</td><td>' + meal("DINNER") + '</td></tr>';
  }).join("");
  return '<article class="ops-panel shift-history-panel"><div class="ops-panel-title">' +
    '<h3>Lịch sử ca vận hành</h3><div class="shift-history-filters">' + options + '</div></div>' +
    '<div class="table-wrap"><table><thead><tr><th>Ngày</th><th>Ca / tăng ca</th><th>Nghỉ trưa</th><th>Nghỉ tối</th></tr></thead><tbody>' +
    (rows || '<tr><td colspan="4">Chưa có sự kiện được ghi nhận trong khoảng này.</td></tr>') +
    '</tbody></table></div></article>';
}

function renderShiftOperations(): string {
  const state = androidAlertWindow;
  const status = state == null
    ? "Đang tải trạng thái…"
    : state.is_open
      ? (state.early_start_open ? "Đang bật sớm" : state.overtime_open ? "Đang tăng ca" : "Trong ca vận hành")
      : "Replay/PDA đang nghỉ";
  const sharedUntil = state?.projection_open_until_ms
    ? new Date(state.projection_open_until_ms).toLocaleString("vi-VN", { hour12: false })
    : "Không có gia hạn";
  return `<section class="ops-route tools-workspace">
    <section class="business-summary-grid">
      <article class="business-summary-card primary"><span>Ca bình thường</span><strong>06:00–22:00</strong></article>
      <article class="business-summary-card ${state?.is_open ? "good" : ""}"><span>Trạng thái hiện tại</span><strong>${esc(status)}</strong></article>
      <article class="business-summary-card ${state?.overtime_open || state?.early_start_open ? "warning" : ""}"><span>Thời hạn vận hành</span><strong>${esc(sharedUntil)}</strong></article>
    </section>
    <div class="business-page-head"><div><h2>Giờ nghỉ · tạm dừng tự động Skip</h2></div></div>
    <div class="ops-grid-two" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr))">
      ${renderMealStatusCard("LUNCH")}
      ${renderMealStatusCard("DINNER")}
    </div>
    ${renderD167ShiftHistory()}
  </section>`;
}

function renderAccount(): string {
  const recoveryEmailAllowed = profile?.base_role === "ROOT" || profile?.base_role === "ADMIN";
  const oneTime = privilegedOneTimeProfile(profile);
  return `<section class="ops-route account-workspace">
    <div class="account-grid">
      ${!oneTime ? `<article class="ops-panel"><div class="ops-panel-title"><div><h3>Đổi mật khẩu</h3></div></div><form id="password-form" class="ops-form-grid"><label class="span">Mật khẩu hiện tại<input name="current" type="password" required /></label><label class="span">Mật khẩu mới<input name="next" type="password" required /></label><div class="ops-form-actions"><button class="primary">Đổi mật khẩu</button></div></form></article>` : ""}
      ${recoveryEmailAllowed ? `<article class="ops-panel"><div class="ops-panel-title"><div><h3>Email khôi phục</h3><p>Dùng để nhận thông tin xác minh và khôi phục tài khoản khi được hỗ trợ.</p></div></div><form id="auth-email-form" class="ops-form-grid"><label class="span">Email đăng ký<input name="email" type="email" autocomplete="email" required value="${esc(profile?.auth_email || "")}" /></label><div class="ops-form-actions"><button class="primary">Lưu email</button></div></form></article>` : ""}
      ${roleOperate() ? `<article class="ops-panel"><div class="ops-panel-title"><div><h3>Xác nhận thao tác</h3></div></div><label class="account-setting-row"><input id="skip-delay-setting" type="checkbox" ${skipDelayEnabled ? "checked" : ""}/><span><strong>Chờ 5 giây trước khi xác nhận bỏ qua</strong><small>Giúp hạn chế bấm nhầm thao tác bỏ qua SKU.</small></span></label></article>` : ""}
      ${"Notification" in window ? `<article class="ops-panel"><div class="ops-panel-title"><div><h3>Thông báo nền</h3></div></div><div class="account-setting-row"><span><strong>Thông báo khi Web đang ẩn</strong><small>Trạng thái hiện tại: ${Notification.permission === "granted" ? "Đã cho phép" : Notification.permission === "denied" ? "Đã chặn trong trình duyệt" : "Chưa cấp quyền"}</small></span>${Notification.permission === "default" ? '<button class="secondary" id="request-browser-notifications">Cho phép</button>' : ""}</div></article>` : ""}
    </div>
  </section>`;
}
async function run(fn: () => Promise<void>, renderMode: "section" | "full" | "none" = "section"): Promise<void> {
  if (busy) return;
  const started = performance.now();
  busy = true;
  notice = null;
  let failed = false;
  try {
    await fn();
  } catch (error) {
    failed = true;
    const message = error instanceof Error ? error.message : "Thao tác thất bại.";
    runtimeLogEvent(`Lỗi tại ${activeSection}: ${message}`, "ERROR");
    void sendWebRuntimeLog("web_operation_error", "ERROR", {
      section: activeSection,
      message,
      stack: error instanceof Error ? error.stack : null,
    });
    setNotice("error", message);
  } finally {
    busy = false;
    if (renderMode === "full") render();
    else if (renderMode === "section") {
      patchActiveSection(true);
      syncNavigationSelection();
    }
    // A tab/filter/date control pressed while this run was busy resets the journal
    // view; without this reload the new view would stay blank because run() had to
    // drop the nested call. Defer until busy is released and load whatever is active.
    if (journalReloadPending) {
      journalReloadPending = false;
      window.setTimeout(() => { if (!busy) void run(loadLogs); }, 0);
    }
    runtimeLogMetric("ACTION", "run_complete", {
      section: activeSection,
      render_mode: renderMode,
      failed,
    }, performance.now() - started, failed ? "ERROR" : "INFO");
  }
}

async function loadCompleteReporterQueue(): Promise<Awaited<ReturnType<typeof getReporterQueue>>> {
  const pageSize = 200;
  const first = await getReporterQueue(pageSize, 0);
  const all = [...first.items];
  const seen = new Set(all.map((row) => row.batch_id));
  let offset = first.items.length;
  const total = Math.max(Number(first.total || 0), all.length);
  while (offset < total) {
    const page = await getReporterQueue(pageSize, offset);
    if (!page.items.length) break;
    for (const row of page.items) {
      if (seen.has(row.batch_id)) continue;
      seen.add(row.batch_id);
      all.push(row);
    }
    offset += page.items.length;
  }
  return { ...first, items: all, count: all.length, total: Math.max(total, all.length), limit: all.length, offset: 0 };
}

async function loadReporterQueueSnapshot(): Promise<void> {
  const requestGeneration = ++reporterQueueLoadGeneration;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const queue = await loadCompleteReporterQueue();
  // Reuse the queue refresh on initial entry or a VN date boundary only;
  // never add a provider polling loop to each realtime badge update.
  if (!skuCatalogInfo || skuCatalogInfo.sku_day_vn !== dateDaysAgo(0)) {
    const catalog = await getSkuCatalogInfo();
    if (generation === sessionViewGeneration && userId === (profile?.user_id || "")) skuCatalogInfo = catalog;
  }
  if (
    requestGeneration !== reporterQueueLoadGeneration ||
    generation !== sessionViewGeneration ||
    userId !== (profile?.user_id || "")
  ) return;
  const serverNow = queue.server_now ? Date.parse(queue.server_now) : NaN;
  queueServerOffsetMs = Number.isFinite(serverNow) ? serverNow - Date.now() : queueServerOffsetMs;
  queueRows = queue.items;
  queueBadgeCount = Math.max(0, Number(queue.total || queue.items.length));
  queueBadgeInitialized = true;
  syncOperationsNavBadge();
  syncOperationalTabBadges();
  if (selectedBatchId && !queueRows.some((row) => row.batch_id === selectedBatchId)) selectedBatchId = null;
  const selected = queueRows.find((row) => row.batch_id === selectedBatchId) || filteredQueueRows()[0] || queueRows[0];
  if (selected) {
    selectedBatchId = selected.batch_id;
    prefetchBatchDetails(selected.batch_id);
  }
  markWebUpdateReceived();
}

async function loadReporterTabCounters(force = false): Promise<void> {
  if (!roleOperate() || ((queueBadgeInitialized && overdueBadgeInitialized && recentBadgeInitialized) && !force)) return;
  const requestGeneration = ++reporterBadgeLoadGeneration;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const recentStatus = recentFilter === "ALL" ? "" : recentFilter;
  const range = apiRange(recentFrom, recentTo);
  const counters = await getReporterCounters(recentStatus, range.from, range.to);
  if (
    requestGeneration !== reporterBadgeLoadGeneration ||
    generation !== sessionViewGeneration ||
    userId !== (profile?.user_id || "")
  ) return;
  queueBadgeCount = Math.max(0, Number(counters.queue_total || 0));
  perPickerOverdueEnabled = Boolean(counters.auto_skip_enabled && counters.auto_skip_mode === "PER_PICKER");
  overdueBadgeCount = perPickerOverdueEnabled ? Math.max(0, Number(counters.overdue_total || 0)) : 0;
  recentBadgeCount = Math.max(0, Number(counters.recent_total || 0));
  resultTabBadgeCounts = {
    HAS_STOCK: Math.max(0, Number(counters.has_stock_total || 0)),
    SKIP_ALLOWED: Math.max(0, Number(counters.skip_allowed_total || 0)),
    CLOSED: Math.max(0, Number(counters.withdrawn_total || 0)),
  };
  resultTabAutoSkipCount = Math.min(resultTabBadgeCounts.SKIP_ALLOWED, Math.max(0, Number(counters.automatic_skipped_total || 0)));
  queueBadgeInitialized = true;
  overdueBadgeInitialized = true;
  recentBadgeInitialized = true;
  syncOperationsNavBadge();
  syncOperationalTabBadges();
  markWebUpdateReceived();
}

type RecentCounterEndpoint = {
  status: "HAS_STOCK" | "SKIP_ALLOWED" | "CLOSED" | null;
  at: string | null;
};

function recentCounterEndpoint(statusValue: unknown, atValue: unknown): { valid: boolean; endpoint: RecentCounterEndpoint } {
  if (statusValue == null && atValue == null) return { valid: true, endpoint: { status: null, at: null } };
  const status = String(statusValue || "").trim().toUpperCase();
  const at = String(atValue || "").trim();
  if (!["HAS_STOCK", "SKIP_ALLOWED", "CLOSED"].includes(status) || !at || !Number.isFinite(Date.parse(at))) {
    return { valid: false, endpoint: { status: null, at: null } };
  }
  return { valid: true, endpoint: { status: status as RecentCounterEndpoint["status"], at } };
}

function recentCounterMatches(endpoint: RecentCounterEndpoint): boolean {
  if (!endpoint.status || !endpoint.at) return false;
  if (recentFilter !== "ALL" && endpoint.status !== recentFilter) return false;
  const atMs = Date.parse(endpoint.at);
  const range = apiRange(recentFrom, recentTo);
  return atMs >= Date.parse(range.from) && atMs < Date.parse(range.to);
}

function applyReporterRecentBadgeEvents(events: RealtimeEventFrame[]): boolean {
  if (!roleOperate() || !recentBadgeInitialized) return false;
  const recentMutationEvents = new Set([
    "REPORT_WITHDRAWN",
    "BATCH_RESOLVED",
    "BATCH_CORRECTED",
    "TICKET_AUTO_SKIP_ALLOWED",
    "BATCH_AUTO_SKIP_ALLOWED",
  ]);
  let next = recentBadgeCount;
  const nextTabs = { ...resultTabBadgeCounts };
  for (const row of events) {
    if (!(row.scopes || []).includes("reporter_recent")) continue;
    const eventName = String(row.event || "").trim().toUpperCase();
    if (eventName === "RESULT_ACKNOWLEDGED" || eventName === "RESULT_DISPLAYED") continue;
    if (!recentMutationEvents.has(eventName)) continue;
    const transition = row.metadata?.recent_counter;
    if (!transition || typeof transition !== "object" || Array.isArray(transition)) return false;
    const values = transition as Record<string, unknown>;
    const before = recentCounterEndpoint(values.before_status, values.before_at);
    const after = recentCounterEndpoint(values.after_status, values.after_at);
    if (!before.valid || !after.valid) return false;
    // Outcome tab dates are based on the batch's FIRST report, never the
    // resolution/withdrawal event time (which can fall on the next day).
    const firstAt = String(realtimeSnapshotRecord(row)?.first_report_at || "");
    if (!firstAt || !Number.isFinite(Date.parse(firstAt))) return false;
    if (before.endpoint.status) before.endpoint.at = firstAt;
    if (after.endpoint.status) after.endpoint.at = firstAt;
    next += (recentCounterMatches(after.endpoint) ? 1 : 0) - (recentCounterMatches(before.endpoint) ? 1 : 0);
    // Every inactive tab remains realtime on the same authoritative delta.
    if (before.endpoint.status && before.endpoint.at && recentDateRangeContains(before.endpoint.at))
      nextTabs[before.endpoint.status] -= 1;
    if (after.endpoint.status && after.endpoint.at && recentDateRangeContains(after.endpoint.at))
      nextTabs[after.endpoint.status] += 1;
    // Corrections from a Skip cannot reveal the old resolution source from
    // the current snapshot. Let the normal event-driven counter reconcile it.
    if (eventName === "BATCH_CORRECTED" && (before.endpoint.status === "SKIP_ALLOWED" || after.endpoint.status === "SKIP_ALLOWED")) return false;
    if (["TICKET_AUTO_SKIP_ALLOWED", "BATCH_AUTO_SKIP_ALLOWED"].includes(eventName) &&
        before.endpoint.status !== "SKIP_ALLOWED" && after.endpoint.status === "SKIP_ALLOWED" &&
        recentDateRangeContains(firstAt))
      resultTabAutoSkipCount += 1;
  }
  recentBadgeCount = Math.max(0, next);
  resultTabBadgeCounts = {
    HAS_STOCK: Math.max(0, nextTabs.HAS_STOCK),
    SKIP_ALLOWED: Math.max(0, nextTabs.SKIP_ALLOWED),
    CLOSED: Math.max(0, nextTabs.CLOSED),
  };
  resultTabAutoSkipCount = Math.min(Math.max(0, nextTabs.SKIP_ALLOWED), resultTabAutoSkipCount);
  syncOperationalTabBadges();
  return true;
}

function applyReporterQueueBadgeEvents(events: RealtimeEventFrame[]): boolean {
  if (!roleOperate() || !queueBadgeInitialized) return false;
  const queueMutationEvents = new Set([
    "REPORT_CREATED",
    "REPORT_WITHDRAWN",
    "BATCH_RESOLVED",
    "TICKET_AUTO_SKIP_ALLOWED",
    "BATCH_AUTO_SKIP_ALLOWED",
  ]);
  let next = queueBadgeCount;
  for (const row of events) {
    if (!(row.scopes || []).includes("reporter_queue")) continue;
    const eventName = String(row.event || "").trim().toUpperCase();
    if (!queueMutationEvents.has(eventName)) continue;
    const delta = Number(row.metadata?.queue_delta);
    if (!Number.isInteger(delta) || delta < -1 || delta > 1) return false;
    next = Math.max(0, next + delta);
  }
  queueBadgeCount = next;
  syncOperationsNavBadge();
  return true;
}


function applyReporterOverdueBadgeEvents(events: RealtimeEventFrame[]): boolean {
  if (!roleOperate() || !overdueBadgeInitialized) return false;
  if (!perPickerOverdueEnabled) {
    overdueBadgeCount = 0;
    syncOperationalTabBadges();
    return true;
  }
  let next = overdueBadgeCount;
  for (const row of events) {
    if (!(row.scopes || []).includes("reporter_overdue")) continue;
    const eventName = String(row.event || "").trim().toUpperCase();
    const raw = row.metadata?.overdue_delta;
    // Withdrawing a still-waiting Picker can change the overdue row's waiting
    // count without changing whether that SKU exists in Quá hạn.
    if (raw == null && eventName === "REPORT_WITHDRAWN") continue;
    const delta = Number(raw);
    if (!Number.isInteger(delta) || delta < -1 || delta > 1) return false;
    next = Math.max(0, next + delta);
  }
  overdueBadgeCount = next;
  syncOperationalTabBadges();
  return true;
}

function realtimeSnapshotRecord(event: RealtimeEventFrame): Record<string, unknown> | null {
  const value = event.snapshot;
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function snapshotText(snapshot: Record<string, unknown>, key: string): string {
  return String(snapshot[key] ?? "").trim();
}

function snapshotNumber(snapshot: Record<string, unknown>, key: string): number {
  const value = Number(snapshot[key] ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function replaceByBatch<T extends { batch_id: string }>(rows: T[], row: T): T[] {
  const index = rows.findIndex((item) => item.batch_id === row.batch_id);
  if (index < 0) return [...rows, row];
  const next = rows.slice();
  next[index] = row;
  return next;
}

function queueRowFromSnapshot(snapshot: Record<string, unknown>): ReporterBatch | null {
  if (snapshotText(snapshot, "status") !== "PENDING") return null;
  const waiting = snapshotNumber(snapshot, "waiting_picker_count") || snapshotNumber(snapshot, "open_ticket_count");
  if (waiting < 1) return null;
  const firstReportAt = snapshotText(snapshot, "first_report_at");
  const mode = normalizeAutoSkipMode(snapshot.auto_skip_mode);
  return {
    batch_id: snapshotText(snapshot, "batch_id"),
    sku: snapshotText(snapshot, "sku"),
    product_name: snapshotText(snapshot, "product_name"),
    status: "PENDING",
    first_report_at: firstReportAt,
    last_report_at: snapshotText(snapshot, "last_report_at") || null,
    affected_picker_count: waiting,
    earliest_ticket_at: snapshotText(snapshot, "earliest_ticket_at") || firstReportAt,
    version: snapshotNumber(snapshot, "version"),
    previous_batch_id: snapshotText(snapshot, "previous_batch_id") || null,
    previous_resolved_at: snapshotText(snapshot, "previous_resolved_at") || null,
    recurrence_minutes: snapshot.recurrence_minutes == null ? null : snapshotNumber(snapshot, "recurrence_minutes"),
    sla_state: (["UNCONFIGURED","NORMAL","WARNING","ESCALATED"].includes(snapshotText(snapshot, "sla_state"))
      ? snapshotText(snapshot, "sla_state")
      : "UNCONFIGURED") as SlaState,
    waiting_minutes: snapshotNumber(snapshot, "waiting_minutes"),
    warning_at: snapshotText(snapshot, "warning_at") || null,
    escalation_at: snapshotText(snapshot, "escalation_at") || null,
    auto_skip_enabled: snapshot.auto_skip_enabled === true,
    auto_skip_mode: mode,
    auto_skip_at: snapshotText(snapshot, "auto_skip_at") || null,
  };
}

function overdueRowFromSnapshot(snapshot: Record<string, unknown>): ReporterOverdueBatch | null {
  if (snapshotText(snapshot, "status") !== "PENDING") return null;
  const overdue = snapshotNumber(snapshot, "overdue_picker_count") || snapshotNumber(snapshot, "overdue_ticket_count");
  if (overdue < 1) return null;
  const firstOverdueAt = snapshotText(snapshot, "first_overdue_at");
  const reminderLevel = snapshotNumber(snapshot, "reminder_level");
  return {
    batch_id: snapshotText(snapshot, "batch_id"),
    sku: snapshotText(snapshot, "sku"),
    product_name: snapshotText(snapshot, "product_name"),
    status: "PENDING",
    first_report_at: snapshotText(snapshot, "first_report_at"),
    last_report_at: snapshotText(snapshot, "last_report_at") || null,
    version: snapshotNumber(snapshot, "version"),
    previous_batch_id: snapshotText(snapshot, "previous_batch_id") || null,
    overdue_picker_count: overdue,
    waiting_picker_count: snapshotNumber(snapshot, "waiting_picker_count") || snapshotNumber(snapshot, "open_ticket_count"),
    first_overdue_at: firstOverdueAt,
    reminder_level: reminderLevel,
    latest_overdue_at: snapshotText(snapshot, "latest_overdue_at") || firstOverdueAt,
  };
}

function recentEffectiveAt(snapshot: Record<string, unknown>, event: RealtimeEventFrame): string {
  return snapshotText(snapshot, "first_report_at") || snapshotText(snapshot, "resolved_at") || String(event.server_time || "");
}

function recentRowFromSnapshot(snapshot: Record<string, unknown>): ReporterRecentBatch | null {
  const status = snapshotText(snapshot, "status");
  if (!["HAS_STOCK", "SKIP_ALLOWED", "CLOSED"].includes(status)) return null;
  return {
    batch_id: snapshotText(snapshot, "batch_id"),
    sku: snapshotText(snapshot, "sku"),
    product_name: snapshotText(snapshot, "product_name"),
    status: status as ReporterRecentBatch["status"],
    first_report_at: snapshotText(snapshot, "first_report_at"),
    last_report_at: snapshotText(snapshot, "last_report_at") || null,
    resolved_at: snapshotText(snapshot, "resolved_at") || null,
    resolved_by_user_id: snapshotText(snapshot, "resolved_by_user_id") || null,
    resolved_by_display_name: snapshotText(snapshot, "resolved_by_display_name") || null,
    resolved_by_employee_code: snapshotText(snapshot, "resolved_by_employee_code") || null,
    resolution: (["HAS_STOCK","SKIP_ALLOWED"].includes(snapshotText(snapshot, "resolution"))
      ? snapshotText(snapshot, "resolution")
      : null) as ReporterRecentBatch["resolution"],
    resolution_source: snapshotText(snapshot, "resolution_source") || null,
    correction_deadline_at: snapshotText(snapshot, "correction_deadline_at") || null,
    correction_allowed: snapshot["correction_allowed"] === true,
    affected_picker_count: snapshotNumber(snapshot, "affected_picker_count"),
    version: snapshotNumber(snapshot, "version"),
    previous_batch_id: snapshotText(snapshot, "previous_batch_id") || null,
    previous_resolved_at: snapshotText(snapshot, "previous_resolved_at") || null,
    ack_target_count: snapshotNumber(snapshot, "ack_target_count"),
    acknowledged_count: snapshotNumber(snapshot, "acknowledged_count"),
    displayed_count: snapshotNumber(snapshot, "displayed_count"),
  };
}

function recentDateRangeContains(at: string): boolean {
  if (!at || !Number.isFinite(Date.parse(at))) return false;
  const range = apiRange(recentFrom, recentTo);
  const ms = Date.parse(at);
  return ms >= Date.parse(range.from) && ms < Date.parse(range.to);
}

function recentRangeContains(status: ReporterRecentBatch["status"], at: string): boolean {
  return recentDateRangeContains(at) && (recentFilter === "ALL" || recentFilter === status);
}

function adjustRecentOutcomeTotal(status: string | null, delta: number, automatic = false): void {
  if (!status || !delta) return;
  if (status === "HAS_STOCK") recentTotals.has_stock = Math.max(0, recentTotals.has_stock + delta);
  if (status === "SKIP_ALLOWED") {
    recentTotals.skip_allowed = Math.max(0, recentTotals.skip_allowed + delta);
    if (automatic) recentTotals.automatic_skipped = Math.max(0, recentTotals.automatic_skipped + delta);
  }
  if (status === "CLOSED") recentTotals.withdrawn = Math.max(0, recentTotals.withdrawn + delta);
}

function applyReporterSnapshotEvents(events: RealtimeEventFrame[]): {
  queueExact: boolean;
  overdueExact: boolean;
  recentExact: boolean;
} {
  let queueExact = true;
  let overdueExact = true;
  let recentExact = true;

  for (const event of events) {
    const scopes = new Set(event.scopes || []);
    const touchesQueue = scopes.has("reporter_queue");
    const touchesOverdue = scopes.has("reporter_overdue");
    const touchesRecent = scopes.has("reporter_recent");
    if (!touchesQueue && !touchesOverdue && !touchesRecent) continue;

    const snapshot = realtimeSnapshotRecord(event);
    const batchId = snapshot ? snapshotText(snapshot, "batch_id") : String(event.batch_id || "");
    if (!snapshot || !batchId) {
      if (touchesQueue) queueExact = false;
      if (touchesOverdue) overdueExact = false;
      if (touchesRecent) recentExact = false;
      continue;
    }

    if (touchesQueue) {
      const row = queueRowFromSnapshot(snapshot);
      queueRows = row
        ? replaceByBatch(queueRows, row).sort((a, b) => a.first_report_at.localeCompare(b.first_report_at) || a.batch_id.localeCompare(b.batch_id))
        : queueRows.filter((item) => item.batch_id !== batchId);
      if (selectedBatchId === batchId && !row && activeSection === "operations") {
        selectedBatchId = filteredQueueRows()[0]?.batch_id || null;
      }
    }

    if (touchesOverdue) {
      const row = overdueRowFromSnapshot(snapshot);
      overdueRows = row
        ? replaceByBatch(overdueRows, row).sort((a, b) => a.first_overdue_at.localeCompare(b.first_overdue_at) || a.batch_id.localeCompare(b.batch_id))
        : overdueRows.filter((item) => item.batch_id !== batchId);
    }

    if (touchesRecent) {
      if (activeSection === "results" && recentFilter === "CLOSED") {
        // One bounded reconciliation preserves exact filtered picker rows.
        recentExact = false;
        continue;
      }
      const beforeRow = recentRows.find((item) => item.batch_id === batchId) || null;
      const transition = event.metadata?.recent_counter;
      if (transition && typeof transition === "object" && !Array.isArray(transition)) {
        const values = transition as Record<string, unknown>;
        const before = recentCounterEndpoint(values.before_status, values.before_at);
        const after = recentCounterEndpoint(values.after_status, values.after_at);
        const firstAt = snapshotText(snapshot, "first_report_at");
        if (firstAt && Number.isFinite(Date.parse(firstAt))) {
          if (before.endpoint.status) before.endpoint.at = firstAt;
          if (after.endpoint.status) after.endpoint.at = firstAt;
        }
        if (!before.valid || !after.valid || !firstAt) {
          recentExact = false;
        } else {
          const beforeInRange = before.endpoint.status && before.endpoint.at
            ? recentDateRangeContains(before.endpoint.at)
            : false;
          const afterInRange = after.endpoint.status && after.endpoint.at
            ? recentDateRangeContains(after.endpoint.at)
            : false;
          const automaticAfter = ["SYSTEM_TIMEOUT","SYSTEM_DAY_END"].includes(snapshotText(snapshot, "resolution_source"));
          if (beforeInRange) adjustRecentOutcomeTotal(before.endpoint.status, -1, beforeRow?.resolution_source === "SYSTEM_TIMEOUT");
          if (afterInRange) adjustRecentOutcomeTotal(after.endpoint.status, 1, automaticAfter);

          if (beforeInRange && beforeRow) {
            recentTotals.ack_target_count = Math.max(0, recentTotals.ack_target_count - Number(beforeRow.ack_target_count || 0));
            recentTotals.acknowledged_count = Math.max(0, recentTotals.acknowledged_count - Number(beforeRow.acknowledged_count || 0));
            recentTotals.displayed_count = Math.max(0, recentTotals.displayed_count - Number(beforeRow.displayed_count || 0));
          } else if (beforeInRange && !beforeRow) {
            // A correction/removal outside the loaded first page cannot safely
            // update aggregate ACK totals from a batch-local snapshot.
            recentExact = false;
          }
        }
      }

      const row = recentRowFromSnapshot(snapshot);
      const effectiveAt = row ? recentEffectiveAt(snapshot, event) : "";
      const matches = row ? recentRangeContains(row.status, effectiveAt) : false;
      if (row && matches) {
        recentRows = replaceByBatch(recentRows, row)
          .sort((a, b) => {
            const aAt = Date.parse(a.resolved_at || a.first_report_at);
            const bAt = Date.parse(b.resolved_at || b.first_report_at);
            return bAt - aAt || b.batch_id.localeCompare(a.batch_id);
          });
        if (!beforeRow) {
          recentTotals.ack_target_count += Number(row.ack_target_count || 0);
          recentTotals.acknowledged_count += Number(row.acknowledged_count || 0);
          recentTotals.displayed_count += Number(row.displayed_count || 0);
        } else {
          recentTotals.ack_target_count = Math.max(0, recentTotals.ack_target_count + Number(row.ack_target_count || 0) - Number(beforeRow.ack_target_count || 0));
          recentTotals.acknowledged_count = Math.max(0, recentTotals.acknowledged_count + Number(row.acknowledged_count || 0) - Number(beforeRow.acknowledged_count || 0));
          recentTotals.displayed_count = Math.max(0, recentTotals.displayed_count + Number(row.displayed_count || 0) - Number(beforeRow.displayed_count || 0));
        }
      } else {
        recentRows = recentRows.filter((item) => item.batch_id !== batchId);
      }

    }
  }

  return { queueExact, overdueExact, recentExact };
}

async function loadReporterOverdueSnapshot(): Promise<void> {
  const requestGeneration = ++reporterOverdueLoadGeneration;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const valid = () => requestGeneration === reporterOverdueLoadGeneration &&
    generation === sessionViewGeneration && userId === (profile?.user_id || "");
  for (let attempt = 0; attempt < 2; attempt++) {
    const all: ReporterOverdueBatch[] = [];
    const seen = new Set<string>();
    let total = -1;
    let offset = 0;
    let enabled = false;
    let mode: string | null = null;
    while (true) {
      const page = await getReporterOverdue(200, offset);
      if (!valid()) return;
      if (!Array.isArray(page.items) || !Number.isSafeInteger(page.total) || page.total < 0)
        throw new Error("Dữ liệu quá hạn không hợp lệ.");
      if (total < 0) { total = page.total; enabled = Boolean(page.enabled); mode = page.auto_skip_mode || null; }
      if (page.total !== total) break;
      for (const row of page.items) {
        if (seen.has(row.batch_id)) continue;
        seen.add(row.batch_id);
        all.push(row);
      }
      offset += page.items.length;
      if (!page.items.length || offset >= total) break;
    }
    if (all.length !== total) continue;
    overdueRows = all;
    overdueBadgeCount = total;
    overdueBadgeInitialized = true;
    perPickerOverdueEnabled = enabled && mode === "PER_PICKER";
    syncOperationalTabBadges();
    markWebUpdateReceived();
    return;
  }
  if (valid()) throw new Error("Dữ liệu quá hạn thay đổi trong lúc tải. Vui lòng thử lại.");
}

async function loadReporterRecentSnapshot(): Promise<void> {
  const requestGeneration = ++reporterRecentLoadGeneration;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const viewKey = recentPageKey();
  const cacheKey = [sessionViewGeneration, profile?.user_id || "", profile?.role || "",
    profile?.base_role || "", viewKey].join("|");
  const cacheEpoch = recentViewCacheEpoch;
  const status = recentFilter === "ALL" ? "" : recentFilter;
  const pickerRows = recentFilter === "CLOSED";
  const range = apiRange(recentFrom, recentTo);
  const valid = () => requestGeneration === reporterRecentLoadGeneration &&
    generation === sessionViewGeneration && userId === (profile?.user_id || "") &&
    viewKey === recentPageKey() && cacheEpoch === recentViewCacheEpoch;
  recentLoadError = "";
  const cached = realtimeState === "connected" ? recentViewCache.get(cacheKey) : undefined;
  if (cached) {
    recentRows = cached.rows;
    recentTotal = cached.total;
    recentTotals = { ...cached.totals };
    recentLoadedViewKey = viewKey;
    recentBadgeCount = Math.max(0, Number(recentTotals.has_stock || 0) +
      Number(recentTotals.skip_allowed || 0) + Number(recentTotals.withdrawn || 0));
    recentBadgeInitialized = true;
    resultTabAutoSkipCount = Math.min(Math.max(0, Number(recentTotals.skip_allowed || 0)),
      Math.max(0, Number(recentTotals.automatic_skipped || 0)));
    syncOperationalTabBadges();
    return;
  }
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const all: ReporterRecentBatch[] = [];
      const seen = new Set<string>();
      let total = -1;
      let offset = 0;
      let totals: typeof recentTotals | null = null;
      while (true) {
        const page = await getReporterRecent(RECENT_PAGE_SIZE, offset, status, range.from, range.to, "", pickerRows, offset === 0);
        if (!valid()) return;
        if (!Array.isArray(page.items) || !Number.isSafeInteger(page.total) || page.total < 0)
          throw new Error("Dữ liệu kết quả không hợp lệ.");
        if (total < 0) { total = page.total; totals = page.totals; }
        if (page.total !== total) break;
        for (const row of page.items) {
          const id = pickerRows ? row.batch_id + "|" + (row.withdrawn_picker_employee_code || "") : row.batch_id;
          if (seen.has(id)) continue;
          seen.add(id);
          all.push(row);
        }
        offset += page.items.length;
        if (!page.items.length || offset >= total) break;
      }
      if (all.length !== total) continue;
      recentRows = all;
      recentTotal = total;
      recentLoadedViewKey = viewKey;
      if (totals) {
        recentTotals = totals;
        resultTabAutoSkipCount = Math.min(Math.max(0, Number(totals.skip_allowed || 0)),
          Math.max(0, Number(totals.automatic_skipped || 0)));
        recentBadgeCount = Math.max(0, Number(totals.has_stock || 0) +
          Number(totals.skip_allowed || 0) + Number(totals.withdrawn || 0));
        recentBadgeInitialized = true;
      }
      if (realtimeState === "connected") {
        // Small bounded LRU; never store business records in localStorage/IndexedDB.
        recentViewCache.delete(cacheKey);
        if (recentViewCache.size >= 6) {
          const oldest = recentViewCache.keys().next().value;
          if (oldest) recentViewCache.delete(oldest);
        }
        recentViewCache.set(cacheKey, { rows: all, total, totals: { ...recentTotals } });
      }
      syncOperationalTabBadges();
      markWebUpdateReceived();
      return;
    }
    throw new Error("Dữ liệu trong ngày thay đổi trong lúc tải. Vui lòng thử lại.");
  } catch (error) {
    if (valid()) {
      recentLoadError = error instanceof Error ? error.message : "Không tải được toàn bộ dữ liệu.";
      recentLoadedViewKey = "";
    }
    throw error;
  }
}

async function loadOperationsSnapshot(): Promise<void> {
  if (activeSection === "results") {
    const tasks: Promise<void>[] = [loadReporterRecentSnapshot()];
    if (!queueBadgeInitialized || !overdueBadgeInitialized) tasks.push(loadReporterTabCounters());
    await Promise.all(tasks);
    return;
  }
  if (activeSection === "overdue") {
    const tasks: Promise<void>[] = [loadReporterOverdueSnapshot()];
    if (!queueBadgeInitialized || !recentBadgeInitialized) tasks.push(loadReporterTabCounters());
    await Promise.all(tasks);
    return;
  }
  const tasks: Promise<void>[] = [loadReporterQueueSnapshot()];
  if (!recentBadgeInitialized || !overdueBadgeInitialized) tasks.push(loadReporterTabCounters());
  await Promise.all(tasks);
}

async function loadOperations(): Promise<void> {
  if (operationsLoadPromise) {
    operationsLoadQueued = true;
    return operationsLoadPromise;
  }
  const perform = async () => {
    do {
      operationsLoadQueued = false;
      await loadOperationsSnapshot();
    } while (operationsLoadQueued);
  };
  operationsLoadPromise = perform();
  try {
    await operationsLoadPromise;
  } finally {
    operationsLoadPromise = null;
  }
}

function pickerReadModelRequest(): D173ReadModelRequest {
  return { kind: "PICKER", params: { limit: String(PICKER_REPORT_PAGE_SIZE), offset: String(pickerReportOffset),
    scope: "APP_TODAY_OPEN", result_limit: "120", display_only: "1" } };
}

function reporterReadModelRequest(): D173ReadModelRequest {
  const range = apiRange(recentFrom, recentTo);
  return { kind: "REPORTER", params: { queue_limit: "200", queue_offset: "0", recent_limit: String(RECENT_PAGE_SIZE),
    recent_offset: String(recentOffset), status: recentFilter === "ALL" ? "" : recentFilter,
    from: range.from, to: range.to, include_overdue: activeSection === "overdue" ? "1" : "0" } };
}

function currentReadModel(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const revision = (value as { revision?: { latest_seq?: number; stream_epoch?: string } }).revision;
  return Boolean(revision && Number.isFinite(Number(revision.latest_seq)) && Number(revision.latest_seq) >= realtimeLastSeq &&
    (!realtimeStreamEpoch || revision.stream_epoch === realtimeStreamEpoch));
}

function mutationModelContext(kind: "PICKER" | "REPORTER") {
  const request = kind === "PICKER" ? pickerReadModelRequest() : reporterReadModelRequest();
  const key = JSON.stringify(request);
  const generation = sessionViewGeneration;
  const userId = profile?.user_id;
  const section = activeSection;
  const isCurrent = () => generation === sessionViewGeneration && userId === profile?.user_id && section === activeSection;
  return { request, isCurrent, apply: (response: unknown) => isCurrent() &&
    key === JSON.stringify(kind === "PICKER" ? pickerReadModelRequest() : reporterReadModelRequest()) &&
    readModelMatches(mutationReadModel(response), request) &&
    (kind === "PICKER" ? applyPickerReadModel(mutationReadModel(response)) : applyReporterReadModel(mutationReadModel(response))) };
}

function applyPickerReadModel(value: unknown): boolean {
  const snapshot = readModelSnapshot(value);
  if (!currentReadModel(value) || !snapshot) return false;
  const reports = snapshot.reports as Awaited<ReturnType<typeof getPickerReportsV2>> | undefined;
  const results = snapshot.results as Awaited<ReturnType<typeof getPickerResultsV2>> | undefined;
  if (!Array.isArray(reports?.items) || !Array.isArray(results?.items) || !Number.isFinite(reports.total) ||
      (reports.total > 0 && pickerReportOffset >= reports.total)) return false;
  pickerReports = reports.items;
  pickerReportTotal = reports.total;
  pickerResults = results.items;
  markWebUpdateReceived();
  void flushWebDisplayed(profile?.user_id || "");
  return true;
}

function applyReporterReadModel(value: unknown): boolean {
  const snapshot = readModelSnapshot(value);
  if (!currentReadModel(value) || !snapshot) return false;
  // A bounded mutation snapshot must not overwrite an unpaginated result/overdue list.
  if (activeSection === "results" || activeSection === "overdue") return false;
  const queue = snapshot.queue as Awaited<ReturnType<typeof getReporterQueue>> | undefined;
  const recent = snapshot.recent as Awaited<ReturnType<typeof getReporterRecent>> | undefined;
  const counters = snapshot.counters as Awaited<ReturnType<typeof getReporterCounters>> | undefined;
  const overdue = snapshot.overdue as Awaited<ReturnType<typeof getReporterOverdue>> | undefined;
  if (!Array.isArray(queue?.items) || !Array.isArray(recent?.items) || !counters ||
      !Number.isFinite(queue.total) || !Number.isFinite(recent.total) || !Number.isFinite(counters.recent_total) ||
      !Number.isFinite(counters.overdue_total) || !Number.isFinite(counters.queue_total) || (activeSection === "operations" && queue.total > queue.items.length) ||
      (recent.total > 0 && recentOffset >= recent.total)) return false;
  invalidateRecentViewCache();
  queueRows = queue.items;
  queueBadgeCount = counters.queue_total;
  recentRows = recent.items;
  recentLoadedViewKey = "";
  recentTotal = recent.total;
  recentTotals = recent.totals;
  resultTabAutoSkipCount = Math.min(Math.max(0, Number(counters.skip_allowed_total || 0)), Math.max(0, Number(counters.automatic_skipped_total || 0)));
  recentBadgeCount = counters.recent_total;
  perPickerOverdueEnabled = Boolean(counters.auto_skip_enabled && counters.auto_skip_mode === "PER_PICKER");
  overdueBadgeCount = perPickerOverdueEnabled ? counters.overdue_total : 0;
  if (overdue) overdueRows = overdue.items;
  resultTabBadgeCounts = { HAS_STOCK: Number(counters.has_stock_total || 0), SKIP_ALLOWED: Number(counters.skip_allowed_total || 0), CLOSED: Number(counters.withdrawn_total || 0) };
  queueBadgeInitialized = overdueBadgeInitialized = recentBadgeInitialized = true;
  const serverNow = Date.parse(String(queue.server_now || ""));
  if (Number.isFinite(serverNow)) queueServerOffsetMs = serverNow - Date.now();
  syncOperationsNavBadge();
  syncOperationalTabBadges();
  markWebUpdateReceived();
  return true;
}

async function loadPicker(retry = 0): Promise<void> {
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const request = pickerReadModelRequest();
  const [model, catalog] = await Promise.all([
    getPickerReadModelV2(request.params),
    skuCatalogInfo?.sku_day_vn === dateDaysAgo(0)
      ? Promise.resolve(skuCatalogInfo)
      : getSkuCatalogInfo(),
  ]);
  if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "") || JSON.stringify(request) !== JSON.stringify(pickerReadModelRequest())) return;
  const snapshot = readModelMatches(model, request) ? readModelSnapshot(model) : null;
  const legacyWatermark = realtimeLastSeq;
  if (snapshot && !currentReadModel(model)) {
    if (retry < 1) await loadPicker(retry + 1);
    else window.dispatchEvent(new CustomEvent("supra:read-model-dirty"));
    return;
  }
  const snapshotUsable = Array.isArray((snapshot?.reports as { items?: unknown } | undefined)?.items) &&
    Number.isFinite((snapshot?.reports as { total?: number } | undefined)?.total) && Array.isArray((snapshot?.results as { items?: unknown } | undefined)?.items);
  const [reports, results] = snapshotUsable
    ? [snapshot!.reports as Awaited<ReturnType<typeof getPickerReportsV2>>, snapshot!.results as Awaited<ReturnType<typeof getPickerResultsV2>>]
    : await Promise.all([getPickerReportsV2(PICKER_REPORT_PAGE_SIZE, pickerReportOffset, "APP_TODAY_OPEN"), getPickerResultsV2(120)]);
  if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "") || JSON.stringify(request) !== JSON.stringify(pickerReadModelRequest())) return;
  if (!snapshotUsable && realtimeLastSeq !== legacyWatermark) {
    if (retry < 1) await loadPicker(retry + 1);
    else window.dispatchEvent(new CustomEvent("supra:read-model-dirty"));
    return;
  }
  if (reports.total > 0 && pickerReportOffset >= reports.total) {
    pickerReportOffset = Math.max(0, Math.floor((reports.total - 1) / PICKER_REPORT_PAGE_SIZE) * PICKER_REPORT_PAGE_SIZE);
    return loadPicker();
  }
  skuCatalogInfo = catalog;
  pickerReports = reports.items;
  pickerReportTotal = reports.total;
  pickerResults = results.items;
  markWebUpdateReceived();
  // FCM/realtime delivery alone is not proof that a result was displayed.
  // Only the actual visible overlay schedules DISPLAYED, never RECEIVED.
  void flushWebDisplayed(userId);
}

function patchSlaInsightCounts(): void {
  if (activeSection !== "sla" || !slaResponse?.sla) return;
  const warning = document.querySelector<HTMLElement>("#sla-warning-count");
  const escalated = document.querySelector<HTMLElement>("#sla-escalated-count");
  if (warning) warning.textContent = slaResponse.sla.warning_enabled
    ? String(Number(operationalInsights?.sla?.warning_count || 0))
    : "Tắt";
  if (escalated) escalated.textContent = slaResponse.sla.escalation_enabled
    ? String(Number(operationalInsights?.sla?.escalated_count || 0))
    : "Tắt";
}

async function saveSlaConfiguration(form: HTMLFormElement): Promise<void> {
  if (slaSaveBusy) {
    setNotice("warning", "Cấu hình thời gian đang được lưu. Vui lòng chờ kết quả hiện tại.");
    return;
  }
  if (!onlineForMutation()) {
    setNotice("error", "Cần kết nối mạng để lưu cấu hình thời gian xử lý.");
    return;
  }

  const data = new FormData(form);
  const warning = Number(data.get("warning"));
  const warningEnabled = data.get("warningEnabled") === "on";
  const escalation = Number(data.get("escalation"));
  const escalationEnabled = data.get("escalationEnabled") === "on";
  const autoSkip = Number(data.get("autoSkip"));
  const autoSkipEnabled = data.get("autoSkipEnabled") === "on";
  const checkedMode = form.querySelector<HTMLInputElement>('input[name="autoSkipMode"]:checked');
  const requestedMode = normalizeAutoSkipMode(checkedMode?.value || slaDraftMode || data.get("autoSkipMode"));
  const skipToStockEnabled = data.get("skipToStockEnabled") === "on";
  const skipToStockMinutes = Number(data.get("skipToStockMinutes"));

  if (!requestedMode) {
    setNotice("error", "Cách tính mốc tự động bắt buộc phải chọn đúng 1 phương án.");
    return;
  }
  slaDraftMode = requestedMode;
  slaFormDirty = true;
  patchSlaDraftIndicator();

  if (
    !Number.isInteger(warning) ||
    !Number.isInteger(escalation) ||
    !Number.isInteger(autoSkip) ||
    !Number.isInteger(skipToStockMinutes) ||
    warning < 1 ||
    warning > 1440 ||
    escalation <= warning ||
    escalation > 2880 ||
    autoSkip <= escalation ||
    autoSkip > 10080 ||
    skipToStockMinutes < 1 ||
    skipToStockMinutes > 10080
  ) {
    setNotice("error", "Các mốc phải là số phút nguyên hợp lệ; Cảnh báo < Quá hạn < Tự động cho phép bỏ qua.");
    return;
  }

  if (!window.confirm("CẢNH BÁO: Thay đổi thời gian xử lý có thể làm mốc cho phép Skip của Picker sớm hơn hoặc muộn hơn. Bạn có chắc muốn lưu cấu hình mới?")) return;
  const currentPassword = String(data.get("currentPassword") || "");
  if (!currentPassword) {
    setNotice("warning", "Chưa lưu: cần mật khẩu tài khoản hiện tại để xác nhận.");
    return;
  }

  const expectedPolicyVersion = Number(slaResponse?.sla?.policy_version || 0);
  const requestId = crypto.randomUUID();
  const saveButton = form.querySelector<HTMLButtonElement>("#sla-save-button");
  slaSaveBusy = true;
  if (saveButton) {
    saveButton.disabled = true;
    saveButton.textContent = "Đang lưu…";
  }
  const started = performance.now();

  try {
    runtimeLogMetric("SLA", "save_start", {
      request_id: requestId,
      requested_mode: requestedMode,
      expected_policy_version: expectedPolicyVersion,
    }, 0);

    const saved = await saveAdminSla({
      warning_minutes: warning,
      warning_enabled: warningEnabled,
      escalation_minutes: escalation,
      escalation_enabled: escalationEnabled,
      auto_skip_minutes: autoSkip,
      auto_skip_enabled: autoSkipEnabled,
      auto_skip_mode: requestedMode,
      skip_to_stock_enabled: skipToStockEnabled,
      skip_to_stock_minutes: skipToStockMinutes,
      expected_policy_version: expectedPolicyVersion,
      request_id: requestId,
      current_password: currentPassword,
    });

    const verification = saved.verification;
    const savedMode = normalizeAutoSkipMode(saved.sla?.auto_skip_mode);
    const savedVersion = Number(saved.sla?.policy_version || 0);
    const verificationValid = Boolean(
      verification &&
      verification.request_id === requestId &&
      verification.sqlite_readback === "PASS" &&
      verification.requested_mode === requestedMode &&
      verification.persisted_mode === requestedMode &&
      Number(verification.base_policy_version || 0) === expectedPolicyVersion &&
      Number(verification.persisted_policy_version || 0) === savedVersion &&
      savedMode === requestedMode &&
      savedVersion > expectedPolicyVersion
    );
    if (!verificationValid) {
      throw new Error(
        `Xác minh ghi SQLite thất bại. Yêu cầu ${requestedMode}; phản hồi ${savedMode || "UNKNOWN"}; phiên bản ${savedVersion || 0}.`,
      );
    }

    // D141 end-to-end authority check: use a fresh no-cache GET after the server's
    // SQLite readback. Success is impossible unless both reads agree with the
    // operator's requested mode and the exact committed policy version.
    const authoritative = await getAdminSla();
    const authoritativeMode = normalizeAutoSkipMode(authoritative.sla?.auto_skip_mode);
    const authoritativeVersion = Number(authoritative.sla?.policy_version || 0);
    if (authoritativeMode !== requestedMode || authoritativeVersion !== savedVersion) {
      throw new Error(
        `Xác minh GET sau lưu thất bại. Yêu cầu ${requestedMode}; máy chủ ${authoritativeMode || "UNKNOWN"}; phiên bản ${authoritativeVersion || 0}/${savedVersion}.`,
      );
    }

    slaResponse = authoritative;
    slaDraftMode = authoritativeMode;
    slaFormDirty = false;
    markWebUpdateReceived();
    runtimeLogMetric("SLA", "save_verified", {
      request_id: requestId,
      requested_mode: requestedMode,
      persisted_mode: authoritativeMode,
      policy_version: authoritativeVersion,
      sqlite_readback: "PASS",
    }, performance.now() - started);
    setNotice("success", `Đã lưu và xác minh: ${autoSkipModeLabel(authoritativeMode)} · phiên bản ${authoritativeVersion}.`);
  } catch (error) {
    if (error instanceof ApiError && error.code === "SLA_CONFIG_STALE") {
      slaFormDirty = false;
      slaDraftMode = null;
      await loadSla();
      setNotice("warning", "Cấu hình đã được cập nhật ở phiên khác. Đã tải lại bản mới nhất; thay đổi cũ không được ghi đè.");
      return;
    }

    const message = error instanceof Error ? error.message : "Không lưu được cấu hình thời gian xử lý.";
    let latest: SlaResponse | null = null;
    try {
      latest = await getAdminSla();
    } catch {
      // Keep the current server snapshot if the verification read is unavailable.
    }
    if (latest) {
      slaResponse = latest;
      markWebUpdateReceived();
    }
    const serverMode = normalizeAutoSkipMode((latest || slaResponse)?.sla?.auto_skip_mode);
    const serverVersion = Number((latest || slaResponse)?.sla?.policy_version || 0);
    slaDraftMode = requestedMode;
    slaFormDirty = true;
    patchSlaDraftIndicator();
    runtimeLogMetric("SLA", "save_verify_failed", {
      request_id: requestId,
      requested_mode: requestedMode,
      server_mode: serverMode,
      server_policy_version: serverVersion,
      error: message,
    }, performance.now() - started, "ERROR");
    void sendWebRuntimeLog("sla_save_verify_failed", "ERROR", {
      request_id: requestId,
      requested_mode: requestedMode,
      server_mode: serverMode,
      server_policy_version: serverVersion,
      message,
    });
    setNotice(
      "error",
      `Lưu chưa được xác nhận. Yêu cầu: ${autoSkipModeLabel(requestedMode)} · Máy chủ hiện tại: ${autoSkipModeLabel(serverMode)}. ${message}`,
    );
  } finally {
    slaSaveBusy = false;
    if (saveButton && saveButton.isConnected) {
      saveButton.disabled = false;
      saveButton.textContent = "Lưu cấu hình toàn hệ thống";
    }
    if (activeSection === "sla") {
      if (slaFormDirty) {
        syncSlaModeControlsFromState();
        patchSlaDraftIndicator();
      } else {
        patchActiveSection(true);
      }
    }
  }
}

async function loadSla(): Promise<void> {
  const loadGeneration = ++slaLoadGeneration;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const range = apiRange(dateDaysAgo(6), dateDaysAgo(0));
  const nextSla = await getAdminSla();
  if (loadGeneration !== slaLoadGeneration || generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;

  // Never let a background refresh replace values that the operator is currently
  // editing. Keep the old policy_version so Save will fail stale rather than
  // silently overwriting another machine's newer configuration.
  if (activeSection === "sla" && slaFormDirty && slaResponse) {
    setNotice("warning", "Cấu hình máy chủ vừa thay đổi ở phiên khác. Thay đổi đang nhập được giữ nguyên; khi lưu hệ thống sẽ kiểm tra phiên bản.");
    return;
  }

  slaResponse = nextSla;
  slaDraftMode = normalizeAutoSkipMode(nextSla.sla?.auto_skip_mode);
  markWebUpdateReceived();
  if (activeSection === "sla") patchActiveSection(true);
  try {
    const nextInsights = await getAdminOperationalInsights(range.from, range.to);
    if (loadGeneration !== slaLoadGeneration || generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
    operationalInsights = nextInsights;
    // Statistics are secondary. Update only their text; do not rebuild the SLA
    // form because a full patch resets radio/checkbox edits and looked like the
    // policy had changed by itself.
    patchSlaInsightCounts();
  } catch (error) {
    runtimeLogEvent(`Không tải được thống kê SLA phụ: ${error instanceof Error ? error.message : "unknown"}`, "ERROR");
  }
}

// One coalesced read per visible dashboard on relevant WebSocket activity.
// No fixed analytics polling and no extra Web→DO route.
function scheduleDashboardEventRefresh(): void {
  if (activeSection !== "dashboard" || document.visibilityState !== "visible" || !profile || !rolePickPackManage()) return;
  if (dashboardEventRefreshTimer !== null) return;
  const delay = Math.max(500, 15_000 - (Date.now() - dashboardLastLoadedAt));
  dashboardEventRefreshTimer = window.setTimeout(() => {
    dashboardEventRefreshTimer = null;
    if (activeSection !== "dashboard" || document.visibilityState !== "visible" || !profile || !rolePickPackManage()) return;
    void loadDashboard().then(() => {
      if (activeSection === "dashboard") patchActiveSection(true);
    }).catch((error) => runtimeLogEvent(`Không cập nhật được Tổng quan sau sự kiện: ${error instanceof Error ? error.message : "unknown"}`, "ERROR"));
  }, delay);
}

async function loadDashboard(): Promise<void> {
  const generation = ++dashboardLoadGeneration;
  const sessionGeneration = sessionViewGeneration;
  const userId = profile?.user_id || "";
  // The operational overview always describes today; historical date filters belong to Reports.
  dashboardFrom = dateDaysAgo(0);
  dashboardTo = dashboardFrom;
  const range = apiRange(dashboardFrom, dashboardTo);
  const next = await getAdminOverview(range.from, range.to, dashboardFrom, dashboardTo);
  if (generation !== dashboardLoadGeneration || sessionGeneration !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
  dashboardData = next.dashboard;
  operationalInsights = next.insights;
  d167DashboardAreas = next.areas;
  dashboardPendingItems = next.pending_items;
  dashboardTrendHours = next.trend_7d_hours;
  dashboardGeneratedAt = next.generated_at;
  dashboardLastLoadedAt = Date.now();
  markWebUpdateReceived();

}

async function loadReports(): Promise<void> {
  const generation = ++reportLoadGeneration;
  const sessionGeneration = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const range = apiRange(reportFrom, reportTo);
  const result = await getAdminReporting({
    from: range.from,
    to: range.to,
    status: reportStatus,
    area: reportArea || undefined,
    query: reportQuery,
    limit: REPORT_PAGE_SIZE,
    offset: reportOffset,
  });
  if (generation !== reportLoadGeneration || sessionGeneration !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
  reportRows = result.items;
  reportTotal = result.total;
  markWebUpdateReceived();
  void Promise.all([
    getAdminDashboard(range.from, range.to),
    getAdminOperationalInsights(range.from, range.to),
    getD167AreaSummary(reportFrom, reportTo).catch(() => null),
  ]).then(([summary, insights, areas]) => {
    if (generation !== reportLoadGeneration || sessionGeneration !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
    reportSummary = summary;
    reportInsights = insights;
    d167ReportAreas = areas;
    if (activeSection === "reports") patchActiveSection(true);
  }).catch((error) => runtimeLogEvent(`Không tải được tổng hợp báo cáo: ${error instanceof Error ? error.message : "unknown"}`, "ERROR"));
}

async function loadSkuWorkspace(): Promise<void> {
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  // The provenance call is management-only and made on entry / after import,
  // not on every page/search nor from realtime/PDA background polling.
  const refreshProvenance = skuProvenanceLoadedAt === 0 ||
    Date.now() - skuProvenanceLoadedAt > 5 * 60_000;
  const [catalog, result, provenance] = await Promise.all([
    getSkuCatalogInfo(),
    searchSkus(skuAdminQuery, SKU_PAGE_SIZE, skuAdminOffset),
    refreshProvenance ? getSkuCatalogProvenance().catch(() => null) : Promise.resolve(skuCatalogProvenance),
  ]);
  if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
  if (result.total > 0 && skuAdminOffset >= result.total) {
    skuAdminOffset = Math.max(0, Math.floor((result.total - 1) / SKU_PAGE_SIZE) * SKU_PAGE_SIZE);
    return loadSkuWorkspace();
  }
  skuCatalogInfo = catalog;
  if (refreshProvenance) {
    skuCatalogProvenance = provenance;
    skuProvenanceUnavailable = provenance === null;
    skuProvenanceLoadedAt = Date.now();
  }
  skuAdminItems = result.items;
  skuAdminTotal = result.total;
  markWebUpdateReceived();
}

async function loadContractors(force = false): Promise<void> {
  if (contractorsLoaded && !force) return;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const response = await listContractors();
  if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
  contractors = response.items;
  contractorsLoaded = true;
}

async function loadUsers(force = false): Promise<void> {
  const allowedRoles = profile?.role === "PICKPACK_ADMIN" ? ["PICKER"] :
    profile?.role === "ADMIN" ? ["PICKER", "REPORTER", "OBPP_COORDINATOR"] :
    ["PICKER", "REPORTER", "OBPP_COORDINATOR", "PICKPACK_ADMIN", "ADMIN"];
  if (profile?.role === "PICKPACK_ADMIN" && userRole !== "PICKER") {
    userRole = "PICKER";
  } else if (userRole && !allowedRoles.includes(userRole)) {
    userRole = "";
  }
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const scope = [userId, profile?.role, profile?.base_role].join(":");
  if (force || !userRosterCache || userRosterCache.scope !== scope ||
      Date.now() - userRosterCache.loadedAt > USER_ROSTER_TTL_MS) {
    const items: ManagedUser[] = [];
    let total = 0;
    for (let offset = 0; offset === 0 || offset < total; offset += USER_FETCH_PAGE_SIZE) {
      const page = await listManagedUsers({ limit: USER_FETCH_PAGE_SIZE, offset });
      if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
      if (offset === 0) total = page.total;
      if (page.total !== total || (offset < total && !page.items.length)) {
        throw new Error("Danh sách tài khoản thay đổi khi tải. Hãy làm mới lại.");
      }
      items.push(...page.items);
    }
    if (items.length !== total || new Set(items.map((user) => user.user_id)).size !== total) {
      throw new Error("Danh sách tài khoản chưa đầy đủ. Hãy làm mới lại.");
    }
    userRosterCache = { scope, loadedAt: Date.now(), items };
  }
  const query = userQuery.trim().toLocaleLowerCase("vi-VN");
  managedUsers = userRosterCache.items.filter((user) => {
    if (userRole && user.role !== userRole) return false;
    if (userStatus && user.status !== userStatus) return false;
    if (userShortageReporting) {
      if (user.role !== "PICKER" ||
          (user.shortage_reporting_enabled !== false) !== (userShortageReporting === "ENABLED")) return false;
    }
    if (!query) return true;
    return [user.employee_code, user.display_name, user.contractor_name, user.user_id]
      .some((value) => String(value || "").toLocaleLowerCase("vi-VN").includes(query));
  });
  userTotal = managedUsers.length;
  markWebUpdateReceived();
}

async function loadLogs(): Promise<void> {
  if (!roleManage()) return;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const view = journalActiveView();
  const journalGeneration = journalLoadGeneration;
  if (view === "AI") {
    if (!roleRealRoot()) {
      aiGrantStatus = "Chỉ ROOT thực được quản trị quyền AI đọc log.";
      markWebUpdateReceived();
      return;
    }
    aiGrantStatus = "Đang tải danh sách quyền AI…";
    markWebUpdateReceived();
    const listed = await listRootR2AiGrants();
    if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
    if (journalGeneration !== journalLoadGeneration || journalActiveView() !== "AI") return;
    aiGrants = Array.isArray(listed.grants) ? listed.grants : [];
    aiGrantStatus = aiGrants.length ? `Đã tải ${aiGrants.length} quyền AI đọc log.` : "Chưa cấp quyền AI đọc log nào.";
    markWebUpdateReceived();
    return;
  }
  if (JOURNAL_SOURCES.includes(view as JournalSource)) {
    // The R2 journal is ROOT-only at the server, so the list never asks with a
    // session that cannot be served.
    if (!roleRealRoot()) throw new Error("Chỉ ROOT thực được đọc kho log R2.");
    rootR2LogStatus = "Đang tải danh sách đã xác minh…";
    markWebUpdateReceived();
    const frozen = await freezeJournalView(view);
    if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
    if (journalGeneration !== journalLoadGeneration || frozen.view !== view || frozen.query?.source !== view) return;
    const query = frozen.query;
    const windows = journalPageWindows(query.from, query.to);
    rootR2WindowCount = windows.length;
    const loaded = await journalLoadPage(rootR2Pages, rootR2CursorIndex, windows, (range, cursor) =>
      getRootR2Logs(range.from, range.to, query.source, query.severity,
        query.device, query.appVersion, query.shift, cursor, RUNTIME_LOG_PAGE_SIZE));
    if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
    if (journalGeneration !== journalLoadGeneration || journalActiveView() !== view || query.source !== view) return;
    rootR2Logs = loaded.records;
    rootR2NextPage = loaded.next;
    if (!loaded.page) {
      rootR2LogStatus = "Đã hết bản ghi trong khoảng đã chọn.";
      markWebUpdateReceived();
      return;
    }
    rootR2LogStatus = `Đang hiển thị ${loaded.records.length} bản ghi trên trang này (chưa phải tổng) · cửa sổ ${loaded.page.window + 1}/${windows.length}.`;
    if (rootR2LogSelected && !loaded.records.some((item) => item.id === rootR2LogSelected?.id)) {
      rootR2LogSelected = null;
      rootR2LogDetail = null;
    }
    markWebUpdateReceived();
    return;
  }
  if (view === "AUDIT") {
    const frozen = await freezeJournalView("AUDIT");
    if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
    if (journalGeneration !== journalLoadGeneration || journalActiveView() !== "AUDIT") return;
    const result = await getAdminAuditHistory({
      role: auditRole,
      query: auditQuery,
      from: frozen.from,
      to: frozen.to,
      limit: AUDIT_PAGE_SIZE,
      offset: auditOffset,
    });
    if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
    if (journalGeneration !== journalLoadGeneration || journalActiveView() !== "AUDIT") return;
    auditRows = result.items;
    auditTotal = result.total;
    if (auditTotal > 0 && auditOffset >= auditTotal) {
      auditOffset = Math.max(0, Math.floor((auditTotal - 1) / AUDIT_PAGE_SIZE) * AUDIT_PAGE_SIZE);
      return loadLogs();
    }
    markWebUpdateReceived();
    return;
  }
}

async function loadD167MealState(): Promise<void> {
  if (!roleCanResolve()) return;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const fresh = await getD167MealState();
  if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
  d167MealState = fresh;
  patchOverlays();
}

async function loadShiftOperations(): Promise<void> {
  if (!roleOperate()) return;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const [alertResult, mealResult, historyResult] = await Promise.all([
    roleManage() ? getAndroidAlertWindow().catch(() => null) : Promise.resolve(null),
    roleCanResolve() ? getD167MealState().catch(() => null) : Promise.resolve(null),
    getD167ShiftHistory(shiftHistoryDays).catch(() => null),
  ]);
  if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
  androidAlertWindow = alertResult;
  d167MealState = mealResult;
  d167ShiftHistory = historyResult;
  markWebUpdateReceived();
  patchOverlays();
}

async function loadTools(): Promise<void> {
  if (!roleManage()) return;
  const generation = sessionViewGeneration;
  const userId = profile?.user_id || "";
  const [pdaResult, agentResult] = await Promise.all([getPdaAppRelease(), getAgentAppRelease()]);
  const stableUrl = `${window.location.origin}/downloads/pda/public`;
  const qr = await QRCode.toDataURL(stableUrl, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 220,
  });
  if (generation !== sessionViewGeneration || userId !== (profile?.user_id || "")) return;
  pdaAppRelease = pdaResult.release;
  agentAppRelease = agentResult.release;
  pdaQrDataUrl = qr;
  markWebUpdateReceived();
}

async function exportReportsExcel(): Promise<void> {
  const range = apiRange(reportFrom, reportTo);
  const rows: AdminReportingRow[] = [];
  const details: AdminReportingDetailRow[] = [];
  const pageSize = 500;
  const maxRows = 100_000;
  const maxDetailRows = 100_000;
  const started = performance.now();

  const [summary, insights] = await Promise.all([
    getAdminDashboard(range.from, range.to),
    getAdminOperationalInsights(range.from, range.to),
  ]);

  let offset = 0;
  let total = 0;
  do {
    const page = await getAdminReporting({
      from: range.from,
      to: range.to,
      status: reportStatus,
      area: reportArea || undefined,
      query: reportQuery,
      limit: pageSize,
      offset,
    });
    total = page.total;
    rows.push(...page.items);
    offset += page.items.length;
    if (!page.items.length) break;
    if (rows.length > maxRows) {
      throw new Error(`Bộ lọc có hơn ${maxRows.toLocaleString("vi-VN")} đợt báo hàng; hãy thu hẹp khoảng ngày trước khi xuất.`);
    }
  } while (offset < total);

  offset = 0;
  total = 0;
  do {
    const page = await getAdminReportingDetail({
      from: range.from,
      to: range.to,
      status: reportStatus,
      area: reportArea || undefined,
      query: reportQuery,
      limit: pageSize,
      offset,
    });
    total = page.total;
    details.push(...page.items);
    offset += page.items.length;
    if (!page.items.length) break;
    if (details.length > maxDetailRows) {
      throw new Error(`Bộ lọc có hơn ${maxDetailRows.toLocaleString("vi-VN")} dòng chi tiết Picker; hãy thu hẹp khoảng ngày trước khi xuất.`);
    }
  } while (offset < total);

  markWebUpdateReceived();
  downloadReportWorkbook(
    rows,
    details,
    summary,
    insights,
    {
      from: reportFrom,
      to: reportTo,
      status: reportStatus,
      area: reportArea || undefined,
      query: reportQuery,
      generatedAt: new Date(),
    },
    statusLabel,
  );
  runtimeLogMetric("EXPORT", "report_excel_detailed", {
    batch_rows: rows.length,
    picker_rows: details.length,
    from: reportFrom,
    to: reportTo,
    status: reportStatus || "ALL",
    has_query: Boolean(reportQuery),
  }, performance.now() - started);
  setNotice("success", `Đã xuất Excel chi tiết: ${rows.length.toLocaleString("vi-VN")} đợt và ${details.length.toLocaleString("vi-VN")} dòng Picker.`);
}

async function loadSection(section: Section): Promise<void> {
  if (!profile) return;
  let received = false;
  if (roleOperate() && section !== "operations" && section !== "overdue" && section !== "results" && (!queueBadgeInitialized || !overdueBadgeInitialized || !recentBadgeInitialized)) {
    await loadReporterTabCounters();
  }
  if ((section === "operations" || section === "overdue" || section === "results") && roleOperate()) { await loadOperations(); received = true; }
  else if (section === "shift" && roleOperate()) { await loadShiftOperations(); received = true; }
  else if (section === "picker" && profile.role === "PICKER") { await loadPicker(); received = true; }
  else if (section === "sku" && rolePickPackManage()) { await loadSkuWorkspace(); received = true; }
  else if (section === "hr" && rolePickPackManage()) {
    hrSource = await getHrSource();
    hrEventSync = profile.role === "ADMIN" || profile.role === "ROOT"
      ? await getHrEventSyncState()
      : null;
    await loadContractors();
    received = true;
  }
  else if (section === "users" && rolePickPackManage()) {
    await loadUsers();
    if (usersView === "import" || usersView === "contractors") await loadContractors();
    received = true;
  }
  else if (section === "sla" && roleManage()) { await loadSla(); received = true; }
  else if (section === "dashboard" && rolePickPackManage()) { await loadDashboard(); received = true; }
  else if (section === "reports" && rolePickPackManage()) { await loadReports(); received = true; }
  else if (section === "logs" && roleManage()) { await loadLogs(); received = true; }
  else if (section === "tools" && roleManage()) { await loadTools(); received = true; }
  else if (section === "system-reset" && profile.role === "ROOT" && profile.base_role === "ROOT") {
    systemResetPreview = await getSystemResetPreview(false);
    received = true;
  }
  if (received) markWebUpdateReceived();
}

function bindShell(): void {
  const currentProfile = profile;
  if (!currentProfile) return;
  document.body.dataset.d173Sidebar = "expanded";
  document.querySelectorAll<HTMLButtonElement>("[data-section]").forEach((button) => button.addEventListener("click", () => {
    const next = button.dataset.section as Section;
    if (!next || next === activeSection || !canAccessSection(next, currentProfile)) return;
    navigateToSection(next, "push");
  }));
  document.querySelector<HTMLSelectElement>("#theme-mode")?.addEventListener("change", (event) => {
    const next = String((event.currentTarget as HTMLSelectElement).value || "AUTO").toUpperCase();
    themeMode = next === "LIGHT" || next === "DARK" ? next : "AUTO";
    localStorage.setItem(THEME_KEY, themeMode);
    applyTheme();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-ui-zoom]").forEach((button) => button.addEventListener("click", () => {
    const step = Number(button.dataset.uiZoom || 0);
    uiZoom = step === 0 ? 100 : Math.max(70, Math.min(140, uiZoom + step));
    localStorage.setItem(UI_ZOOM_KEY, String(uiZoom));
    applyUiZoom();
  }));
  document.querySelector<HTMLSelectElement>("#root-role-select")?.addEventListener("change", (event) => {
    if (!profile || profile.base_role !== "ROOT") return;
    const role = String((event.currentTarget as HTMLSelectElement).value || "ROOT") as AppProfile["role"];
    if (!["ROOT", "ADMIN", "PICKPACK_ADMIN", "REPORTER", "PICKER"].includes(role) || role === profile.role) return;
    void run(async () => {
      profile = await setRootEffectiveRole(role);
      sessionViewGeneration += 1;
      invalidateRecentViewCache();
      pickerSearchGeneration += 1;
      dashboardLoadGeneration += 1;
      reportLoadGeneration += 1;
      clearRoleScopedViewState();
      skipDelayEnabled = loadSkipDelayEnabled(profile.user_id);
      activeSection = defaultSectionForProfile(profile);
      syncSectionHistory(activeSection, "replace");
      window.dispatchEvent(new CustomEvent("supra:session-changed"));
      await loadSection(activeSection);
    }, "full");
  });
  document.querySelector<HTMLButtonElement>("#logout")?.addEventListener("click", () => {
    void logoutInteractiveSession().finally(() => {
      pickerSearchGeneration += 1;
      dashboardLoadGeneration += 1;
      reportLoadGeneration += 1;
      sessionViewGeneration += 1;
      invalidateRecentViewCache();
      runtimeLogEvent("Đăng xuất");
      clearSession();
      userRosterCache = null;
      contractors = []; contractorsLoaded = false;
      profile = null;
      notice = null;
      queueRows = [];
      queueBadgeCount = 0;
      queueBadgeInitialized = false;
      overdueRows = [];
      overdueBadgeCount = 0;
      overdueBadgeInitialized = false;
      perPickerOverdueEnabled = false;
      recentBadgeCount = 0;
      resultTabBadgeCounts = { HAS_STOCK: 0, SKIP_ALLOWED: 0, CLOSED: 0 };
      recentBadgeInitialized = false;
      reporterBadgeLoadGeneration += 1;
      recentRows = [];
      recentLoadedViewKey = "";
      recentFrom = dateDaysAgo(0);
      recentTo = recentFrom;
      batchDetails.clear();
      pickerReports = [];
      pickerResults = [];
      pickerSuggestions = [];
      pickerSelected = null;
      markedResultEvents.clear();
      displayedResultEvents.clear();
      window.dispatchEvent(new CustomEvent("supra:session-changed"));
      renderLogin();
    });
  });
  bindOverlay();
}

async function commitReporterResolution(batch: ReporterBatch, resolution: "HAS_STOCK" | "SKIP_ALLOWED"): Promise<void> {
  if (!roleCanResolve()) {
    setNotice("warning", "Quản trị Pick Pack chỉ được xem Báo hàng, không được xử lý kết quả.");
    return;
  }
  if (pendingReporterResolutions.has(batch.batch_id)) return;
  const uiStarted = performance.now();
  pendingReporterResolutions.set(batch.batch_id, resolution);
  stockConfirm = null;
  skipConfirm = null;
  patchOverlays();
  if (activeSection === "operations" && selectedBatchId === batch.batch_id) refreshFastDetailOnly();
  runtimeLogMetric("ACTION", "reporter_resolution_immediate_feedback", {
    batch_id: batch.batch_id,
    resolution,
  }, performance.now() - uiStarted);

  try {
    await resolveReporterBatch(batch.batch_id, resolution);
    pendingReporterResolutions.delete(batch.batch_id);
    queueRows = queueRows.filter((row) => row.batch_id !== batch.batch_id);
    batchDetails.delete(batch.batch_id);
    expandedBatchDetails.delete(batch.batch_id);
    if (selectedBatchId === batch.batch_id) selectedBatchId = filteredQueueRows()[0]?.batch_id || queueRows[0]?.batch_id || null;
    if (activeSection === "operations") {
      patchActiveSection(true);
      if (selectedBatchId) prefetchBatchDetails(selectedBatchId);
    }
    setNotice("success", resolution === "HAS_STOCK"
      ? `${batch.sku} đã xác nhận Có hàng.`
      : `${batch.sku} đã được cho phép bỏ qua.`);
  } catch (error) {
    pendingReporterResolutions.delete(batch.batch_id);
    if (activeSection === "operations" && selectedBatchId === batch.batch_id) refreshFastDetailOnly();
    const message = error instanceof Error ? error.message : "Thao tác thất bại.";
    runtimeLogEvent(`Lỗi xử lý ${batch.sku}: ${message}`, "ERROR");
    void sendWebRuntimeLog("web_operation_error", "ERROR", {
      section: activeSection,
      action: "reporter_resolution",
      message,
    });
    setNotice("error", message);
  }
}

async function submitD167Meal(period: "LUNCH" | "DINNER", choice: "EARLY" | "LATE"): Promise<void> {
  if (!roleCanResolve()) return;
  try {
    await confirmD167Meal(period, choice);
    await loadD167MealState();
    if (activeSection === "shift") patchActiveSection(true);
    setNotice("success", "Đã xác nhận giờ nghỉ; đồng bộ tới toàn bộ Reporter.");
  } catch (error) {
    await loadD167MealState().catch(() => undefined);
    if (activeSection === "shift") patchActiveSection(true);
    setNotice("warning", error instanceof Error ? error.message : "Giờ nghỉ đã được Reporter khác chốt.");
  }
}

async function submitD167MealEdit(form: HTMLFormElement): Promise<void> {
  const period: "LUNCH" | "DINNER" = form.dataset.d167MealEdit === "DINNER" ? "DINNER" : "LUNCH";
  const old = period === "LUNCH" ? d167MealState?.lunch : d167MealState?.dinner;
  const day = d167MealState?.day_vn || "";
  if (!old || !day) {
    setNotice("warning", "Giờ nghỉ đã thay đổi hoặc chưa được xác nhận. Tải lại trước khi sửa.");
    return;
  }
  const data = new FormData(form);
  const choice = data.get("choice") === "LATE" ? "LATE" : "EARLY";
  const password = String(data.get("currentPassword") || "");
  if (!password || choice === old.choice) {
    setNotice("warning", choice === old.choice ? "Hãy chọn giờ khác giờ hiện tại." : "Cần nhập mật khẩu xác nhận.");
    return;
  }
  const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try {
    await editD167Meal(period, choice, password, day, old.confirmed_at);
    await loadD167MealState();
    if (activeSection === "shift") patchActiveSection(true);
    setNotice("success", "Đã đổi giờ nghỉ và đồng bộ lại mốc tự động Skip của các phiếu chưa xử lý.");
  } catch (error) {
    await loadD167MealState().catch(() => undefined);
    if (activeSection === "shift") patchActiveSection(true);
    setNotice("error", error instanceof Error ? error.message : "Không đổi được giờ nghỉ.");
  } finally {
    if (button?.isConnected) button.disabled = false;
    const passwordField = form.querySelector<HTMLInputElement>('input[name="currentPassword"]');
    if (passwordField) passwordField.value = "";
  }
}

function bindOverlay(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-shift-history-days]").forEach(button => button.addEventListener("click", () => {
    const days = Number(button.dataset.shiftHistoryDays);
    if (![7, 30, 60].includes(days) || days === shiftHistoryDays) return;
    shiftHistoryDays = days;
    void loadShiftOperations().then(() => { if (activeSection === "shift") patchActiveSection(true); });
  }));
  document.querySelector<HTMLFormElement>("#d167-meal-overlay-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const period = form.dataset.period === "DINNER" ? "DINNER" : "LUNCH";
    const choice = new FormData(form).get("choice") === "LATE" ? "LATE" : "EARLY";
    void submitD167Meal(period, choice);
  });
  document.querySelector<HTMLButtonElement>("#cancel-stock")?.addEventListener("click", () => {
    stockConfirm = null;
    patchOverlays();
  });
  document.querySelector<HTMLButtonElement>("#confirm-stock")?.addEventListener("click", () => {
    if (!stockConfirm) return;
    const batch = stockConfirm;
    void commitReporterResolution(batch, "HAS_STOCK");
  });
  document.querySelector<HTMLButtonElement>("#cancel-skip")?.addEventListener("click", () => {
    skipConfirm = null;
    patchOverlays();
  });
  document.querySelector<HTMLButtonElement>("#confirm-skip")?.addEventListener("click", () => {
    if (!skipConfirm) return;
    if (skipDelayEnabled && Date.now() < skipConfirmOpenedAt + SKIP_CONFIRM_DELAY_MS) return;
    const batch = skipConfirm;
    void commitReporterResolution(batch, "SKIP_ALLOWED");
  });

  const ack = document.querySelector<HTMLButtonElement>("#ack-result");
  const visibleResult = pickerResults.find((row) => row.result_event_id === ack?.dataset.event);
  if (ack && visibleResult && !visibleResult.displayed_at &&
      !displayedResultEvents.has(visibleResult.result_event_id) &&
      profile?.user_id) {
    displayedResultEvents.add(visibleResult.result_event_id);
    queueWebDisplayed(profile.user_id, visibleResult);
  }
  ack?.addEventListener("click", () => {
    const eventId = ack.dataset.event || "";
    const owner = profile?.user_id || "";
    if (!owner || !eventId) return;
    dismissWebResult(owner, eventId);
    pickerResults = pickerResults.filter(row => row.result_event_id !== eventId);
    // No network, token, API or server ACK is coupled to the close button.
    patchOverlays();
  });

  document.querySelector<HTMLButtonElement>("#cancel-user-modal")?.addEventListener("click", () => {
    editUserId = null;
    passwordUserId = null;
    patchOverlays();
  });
  document.querySelector<HTMLFormElement>("#edit-user-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const userId = editUserId;
    if (!userId) return;
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const displayName = String(data.get("displayName") || "").trim();
    const status = String(data.get("status") || "") as "ACTIVE" | "DISABLED";
    const authEmail = String(data.get("authEmail") || "").trim();
    const roleRaw = String(data.get("role") || "").trim();
    const role = ["ADMIN", "PICKPACK_ADMIN", "REPORTER", "OBPP_COORDINATOR"].includes(roleRaw)
      ? roleRaw as "ADMIN" | "PICKPACK_ADMIN" | "REPORTER" | "OBPP_COORDINATOR"
      : undefined;
    void run(async () => {
      await updateManagedUser(userId, displayName, status, authEmail, role);
      editUserId = null;
      await loadUsers(true);
      setNotice("success", "Đã cập nhật tài khoản.");
    });
  });
  document.querySelector<HTMLFormElement>("#password-user-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const userId = passwordUserId;
    if (!userId) return;
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const password = String(data.get("password") || "");
    if (!password) return;
    void run(async () => {
      await setManagedUserPassword(userId, password);
      passwordUserId = null;
      await loadUsers(true);
      setNotice("success", "Đã đổi mật khẩu tài khoản.");
    });
  });
}

function bindReporterActionButtons(root: ParentNode = document): void {
  if (!roleCanResolve()) {
    root.querySelectorAll<HTMLButtonElement>("[data-detail]").forEach((button) => button.addEventListener("click", () => {
      const id = button.dataset.detail || "";
      if (!id) return;
      if (expandedBatchDetails.has(id)) expandedBatchDetails.delete(id);
      else expandedBatchDetails.add(id);
      if (activeSection === "operations" && selectedBatchId === id) refreshFastDetailOnly();
      else patchActiveSection(true);
      if (expandedBatchDetails.has(id)) prefetchBatchDetails(id);
    }));
    return;
  }
  root.querySelectorAll<HTMLButtonElement>("[data-resolve]").forEach((button) => button.addEventListener("click", () => {
    const batchId = button.dataset.batch || "";
    stockConfirm = queueRows.find((item) => item.batch_id === batchId) || null;
    patchOverlays();
  }));
  root.querySelectorAll<HTMLButtonElement>("[data-skip-batch]").forEach((button) => button.addEventListener("click", () => {
    skipConfirm = queueRows.find((item) => item.batch_id === button.dataset.skipBatch) || null;
    skipConfirmOpenedAt = Date.now();
    patchOverlays();
    if (skipConfirm && skipDelayEnabled) {
      const batchId = skipConfirm.batch_id;
      for (const delay of [1_000, 2_000, 3_000, 4_000, SKIP_CONFIRM_DELAY_MS + 50]) {
        window.setTimeout(() => {
          if (skipConfirm?.batch_id === batchId) patchOverlays();
        }, delay);
      }
    }
  }));
  root.querySelectorAll<HTMLButtonElement>("[data-detail]").forEach((button) => button.addEventListener("click", () => {
    const id = button.dataset.detail || "";
    if (!id) return;
    if (expandedBatchDetails.has(id)) expandedBatchDetails.delete(id);
    else expandedBatchDetails.add(id);
    if (activeSection === "operations" && selectedBatchId === id) refreshFastDetailOnly();
    else patchActiveSection(true);
    if (expandedBatchDetails.has(id)) prefetchBatchDetails(id);
  }));
}

function bindSection(): void {
  document.querySelectorAll<HTMLButtonElement>("[data-workspace-result-filter]").forEach((button) => button.addEventListener("click", () => {
    const target = button.dataset.workspaceResultFilter;
    if (!profile || !roleOperate() || !["HAS_STOCK", "SKIP_ALLOWED", "CLOSED"].includes(target || "")) return;
    if (activeSection === "results" && recentFilter === target) return;
    if (opsSkuInputTimer !== null) window.clearTimeout(opsSkuInputTimer);
    opsSkuInputTimer = null;
    opsSkuSuffix = "";
    expandedRecentPickerBatches.clear();
    recentLoadError = "";
    recentFilter = target as typeof recentFilter;
    recentOffset = 0;
    if (activeSection !== "results") navigateToSection("results", "push");
    else void run(async () => { await loadOperations(); patchActiveSection(true); });
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-workspace-section]").forEach((button) => button.addEventListener("click", () => {
    const next = button.dataset.workspaceSection as Section;
    if (!profile || !next || next === activeSection || !canAccessSection(next, profile)) return;
    if (opsSkuInputTimer !== null) window.clearTimeout(opsSkuInputTimer);
    opsSkuInputTimer = null;
    opsSkuSuffix = "";
    overdueSearchOffset = 0;
    expandedRecentPickerBatches.clear();
    navigateToSection(next, "push");
  }));

  document.querySelectorAll<HTMLInputElement>("[data-reset-scope]").forEach((input) => input.addEventListener("change", () => {
    const scope = input.dataset.resetScope as SystemResetScope;
    if (!scope) return;
    if (input.checked) systemResetSelected.add(scope);
    else systemResetSelected.delete(scope);
    const requestButton = document.querySelector<HTMLButtonElement>("#reset-request-code");
    if (requestButton) requestButton.disabled = systemResetSelected.size === 0;
    const all = document.querySelector<HTMLInputElement>("#reset-select-all");
    if (all) all.checked = document.querySelectorAll<HTMLInputElement>("[data-reset-scope]").length === systemResetSelected.size;
  }));
  document.querySelector<HTMLInputElement>("#reset-select-all")?.addEventListener("change", (event) => {
    const checked = (event.currentTarget as HTMLInputElement).checked;
    document.querySelectorAll<HTMLInputElement>("[data-reset-scope]").forEach((input) => {
      const scope = input.dataset.resetScope as SystemResetScope;
      input.checked = checked;
      if (checked) systemResetSelected.add(scope);
      else systemResetSelected.delete(scope);
    });
    const requestButton = document.querySelector<HTMLButtonElement>("#reset-request-code");
    if (requestButton) requestButton.disabled = systemResetSelected.size === 0;
  });
  document.querySelector<HTMLButtonElement>("#reset-refresh-preview")?.addEventListener("click", () => void run(async () => {
    systemResetPreview = await getSystemResetPreview(false);
    patchActiveSection(false);
    setNotice("success", "Đã cập nhật số lượng dữ liệu trong service.");
  }));
  document.querySelector<HTMLButtonElement>("#reset-read-relay")?.addEventListener("click", () => void run(async () => {
    systemResetPreview = await getSystemResetPreview(true);
    patchActiveSection(false);
    setNotice("success", "Đã đọc số lượng dữ liệu relay Firestore.");
  }));
  document.querySelector<HTMLButtonElement>("#reset-request-code")?.addEventListener("click", () => {
    if (!profile || profile.role !== "ROOT" || profile.base_role !== "ROOT" || !systemResetSelected.size) return;
    const password = document.querySelector<HTMLInputElement>("#reset-root-password")?.value || "";
    if (!password) {
      setNotice("warning", "Nhập mật khẩu ROOT hiện tại trước khi gửi mã xác nhận.");
      return;
    }
    const selected = [...systemResetSelected];
    if (!window.confirm(`Chuẩn bị đặt lại ${selected.length} nhóm dữ liệu đã chọn. ROOT và dữ liệu Google Sheet/Drive không bị xóa. Tiếp tục gửi mã xác nhận?`)) return;
    void run(async () => {
      const challenge = await requestSystemResetChallenge(selected, password);
      systemResetChallenge = { id: challenge.challenge_id, expiresAt: challenge.expires_at, emailHint: challenge.email_hint };
      patchActiveSection(false);
      setNotice("success", "Đã xác minh mật khẩu ROOT và gửi mã 6 chữ số.");
    });
  });
  document.querySelector<HTMLButtonElement>("#reset-cancel-challenge")?.addEventListener("click", () => {
    systemResetChallenge = null;
    patchActiveSection(false);
  });
  const executeReset = () => {
    if (!systemResetChallenge) return;
    const code = (document.querySelector<HTMLInputElement>("#reset-otp")?.value || "").trim();
    if (!/^\d{6}$/.test(code)) {
      setNotice("warning", "Nhập đúng mã xác nhận gồm 6 chữ số.");
      return;
    }
    if (!window.confirm("Đây là thao tác phá huỷ dữ liệu runtime đã chọn và không thể hoàn tác từ service. Xác nhận thực hiện?")) return;
    void run(async () => {
      const result = await executeSystemReset(systemResetChallenge!.id, code);
      const groups = result.scopes.length;
      systemResetChallenge = null;
      systemResetSelected.clear();
      systemResetPreview = await getSystemResetPreview(false);
      patchActiveSection(false);
      setNotice("success", `Đặt lại hoàn tất ${groups} nhóm dữ liệu. ROOT và Google Sheet/Drive được giữ nguyên.`);
    });
  };
  document.querySelector<HTMLButtonElement>("#reset-execute")?.addEventListener("click", executeReset);
  document.querySelector<HTMLInputElement>("#reset-otp")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    executeReset();
  });

  document.querySelectorAll<HTMLButtonElement>("[data-queue-filter]").forEach((button) => button.addEventListener("click", () => {
    const next = String(button.dataset.queueFilter || "ALL") as typeof queueFilter;
    if (!["ALL", "WARNING", "ESCALATED"].includes(next)) return;
    queueFilter = next;
    const visible = filteredQueueRows();
    if (!visible.some((row) => row.batch_id === selectedBatchId)) selectedBatchId = visible[0]?.batch_id || null;
    patchActiveSection(false);
    if (selectedBatchId) prefetchBatchDetails(selectedBatchId);
  }));

  document.querySelector<HTMLButtonElement>("#check-launcher-logs")?.addEventListener("click", () => void run(async () => {
    if (profile?.role !== "ROOT" || profile?.base_role !== "ROOT") throw new Error("Chỉ ROOT thực được kiểm tra bộ đệm log Launcher.");
    launcherLogDiagnostics = await getLauncherLogDiagnostics();
    markWebUpdateReceived();
  }));
  document.querySelectorAll<HTMLFormElement>("[data-d167-meal-edit]").forEach((form) => form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitD167MealEdit(form);
  }));
  document.querySelectorAll<HTMLFormElement>("[data-d167-meal-form]").forEach((form) => form.addEventListener("submit", (event) => {
    event.preventDefault();
    const period = form.dataset.d167MealForm === "DINNER" ? "DINNER" : "LUNCH";
    const choice = new FormData(form).get("choice") === "LATE" ? "LATE" : "EARLY";
    void submitD167Meal(period, choice);
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-log-view]").forEach((button) => button.addEventListener("click", () => {
    const next = String(button.dataset.logView || "WEB").toUpperCase() as LogView;
    if (!(next in JOURNAL_TAB_LABEL) || next === logView) return;
    logView = next;
    resetJournalViewState();
    if (busy) journalReloadPending = true;
    else void run(loadLogs);
  }));
  document.querySelector<HTMLSelectElement>("#journal-severity-filter")?.addEventListener("change", (event) => {
    rootR2SeverityFilter = (event.currentTarget as HTMLSelectElement).value;
    resetJournalViewState();
    if (busy) journalReloadPending = true;
    else void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#journal-apply-filters")?.addEventListener("click", () => {
    const read = (id: string) => String(document.querySelector<HTMLInputElement>(id)?.value || "").trim();
    rootR2DeviceFilter = read("#journal-device-filter");
    rootR2AppVersionFilter = read("#journal-app-version-filter");
    rootR2ShiftFilter = read("#journal-shift-filter").toUpperCase();
    resetJournalViewState();
    if (busy) journalReloadPending = true;
    else void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#refresh-journal-logs")?.addEventListener("click", () => {
    // A reload is a new browse pass: it takes a fresh "all" upper bound and starts
    // from the newest page instead of reusing the previous freeze.
    resetJournalViewState();
    if (busy) journalReloadPending = true;
    else void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#journal-prev")?.addEventListener("click", () => {
    if (rootR2CursorIndex <= 0) return;
    rootR2CursorIndex -= 1;
    rootR2LogSelected = null;
    rootR2LogDetail = null;
    void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#journal-next")?.addEventListener("click", () => {
    if (!rootR2NextPage) return;
    rootR2Pages[rootR2CursorIndex + 1] = rootR2NextPage;
    rootR2CursorIndex += 1;
    rootR2LogSelected = null;
    rootR2LogDetail = null;
    void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#export-journal-logs")?.addEventListener("click", () => void run(async () => {
    const exportView = journalActiveView();
    const clickGeneration = journalLoadGeneration;
    if (exportView === "AUDIT") {
      // ADMIN/ROOT audit history only; freeze the range at click. Role and search
      // are read once by the helper and no R2 capability is requested on this path.
      try {
        const auditFrozen = await freezeJournalView("AUDIT");
        await exportAuditJournalZip(auditFrozen.from, auditFrozen.to, logDateMode, clickGeneration);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Không tạo được ZIP.";
        if (journalActiveView() === "AUDIT") rootR2ExportStatus = `Không tạo được ZIP log thao tác đầy đủ: ${message}`;
        throw error;
      }
      return;
    }
    // One snapshot for the whole export: range instant, source and every filter
    // are read exactly once here and reused by the list pass, the server manifest
    // and the ZIP's own manifest.
    const frozen = await freezeJournalView(exportView);
    if (frozen.view !== exportView) throw new Error("Bộ lọc đã thay đổi trong lúc xuất; hãy thử lại.");
    const query = frozen.query;
    if (!query) throw new Error("Không có nguồn log để xuất.");
    const dateMode = logDateMode;
    const exportGeneration = clickGeneration;
    const windows = journalWindows(query.from, query.to);
    if (!windows.length) throw new Error("Khoảng ngày không hợp lệ.");
    const exportIds: string[] = [];
    const chunkFiles: ZipFile[] = [];
    const fileSummaries: Array<{ name: string; records: number; bytes: number; sha256: string }> = [];
    const summaryBySource: Record<string, number> = {};
    const summaryBySeverity: Record<string, number> = {};
    const perWindow: Array<Record<string, unknown>> = [];
    const missing: string[] = [];
    let missingRecords = 0;
    let exportedRecords = 0;
    let exportedBytes = 0;
    let chunkIndex = 0;
    let revokeWarning = "";
    // A window bigger than one export call is first split by time. If the time
    // floor is reached (or the window is unsplittable), the same window continues
    // through the stable (received_at, log_id) export cursor: each call still keeps
    // the 2,000-record / 10 MB cap, and next_cursor names the last included row.
    const exportJournalWindow = async (window: { from: string; to: string }, label: string, depth: number): Promise<void> => {
      // A tab/filter/date change mid-export must stop the pass instead of mixing
      // two different queries into one archive.
      if (exportGeneration !== journalLoadGeneration) {
        throw new Error("Bộ lọc hoặc nhật ký đã đổi giữa lượt xuất — đã dừng để ZIP không trộn hai bộ lọc.");
      }
      rootR2ExportStatus = `${label}: đang liệt kê toàn bộ bản ghi…`;
      markWebUpdateReceived();
      const { records: listed, complete: listedComplete } = await listJournalWindow(window, query);
      const listedBytes = listed.reduce((sum, record) => sum + record.content_size_bytes, 0);
      if (!listedComplete || listed.length > ROOT_R2_MAX_RECORDS || listedBytes > ROOT_R2_MAX_EXPORT_BYTES) {
        const halves = depth < 12 ? journalHalveWindow(window) : null;
        if (halves) {
          rootR2ExportStatus = `${label}: ${listed.length} bản ghi / ${listedBytes} byte — chia đôi khoảng để lấy đủ.`;
          markWebUpdateReceived();
          await exportJournalWindow(halves[0], `${label} (nửa đầu)`, depth + 1);
          await exportJournalWindow(halves[1], `${label} (nửa sau)`, depth + 1);
          return;
        }
        if (!listedComplete) {
          missing.push(`${label}: không liệt kê được hết cửa sổ (cursor lặp) — không thể đối chiếu đủ`);
          missingRecords += 1;
          return;
        }
      }
      const listedById = new Map(listed.map((record) => [record.id, record]));
      const windowIds = new Set<string>();
      const windowExportIds: string[] = [];
      const windowCursors = new Set<string>();
      let exportCursor = "";
      let windowRecords = 0;
      let windowBytes = 0;
      let windowListedBytes = 0;
      let windowExtra = 0;
      let windowPartial = false;
      // Each iteration is one bounded server export call. complete:false with a
      // next_cursor is expected continuation, never a failure by itself.
      for (;;) {
        if (exportGeneration !== journalLoadGeneration) {
          throw new Error("Bộ lọc hoặc nhật ký đã đổi giữa lượt xuất — đã dừng để ZIP không trộn hai bộ lọc.");
        }
        const manifest = await createRootR2LogExport({
          from: window.from,
          to: window.to,
          source: query.source,
          ...(query.severity ? { severity: query.severity } : {}),
          ...(query.device ? { device_alias: query.device } : {}),
          ...(query.appVersion ? { app_version: query.appVersion } : {}),
          ...(query.shift ? { shift_code: query.shift } : {}),
          ...(exportCursor ? { cursor: exportCursor } : {}),
        });
        if (manifest.version !== 2 || !Array.isArray(manifest.selected_records)) throw new Error("Hợp đồng manifest xuất R2 không hợp lệ.");
        // Record the server export before validating the rest of the manifest so
        // even a contract violation is revoked in the finally below.
        exportIds.push(manifest.export_id);
        windowExportIds.push(manifest.export_id);
        if (manifest.complete === true && manifest.next_cursor) throw new Error(`Hợp đồng xuất R2 không hợp lệ ở ${label}: complete kèm next_cursor.`);
        const serverFailures = manifest.failures?.join(", ") || "";
        if (manifest.complete === false && !manifest.next_cursor) {
          missing.push(`${label}: ${serverFailures || "máy chủ đánh dấu partial nhưng không có next_cursor"}`);
          missingRecords += 1;
          windowPartial = true;
        } else if (serverFailures) {
          missing.push(`${label}: ${serverFailures}`);
          windowPartial = true;
        }
        const metadata = new Map(manifest.selected_records.map((record) => [record.id, record]));
        let callRecords = 0;
        let callBytes = 0;
        for (let index = 0; index < manifest.chunk_count; index += 1) {
          if (exportGeneration !== journalLoadGeneration) {
            throw new Error("Bộ lọc hoặc nhật ký đã đổi giữa lượt xuất — đã dừng để ZIP không trộn hai bộ lọc.");
          }
          rootR2ExportStatus = `${label}: tải phần ${index + 1}/${manifest.chunk_count}…`;
          markWebUpdateReceived();
          const chunk = await getRootR2LogExportChunk(manifest.export_id, index);
          if (!Array.isArray(chunk.records)) throw new Error("Phần xuất R2 không hợp lệ.");
          const rows: Array<Record<string, unknown>> = [];
          for (const item of chunk.records) {
            if (typeof item.body !== "string") throw new Error("Nội dung log R2 không phải văn bản UTF-8.");
            const record = metadata.get(item.id);
            if (!record) throw new Error("Có log trong phần xuất không nằm trong manifest.");
            if (windowIds.has(item.id)) throw new Error(`Bản ghi ${item.id} xuất trùng trong cùng cửa sổ.`);
            const listedRecord = listedById.get(item.id);
            if (listedRecord && (listedRecord.content_size_bytes !== record.content_size_bytes || listedRecord.content_sha256.toLowerCase() !== record.content_sha256.toLowerCase())) {
              throw new Error(`Metadata log ${record.id} khác danh sách đã liệt kê.`);
            }
            const bodyBytes = new TextEncoder().encode(item.body);
            if (bodyBytes.byteLength !== record.content_size_bytes) throw new Error(`Sai kích thước log ${record.id}.`);
            if (await sha256HexText(item.body) !== record.content_sha256.toLowerCase()) throw new Error(`Sai SHA-256 log ${record.id}.`);
            windowIds.add(item.id);
            exportedRecords += 1;
            exportedBytes += bodyBytes.byteLength;
            windowRecords += 1;
            windowBytes += bodyBytes.byteLength;
            callRecords += 1;
            callBytes += bodyBytes.byteLength;
            if (listedRecord) windowListedBytes += bodyBytes.byteLength;
            else windowExtra += 1;
            summaryBySource[record.source] = (summaryBySource[record.source] || 0) + 1;
            summaryBySeverity[record.severity] = (summaryBySeverity[record.severity] || 0) + 1;
            rows.push({ ...record, body: item.body });
          }
          const data = encodeJson({ window_from: window.from, window_to: window.to, records: rows });
          const sha256 = await sha256HexBytes(data);
          chunkFiles.push({ name: `chunk-${chunkIndex}.json`, data });
          fileSummaries.push({ name: `chunk-${chunkIndex}.json`, records: rows.length, bytes: data.byteLength, sha256 });
          chunkIndex += 1;
        }
        // Always verify the chunk payload against this call's manifest, including
        // continuation calls; a partial manifest still describes exactly its chunks.
        if (callRecords !== manifest.selected_records.length || callBytes !== manifest.content_bytes) {
          throw new Error(`Sai số lượng hoặc dung lượng log so với manifest ở ${label}.`);
        }
        const next = manifest.next_cursor || "";
        if (!next) break;
        if (next === exportCursor || windowCursors.has(next)) throw new Error(`Cursor xuất R2 lặp lại ở ${label}.`);
        windowCursors.add(next);
        exportCursor = next;
        rootR2ExportStatus = `${label}: đã lấy ${windowRecords} bản ghi, tiếp tục theo cursor ổn định…`;
        markWebUpdateReceived();
      }
      const missingIds = listed.filter((record) => !windowIds.has(record.id));
      if (missingIds.length) {
        missing.push(`${label}: thiếu ${missingIds.length} bản ghi so với danh sách đã liệt kê`);
        missingRecords += missingIds.length;
      }
      if (missingIds.length === 0 && windowListedBytes !== listedBytes) {
        missing.push(`${label}: tổng byte đã xuất ${windowListedBytes} khác danh sách ${listedBytes}`);
        missingRecords += 1;
      }
      perWindow.push({
        window_from: window.from,
        window_to: window.to,
        listed_records: listed.length,
        listed_complete: listedComplete,
        exported_records: windowRecords,
        exported_from_list: listed.length - missingIds.length,
        exported_extra: windowExtra,
        content_bytes: windowBytes,
        export_id: windowExportIds[0] || "",
        export_ids: windowExportIds,
        complete: listedComplete && missingIds.length === 0 && windowListedBytes === listedBytes && !windowPartial,
      });
    };
    try {
      for (const [windowIndex, window] of windows.entries()) {
        await exportJournalWindow(window, `Cửa sổ ${windowIndex + 1}/${windows.length}`, 0);
      }
      const generatedAt = new Date().toISOString();
      const exportWarnings = [
        "Log thiếu metadata được ghi UNKNOWN; không suy đoán từ nội dung.",
        "ZIP được tạo cục bộ tại trình duyệt; liên kết xuất bị thu hồi sau khi tải.",
        "Cửa sổ ngày chia theo giới hạn 31 ngày của máy chủ; không cắt ở trang đầu.",
      ];
      const manifestFile = encodeJson({
        version: 2,
        export_id: exportIds[0] || "",
        export_ids: exportIds,
        generated_at: generatedAt,
        timezone: "Asia/Ho_Chi_Minh",
        query: { from: query.from, to: query.to, source: query.source, severity: query.severity, device_alias: query.device, app_version: query.appVersion, shift_code: query.shift },
        date_mode: dateMode,
        windows: perWindow,
        selected_records: exportedRecords + missingRecords,
        exported_records: exportedRecords,
        missing_records: missingRecords,
        content_bytes: exportedBytes,
        chunk_count: chunkFiles.length,
        export_call_count: exportIds.length,
        complete: missing.length === 0,
        failures: missing,
        warnings: exportWarnings,
        exported_by: profile?.role === "ROOT" ? "ROOT_WEB" : "ADMIN_WEB",
        generator: "supra-inventory web journal export",
        files: fileSummaries,
        hash_algorithm: "SHA-256",
        body_encoding: "utf-8",
      });
      const manifestSha256 = await sha256HexBytes(manifestFile);
      const summaryFile = encodeJson({
        version: 2,
        export_id: exportIds[0] || "",
        generated_at: generatedAt,
        timezone: "Asia/Ho_Chi_Minh",
        date_mode: dateMode,
        source: query.source,
        exported_records: exportedRecords,
        missing_records: missingRecords,
        content_bytes: exportedBytes,
        chunk_count: chunkFiles.length,
        by_source: summaryBySource,
        by_severity: summaryBySeverity,
        complete: missing.length === 0,
        failures: missing,
        warnings: exportWarnings,
        manifest_sha256: manifestSha256,
        files: fileSummaries,
      });
      const zip = createZip([
        { name: "manifest.json", data: manifestFile },
        { name: "summary.json", data: summaryFile },
        ...chunkFiles,
      ]);
      downloadZipBytes(zip, `supra-journal-${query.source.toLowerCase()}-${dateMode.toLowerCase()}-${exportIds[0]?.slice(0, 8) || "export"}.zip`);
      rootR2ExportStatus = missing.length
        ? `Đã tải ${exportedRecords} bản ghi, ${exportedBytes} byte trong ${chunkFiles.length} phần, nhưng THIẾU: ${missing.join("; ")}.`
        : `Đã tải đủ ${exportedRecords} bản ghi, ${exportedBytes} byte trong ${chunkFiles.length} phần qua ${windows.length} cửa sổ; manifest/summary và SHA-256 từng bản ghi đã kiểm tra.`;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Không tạo được ZIP.";
      rootR2ExportStatus = `Không tạo được ZIP đầy đủ: ${message}`;
      throw error;
    } finally {
      for (const exportId of exportIds) {
        try {
          const revoked = await revokeRootR2LogExport(exportId, "WEB_JOURNAL_ZIP_DOWNLOADED");
          if (revoked.revoked === false) revokeWarning = "Máy chủ báo liên kết xuất chưa bị thu hồi.";
        } catch (error) {
          revokeWarning = `Chưa thu hồi được liên kết xuất: ${error instanceof Error ? error.message : "lỗi không xác định"}.`;
        }
      }
      if (revokeWarning) rootR2ExportStatus = `${rootR2ExportStatus} ${revokeWarning}`;
      markWebUpdateReceived();
    }
  }));
  document.querySelector<HTMLFormElement>("#ai-grant-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const fields = new FormData(form);
    const sources = fields.getAll("sources").map((value) => String(value).toUpperCase())
      .filter((value): value is JournalSource => JOURNAL_SOURCES.includes(value as JournalSource));
    void run(async () => {
      aiGrantStatus = "Đang cấp khóa AI…";
      markWebUpdateReceived();
      const created = await createRootR2AiGrant({
        label: String(fields.get("label") || "").trim(),
        sources,
        data_from: apiRange(String(fields.get("data_from") || ""), String(fields.get("data_from") || "")).from,
        data_to: apiRange(String(fields.get("data_to") || ""), String(fields.get("data_to") || "")).to,
        max_records: Number(fields.get("max_records")),
        max_downloads: Number(fields.get("max_downloads")),
        expires_in_days: Number(fields.get("expires_in_days")),
      });
      aiGrantOneTimeToken = String(created.token || "");
      aiGrantOneTimeLabel = created.label;
      aiGrantStatus = "Đã cấp khóa AI. Khóa chỉ hiện một lần; máy chủ chỉ giữ giá trị kiểm chứng một chiều.";
      markWebUpdateReceived();
      await loadLogs();
    });
  });
  document.querySelector<HTMLButtonElement>("#ai-grant-copy-token")?.addEventListener("click", () => void run(async () => {
    if (!aiGrantOneTimeToken) return;
    await navigator.clipboard.writeText(aiGrantOneTimeToken);
    aiGrantStatus = "Đã sao chép khóa AI vào bộ nhớ tạm. Dán vào kho bí mật của máy AI ngay.";
    markWebUpdateReceived();
  }));
  document.querySelector<HTMLButtonElement>("#ai-grant-dismiss-token")?.addEventListener("click", () => void run(async () => {
    aiGrantOneTimeToken = "";
    aiGrantOneTimeLabel = "";
    markWebUpdateReceived();
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-ai-grant-revoke]").forEach((button) => button.addEventListener("click", () => void run(async () => {
    const grantId = String(button.dataset.aiGrantRevoke || "");
    if (!grantId) return;
    aiGrantStatus = "Đang thu hồi quyền AI…";
    markWebUpdateReceived();
    await revokeRootR2AiGrant(grantId, "ROOT_REVOKED_FROM_WEB");
    aiGrantStatus = "Đã thu hồi quyền AI; bản xuất đã tạo cũng hết hiệu lực.";
    markWebUpdateReceived();
    await loadLogs();
  })));
  document.querySelectorAll<HTMLButtonElement>("[data-ai-grant-rotate]").forEach((button) => button.addEventListener("click", () => void run(async () => {
    const grantId = String(button.dataset.aiGrantRotate || "");
    if (!grantId) return;
    aiGrantStatus = "Đang thay khóa AI…";
    markWebUpdateReceived();
    const rotated = await rotateRootR2AiGrant(grantId, 7);
    aiGrantOneTimeToken = String(rotated.token || "");
    aiGrantOneTimeLabel = rotated.label;
    aiGrantStatus = "Đã thay khóa AI; khóa cũ và mọi bản xuất cũ hết hiệu lực.";
    markWebUpdateReceived();
    await loadLogs();
  })));
  document.querySelectorAll<HTMLButtonElement>("[data-root-r2-log]").forEach((button) => button.addEventListener("click", () => {
    const logId = String(button.dataset.rootR2Log || "");
    if (!logId) return;
    void run(async () => {
      const journalGeneration = journalLoadGeneration;
      rootR2LogSelected = rootR2Logs.find((item) => item.id === logId) || null;
      rootR2LogDetail = null;
      rootR2LogStatus = "Đang xác minh và tải bản ghi…";
      markWebUpdateReceived();
      const detail = await getRootR2LogRecord(logId);
      // A tab/filter change or another row click makes this body stale.
      if (journalGeneration !== journalLoadGeneration || rootR2LogSelected?.id !== logId) return;
      rootR2LogDetail = detail;
      rootR2LogStatus = "Đã tải bản ghi đã xác minh.";
      markWebUpdateReceived();
      if (window.innerWidth <= 900) {
        const detailPanel = document.querySelector<HTMLElement>(".log-detail-panel");
        detailPanel?.scrollIntoView({ behavior: "smooth", block: "start" });
        document.querySelector<HTMLButtonElement>("#journal-back-to-list")?.focus({ preventScroll: true });
      }
    });
  }));
  document.querySelector<HTMLButtonElement>("#journal-back-to-list")?.addEventListener("click", () => {
    document.querySelector<HTMLElement>(".log-list-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  // Choosing a mode shows and enables strictly the inputs that mode uses without
  // clearing entered dates or calling the API until submit.
  document.querySelector<HTMLFormElement>("#log-date-range")?.addEventListener("change", (event) => {
    const target = event.target as HTMLSelectElement | null;
    if (!target || target.name !== "mode") return;
    const form = event.currentTarget as HTMLFormElement;
    const mode = target.value;
    for (const [name, enabled] of [["day", mode === "DAY"], ["from", mode === "RANGE"], ["to", mode === "RANGE"]] as const) {
      const input = form.querySelector<HTMLInputElement>(`input[name="${name}"]`);
      const label = form.querySelector<HTMLElement>(`[data-date-field="${name}"]`);
      if (label) label.hidden = !enabled;
      if (input) { input.disabled = !enabled; input.required = enabled; }
    }
    const hint = form.querySelector<HTMLElement>("[data-date-hint]");
    if (hint) {
      hint.textContent = mode === "ALL" ? "Tất cả = mọi bản ghi còn lưu" : "00:00–24:00 giờ VN";
    }
  });
  document.querySelector<HTMLFormElement>("#log-date-range")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget as HTMLFormElement);
    const mode = String(fields.get("mode") || "DAY");
    const day = String(fields.get("day") || logDay);
    const from = String(fields.get("from") || logFrom);
    const to = String(fields.get("to") || logTo);
    if (mode !== "DAY" && mode !== "RANGE" && mode !== "ALL") {
      setNotice("warning", "Kiểu chọn ngày không hợp lệ.");
      return;
    }
    if (mode === "DAY" && (!isVnDay(day) || day > dateDaysAgo(0))) {
      setNotice("warning", "Chọn một ngày hợp lệ, không vượt quá hôm nay.");
      return;
    }
    // No 90-day ceiling: a valid range may reach any stored history.
    if (mode === "RANGE" && (!isVnDay(from) || !isVnDay(to) ||
      from > to || to > dateDaysAgo(0))) {
      setNotice("warning", "Chọn khoảng ngày hợp lệ, không vượt quá hôm nay.");
      return;
    }
    logDateMode = mode;
    logDay = day;
    logFrom = from;
    logTo = to;
    resetJournalViewState();
    if (busy) journalReloadPending = true;
    else void run(loadLogs);
  });

  document.querySelector<HTMLFormElement>("#audit-filter")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    auditRole = String(data.get("role") || "");
    auditQuery = String(data.get("query") || "").trim();
    resetJournalViewState();
    if (busy) journalReloadPending = true;
    else void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#audit-prev")?.addEventListener("click", () => {
    auditOffset = Math.max(0, auditOffset - AUDIT_PAGE_SIZE);
    void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#audit-next")?.addEventListener("click", () => {
    auditOffset += AUDIT_PAGE_SIZE;
    void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#runtime-log-prev")?.addEventListener("click", () => {
    if (runtimeLogPageIndex <= 0) return;
    runtimeLogPageIndex -= 1;
    runtimeLogDetail = null;
    void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#runtime-log-next")?.addEventListener("click", () => {
    if (!runtimeLogNextPageToken) return;
    const nextIndex = runtimeLogPageIndex + 1;
    runtimeLogPageTokens[nextIndex] = runtimeLogNextPageToken;
    runtimeLogPageIndex = nextIndex;
    runtimeLogDetail = null;
    void run(loadLogs);
  });
  document.querySelector<HTMLButtonElement>("#copy-pda-link")?.addEventListener("click", async () => {
    const stableUrl = `${window.location.origin}/downloads/pda/public`;
    try {
      await navigator.clipboard.writeText(stableUrl);
      setNotice("success", "Đã sao chép link tải App PDA mới nhất.");
    } catch {
      setNotice("warning", "Không sao chép tự động được. Hãy dùng nút Tải App PDA.");
    }
  });

  document.querySelector<HTMLButtonElement>("#copy-agent-link")?.addEventListener("click", async () => {
    try {
      const stableUrl = `${window.location.origin}${agentAppRelease?.stable_download_path || "/downloads/agent/latest"}`;
      await navigator.clipboard.writeText(stableUrl);
      setNotice("success", "Đã sao chép link tải Agent.");
    } catch {
      setNotice("warning", "Không sao chép tự động được. Hãy dùng nút Tải Agent.");
    }
  });


  document.querySelector<HTMLButtonElement>("#send-web-log")?.addEventListener("click", () => void run(async () => {
    const sent = await sendWebRuntimeLog("manual_web_log", "INFO");
    if (!sent) throw new Error("Chưa gửi được log Web. Kiểm tra kết nối rồi thử lại.");
    logView = "WEB";
    runtimeLogSource = "WEB";
    runtimeLogDetail = null;
    await loadLogs();
    setNotice("success", "Đã gửi log Web.");
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-select-batch]").forEach((button) => button.addEventListener("click", () => {
    const started = performance.now();
    const nextBatchId = button.dataset.selectBatch || null;
    if (!nextBatchId || nextBatchId === selectedBatchId) return;
    selectedBatchId = nextBatchId;
    document.querySelectorAll<HTMLElement>("[data-select-batch].selected").forEach((row) => row.classList.remove("selected"));
    button.classList.add("selected");
    refreshFastDetailOnly();
    prefetchBatchDetails(nextBatchId);
    runtimeLogEvent(`Chọn SKU hiển thị sau ${Math.max(0, Math.round(performance.now() - started))}ms`);
  }));

  bindReporterActionButtons();
  document.querySelectorAll<HTMLButtonElement>("[data-correct]").forEach((button) => button.addEventListener("click", () => void run(async () => {
    const batchId = button.dataset.correct || "";
    const target = button.dataset.correctTarget === "SKIP_ALLOWED" ? "SKIP_ALLOWED" : button.dataset.correctTarget === "HAS_STOCK" ? "HAS_STOCK" : "PENDING";
    const expectedVersion = Number(button.dataset.correctVersion || 0);
    const targetLabel = target === "PENDING" ? "Đang xử lý" : target === "HAS_STOCK" ? "Đã có hàng" : "Cho phép Skip";
    if (!window.confirm(`Xác nhận sửa kết quả đã thông báo thành “${targetLabel}”?`)) return;
    if (!window.confirm("CẢNH BÁO: Kết quả đã được gửi cho Picker. Thao tác này sẽ tạo kết quả điều chỉnh mới và yêu cầu Picker xác nhận lại. Tiếp tục?")) return;
    const modelContext = mutationModelContext("REPORTER");
    const response = await correctReporterBatch(batchId, target, expectedVersion, modelContext.request);
    if (!modelContext.isCurrent()) return;
    if (!modelContext.apply(response)) await loadOperations();
    setNotice("success", `Đã điều chỉnh kết quả thành ${targetLabel}.`);
  })));

  document.querySelectorAll<HTMLButtonElement>("[data-overdue-resolve]").forEach((button) => button.addEventListener("click", () => void run(async () => {
    const batchId = button.dataset.batch || "";
    const resolution = button.dataset.overdueResolve === "HAS_STOCK" ? "HAS_STOCK" : "SKIP_ALLOWED";
    const row = overdueRows.find((item) => item.batch_id === batchId);
    if (!row) return;
    const label = resolution === "HAS_STOCK" ? "Đã có hàng" : "Cho phép Skip";
    if (!window.confirm(`Xác nhận ${label} cho SKU ${row.sku}?`)) return;
    await resolveReporterBatch(batchId, resolution);
    overdueRows = overdueRows.filter((item) => item.batch_id !== batchId);
    overdueBadgeCount = Math.max(0, overdueBadgeCount - 1);
    queueRows = queueRows.filter((item) => item.batch_id !== batchId);
    batchDetails.delete(batchId);
    syncOperationalTabBadges();
    patchActiveSection(true);
    setNotice("success", `${row.sku} đã xử lý: ${label}.`);
  })));
  document.querySelector<HTMLInputElement>("#recent-day")?.addEventListener("change", (event) => {
    const day = (event.currentTarget as HTMLInputElement).value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > dateDaysAgo(0)) {
      setNotice("warning", "Ngày được chọn không hợp lệ.");
      return;
    }
    if (recentFrom === day) return;
    recentFrom = day;
    recentTo = day;
    recentLoadedViewKey = "";
    recentLoadError = "";
    expandedRecentPickerBatches.clear();
    patchActiveSection(true);
    void Promise.all([loadOperations(), loadReporterTabCounters(true)])
      .then(() => { if (activeSection === "results" && recentFrom === day) patchActiveSection(true); })
      .catch((error) => {
        if (activeSection === "results" && recentFrom === day) {
          setNotice("warning", error instanceof Error ? error.message : "Không tải được dữ liệu ngày đã chọn.");
          patchActiveSection(true);
        }
      });
  });
  const opsInput = document.querySelector<HTMLInputElement>("#ops-sku-suffix");
  opsInput?.addEventListener("input", () => {
    const next = opsInput.value.replace(/\D/g, "").slice(0, 32);
    if (opsInput.value !== next) opsInput.value = next;
    if (next === opsSkuSuffix) return;
    opsSkuSuffix = next;
    if (activeSection === "operations") patchActiveSection(true);
    else filterOperationalSkuRows();
  });
  filterOperationalSkuRows();
  const toggleRecentDetails = (batchId: string) => {
    if (!batchId || recentFilter === "CLOSED") return;
    if (expandedRecentPickerBatches.has(batchId)) expandedRecentPickerBatches.delete(batchId);
    else expandedRecentPickerBatches.add(batchId);
    patchActiveSection(true);
    if (expandedRecentPickerBatches.has(batchId)) {
      prefetchBatchDetails(batchId);
    }
  };
  document.querySelectorAll<HTMLElement>("[data-recent-picker-batch]").forEach((tr) => {
    tr.addEventListener("dblclick", (event) => {
      if ((event.target as HTMLElement)?.closest("button")) return;
      toggleRecentDetails(tr.dataset.recentPickerBatch || "");
    });
    tr.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !(event.target as HTMLElement)?.closest("button")) toggleRecentDetails(tr.dataset.recentPickerBatch || "");
    });
  });
  const pickerInput = document.querySelector<HTMLInputElement>("#picker-sku-input");
  let searchTimer = 0;
  pickerInput?.addEventListener("input", () => {
    pickerQuery = pickerInput.value.trim();
    pickerSelected = pickerSelected?.sku === pickerQuery ? pickerSelected : null;
    window.clearTimeout(searchTimer);
    const generation = ++pickerSearchGeneration;
    const requestedQuery = pickerQuery;
    if (requestedQuery.length < 3) {
      pickerSuggestions = [];
      patchActiveSection();
      return;
    }
    searchTimer = window.setTimeout(() => {
      void searchSkus(requestedQuery, 20)
        .then((result) => {
          if (
            generation !== pickerSearchGeneration ||
            requestedQuery !== pickerQuery ||
            activeSection !== "picker" ||
            profile?.role !== "PICKER"
          ) return;
          pickerSuggestions = result.items;
          patchActiveSection();
        })
        .catch(() => undefined);
    }, 180);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-pick-sku]").forEach((button) => button.addEventListener("click", () => {
    pickerSearchGeneration += 1;
    pickerSelected = pickerSuggestions.find((item) => item.sku === button.dataset.pickSku) || null;
    pickerQuery = pickerSelected?.sku || pickerQuery;
    pickerSuggestions = [];
    patchActiveSection();
  }));
  document.querySelector<HTMLButtonElement>("#picker-report")?.addEventListener("click", () => {
    if (!pickerSelected || !onlineForMutation()) return;
    const sku = pickerSelected.sku;
    pickerSearchGeneration += 1;
    void run(async () => {
      const modelContext = mutationModelContext("PICKER");
      const response = await createPickerReport(sku, modelContext.request);
      if (!modelContext.isCurrent()) return;
      pickerSelected = null;
      pickerQuery = "";
      pickerSuggestions = [];
      if (!modelContext.apply(response)) await loadPicker();
      setNotice("success", `${sku} đã được báo hết hàng.`);
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-withdraw]").forEach((button) => button.addEventListener("click", () => void run(async () => {
    const modelContext = mutationModelContext("PICKER");
    const response = await withdrawPickerReport(button.dataset.withdraw || "", modelContext.request);
    if (!modelContext.isCurrent()) return;
    if (!modelContext.apply(response)) await loadPicker();
    setNotice("success", "Đã thu hồi báo hàng.");
  })));
  document.querySelector<HTMLButtonElement>("#picker-history-prev")?.addEventListener("click", () => {
    pickerReportOffset = Math.max(0, pickerReportOffset - PICKER_REPORT_PAGE_SIZE);
    void run(loadPicker);
  });
  document.querySelector<HTMLButtonElement>("#picker-history-next")?.addEventListener("click", () => {
    if (pickerReportOffset + PICKER_REPORT_PAGE_SIZE >= pickerReportTotal) return;
    pickerReportOffset += PICKER_REPORT_PAGE_SIZE;
    void run(loadPicker);
  });

  document.querySelector<HTMLFormElement>("#sku-admin-search-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    skuAdminQuery = String(data.get("query") || "").trim();
    skuAdminOffset = 0;
    void run(loadSkuWorkspace);
  });
  document.querySelector<HTMLButtonElement>("#sku-admin-clear")?.addEventListener("click", () => {
    skuAdminQuery = "";
    skuAdminOffset = 0;
    void run(loadSkuWorkspace);
  });
  document.querySelector<HTMLButtonElement>("#sku-prev")?.addEventListener("click", () => {
    skuAdminOffset = Math.max(0, skuAdminOffset - SKU_PAGE_SIZE);
    void run(loadSkuWorkspace);
  });
  document.querySelector<HTMLButtonElement>("#sku-next")?.addEventListener("click", () => {
    if (skuAdminOffset + SKU_PAGE_SIZE >= skuAdminTotal) return;
    skuAdminOffset += SKU_PAGE_SIZE;
    void run(loadSkuWorkspace);
  });

  document.querySelector<HTMLDetailsElement>("#sku-import-details")?.addEventListener("toggle", event => {
    skuExcelExpanded = (event.currentTarget as HTMLDetailsElement).open;
  });
  document.querySelector<HTMLInputElement>("#sku-full-replace")?.addEventListener("change", (event) => {
    skuImportFullReplace = (event.currentTarget as HTMLInputElement).checked &&
      (profile?.role === "ROOT" || profile?.role === "ADMIN");
  });
  document.querySelector<HTMLInputElement>("#sku-file")?.addEventListener("change", (event) => {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    void run(async () => {
      pendingWorkbook = await parseSkuExcel(file);
      skuConflictChoices.clear();
      skuImportProgress = `Đã đọc ${pendingWorkbook.total_data_rows.toLocaleString("vi-VN")} dòng.`;
    });
  });
  document.querySelectorAll<HTMLSelectElement>("[data-sku-conflict]").forEach((select) => select.addEventListener("change", () => {
    if (select.value) skuConflictChoices.set(select.dataset.skuConflict || "", select.value);
    else skuConflictChoices.delete(select.dataset.skuConflict || "");
  }));
  document.querySelector<HTMLButtonElement>("#apply-sku-import")?.addEventListener("click", () => void run(async () => {
    try {
      await importSkuWorkbook();
      skuProvenanceLoadedAt = 0;
      await loadSkuWorkspace();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Không cập nhật được danh mục SKU.";
      skuImportProgress = `Đã dừng: ${message}`;
      patchActiveSection(true);
      throw error;
    }
  }));

  document.querySelector<HTMLButtonElement>("#download-hr-example")?.addEventListener("click", downloadHrExample);
  document.querySelector<HTMLFormElement>("#hr-manual-form")?.addEventListener("submit", event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const seq = ++hrWebRequestSeq;
    hrWebRows = [{
      employee_code: String(data.get("employeeCode") || "").trim().toLowerCase(),
      display_name: String(data.get("displayName") || "").trim(),
      contractor_name: String(data.get("contractorName") || "").trim(),
    }];
    hrWebPreview = null;
    hrWebFilename = "Nhập trực tiếp";
    const rows = hrWebRows;
    patchActiveSection(true); // Pending preview is never an enabled Apply.
    void run(async () => {
      const preview = await previewHrWebInput(rows);
      if (seq !== hrWebRequestSeq) return; // Ignore out-of-order responses.
      hrWebPreview = preview;
      patchActiveSection(true);
    });
  });
  document.querySelector<HTMLInputElement>("#hr-excel-file")?.addEventListener("change", event => {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    const seq = ++hrWebRequestSeq;
    hrWebRows = []; hrWebPreview = null; hrWebFilename = file.name;
    patchActiveSection(true);
    void run(async () => {
      const rows = await parseHrWorkbook(file);
      if (seq !== hrWebRequestSeq) return;
      hrWebRows = rows;
      const preview = await previewHrWebInput(rows);
      if (seq !== hrWebRequestSeq) return;
      hrWebPreview = preview;
      patchActiveSection(true);
    });
  });
  document.querySelector<HTMLButtonElement>("#hr-apply-web")?.addEventListener("click", () => void run(async () => {
    if (!hrWebPreview || !hrWebRows.length) throw new Error("Chưa có dữ liệu đã xem trước.");
    const changed = Number(hrWebPreview.rename || 0) + Number(hrWebPreview.contractor_update || 0);
    if (changed > 0 && !window.confirm(`Xác nhận cập nhật thông tin của ${changed} Picker đã tồn tại? Mã trùng sẽ giữ nguyên vai trò và trạng thái tài khoản.`)) return;
    const seq = ++hrWebRequestSeq;
    const rows = hrWebRows, preview = hrWebPreview;
    await applyHrWebInput(rows, preview, changed > 0);
    const applied = rows.length;
    contractorsLoaded = false;
    if (seq === hrWebRequestSeq) {
      hrWebRows = []; hrWebPreview = null; hrWebFilename = "";
    }
    usersView = "list"; userOffset = 0; userQuery = ""; userRole = ""; userStatus = ""; userShortageReporting = "";
    await loadUsers(true);
    patchActiveSection(false);
    setNotice("success", `Đã ghi nhận ${applied} Picker. Dữ liệu không có trong file được giữ nguyên.`);
  }));
  document.querySelector<HTMLFormElement>("#hr-source-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    void run(async () => {
      await saveHrSource(
        String(data.get("sheetUrl") || ""),
        String(data.get("tabName") || ""),
        String(data.get("employeeCodeHeader") || ""),
        String(data.get("fullNameHeader") || ""),
        String(data.get("contractorHeader") || ""),
      );
      hrSource = await getHrSource();
      hrEventSync = profile?.role === "ADMIN" || profile?.role === "ROOT"
        ? await getHrEventSyncState()
        : null;
      hrPreview = null;
      setNotice("success", "Đã xác nhận nguồn và đăng ký đồng bộ thay đổi.");
    });
  });
  document.querySelector<HTMLButtonElement>("#preview-hr")?.addEventListener("click", () => void run(async () => {
    hrPreview = await previewHrPickerSync();
  }));
  document.querySelector<HTMLButtonElement>("#apply-hr")?.addEventListener("click", () => void run(async () => {
    await applyHrPickerSync();
    hrPreview = await previewHrPickerSync();
    setNotice("success", "Đã áp dụng đồng bộ Picker.");
  }));
  document.querySelector<HTMLButtonElement>("#confirm-hr-event")?.addEventListener("click", () => void run(async () => {
    const fingerprint = String(hrEventSync?.sync?.pending_fingerprint || "");
    if (!fingerprint) throw new Error("Snapshot chờ xác nhận không còn hợp lệ.");
    await confirmHrEventSync(fingerprint);
    hrEventSync = await getHrEventSyncState();
    hrPreview = null;
    setNotice("success", "Đã xác nhận và áp dụng snapshot nhân sự hiện tại.");
  }));
  document.querySelector<HTMLButtonElement>("#defer-hr-event")?.addEventListener("click", () => {
    setNotice("warning", "Đã chọn Không: dữ liệu hiện tại được giữ nguyên. Snapshot vẫn chờ để có thể quyết định lại sau.");
  });
  document.querySelector<HTMLButtonElement>("#recheck-hr-event")?.addEventListener("click", () => void run(async () => {
    await recheckHrEventSync();
    hrEventSync = await getHrEventSyncState();
    hrPreview = null;
    setNotice("success", "Đã kiểm tra lại nguồn nhân sự.");
  }));

  document.querySelector<HTMLFormElement>("#create-user-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    void run(async () => {
      await createManagedUser(
        String(data.get("username") || ""),
        String(data.get("displayName") || ""),
        String(data.get("role") || "REPORTER") as "ADMIN" | "PICKPACK_ADMIN" | "REPORTER" | "OBPP_COORDINATOR",
        String(data.get("password") || ""),
        String(data.get("authEmail") || "").trim(),
      );
      usersView = "list";
      userOffset = 0; userQuery = ""; userRole = ""; userStatus = ""; userShortageReporting = "";
      await loadUsers(true);
      setNotice("success", "Đã tạo tài khoản.");
    });
  });
  document.querySelector<HTMLFormElement>("#user-filter-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    userQuery = String(data.get("query") || "").trim();
    userRole = String(data.get("role") || "");
    userStatus = String(data.get("status") || "");
    userShortageReporting = String(data.get("shortageReporting") || "");
    userOffset = 0;
    selectedUserIds.clear();
    selectedManagedUserIds.clear();
    excludedPickerIds.clear();
    allPickerSelection = false;
    void run(loadUsers);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-users-mode]").forEach(button => button.addEventListener("click", () => {
    const next = button.dataset.usersMode;
    if (!["list", "create", "import", "contractors"].includes(next || "")) return;
    if (next === "create" && !["ADMIN", "ROOT"].includes(profile?.role || "")) return;
    if (next === "import" && !["ADMIN", "PICKPACK_ADMIN", "ROOT"].includes(profile?.role || "")) return;
    if (next === "contractors" && !rolePickPackManage()) return;
    if (next === usersView) return;
    usersView = next as typeof usersView;
    if (next === "import" || next === "contractors") void run(async () => { await loadContractors(); patchActiveSection(false); });
    else patchActiveSection(false);
  }));
  document.querySelector<HTMLFormElement>("#contractor-create-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget as HTMLFormElement).get("name") || "").trim();
    if (!name) return;
    void run(async () => {
      await changeContractor("CREATE", name);
      await loadContractors(true);
      patchActiveSection(false);
      setNotice("success", "Đã thêm nhà thầu.");
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-contractor-edit]").forEach((button) => button.addEventListener("click", () => {
    editingContractor = button.dataset.contractorEdit || null;
    patchActiveSection(false);
  }));
  document.querySelector<HTMLFormElement>("#contractor-edit-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const previous = editingContractor;
    const name = String(new FormData(event.currentTarget as HTMLFormElement).get("name") || "").trim();
    if (!previous || !name) return;
    void run(async () => {
      await changeContractor("RENAME", name, previous);
      editingContractor = null;
      await loadContractors(true);
      patchActiveSection(false);
      setNotice("success", "Đã sửa nhà thầu.");
    });
  });
  document.querySelector<HTMLButtonElement>("#contractor-cancel-edit")?.addEventListener("click", () => {
    editingContractor = null; patchActiveSection(false);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-contractor-delete]").forEach((button) => button.addEventListener("click", () => {
    const name = button.dataset.contractorDelete || "";
    if (!name || !window.confirm("Xóa nhà thầu " + name + "?")) return;
    void run(async () => {
      await changeContractor("DELETE", name);
      await loadContractors(true);
      patchActiveSection(false);
      setNotice("success", "Đã xóa nhà thầu.");
    });
  }));
  document.querySelector<HTMLButtonElement>("#users-enable-selection")?.addEventListener("click", () => {
    usersBulkMode = true; patchActiveSection();
  });
  document.querySelector<HTMLButtonElement>("#users-exit-selection")?.addEventListener("click", () => {
    usersBulkMode = false; selectedUserIds.clear(); selectedManagedUserIds.clear();
    allPickerSelection = false; excludedPickerIds.clear(); usersGlobalTargetCount = null;
    patchActiveSection();
  });
  document.querySelector<HTMLButtonElement>("#select-page-pickers")?.addEventListener("click", () => {
    selectedManagedUserIds.clear();
    allPickerSelection = false; usersGlobalTargetCount = null; excludedPickerIds.clear();
    selectedUserIds.clear();
    for (const user of managedUsers) if (user.role === "PICKER") selectedUserIds.add(user.user_id);
    patchActiveSection();
  });
  document.querySelector<HTMLButtonElement>("#select-all-global-pickers")?.addEventListener("click", () => {
    void run(async () => {
      const actual = await listManagedUsers({ role: "PICKER", limit: 1, offset: 0 });
      if (!actual.total || !window.confirm("Chọn " + actual.total + " Picker trên TOÀN HỆ THỐNG, kể cả ngoài trang và bộ lọc?")) return;
      selectedManagedUserIds.clear(); selectedUserIds.clear(); excludedPickerIds.clear();
      allPickerSelection = true; usersGlobalTargetCount = actual.total; usersBulkMode = true;
    });
  });
  document.querySelectorAll<HTMLInputElement>("[data-user-select]").forEach((box) => box.addEventListener("change", () => {
    const id = box.dataset.userSelect || "";
    if (!id) return;
    if (allPickerSelection) {
      if (box.checked) excludedPickerIds.delete(id);
      else excludedPickerIds.add(id);
    } else if (box.checked) selectedUserIds.add(id);
    else selectedUserIds.delete(id);
    selectedManagedUserIds.clear();
    patchActiveSection();
  }));
  document.querySelectorAll<HTMLInputElement>("[data-managed-user-select]").forEach((box) => box.addEventListener("change", () => {
    const id = box.dataset.managedUserSelect || "";
    if (!id) return;
    if (box.checked) selectedManagedUserIds.add(id);
    else selectedManagedUserIds.delete(id);
    selectedUserIds.clear(); allPickerSelection = false; usersGlobalTargetCount = null; excludedPickerIds.clear();
    patchActiveSection();
  }));
  document.querySelector<HTMLButtonElement>("#delete-selected-managed")?.addEventListener("click", () => {
    const ids = [...selectedManagedUserIds];
    if (!ids.length) return;
    if (!window.confirm(`Xóa ${ids.length} tài khoản Admin / Quản trị Pick Pack / Reporter đã chọn? Tài khoản ROOT không nằm trong thao tác này.`)) return;
    void run(async () => {
      const result = await deleteManagedUsers(ids);
      selectedManagedUserIds.clear();
      await loadUsers(true);
      setNotice("success", `Đã xóa ${result.affected} tài khoản.`);
    });
  });
  document.querySelectorAll<HTMLButtonElement>("[data-picker-action]").forEach((button) => button.addEventListener("click", () => {
    const action = button.dataset.pickerAction as "ENABLE" | "DISABLE" | "DELETE" | "REPORTING_ENABLE" | "REPORTING_DISABLE";
    const ids = [...selectedUserIds];
    if (!allPickerSelection && !ids.length) {
      setNotice("warning", "Chọn ít nhất một Picker hoặc chọn tất cả Picker.");
      patchActiveSection();
      return;
    }
    const targetLabel = allPickerSelection
      ? (excludedPickerIds.size ? `tất cả Picker trừ ${excludedPickerIds.size} tài khoản đã bỏ chọn` : "tất cả Picker")
      : `${ids.length} Picker đã chọn`;
    if (action === "DELETE" && !window.confirm(`Xóa ${targetLabel}? Lịch sử nghiệp vụ vẫn được giữ.`)) return;
    if (action === "REPORTING_DISABLE" && !window.confirm(`Tắt Báo hàng cho ${targetLabel}? Xác nhận đơn và đăng nhập vẫn hoạt động bình thường.`)) return;
    void run(async () => {
      await updatePickerAccounts(action, ids, allPickerSelection, [...excludedPickerIds],
        allPickerSelection ? Math.max(0, (usersGlobalTargetCount || 0) - excludedPickerIds.size) : ids.length);
      selectedUserIds.clear();
      selectedManagedUserIds.clear();
      excludedPickerIds.clear();
      allPickerSelection = false; usersGlobalTargetCount = null; usersBulkMode = false;
      await loadUsers(true);
      setNotice("success", action === "REPORTING_ENABLE" ? "Đã bật Báo hàng cho Picker." : action === "REPORTING_DISABLE" ? "Đã tắt Báo hàng cho Picker." : "Đã cập nhật Picker.");
    });
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-picker-single-action]").forEach(button => button.addEventListener("click", () => {
    const id = String(button.dataset.userId || "");
    const action = button.dataset.pickerSingleAction as "ENABLE" | "DISABLE" | "DELETE" | "REPORTING_ENABLE" | "REPORTING_DISABLE";
    if (!id || !["ENABLE", "DISABLE", "DELETE", "REPORTING_ENABLE", "REPORTING_DISABLE"].includes(action)) return;
    const label = action === "DELETE" ? "Xóa tài khoản Picker" :
      action === "DISABLE" ? "Dừng tài khoản Picker" :
      action === "REPORTING_DISABLE" ? "Tắt Báo hàng của Picker" :
      action === "REPORTING_ENABLE" ? "Bật Báo hàng của Picker" : "Mở lại tài khoản Picker";
    if (!window.confirm(label + "? Thao tác áp dụng cho 1 tài khoản đã chọn.")) return;
    void run(async () => {
      await updatePickerAccounts(action, [id], false, [], 1);
      await loadUsers(true);
      setNotice("success", "Đã cập nhật tài khoản.");
    });
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-managed-single-delete]").forEach(button => button.addEventListener("click", () => {
    const id = String(button.dataset.managedSingleDelete || "");
    const target = managedUsers.find(user => user.user_id === id);
    if (!target || privilegedOneTimeManagedUser(target) || profile?.role !== "ROOT" || profile.base_role !== "ROOT") return;
    if (!window.confirm("Xóa tài khoản " + (target.employee_code || target.user_id) + "? Tài khoản này sẽ mất quyền đăng nhập.")) return;
    void run(async () => {
      await deleteManagedUsers([id]);
      await loadUsers(true);
      setNotice("success", "Đã xóa tài khoản.");
    });
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-edit-user]").forEach((button) => button.addEventListener("click", () => {
    editUserId = button.dataset.editUser || null;
    passwordUserId = null;
    patchOverlays();
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-password-user]").forEach((button) => button.addEventListener("click", () => {
    passwordUserId = button.dataset.passwordUser || null;
    editUserId = null;
    patchOverlays();
  }));
  document.querySelector<HTMLButtonElement>("#users-refresh-list")?.addEventListener("click", () => {
    void run(() => loadUsers(true));
  });

  document.querySelector<HTMLInputElement>("#skip-delay-setting")?.addEventListener("change", (event) => {
    skipDelayEnabled = (event.currentTarget as HTMLInputElement).checked;
    localStorage.setItem(skipDelayStorageKey(), skipDelayEnabled ? "1" : "0");
  });
  document.querySelector<HTMLButtonElement>("#request-browser-notifications")?.addEventListener("click", () => {
    void Notification.requestPermission().then(() => patchActiveSection(true));
  });

  const slaForm = document.querySelector<HTMLFormElement>("#sla-form");
  if (slaForm) {
    // D141: server authority and browser draft are separate. Initialize the DOM
    // from explicit state after every render so native/browser context restoration
    // cannot silently select a different radio than the server value.
    syncSlaModeControlsFromState();

    slaForm.addEventListener("input", (event) => {
      slaFormDirty = true;
      const target = event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
      if (target instanceof HTMLInputElement && target.name === "autoSkipMode" && target.checked) {
        slaDraftMode = normalizeAutoSkipMode(target.value);
      }
      patchSlaDraftIndicator();
    });
    slaForm.addEventListener("change", (event) => {
      slaFormDirty = true;
      const target = event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null;
      if (target instanceof HTMLInputElement && target.name === "autoSkipMode" && target.checked) {
        slaDraftMode = normalizeAutoSkipMode(target.value);
      }
      patchSlaDraftIndicator();
    });
    slaForm.addEventListener("submit", (event) => {
      event.preventDefault();
      // Do not route this global configuration write through run(): run() drops
      // work when another action owns the generic busy flag. SLA Save has its own
      // single-flight lock and must never disappear silently.
      void saveSlaConfiguration(event.currentTarget as HTMLFormElement);
    });

    requestAnimationFrame(() => syncSlaModeControlsFromState());
  }

  document.querySelector<HTMLFormElement>("#dashboard-filter")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    dashboardFrom = String(data.get("from"));
    dashboardTo = String(data.get("to"));
    void run(async () => {
      await persistDashboardRangeForUser();
      await loadDashboard();
    });
  });
  document.querySelector<HTMLFormElement>("#report-filter")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    const dateForm = document.querySelector<HTMLFormElement>("#report-date-filter");
    const dateData = dateForm ? new FormData(dateForm) : null;
    reportFrom = String(dateData?.get("from") || reportFrom);
    reportTo = String(dateData?.get("to") || reportTo);
    reportStatus = String(data.get("status") || "");
    const areaCandidate = String(data.get("area") || "");
    reportArea = areaCandidate === "LTA" || areaCandidate === "SHELVING" || areaCandidate === "UNKNOWN" ? areaCandidate : "";
    reportQuery = String(data.get("query") || "");
    reportOffset = 0;
    reportBatchDetails.clear();
    expandedReportBatches.clear();
    reportDetailLoads.clear();
    void run(loadReports);
  });
  document.querySelectorAll<HTMLFormElement>("#dashboard-filter, #report-date-filter").forEach((form) => {
    let pendingDateApply: ReturnType<typeof setTimeout> | undefined;
    form.addEventListener("change", () => {
      if (pendingDateApply) clearTimeout(pendingDateApply);
      pendingDateApply = setTimeout(() => {
        if (form.id === "dashboard-filter") form.requestSubmit();
        else document.querySelector<HTMLFormElement>("#report-filter")?.requestSubmit();
      }, 400);
    });
  });
  document.querySelector<HTMLFormElement>("#report-filter")?.addEventListener("change", (event) => {
    (event.currentTarget as HTMLFormElement).requestSubmit();
  });
  document.querySelectorAll<HTMLButtonElement>("[data-date-target][data-date-days]").forEach((button) => button.addEventListener("click", () => {
    const days = Math.max(0, Math.min(59, Number(button.dataset.dateDays || 0)));
    const target = button.dataset.dateTarget;
    if (target === "dashboard") {
      dashboardFrom = dateDaysAgo(days);
      dashboardTo = dateDaysAgo(0);
      syncVisibleDateRange("dashboard", dashboardFrom, dashboardTo);
      void run(async () => {
        await persistDashboardRangeForUser();
        await loadDashboard();
      });
    } else if (target === "reports") {
      reportFrom = dateDaysAgo(days);
      reportTo = dateDaysAgo(0);
      syncVisibleDateRange("reports", reportFrom, reportTo);
      reportOffset = 0;
      reportBatchDetails.clear();
      expandedReportBatches.clear();
      reportDetailLoads.clear();
      void run(loadReports);
    }
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-dashboard-day]").forEach((button) => button.addEventListener("click", () => {
    const day = button.dataset.dashboardDay || "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < dashboardFrom || day > dashboardTo) return;
    dashboardFrom = day;
    dashboardTo = day;
    syncVisibleDateRange("dashboard", day, day);
    void run(async () => { await persistDashboardRangeForUser(); await loadDashboard(); });
  }));
  document.querySelectorAll<HTMLButtonElement>("[data-dashboard-status], [data-dashboard-sku]").forEach((button) => button.addEventListener("click", () => {
    // Pending is global live inventory: the period-filtered report can hide older open batches.
    if (button.dataset.dashboardStatus === "PENDING") { navigateToSection("operations", "push"); return; }
    reportFrom = dashboardFrom;
    reportTo = dashboardTo;
    reportStatus = button.dataset.dashboardStatus || "";
    reportQuery = button.dataset.dashboardSku || "";
    reportOffset = 0;
    reportBatchDetails.clear();
    expandedReportBatches.clear();
    reportDetailLoads.clear();
    navigateToSection("reports", "push");
  }));
  document.querySelector<HTMLButtonElement>("#report-prev")?.addEventListener("click", () => {
    reportOffset = Math.max(0, reportOffset - REPORT_PAGE_SIZE);
    reportBatchDetails.clear();
    expandedReportBatches.clear();
    reportDetailLoads.clear();
    void run(loadReports);
  });
  document.querySelector<HTMLButtonElement>("#report-next")?.addEventListener("click", () => {
    reportOffset += REPORT_PAGE_SIZE;
    reportBatchDetails.clear();
    expandedReportBatches.clear();
    reportDetailLoads.clear();
    void run(loadReports);
  });
  document.querySelectorAll<HTMLButtonElement>("[data-report-picker-detail]").forEach((button) => button.addEventListener("click", () => {
    const batchId = button.dataset.reportPickerDetail || "";
    if (!batchId) return;
    if (expandedReportBatches.has(batchId)) {
      expandedReportBatches.delete(batchId);
      patchActiveSection(true);
      return;
    }
    expandedReportBatches.add(batchId);
    if (reportBatchDetails.has(batchId)) patchActiveSection(true);
    else void loadReportBatchDetails(batchId);
  }));
  document.querySelector<HTMLButtonElement>("#export-reports")?.addEventListener("click", () => void run(exportReportsExcel, "none"));

  document.querySelector<HTMLButtonElement>("#download-support-log")?.addEventListener("click", downloadSupportDiagnostics);
  document.querySelector<HTMLFormElement>("#password-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    void run(async () => {
      await changeMyPassword(String(data.get("current") || ""), String(data.get("next") || ""));
      setNotice("success", "Đã đổi mật khẩu. Vui lòng đăng nhập lại trên các phiên đang dùng.");
    });
  });
  document.querySelector<HTMLFormElement>("#auth-email-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget as HTMLFormElement);
    void run(async () => {
      profile = await updateMyAuthEmail(String(data.get("email") || "").trim());
      setNotice("success", "Đã cập nhật email khôi phục mật khẩu.");
      render();
    });
  });
}

async function importSkuWorkbook(): Promise<void> {
  const wb = pendingWorkbook;
  if (!wb) throw new Error("Chưa chọn file Excel.");
  if (wb.conflicts.some((conflict) => !skuConflictChoices.get(conflict.sku))) throw new Error("Cần chọn tên sản phẩm cho toàn bộ SKU xung đột trong file.");
  const items: SkuItem[] = [...wb.items, ...wb.conflicts.map((conflict) => ({ sku: conflict.sku, product_name: skuConflictChoices.get(conflict.sku)!, ...(conflict.area ? {area:conflict.area} : {}) }))];
  if (skuImportFullReplace) {
    if (profile?.role !== "ROOT" && profile?.role !== "ADMIN")
      throw new Error("Chỉ Root/Admin được thay toàn bộ danh mục SKU.");
    skuImportProgress = "Đang kiểm tra toàn bộ danh mục trước khi thay thế...";
    const preview = await importSkuFullReplace(items, {
      requestId: crypto.randomUUID(),
      dryRun: true,
    });
    if (preview.status !== "PREVIEW" || preview.source_rows !== items.length)
      throw new Error("Xem trước FULL REPLACE chưa hoàn chỉnh.");
    const comparison = (preview.name_conflicts || []).slice(0, 10).map(row =>
      row.sku + ": " + row.current + " → " + row.incoming).join("\n");
    const details =
      "THAY TOÀN BỘ DANH MỤC SKU HIỆU LỰC?\n\n" +
      "Tổng SKU trong file: " + preview.source_rows +
      "\nSKU mới: " + preview.created +
      "\nĐổi tên: " + preview.renamed +
      "\nCập nhật khu vực LTA/Shelving: " + preview.area_updated +
      "\nKích hoạt lại: " + preview.reactivated +
      "\nSKU sẽ ẨN (không xoá): " + preview.hidden +
      "\nSKU đang hoạt động trước đó: " + preview.previous_active +
      (comparison ? "\n\nVí dụ thay đổi tên:\n" + comparison : "") +
      "\n\nLịch sử báo hàng và SKU cũ vẫn được giữ. Nếu dữ liệu không đầy đủ, hãy từ chối.";
    if (!window.confirm(details)) {
      skuImportProgress = "Đã huỷ FULL REPLACE; danh mục chưa thay đổi.";
      return;
    }
    const outcome = await importSkuFullReplace(items, {
      requestId: crypto.randomUUID(),
      expectedCatalogRevision: preview.catalog_revision,
      expectedSourceHash: preview.source_hash,
      confirmFullReplace: true,
      confirmNameChanges: preview.renamed > 0 || preview.area_updated > 0,
    });
    if (outcome.status !== "DONE")
      throw new Error("Chưa xác nhận được kết quả FULL REPLACE.");
    pendingWorkbook = null;
    skuConflictChoices.clear();
    skuImportFullReplace = false;
    skuImportProgress = "FULL REPLACE thành công: " + outcome.source_rows +
      " SKU từ file, " + outcome.hidden + " SKU cũ được ẩn.";
    setNotice("success", skuImportProgress);
    return;
  }
  const databaseConflicts: string[] = [];
  let previewRevision: number | null = null;
  for (let offset = 0; offset < items.length; offset += SKU_CHUNK_SIZE) {
    const chunk = items.slice(offset, offset + SKU_CHUNK_SIZE);
    skuImportProgress = `Kiểm tra ${Math.min(offset + chunk.length, items.length).toLocaleString("vi-VN")} / ${items.length.toLocaleString("vi-VN")} SKU...`;
    render();
    const result = await importSkuChunk(chunk, { requestId: crypto.randomUUID(), sourceHash: wb.source_hash, dryRun: true });
    if (result.catalog_revision != null) {
      if (previewRevision != null && previewRevision !== result.catalog_revision)
        throw new Error("Danh mục SKU thay đổi khi kiểm tra; cần xem trước lại file trước khi cập nhật.");
      previewRevision = result.catalog_revision;
    }
    for (const conflict of result.conflicts || []) databaseConflicts.push(`${conflict.sku}: ${conflict.current_product_name} → ${conflict.incoming_product_name}`);
  }
  if (databaseConflicts.length && !window.confirm(`Có ${databaseConflicts.length} thay đổi tên/khu vực so với danh mục hiện tại. Xác nhận cập nhật?\n\n${databaseConflicts.slice(0, 15).join("\n")}`)) {
    skuImportProgress = "Đã dừng trước khi cập nhật vì chưa xác nhận đổi tên SKU hiện hữu.";
    return;
  }
  let processed = 0;
  let expectedCatalogRevision = previewRevision;
  for (let offset = 0; offset < items.length; offset += SKU_CHUNK_SIZE) {
    const chunk = items.slice(offset, offset + SKU_CHUNK_SIZE);
    const applied = await importSkuChunk(chunk, {
      requestId: crypto.randomUUID(), sourceHash: wb.source_hash,
      confirmNameChanges: databaseConflicts.length > 0,
      expectedCatalogRevision: expectedCatalogRevision ?? undefined,
    });
    if (applied.catalog_revision != null) expectedCatalogRevision = applied.catalog_revision;
    processed += chunk.length;
    skuImportProgress = `Đã cập nhật ${processed.toLocaleString("vi-VN")} / ${items.length.toLocaleString("vi-VN")} SKU.`;
    render();
  }
  pendingWorkbook = null;
  skuConflictChoices.clear();
  setNotice("success", `Hoàn tất cập nhật ${items.length.toLocaleString("vi-VN")} SKU.`);
}

async function reconcileActive(): Promise<boolean> {
  try {
    if (roleOperate()) await loadReporterTabCounters(true);
    if ((activeSection === "operations" || activeSection === "overdue" || activeSection === "results") && roleOperate()) await loadOperations();
    else if (activeSection === "picker" && profile?.role === "PICKER") await loadPicker();
    else if (activeSection === "sla" && roleManage()) {
      // D138: loadSla owns SLA rendering. Its dirty-form guard must be allowed to
      // return without a generic patch, otherwise realtime reconcile rebuilds the
      // form from the previous server snapshot and silently resets radio edits.
      await loadSla();
      return true;
    }
    else if (activeSection === "shift" && rolePickPackManage()) await loadShiftOperations();
    else return true;
    patchActiveSection(true);
    return true;
  } catch {
    // Realtime client keeps the applied cursor unchanged and retries dirty state.
    return false;
  }
}

registerRealtimeApplier(async (events: RealtimeEventFrame[], context) => {
  realtimeLastSeq = context.cursorSeq;
  if (events.length > 0) {
    markWebUpdateReceived();
    announceDeadlineEvents(events);
    announceNewReportEvents(events);
    for (const row of events) {
      if (row.event === "support_log_request" || (row.scopes || []).includes("support_log_request")) {
        queueWebSupportLogRequest(row.metadata);
      }
    }
  }
  if (context.source === "reconcile") {
    invalidateRecentViewCache();
    if (roleCanResolve()) await loadD167MealState().catch(() => undefined);
    return reconcileActive();
  }
  if (roleCanResolve() && events.some(e => (e.scopes || []).includes("meal_break"))) {
    await loadD167MealState().catch(() => undefined);
    if (activeSection === "shift") patchActiveSection(true);
  }

  const scopes = new Set(events.flatMap((row) => row.scopes || []));
  if (["reporter_queue","reporter_overdue","reporter_recent","picker_reports","sla_settings"].some((scope) => scopes.has(scope))) {
    scheduleDashboardEventRefresh();
  }
  if (scopes.has("sku_catalog") && profile) {
    // Recheck server-owned VN-day FULL state on an existing realtime event.
    // Never infer a valid daily roster from a partial Web PATCH.
    skuCatalogInfo = await getSkuCatalogInfo();
    if (["picker", "operations", "overdue", "results", "sku"].includes(activeSection))
      patchActiveSection(true);
  }
  const pickerRelevant = profile?.role === "PICKER" && activeSection === "picker" && scopes.has("picker_reports");
  const reporterQueueChanged = roleOperate() && scopes.has("reporter_queue");
  const reporterOverdueChanged = roleOperate() && scopes.has("reporter_overdue");
  const reporterRecentChanged = roleOperate() && scopes.has("reporter_recent");
  const reporterScopeChanged = reporterQueueChanged || reporterOverdueChanged || reporterRecentChanged;
  const reporterRelevant =
    reporterScopeChanged && (activeSection === "operations" || activeSection === "overdue" || activeSection === "results");
  const slaRelevant = roleManage() && activeSection === "sla" && scopes.has("sla_settings");
  const scheduleRelevant =
    rolePickPackManage() && activeSection === "shift" && scopes.has("operating_schedule");
  const hrRelevant =
    Boolean(profile && (profile.role === "ADMIN" || profile.role === "ROOT")) && scopes.has("hr_sync");

  // D165: normal realtime events carry an authoritative batch snapshot.
  // Patch the exact in-memory row and badges; list APIs are fallback only when
  // snapshot/transition metadata is insufficient or pagination makes a patch unsafe.
  if (reporterScopeChanged) {
    invalidateRecentViewCache();
    try {
      const queueBadgeExact = !reporterQueueChanged || applyReporterQueueBadgeEvents(events);
      const overdueBadgeExact = !reporterOverdueChanged || applyReporterOverdueBadgeEvents(events);
      const recentBadgeExact = !reporterRecentChanged || applyReporterRecentBadgeEvents(events);
      const patched = applyReporterSnapshotEvents(events);

      if (recentBadgeExact && recentFilter !== "CLOSED" && recentLoadedViewKey === recentPageKey()) recentTotal = recentRows.length;
      syncOperationsNavBadge();
      syncOperationalTabBadges();

      const tasks: Promise<void>[] = [];
      if (reporterQueueChanged && activeSection === "operations" && !patched.queueExact) {
        tasks.push(loadReporterQueueSnapshot());
      }
      if (reporterOverdueChanged && activeSection === "overdue" && !patched.overdueExact) {
        tasks.push(loadReporterOverdueSnapshot());
      }
      if (reporterRecentChanged && activeSection === "results" && (!patched.recentExact || recentLoadedViewKey !== recentPageKey())) {
        tasks.push(loadReporterRecentSnapshot());
      }

      const needsCounterReconcile =
        (reporterQueueChanged && !queueBadgeExact && activeSection !== "operations") ||
        (reporterOverdueChanged && !overdueBadgeExact && activeSection !== "overdue") ||
        (reporterRecentChanged && !recentBadgeExact && activeSection !== "results");
      if (needsCounterReconcile || (reporterRecentChanged && events.some((event) =>
        event.event === "BATCH_CORRECTED" &&
        (["before_status", "after_status"] as const).some((key) =>
          (event.metadata?.recent_counter as { before_status?: string; after_status?: string } | undefined)?.[key] === "SKIP_ALLOWED"
        )
      ))) tasks.push(loadReporterTabCounters(true));

      if (tasks.length) await Promise.all(tasks);
      if (reporterRelevant) patchActiveSection(true);
    } catch {
      return false;
    }
  }

  if (hrRelevant) {
    try {
      hrEventSync = await getHrEventSyncState();
      const status = String(hrEventSync.sync?.status || "");
      if (status === "CONFIRM_REQUIRED") setNotice("warning", "Nguồn nhân sự vừa thay đổi và cần Admin/Root xác nhận.");
      else if (status === "HARD_BLOCK") setNotice("error", "Đồng bộ nhân sự đang bị chặn. Mở Nguồn nhân sự & đồng bộ Picker để xem dòng lỗi và cách xử lý.");
      if (activeSection === "hr") patchActiveSection(true);
    } catch {
      return false;
    }
  }

  if (!pickerRelevant && !reporterRelevant && !slaRelevant && !scheduleRelevant && !hrRelevant) return true;
  if (hrRelevant && activeSection === "hr") return true;
  if (reporterRelevant && !pickerRelevant && !slaRelevant && !scheduleRelevant) return true;
  return reconcileActive();
});

window.addEventListener("supra:realtime-status", (event) => {
  const detail = (event as CustomEvent<{ state?: string; lastSeq?: number; dirty?: boolean; streamEpoch?: string }>).detail || {};
  const previousEpoch = realtimeStreamEpoch;
  realtimeState = detail.state || realtimeState;
  realtimeLastSeq = Number(detail.lastSeq ?? realtimeLastSeq);
  realtimeStreamEpoch = detail.streamEpoch ?? realtimeStreamEpoch;
  if (detail.dirty || (previousEpoch && realtimeStreamEpoch !== previousEpoch) ||
      (detail.state && detail.state !== "connected")) invalidateRecentViewCache();
  // D089: service reachability and realtime transport are independent.
  // A websocket outage must not label the HTTP/API service as down.
  patchHeaderRuntime();
  const node = document.querySelector<HTMLElement>("#connection-state");
  if (node) {
    node.className = `connection ${realtimeState}`;
    const recovering = detail.dirty ? " · đang khôi phục" : "";
    node.textContent = realtimeState === "connected"
      ? `Đồng bộ: Đã kết nối${recovering}`
      : realtimeState === "offline"
        ? "Đồng bộ: Mất realtime"
        : `Đồng bộ: Đang kết nối${recovering}`;
  }
});
window.addEventListener("online", () => {
  realtimeState = "connecting";
  patchHeaderRuntime();
  if (profile) patchActiveSection(true);
});
window.addEventListener("offline", () => {
  realtimeState = "offline";
  serviceReachable = false;
  patchHeaderRuntime();
  if (profile) patchActiveSection(true);
});
window.addEventListener("popstate", handleSectionHistoryNavigation);
window.addEventListener("hashchange", handleSectionHistoryNavigation);
window.addEventListener("pageshow", () => {
  // D141: browsers may restore form controls on reload/back-forward navigation.
  // Re-assert explicit SLA server/draft authority after page restoration.
  requestAnimationFrame(() => syncSlaModeControlsFromState());
  // D166: a suspended browser may throttle the one-shot expiry timer.
  // Recheck visibility locally before presenting any edit control again.
  scheduleCorrectionExpiry();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    scheduleCorrectionExpiry();
  }
});

async function bootstrap(): Promise<void> {
  if (!hasSession()) { renderLogin(); return; }
  try {
    profile = await getMyProfile();
    markWebUpdateReceived();
    restoreDashboardRangeForUser(profile.user_id);
    dashboardPreferenceLoadedUserId = "";
    sessionViewGeneration += 1;
      invalidateRecentViewCache();
    activeSection = resolveInitialSection(profile);
    syncSectionHistory(activeSection, "replace");
    await loadSection(activeSection);
    if (roleCanResolve()) await loadD167MealState().catch(() => undefined);
    render();
    window.dispatchEvent(new CustomEvent("supra:session-changed"));
  } catch (error) {
    clearSession();
    userRosterCache = null;
    contractors = []; contractorsLoaded = false;
    profile = null;
    setNotice("error", error instanceof Error ? error.message : "Phiên đăng nhập không hợp lệ.");
    renderLogin();
  }
}

applyUiZoom();

initWebRuntimeLogging(() => ({
  section: activeSection,
  role: profile?.role || null,
  base_role: profile?.base_role || null,
  user_id: profile?.user_id || null,
  theme_mode: themeMode,
  resolved_theme: document.body.dataset.theme || null,
  ui_zoom_percent: uiZoom,
  busy,
  realtime: { state: realtimeState, applied_seq: realtimeLastSeq },
  service_reachable: serviceReachable,
  web_version: WEB_VERSION,
  queue: {
    total: queueRows.length,
    filter: queueFilter,
    visible: filteredQueueRows().length,
    selected_batch: selectedBatchId,
    expanded_picker_details: expandedBatchDetails.size,
    cached_picker_detail_batches: batchDetails.size,
  },
  recent_results: {
    total: recentRows.length,
    filter: recentFilter,
  },
  picker: {
    query_length: pickerQuery.length,
    suggestion_count: pickerSuggestions.length,
    selected_sku: pickerSelected?.sku || null,
    today_report_count: pickerReports.filter((row) => todayKey(row.reported_at) === dateDaysAgo(0)).length,
    pending_result_count: pickerResults.filter((row) => !row.acknowledged_at).length,
  },
  users: {
    loaded: managedUsers.length,
    selected: selectedUserIds.size,
    total: userTotal,
  },
  reporting: {
    rows_loaded: reportRows.length,
    total: reportTotal,
    offset: reportOffset,
    status: reportStatus || "ALL",
    has_query: Boolean(reportQuery),
  },
  runtime_logs: {
    source: logView,
    date_mode: logDateMode,
    loaded: rootR2Logs.length,
    detail_open: Boolean(rootR2LogSelected),
  },
  current_notice: notice,
}));

function updateDashboardWaitingClocks(): void {
  if (activeSection !== "dashboard") return;
  // One day rollover read if the monitoring page remains open overnight.
  if (dashboardFrom !== dateDaysAgo(0)) { scheduleDashboardEventRefresh(); return; }
  document.querySelectorAll<HTMLElement>("[data-overview-wait-since]").forEach((node) => {
    const since = Date.parse(node.dataset.overviewWaitSince || "");
    if (!Number.isFinite(since)) return;
    const minutes = Math.max(0, Math.floor((Date.now() - since) / 60_000));
    node.textContent = node.classList.contains("d173-overview-elapsed")
      ? (minutes >= 60 ? `${Math.floor(minutes / 60)} giờ ${minutes % 60} phút` : `${minutes} phút`)
      : (minutes >= 60 ? `${Math.floor(minutes / 60)}g ${minutes % 60}p` : `${minutes} phút`);
  });
}
window.setInterval(() => {
  updateQueueClockDom();
  updateDashboardWaitingClocks();
}, 15_000);
window.setInterval(() => {
  if (themeMode === "AUTO") applyTheme();
}, 60_000);
void bootstrap();
