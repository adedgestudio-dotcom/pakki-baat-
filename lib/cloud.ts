import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import { isSnapshot, type Snapshot } from "./data";
import type { LedgerRow } from "./reports";

let base = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
let key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
let client: SupabaseClient | null = null;
let configPromise: Promise<SupabaseClient | null> | null = null;
export const replacedMessage = "This account is now open on another device. You have been signed out here. Sign in again to use it on this device.";
let replacingSession: Promise<void> | null = null;
let lastClaimedSession = "";

function sessionGone(error: { message?: string; code?: string; status?: number } | null | undefined) {
  const text = `${error?.code || ""} ${error?.message || ""}`;
  return /SESSION_REPLACED|session_not_found|refresh[_ ]token.*(?:not found|invalid)|session (?:does not exist|not found)|invalid.*(?:jwt|token)|jwt.*(?:invalid|expired)/i.test(text) || error?.status === 401 || error?.status === 403;
}
async function handleSessionFailure(error: { message?: string; code?: string; status?: number }) {
  if (!sessionGone(error)) return;
  replacingSession ||= (async () => {
    try { await signOut(true); } finally {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("pakki-session-replaced", { detail: replacedMessage }));
    }
  })().finally(() => { replacingSession = null; });
  await replacingSession;
}

async function claimDeviceSession(session: Session) {
  const token = session.access_token;
  let sessionId = token;
  try { sessionId = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).session_id || token; } catch { /* Use the token if it cannot be decoded. */ }
  const marker = `pakki-device-session:${session.user.id}`;
  try { if (localStorage.getItem(marker) === sessionId) { lastClaimedSession = sessionId; return; } } catch { /* Storage may be unavailable. */ }
  if (lastClaimedSession === sessionId) return;
  lastClaimedSession = sessionId;
  try { await request("/rest/v1/rpc/claim_device_session", {}, token); try { localStorage.setItem(marker, sessionId); } catch { /* Storage may be unavailable. */ } }
  catch (error) {
    if (error instanceof CloudRequestError && (error.status === 404 || error.code === "PGRST202" || error.code === "42883")) return;
    lastClaimedSession = "";
    throw error;
  }
}

export const cloudConfigured = true;

function makeClient() {
  if (!base || !key) return null;
  if (!client) {
    try {
      const storageKey = `sb-${new URL(base).hostname.split(".")[0]}-auth-token`;
      authDiagnostic("stored session before client initialization", { found: localStorage.getItem(storageKey) !== null });
    } catch { authDiagnostic("stored session before client initialization", { found: "unavailable" }); }
  }
  client ||= createClient(base, key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  return client;
}

async function loadRuntimeConfig() {
  if (client) return client;
  if (base && key) return makeClient();
  if (typeof window === "undefined") return makeClient();
  configPromise ||= fetch("/api/public-config", { cache: "no-store" })
    .then(async (response) => {
      if (!response.ok) return null;
      const config = await response.json();
      base = String(config.supabaseUrl || base || "");
      key = String(config.supabaseAnonKey || key || "");
      return makeClient();
    })
    .catch(() => null);
  return configPromise;
}

async function configuredClient() {
  const ready = await loadRuntimeConfig();
  if (!ready) throw new Error("Cloud connection is not configured yet.");
  return ready;
}

export async function signInWithGoogle() {
  const { error } = await (await configuredClient()).auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: window.location.origin + "/",
      queryParams: { prompt: "select_account" },
    },
  });
  if (error) throw error;
}

export async function signInWithPassword(email: string, password: string) {
  const { data, error } = await (await configuredClient()).auth.signInWithPassword({
    email: email.trim(),
    password,
  });
  if (error) throw error;
  if (data.session) await claimDeviceSession(data.session);
  return data.session;
}

export async function currentSession() {
  const ready = await loadRuntimeConfig();
  if (!ready) return null;
  const { data, error } = await ready.auth.getSession();
  authDiagnostic("getSession", { sessionFound: Boolean(data.session), error: authErrorDetails(error) });
  if (error) { await handleSessionFailure(error); throw error; }
  return data.session;
}

function authErrorDetails(error: { name?: string; code?: string; status?: number } | null) {
  return error ? { name: error.name, code: error.code, status: error.status } : null;
}
function authDiagnostic(stage: string, details: Record<string, unknown>) {
  try {
    if (typeof window !== "undefined" && localStorage.getItem("pakki-baat-auth-debug") === "1")
      console.info("[auth]", stage, details);
  } catch { /* Diagnostics must never affect authentication. */ }
}

let resumeRefresh: Promise<Session | null> | null = null;
export function resumeSession(): Promise<Session | null> {
  if (resumeRefresh) return resumeRefresh;
  resumeRefresh = (async () => {
    const ready = await loadRuntimeConfig();
    if (!ready) return null;
    try {
      const storageKey = `sb-${new URL(base).hostname.split(".")[0]}-auth-token`;
      authDiagnostic("stored session", { found: localStorage.getItem(storageKey) !== null });
    } catch { authDiagnostic("stored session", { found: "unavailable" }); }
    // A suspended PWA can miss the normal refresh timer. Do not force a
    // network refresh when offline; getSession handles any usable local session.
    if (typeof navigator !== "undefined" && !navigator.onLine) return currentSession();
    const { data, error } = await ready.auth.refreshSession();
    authDiagnostic("refreshSession", { sessionFound: Boolean(data.session), error: authErrorDetails(error) });
    if (error) {
      if (error.name === "AuthSessionMissingError") return currentSession();
      await handleSessionFailure(error);
      throw error;
    }
    return data.session;
  })().finally(() => { resumeRefresh = null; });
  return resumeRefresh;
}

export async function verifySession(expectedSession = false) {
  const session = await currentSession();
  if (!session) {
    if (expectedSession) await handleSessionFailure({ message: "session_not_found" });
    return null;
  }
  const { data, error } = await (await configuredClient()).auth.getUser(session.access_token);
  authDiagnostic("getUser", { success: Boolean(data.user) && !error, error: authErrorDetails(error) });
  if (error) { await handleSessionFailure(error); throw error; }
  if (!data.user) {
    const missing = { message: "session_not_found" };
    await handleSessionFailure(missing);
    throw new Error(missing.message);
  }
  return session;
}

export function watchSession(onChange: (session: Session | null, event: string) => void) {
  let unsubscribe = () => {};
  void loadRuntimeConfig().then((ready) => {
    if (!ready) return;
    const { data } = ready.auth.onAuthStateChange((event, session) => {
      onChange(session, event);
      const navigation = typeof performance !== "undefined" ? performance.getEntriesByType("navigation")[0]?.name || "" : "";
      const authReturn = /[?#&](?:code|access_token|token_hash)=/.test(navigation);
      if (session && (event === "SIGNED_IN" || (event === "INITIAL_SESSION" && authReturn))) setTimeout(() => { void claimDeviceSession(session).catch(() => {}); }, 0);
    });
    unsubscribe = () => data.subscription.unsubscribe();
  });
  return () => unsubscribe();
}

export async function cloudToken() {
  const session = await currentSession();
  if (!session) throw new Error("Continue with Google in Settings to use AI.");
  return session.access_token;
}

class CloudRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}
export function isRetryableCloudError(error: unknown) {
  if (error instanceof CloudRequestError) return error.status >= 500;
  if (error instanceof Error && /^(INVALID_|ACCOUNT_CHANGED|WORKSPACE_REVISION_CONFLICT|LEGACY_|LEDGER_|JOB_|PAYMENT_|CHARGE_|REUSED_)/.test(error.message)) return false;
  return true;
}

async function request(path: string, body?: unknown, token?: string, cache?: RequestCache) {
  await configuredClient();
  const response = await fetch(base + path, {
    method: body ? "POST" : "GET",
    ...(cache ? { cache } : {}),
    headers: { apikey: key, "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await response.text();
  let result = null;
  try { result = raw ? JSON.parse(raw) : null; } catch { /* Preserve the HTTP status on non-JSON errors. */ }
  if (!response.ok) {
    const error = new CloudRequestError(result?.message || result?.error_description || result?.msg || "Cloud request failed.", response.status, result?.code);
    await handleSessionFailure(error);
    throw error;
  }
  return result;
}

export type CloudWorkspaceState = { ownerId: string; snapshot: unknown; revision: number | null; ledgerEnabled: boolean };
type WorkspaceRpc = "save_workspace_with_ledger" | "restore_workspace_with_ledger";
type SaveState = { revision: number | null; ledgerEnabled: boolean; tail: Promise<void>; pending: boolean; uncertain: { payload: unknown; revision: number; rpc: WorkspaceRpc } | null; conflict: boolean; failure: unknown | null };
const saveStates = new Map<string, SaveState>();

export function cloudSaveBusyForAccount(ownerId: string): boolean {
  const state = saveStates.get(ownerId);
  return !state || state.pending || state.uncertain !== null || state.conflict || state.failure !== null;
}

export async function waitForCloudSaveQueue(ownerId: string): Promise<void> {
  const state = saveStates.get(ownerId);
  if (!state) throw new Error("Your workspace is still loading. Wait for cloud sync, then try again.");
  while (true) {
    const tail = state.tail;
    await tail;
    if (saveStates.get(ownerId) !== state) throw new Error("Your account changed while waiting for cloud sync. Try again.");
    if (state.tail !== tail) continue;
    if (state.failure || state.uncertain || state.conflict || readLedgerDirty(ownerId) !== null) {
      throw new Error("Your latest changes could not finish saving. Check your connection, then try Back up now again.");
    }
    return;
  }
}

function equalJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right))
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => equalJson(value === undefined ? null : value, right[index] === undefined ? null : right[index]));
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  const keys = Object.keys(a).filter((key) => a[key] !== undefined);
  return keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && equalJson(a[key], b[key]));
}

const dirtyKey = (ownerId: string) => `pakki-baat-ledger-dirty:${ownerId}`;
const lastSyncedKey = (ownerId: string) => `pakki-baat-last-synced:${ownerId}`;
type LastSynced = { hash: string; revision: number };

function snapshotHash(snapshot: Snapshot, revision: number): string {
  const canonical = (value: unknown): unknown => Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]))
      : value;
  const text = JSON.stringify({ revision, snapshot: canonical(snapshot) });
  let hash = BigInt("0xcbf29ce484222325");
  const prime = BigInt("0x100000001b3");
  for (let i = 0; i < text.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * prime);
  return hash.toString(16).padStart(16, "0");
}

export function readLastSynced(ownerId: string): LastSynced | null {
  try {
    const raw = localStorage.getItem(lastSyncedKey(ownerId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const marker = value as Partial<LastSynced>;
    return Number.isSafeInteger(marker.revision) && Number(marker.revision) >= 1 && typeof marker.hash === "string" && /^[0-9a-f]{16}$/.test(marker.hash)
      ? { hash: marker.hash, revision: Number(marker.revision) } : null;
  } catch { return null; }
}

export function recordLastSynced(ownerId: string, snapshot: Snapshot, revision: number) {
  try { localStorage.setItem(lastSyncedKey(ownerId), JSON.stringify({ hash: snapshotHash(snapshot, revision), revision })); }
  catch { /* Without durable storage, the next load stays conservative. */ }
}
export function readLedgerDirty(ownerId: string): { snapshot: Snapshot; revision: number } | null {
  try {
    const raw = localStorage.getItem(dirtyKey(ownerId));
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const record = value as { snapshot?: unknown; revision?: unknown };
    if (!isSnapshot(record.snapshot) || !Number.isSafeInteger(record.revision) || Number(record.revision) < 0) return null;
    return { snapshot: record.snapshot, revision: Number(record.revision) };
  } catch { return null; }
}

export function markLedgerDirty(ownerId: string, snapshot: Snapshot, baseRevision?: number) {
  const state = saveStates.get(ownerId);
  if (!state?.ledgerEnabled || !state.revision) return;
  try {
    const existing = readLedgerDirty(ownerId);
    localStorage.setItem(dirtyKey(ownerId), JSON.stringify({ snapshot, revision: existing?.revision ?? baseRevision ?? state.revision }));
  } catch { throw new Error("Cannot safely save an offline ledger change on this device."); }
}

export function clearLedgerDirty(ownerId: string, saved?: unknown) {
  const dirty = readLedgerDirty(ownerId);
  if (!saved || (dirty && equalJson(dirty.snapshot, saved))) localStorage.removeItem(dirtyKey(ownerId));
}

async function accountSession(ownerId?: string) {
  const session = await currentSession();
  if (!session || (ownerId && session.user.id !== ownerId)) throw new Error("ACCOUNT_CHANGED: sign in to the correct account before saving.");
  return session;
}

export async function loadCloudState(): Promise<CloudWorkspaceState> {
  const session = await accountSession();
  const ownerId = session.user.id;
  let modes: { enabled?: boolean }[];
  try {
    modes = await request("/rest/v1/workspace_ledger_modes?select=enabled", undefined, session.access_token);
  } catch (error) {
    // A pre-Phase-1C-A production schema has no mode table. Other failures
    // must fail closed rather than treating an unreadable flag as disabled.
    if (!(error instanceof CloudRequestError) || !["PGRST205", "42P01"].includes(error.code || "") || !error.message.includes("workspace_ledger_modes")) throw error;
    modes = [];
  }
  await accountSession(ownerId);
  const ledgerEnabled = modes[0]?.enabled === true;
  // Payload and revision must come from one row read. Separate requests could
  // pair an old snapshot with a newer revision and overwrite another device.
  const rows = await request(ledgerEnabled
    ? "/rest/v1/workspaces?select=payload,revision"
    : "/rest/v1/workspaces?select=payload", undefined, session.access_token);
  await accountSession(ownerId);
  const revision = rows[0]?.revision;
  if (ledgerEnabled && (!Number.isSafeInteger(revision) || revision < 1)) throw new Error("LEDGER_WORKSPACE_REVISION_MISSING");
  const previous = saveStates.get(ownerId);
  saveStates.set(ownerId, { revision: Number.isSafeInteger(revision) ? revision : null, ledgerEnabled, tail: previous?.tail ?? Promise.resolve(), pending: previous?.pending ?? false, uncertain: null, conflict: false, failure: previous?.failure ?? null });
  return { ownerId, snapshot: rows[0]?.payload ?? null, revision: Number.isSafeInteger(revision) ? revision : null, ledgerEnabled };
}

export function cloudWriteConflictForAccount(ownerId: string) { return saveStates.get(ownerId)?.conflict === true; }

export const LEGACY_WORKSPACE_READ_ONLY_MESSAGE = "This workspace is read-only until safe, revision-checked saving is available. Your existing records are preserved.";

export function ledgerModeForAccount(ownerId: string) { return saveStates.get(ownerId)?.ledgerEnabled === true; }

export async function loadReportLedger(ownerId: string): Promise<LedgerRow[]> {
  if (!saveStates.get(ownerId)?.ledgerEnabled) throw new Error("Ledger mode has not been confirmed for this account.");
  const { readReportLedger } = await import("./reports-loader");
  return readReportLedger(ownerId, async () => (await accountSession(ownerId)).user.id, async offset => {
    const session = await accountSession(ownerId);
    const query = `/rest/v1/hisaab_ledger_transactions?owner_id=eq.${encodeURIComponent(ownerId)}&select=id,owner_id,job_id,customer_name,transaction_kind,amount_paise,occurred_at,reverses_transaction_id,source_payment_id,metadata&order=created_at.asc,id.asc&limit=200&offset=${offset}`;
    const response = await fetch(base + query, {
      method: "GET", cache: "no-store",
      headers: { apikey: key, Authorization: `Bearer ${session.access_token}`, Prefer: "count=exact" },
    });
    if (!response.ok) throw new Error(`Could not read ledger history (${response.status}). No legacy fallback was used.`);
    const total = response.headers.get("content-range")?.split("/")[1];
    if (total === undefined || !/^\d+$/.test(total)) throw new Error("Ledger count is unavailable; partial totals cannot be shown.");
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) throw new Error("Invalid ledger response.");
    return { rows: rows as LedgerRow[], total: Number(total) };
  });
}
export function cloudSnapshotsEqual(a: unknown, b: unknown) { return equalJson(a, b); }
export function reconcileLedgerHydration(server: Snapshot, revision: number, local: Snapshot | null, dirty: { snapshot: Snapshot; revision: number } | null, lastSynced: LastSynced | null = null) {
  if (dirty) {
    if (equalJson(dirty.snapshot, server)) return { snapshot: server, conflict: false, markUnknown: false, clearDirty: true };
    return { snapshot: dirty.snapshot, conflict: dirty.revision !== revision, markUnknown: false, clearDirty: false };
  }
  if (local && !equalJson(local, server)) {
    if (lastSynced && snapshotHash(local, lastSynced.revision) === lastSynced.hash)
      return { snapshot: server, conflict: false, markUnknown: false, clearDirty: false };
    if (lastSynced && revision === lastSynced.revision)
      return { snapshot: local, conflict: false, markUnknown: false, clearDirty: false, markDirtyRevision: lastSynced.revision };
    return { snapshot: local, conflict: true, markUnknown: true, clearDirty: false };
  }
  return { snapshot: server, conflict: false, markUnknown: false, clearDirty: false };
}
export function blockCloudSaves(ownerId: string) {
  const state = saveStates.get(ownerId);
  if (state?.ledgerEnabled) state.conflict = true;
}

export async function peekCloudRevision(ownerId: string): Promise<number> {
  const session = await accountSession(ownerId);
  const rows = await request("/rest/v1/workspaces?select=revision", undefined, session.access_token, "no-store");
  await accountSession(ownerId);
  const revision = rows[0]?.revision;
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("LEDGER_WORKSPACE_REVISION_MISSING");
  return revision;
}

type PullCloudResult = { status: "skip" | "unchanged" | "conflict" } | { status: "updated"; snapshot: Snapshot };
export async function pullCloudIfNewer(ownerId: string, options: { shouldSkip?: () => boolean; currentSnapshot?: () => Snapshot | null; onUpdated?: (snapshot: Snapshot) => boolean } = {}): Promise<PullCloudResult> {
  const state = saveStates.get(ownerId);
  if (!state?.ledgerEnabled || !state.revision || options.shouldSkip?.()) return { status: "skip" };
  const tail = state.tail;
  await tail.catch(() => {});
  const unsafe = () => options.shouldSkip?.() || saveStates.get(ownerId) !== state || state.tail !== tail || state.uncertain !== null || state.conflict || readLedgerDirty(ownerId) !== null;
  if (unsafe()) return { status: "skip" };
  let latest: number;
  try { latest = await peekCloudRevision(ownerId); }
  catch (error) { if (error instanceof Error && error.message.includes("ACCOUNT_CHANGED")) return { status: "skip" }; throw error; }
  if (unsafe()) return { status: "skip" };
  if (latest <= state.revision) return { status: "unchanged" };
  const session = await accountSession(ownerId).catch(() => null);
  if (!session) return { status: "skip" };
  const rows = await request("/rest/v1/workspaces?select=payload,revision", undefined, session.access_token, "no-store");
  if ((await currentSession())?.user.id !== ownerId || unsafe()) return { status: "skip" };
  const snapshot: unknown = rows[0]?.payload;
  const revision: unknown = rows[0]?.revision;
  if (!isSnapshot(snapshot) || !Number.isSafeInteger(revision) || Number(revision) < 1) throw new Error("INVALID_LEDGER_WORKSPACE_SNAPSHOT");
  if (Number(revision) <= state.revision) return { status: "unchanged" };
  const local = options.currentSnapshot?.() ?? null;
  if (local && reconcileLedgerHydration(snapshot, Number(revision), local, null, readLastSynced(ownerId)).conflict) {
    blockCloudSaves(ownerId);
    markLedgerDirty(ownerId, local, 0);
    return { status: "conflict" };
  }
  const changed = !local || !equalJson(local, snapshot);
  if (changed && options.onUpdated && !options.onUpdated(snapshot)) return { status: "skip" };
  state.revision = Number(revision);
  recordLastSynced(ownerId, snapshot, state.revision);
  return changed ? { status: "updated", snapshot } : { status: "unchanged" };
}

export async function saveCloud(snapshot: unknown, expectedOwnerId?: string) {
  return writeCloud(snapshot, expectedOwnerId, "save_workspace_with_ledger");
}

export async function restoreCloud(snapshot: unknown, expectedOwnerId?: string) {
  return writeCloud(snapshot, expectedOwnerId, "restore_workspace_with_ledger");
}

async function writeCloud(snapshot: unknown, expectedOwnerId: string | undefined, rpc: WorkspaceRpc) {
  const session = await accountSession(expectedOwnerId);
  const ownerId = session.user.id;
  if (!saveStates.has(ownerId)) await loadCloudState();
  const foundState = saveStates.get(ownerId);
  if (!foundState) throw new Error("Cloud workspace state is unavailable.");
  const state: SaveState = foundState;
  const operation = state.tail.catch(() => {}).then(async () => {
    if (state.conflict) throw new Error("WORKSPACE_REVISION_CONFLICT: cloud data changed. Your local copy was kept; reload only after resolving the conflict.");
    const current = await accountSession(ownerId);
    if (!state.ledgerEnabled) {
      // Whole snapshots contain financial data even when the latest edit is a note.
      // Never fall back to an unrevisioned write or change the account's ledger mode.
      throw new Error("LEGACY_WORKSPACE_READ_ONLY: " + LEGACY_WORKSPACE_READ_ONLY_MESSAGE);
    }
    if (!isSnapshot(snapshot) || !state.revision) throw new Error("INVALID_LEDGER_WORKSPACE_SNAPSHOT");
    async function atomicSave(payload: unknown, revision: number, operationRpc: WorkspaceRpc) {
      let reply: unknown;
      try {
        reply = await request(`/rest/v1/rpc/${operationRpc}`, { payload, expected_revision: revision }, (await accountSession(ownerId)).access_token);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message.includes("WORKSPACE_REVISION_CONFLICT")) state.conflict = true;
        else if (isRetryableCloudError(error)) state.uncertain = { payload, revision, rpc: operationRpc };
        throw error;
      }
      const next = (reply as { revision?: unknown })?.revision;
      if (!Number.isSafeInteger(next) || Number(next) < revision) throw new Error("INVALID_LEDGER_SAVE_RESPONSE");
      state.revision = Number(next);
      state.uncertain = null;
      recordLastSynced(ownerId, payload as Snapshot, state.revision);
    }
    if (state.uncertain) {
      const pending = state.uncertain;
      await atomicSave(pending.payload, pending.revision, pending.rpc);
    }
    await atomicSave(snapshot, state.revision, rpc);
    clearLedgerDirty(ownerId, rpc === "restore_workspace_with_ledger" ? undefined : snapshot);
  });
  state.pending = true;
  const tail = operation.then(
    () => { if (state.tail === tail) { state.pending = false; state.failure = null; } },
    (error) => { if (state.tail === tail) { state.pending = false; state.failure = error; } }
  );
  state.tail = tail;
  return operation;
}

export async function loadCloud(expectedOwnerId?: string) {
  const session = await accountSession(expectedOwnerId);
  const pending = saveStates.get(session.user.id)?.tail;
  if (pending) await pending.catch(() => {});
  const rows = await request("/rest/v1/workspaces?select=payload", undefined, session.access_token);
  await accountSession(session.user.id);
  return rows[0]?.payload || null;
}

export type WorkspaceBackup = {
  id: string;
  payload: unknown;
  backup_kind: "daily" | "manual" | "scheduled" | "pre_restore" | "pre_delete";
  backup_day: string;
  created_at: string;
};

export type WorkspaceBackupSummary = {
  id: string;
  backup_kind: string;
  created_at: string;
  entry_count: number;
  customer_count: number;
};

export type WorkspaceBackupSaveResult = { created: boolean; created_at: string; id: string };
export async function saveWorkspaceBackup(snapshot: unknown, kind: "manual" | "pre_restore" | "pre_delete", expectedOwnerId?: string): Promise<WorkspaceBackupSaveResult> {
  const session = await accountSession(expectedOwnerId);
  const result = await request("/rest/v1/rpc/save_workspace_backup", { payload: snapshot, kind }, session.access_token);
  await accountSession(session.user.id);
  return result as WorkspaceBackupSaveResult;
}

export async function loadWorkspaceBackups(expectedOwnerId?: string): Promise<WorkspaceBackup[]> {
  const session = await accountSession(expectedOwnerId);
  const rows: WorkspaceBackup[] = [];
  for (let offset = 0; ; offset += 200) {
    const page: WorkspaceBackup[] = await request(
      `/rest/v1/workspace_backups?select=id,payload,backup_kind,backup_day,created_at&order=created_at.desc,id.desc&limit=200&offset=${offset}`,
      undefined, session.access_token
    );
    rows.push(...page);
    if (page.length < 200) break;
  }
  await accountSession(session.user.id);
  return rows;
}

export async function loadBackupList(expectedOwnerId?: string): Promise<WorkspaceBackupSummary[]> {
  const session = await accountSession(expectedOwnerId);
  try {
    const rows = await request("/rest/v1/rpc/list_workspace_backups", { p_limit: 200 }, session.access_token);
    if (!Array.isArray(rows)) throw new Error("Invalid backup list response.");
    await accountSession(session.user.id);
    return rows as WorkspaceBackupSummary[];
  } catch {
    const backups = await loadWorkspaceBackups(session.user.id);
    return backups.map(backup => {
      const snapshot = isSnapshot(backup.payload) ? backup.payload : null;
      return {
        id: backup.id,
        backup_kind: backup.backup_kind,
        created_at: backup.created_at,
        entry_count: snapshot?.jobs.length ?? 0,
        customer_count: snapshot ? new Set(snapshot.jobs.map(job => job.customer)).size : 0,
      };
    });
  }
}

export async function loadBackupPayload(id: string, expectedOwnerId?: string): Promise<unknown | null> {
  const session = await accountSession(expectedOwnerId);
  const rows = await request(`/rest/v1/workspace_backups?id=eq.${encodeURIComponent(id)}&select=payload&limit=1`, undefined, session.access_token);
  await accountSession(session.user.id);
  return Array.isArray(rows) ? rows[0]?.payload ?? null : null;
}

import type { BackupSettings } from "./customer-backup";
export async function loadBackupSettings(ownerId: string): Promise<BackupSettings> {
  const session = await accountSession(ownerId);
  const rows = await request("/rest/v1/workspace_backup_settings?select=frequency,time_of_day,tz,anchor_day,customers,last_run_at", undefined, session.access_token);
  await accountSession(ownerId);
  const deviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { ...(rows[0] || { frequency: "off", time_of_day: null, anchor_day: null, customers: [], last_run_at: null }), tz: deviceTz };
}
export async function setBackupSettings(settings: BackupSettings, ownerId: string, runAt?: string): Promise<void> {
  const session = await accountSession(ownerId);
  await request("/rest/v1/rpc/set_backup_settings", { frequency: settings.frequency, time_of_day: settings.time_of_day, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, anchor_day: settings.anchor_day, customers: settings.customers, run_at: runAt || null }, session.access_token);
  await accountSession(ownerId);
}

export type SubscriptionInfo = {
  plan: string;
  status: string;
  period_start: string | null;
  period_end: string | null;
  bonus_voice_seconds?: number;
};

export async function loadServerTime(): Promise<number> {
  const token = await cloudToken();
  const response = await fetch("/api/server-time", {
    headers: { Authorization: "Bearer " + token },
    cache: "no-store",
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.serverNow) throw new Error(result?.error || "Could not load server time.");
  const serverMs = new Date(result.serverNow).getTime();
  if (!Number.isFinite(serverMs)) throw new Error("Invalid server time.");
  return serverMs;
}

export async function loadSubscription(): Promise<SubscriptionInfo | null> {
  const session = await verifySession(true);
  if (!session) throw new Error("No signed-in session.");
  const rows = await request(
    "/rest/v1/subscriptions?select=plan,status,period_start,period_end,bonus_voice_seconds",
    undefined,
    session.access_token
  );
  return rows[0] || null;
}

export type VoiceUsageInfo = {
  voice_seconds: number;
};

export async function loadVoiceUsage(): Promise<VoiceUsageInfo> {
  const token = await cloudToken();
  const response = await fetch("/api/voice-usage", {
    headers: { Authorization: "Bearer " + token },
    cache: "no-store",
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error || "Could not load voice usage.");
  return { voice_seconds: Math.max(0, Number(result?.voice_seconds || 0)) };
}

function trialDeviceSignature() {
  const nav = navigator;
  const screenInfo = window.screen;
  return [
    nav.userAgent,
    nav.platform || "",
    nav.language || "",
    String(nav.hardwareConcurrency || ""),
    String(nav.maxTouchPoints || ""),
    String(screenInfo?.width || ""),
    String(screenInfo?.height || ""),
    String(screenInfo?.colorDepth || ""),
    Intl.DateTimeFormat().resolvedOptions().timeZone || "",
  ].join("|");
}

export async function claimFreeTrial() {
  if (typeof window === "undefined") return { allowed: true, reason: "server" };
  const storageKey = "pakki-baat-device-id-v1";
  let deviceId = localStorage.getItem(storageKey);
  if (!deviceId) {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    deviceId = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(storageKey, deviceId);
  }
  const token = await cloudToken();
  const response = await fetch("/api/trial/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify({ deviceId, deviceSignature: trialDeviceSignature() }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error || "Could not check free trial.");
  return result as { allowed: boolean; reason: string };
}

export async function signOut(localOnly = false) {
  const { error } = await (await configuredClient()).auth.signOut(localOnly ? { scope: "local" } : undefined);
  if (error) throw error;
}
