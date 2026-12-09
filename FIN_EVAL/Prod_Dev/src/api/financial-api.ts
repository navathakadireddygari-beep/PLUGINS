/**
 * Financial evaluation API
 *
 * Endpoint:  {api_endpoint}/Financial/get_data/{proposal_id}
 * GET  → fetches current financial data for a proposal
 * PUT  → saves the edited table back (ORDS routes by HTTP method)
 *
 * Both calls attach a Bearer token obtained via `fetchAuthToken` (auth-api.ts).
 * `proposal_id`, `app_user`, `api_endpoint` come from window.__APP_CONFIG__
 * (set in index.html) and are read via `getAppConfig`.
 */
import type { AppConfig } from "../config/app-config";
import { fetchAuthToken, extractToken } from "./auth-api";

/* ─────────────────────────── UI-side types ──────────────────────── */
export type YearValues = Record<number, number>;

export type ValueRow = {
  id:               string;
  name:             string;
  yearValues:       YearValues;
  rowTotal?:        number;
  accountId?:       string;
  lineType:         string;
  lineId?:          number;
  sectionId?:       number;
  lineIdentifier?:  string;
  isCalculated?:    string;
  isMandatory?:     string;
  isCustom?:        string;
  /** "Y" = percentage line: no FX, no K/M/B scale. "N" / null = money. */
  isPercentage?:    string;
  isLineReadOnly?:  string;
  // Per-line asset fields — only editable on Capital Investment lines.
  amortizationPeriod?:  number | null;
  datePlacedInService?: string | null;
  displayOrder?:    number;
  status?:          string;
  languageCode?:    string;
};

export type Group = {
  id:                  string;
  name:                string;
  expanded:            boolean;
  values:              ValueRow[];
  sectionId?:          number;
  sectionType?:        string;
  parentSectionId?:    number;
  isCustom?:           string;
  isMandatory?:        string;
  isNewLineRequired?:  string;
  isAccountRequired?:  string;
  isReadOnly?:         string;
  displayOrder?:       number;
  status?:             string;
  languageCode?:       string;
  rawSection?:         ApiSection;
};

export type PivotTableData = {
  headerName:   string;
  years:        number[];
  columnLabels: Record<number, string>;
  groups:       Group[];
};

/* ─────────────────────────── Wire types ─────────────────────────── */
export type YearEntry = {
  spc_projected_amount:  number | null;
  ytd_budgeted_forecast: number | null;
  ytd_actuals:           number | null;
  variance:              number | null;
};

export type ApiLine = {
  fin_eval_line_id:           number | null;
  fin_eval_section_id:        number | null;
  template_fin_eval_line_id?: number | null;
  line_type:                  string;
  line_item_name:             string;
  line_identifier:            string;
  is_calculated:              string;
  is_mandatory?:              string;
  is_custom?:                 string;
  is_percentage?:             string | null;
  is_read_only?:              string;
  account:                    string | null;
  amortization_period?:       number | null;
  date_placed_in_service?:    string | null;
  display_order:              number;
  year_values:                Record<string, YearEntry>;
  status:                     string;
  language_code:              string;
};

export type ApiSection = {
  fin_eval_section_id:   number | null;
  template_section_id?:  number | null;
  section_name:          string;
  section_type:          string;
  parent_fin_eval_section_id?: number | null;
  is_custom:             string;
  is_mandatory?:         string;
  is_new_line_required?: string;
  is_account_required?:  string;
  is_read_only?:         string;
  display_order:         number;
  status:                string;
  language_code:         string;
  lines:                 ApiLine[];
};

export type HurdleCheck = {
  check_code?:   string;
  label?:        string;
  hurdle_value?: number | null;
  actual_value?: number | null;
  pass?:         boolean | null;
  // Backend sends the evaluated result here ("Pass"/"Fail") — `pass` itself
  // often comes back null even when `status` is set, so `status` is the
  // source of truth for the pill; null means "not yet evaluated".
  status?:       string | null;
};

export type ApiHeader = {
  fin_eval_header_id:        number;
  proposal_id:               number;
  proposal_title:            string;
  proposal_status:           string;
  local_currency:            string;
  display_currency:          string;
  exchange_rate:             number;
  hurdle_rate_percent:       number;
  discount_rate_percent:     number;
  share_repurchase_percent:  number;
  amortization_period: number;
  date_placed_in_service:    string;
  tax_rate_percent:          number;
  display_years:             number;
  kpi_type:                  string;
  npv:                       number | null;
  irr_percent:               string | null;
  payback_period_years:      number | null;
  total_cash_inflow:         number | null;
  total_cash_outflow:        number | null;
  gross_profit:              number | null;
  gross_margin_percent:      number | null;
  total_contract_value_kpi:  number | null;
  number_of_years:           number | null;
  annual_contract_value:     number | null;
  total_lease_value:         number | null;
  lease_terms_years:         number | null;
  investment:                number | null;
  performance_metrics:       { hurdle_checks?: HurdleCheck[] } | null;
  region_id:                 number | null;
  entity_id:                 number | null;
  business_unit_id:          number | null;
  status:                    string;
  language_code:             string;
  sections:                  ApiSection[];
};

export type ApiResponse = { data: ApiHeader[] };

// Statuses where the proposal is locked for edits regardless of user role;
// anything else (DRAFT, REJECTED, NEEDS_REAPPROVAL, unknown/missing) stays editable.
const READONLY_PROPOSAL_STATUSES: ReadonlySet<string> = new Set([
  "SUBMITTED", "IN_PROGRESS", "APPROVED", "CLOSED",
]);
export const isProposalStatusReadonly = (status: string | null | undefined): boolean =>
  !!status && READONLY_PROPOSAL_STATUSES.has(status.toUpperCase());

/* ─────────────────────────── URL helpers ────────────────────────── */
// GET  →  {api_endpoint}/GIS/proposalAuthoring/financialEvaluation?proposal_id=X
//         {api_endpoint}/GIS/proposalAuthoring/financialEvaluation?spc_type_id=X&template_type_id=Y
// PUT  →  {api_endpoint}/GIS/proposalAuthoring/{proposal_id}/financialEvaluation
export function buildFinancialUrl(cfg: AppConfig): string {
  if (!cfg.api_endpoint) throw new Error("Missing api_endpoint in window.__APP_CONFIG__");
  const base = `${cfg.api_endpoint}/GIS/proposalAuthoring/financialEvaluation`;
  if (cfg.proposal_id != null) {
    return `${base}?proposal_id=${cfg.proposal_id}`;
  }
  if (cfg.spc_type_id != null) {
    // New-proposal case: template_type_id, when set, scopes which template to load.
    const templateParam = cfg.template_type_id != null ? `&template_type_id=${cfg.template_type_id}` : "";
    return `${base}?spc_type_id=${cfg.spc_type_id}${templateParam}`;
  }
  throw new Error("Missing proposal_id or spc_type_id in window.__APP_CONFIG__");
}

export function buildFinancialPutUrl(cfg: AppConfig, rawHeader: ApiHeader): string {
  if (!cfg.api_endpoint) throw new Error("Missing api_endpoint in window.__APP_CONFIG__");
  const proposalId = cfg.proposal_id ?? rawHeader.proposal_id;
  if (!proposalId) throw new Error("Cannot save: no proposal_id available.");
  return `${cfg.api_endpoint}/GIS/proposalAuthoring/${proposalId}/financialEvaluation`;
}

/* ─────────────────────────── Empty defaults ─────────────────────── */
// Used when the backend returns no data so the UI can still render the
// toolbar and let the user build a proposal from scratch.
export function createEmptyTable(): PivotTableData {
  const startYear = new Date().getFullYear();
  const years     = Array.from({ length: 6 }, (_, i) => startYear + i);
  const columnLabels: Record<number, string> = {};
  years.forEach((y) => { columnLabels[y] = `FY${String(y).slice(2)}`; });
  return { headerName: "Untitled Proposal", years, columnLabels, groups: [] };
}

export function createEmptyHeader(cfg: AppConfig): ApiHeader {
  return {
    fin_eval_header_id:        0,
    proposal_id:               cfg.proposal_id ?? cfg.spc_type_id ?? 0,
    proposal_title:            "Untitled Proposal",
    proposal_status:           "DRAFT",
    local_currency:            "",
    display_currency:          "",
    exchange_rate:             0,
    hurdle_rate_percent:       0,
    discount_rate_percent:     0,
    share_repurchase_percent:  0,
    amortization_period: 0,
    date_placed_in_service:    "",
    tax_rate_percent:          0,
    display_years:             6,
    kpi_type:                  "",
    npv:                       null,
    irr_percent:               null,
    payback_period_years:      null,
    total_cash_inflow:         null,
    total_cash_outflow:        null,
    gross_profit:              null,
    gross_margin_percent:      null,
    total_contract_value_kpi:  null,
    number_of_years:           null,
    annual_contract_value:     null,
    total_lease_value:         null,
    lease_terms_years:         null,
    investment:                null,
    performance_metrics:       null,
    region_id:                 null,
    entity_id:                 null,
    business_unit_id:          null,
    status:                    "ACTIVE",
    language_code:             "EN",
    sections:                  [],
  };
}

/* ─────────────────────────── GET transformer ────────────────────── */
export function transformApiData(
  json: ApiResponse
): { table: PivotTableData; rawHeader: ApiHeader } | null {
  const header = json?.data?.[0];
  if (!header) return null;

  const sections: ApiSection[] = header.sections || [];

  let yearKeys: string[] = [];
  for (const sec of sections) {
    const firstLine = sec.lines?.[0];
    if (firstLine?.year_values) {
      yearKeys = Object.keys(firstLine.year_values).filter((k) => k !== "total").sort();
      break;
    }
  }

  const years: number[] = yearKeys.map((k) => {
    const n = parseInt(k.replace(/\D/g, ""), 10);
    return n < 100 ? 2000 + n : n;
  });

  const columnLabels: Record<number, string> = {};
  years.forEach((y, i) => { columnLabels[y] = yearKeys[i].toUpperCase(); });

  // API always returns values in USD regardless of local_currency.
  // Store raw USD values in state — Table.tsx fxMultiplier handles display conversion.

  const groups: Group[] = [...sections]
    .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0))
    .map((section): Group => {
      const values: ValueRow[] = [...(section.lines || [])]
        .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0))
        .map((line): ValueRow => {
          const yearValues: YearValues = {};
          yearKeys.forEach((key, i) => {
            const raw = line.year_values?.[key]?.spc_projected_amount;
            yearValues[years[i]] = raw != null ? Number(raw) : 0;
          });
          const totalEntry = line.year_values?.["total"]?.spc_projected_amount;
          // Use template ID as React key fallback when real ID is null (template response)
          const lineKey = line.fin_eval_line_id ?? line.template_fin_eval_line_id;
          return {
            id:             `val-${lineKey ?? Math.random()}`,
            name:           line.line_item_name  ?? "Line Item",
            yearValues,
            rowTotal:       totalEntry != null ? Number(totalEntry) : undefined,
            accountId:      line.account         ?? undefined,
            lineType:       line.line_type        ?? "",
            lineId:         line.fin_eval_line_id ?? undefined,
            sectionId:      line.fin_eval_section_id ?? undefined,
            lineIdentifier: (line.line_identifier ?? "FINANCIAL").toUpperCase(),
            isCalculated:   line.is_calculated    ?? "N",
            isMandatory:    line.is_mandatory     ?? "N",
            isCustom:       line.is_custom        ?? "Y",
            isPercentage:   line.is_percentage    ?? "N",
            isLineReadOnly: line.is_read_only     ?? "N",
            amortizationPeriod:  line.amortization_period != null && Number.isFinite(Number(line.amortization_period)) ? Number(line.amortization_period) : null,
            datePlacedInService: line.date_placed_in_service ?? null,
            displayOrder:   line.display_order,
            status:         line.status           ?? "ACTIVE",
            languageCode:   line.language_code    ?? "EN",
          };
        });

      // Use template ID as React key fallback when real ID is null (template response)
      const sectionKey = section.fin_eval_section_id ?? section.template_section_id;
      return {
        id:           `grp-${sectionKey ?? Math.random()}`,
        name:         section.section_name ?? "Section",
        expanded:     true,
        values,
        sectionId:    section.fin_eval_section_id ?? undefined,
        sectionType:  section.section_type   ?? "CUSTOM",
        parentSectionId: section.parent_fin_eval_section_id ?? undefined,
        isCustom:           section.is_custom             ?? "N",
        isMandatory:        section.is_mandatory          ?? "N",
        isNewLineRequired:  section.is_new_line_required  ?? "Y",
        isReadOnly:         section.is_read_only          ?? "N",
        isAccountRequired:  section.is_account_required   ?? "N",
        displayOrder: section.display_order,
        status:       section.status         ?? "ACTIVE",
        languageCode: section.language_code  ?? "EN",
        rawSection:   section,
      };
    });

  return {
    table:     { headerName: header.proposal_title ?? "Untitled Proposal", years, columnLabels, groups },
    rawHeader: header,
  };
}

/* ─────────────────────────── FX helper ──────────────────────────── */
// All stored financial values are in USD. `usdFbr` is the live-fetched rate
// meaning "1 USD = usdFbr <local currency>". The display multiplier converts
// a stored USD value to the currently selected display currency:
//   display === USD              → ×1 (no conversion)
//   display === local (non-USD)  → × usdFbr
// When the rate hasn't loaded yet (or failed), fall back to ×1 rather than
// guessing a number.
export function computeDisplayMultiplier(
  display: string,
  local: string,
  usdFbr: number | null | undefined,
): number {
  const displayCode = (display || "USD").toUpperCase();
  const localCode    = (local   || "USD").toUpperCase();
  if (displayCode === "USD") return 1;
  if (displayCode === localCode && usdFbr != null && Number.isFinite(usdFbr) && usdFbr > 0) {
    return usdFbr;
  }
  return 1;
}

/* ─────────────────────────── PUT payload builder ────────────────── */
export function buildPutPayload(
  tableData: PivotTableData,
  rawHeader: ApiHeader,
  appUser: string
): object {
  const toFyKey = (year: number): string =>
    (tableData.columnLabels[year] || `FY${String(year).slice(2)}`).toLowerCase();

  // State values are always in USD — send as-is, no fx conversion needed.

  const sections = tableData.groups.map((group, grpIdx) => {
    const lines = group.values.map((value, lineIdx) => {
      const year_values: Record<string, object> = {};
      tableData.years.forEach((y) => {
        const amt = value.yearValues[y] ? value.yearValues[y] : null;
        year_values[toFyKey(y)] = { spc_projected_amount: amt, actual: null };
      });
      // Backend rows send the backend total as-is (backend recalculates on
      // save); unsaved new rows send the sum of their own year values.
      const totalAmt = isBackendRow(value)
        ? (value.rowTotal || null)
        : (lineTotal(value, tableData.years) || null);
      year_values["total"] = { spc_projected_amount: totalAmt, actual: null };

      return {
        fin_eval_line_id:    value.lineId    ?? null,
        fin_eval_section_id: value.sectionId ?? group.sectionId ?? null,
        line_type:           value.lineType  || "CUSTOM",
        line_item_name:      value.name,
        line_identifier:     (value.lineIdentifier ?? "FINANCIAL").toUpperCase(),
        is_calculated:       value.isCalculated   ?? "N",
        is_custom:           value.isCustom       ?? "Y",
        is_percentage:       value.isPercentage   ?? "N",
        account:             value.accountId      ?? null,
        amortization_period:    value.amortizationPeriod  ?? null,
        date_placed_in_service: value.datePlacedInService || null,
        display_order:       value.displayOrder   ?? lineIdx + 1,
        year_values,
        status:              value.status       ?? "ACTIVE",
        language_code:       value.languageCode ?? "EN",
      };
    });

    return {
      fin_eval_section_id: group.sectionId    ?? null,
      section_name:        group.name,
      section_type:        group.sectionType  ?? "CUSTOM",
      is_custom:           group.isCustom     ?? "Y",
      display_order:       group.displayOrder ?? grpIdx + 1,
      status:              group.status       ?? "ACTIVE",
      language_code:       group.languageCode ?? "EN",
      lines,
    };
  });

  return {
    fin_eval_header_id:        rawHeader.fin_eval_header_id || null,
    user_email:                appUser,
    display_currency:          rawHeader.display_currency,
    hurdle_rate_percent:       rawHeader.hurdle_rate_percent,
    discount_rate_percent:     rawHeader.discount_rate_percent,
    share_repurchase_percent:  rawHeader.share_repurchase_percent,
    amortization_period: rawHeader.amortization_period,
    date_placed_in_service:    rawHeader.date_placed_in_service,
    performance_metrics:       rawHeader.performance_metrics,
    sections,
  };
}

/* ─────────────────────────── Error helper ───────────────────────── */
// Parses the response body (JSON or text) and extracts the most meaningful
// error message. Handles both camelCase (apiMessage) and snake_case (api_message).
async function extractApiError(res: Response, fallback: string): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const j = text ? JSON.parse(text) : {};
    const msg = j.apiMessage || j.api_message || j.message || "";
    if (msg) return msg;
  } catch { /* non-JSON body */ }
  return text || fallback;
}

/* ─────────────────────────── Token cache ────────────────────────── */
// Simple in-module cache — one token per page session is enough for the
// Financial table widget; refreshing on auth failures is handled by callers.
let cachedToken: string | null = null;
// In-flight auth request, shared by concurrent callers (initial GET, account
// codes, FX rate all start together) so only one token call is made.
let tokenPromise: Promise<string> | null = null;

export async function getBearerToken(cfg: AppConfig): Promise<string> {
  if (cachedToken) return cachedToken;
  if (tokenPromise) return tokenPromise;
  tokenPromise = (async () => {
    try {
      const resp = await fetchAuthToken(cfg);
      cachedToken = extractToken(resp);
      return cachedToken;
    } finally {
      tokenPromise = null;
    }
  })();
  return tokenPromise;
}

/** Reset the cached token (e.g. on 401 response). */
export function clearCachedToken(): void {
  cachedToken = null;
}

/**
 * fetch() with the shared bearer token. A 401 means the token expired or is
 * invalid, and the server rejected the request before doing anything, so the
 * token is refreshed and the request is sent once more. `init` builds the
 * request for a given token (called again for the retry).
 */
export async function authFetch(
  cfg:  AppConfig,
  url:  string,
  init: (token: string) => RequestInit,
): Promise<Response> {
  let res = await fetch(url, init(await getBearerToken(cfg)));
  if (res.status === 401) {
    clearCachedToken();
    // If a fresh token can't be fetched either (e.g. the APEX session itself
    // expired), keep the original 401 so callers show the same error as before.
    let token: string;
    try { token = await getBearerToken(cfg); } catch { return res; }
    res = await fetch(url, init(token));
  }
  return res;
}

/* ─────────────────────────── Account codes ──────────────────────── */
export type AccountCode = {
  account_code: string;
  account_name: string;
};

// Fetches the account category codes for a section. The selected section's
// code (its section_type, e.g. "PL_INVESTMENT_OPEX") is passed as the
// `account_category_type` query parameter.
//   GET {api_endpoint}/GIS/proposalAuthoring/finEvaluation/accountCategoryCodes
//        ?account_category_type=<sectionCode>
// Response: { data: [ { account_code, account_name, ... }, … ] }
// Account codes don't change during a page session — cache one request per
// section type (the promise itself, so concurrent callers share it). A failed
// request is evicted so the next dropdown open can retry.
const accountCodesCache = new Map<string, Promise<AccountCode[]>>();

export function getAccountCodes(cfg: AppConfig, sectionCode: string): Promise<AccountCode[]> {
  const cached = accountCodesCache.get(sectionCode);
  if (cached) return cached;
  const request = fetchAccountCodes(cfg, sectionCode);
  accountCodesCache.set(sectionCode, request);
  request.catch(() => accountCodesCache.delete(sectionCode));
  return request;
}

async function fetchAccountCodes(cfg: AppConfig, sectionCode: string): Promise<AccountCode[]> {
  const url   = `${cfg.api_endpoint}/GIS/proposalAuthoring/finEvaluation/accountCategoryCodes?account_category_type=${encodeURIComponent(sectionCode)}`;

  console.log("[account-codes] section code:", sectionCode, "→ GET", url);

  const res = await authFetch(cfg, url, (token) => ({
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
  }));

  if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);

  const json = await res.json();

  const rows: Record<string, unknown>[] =
    Array.isArray(json)        ? json        :
    Array.isArray(json.data)   ? json.data   :
    Array.isArray(json.items)  ? json.items  :
    Array.isArray(json.rows)   ? json.rows   : [];

  const codes = rows
    .map((r) => ({
      account_code: r.account_code != null ? String(r.account_code) : "",
      account_name: r.account_name != null ? String(r.account_name) : "",
    }))
    .filter((ac) => ac.account_code !== "");

  console.log(`[account-codes] ${sectionCode}: ${codes.length} codes`, codes);
  return codes;
}

/* ─────────────────────────── Network calls ──────────────────────── */
// Identical GETs fired at the same moment (mount + APEX refresh event +
// AppBridge message) share one in-flight request instead of hitting ORDS
// several times. `force` skips sharing — used right after a save, where an
// older in-flight GET would return pre-save data.
const inflightFinancialGets = new Map<string, Promise<{ table: PivotTableData; rawHeader: ApiHeader }>>();

export function getFinancialData(
  cfg: AppConfig,
  opts: { force?: boolean; reason?: string } = {},
): Promise<{ table: PivotTableData; rawHeader: ApiHeader }> {
  const url = buildFinancialUrl(cfg);
  if (!opts.force) {
    const inflight = inflightFinancialGets.get(url);
    if (inflight) {
      console.log(`[getFinancialData] reused in-flight GET — trigger: ${opts.reason ?? "unknown"}`);
      return inflight;
    }
  }
  // Names what asked for this GET, so duplicate calls in APEX can be traced.
  console.log(`[getFinancialData] new GET — trigger: ${opts.reason ?? "unknown"}`);
  const request = fetchFinancialData(cfg, url).finally(() => {
    if (inflightFinancialGets.get(url) === request) inflightFinancialGets.delete(url);
  });
  inflightFinancialGets.set(url, request);
  return request;
}

async function fetchFinancialData(
  cfg: AppConfig,
  url: string,
): Promise<{ table: PivotTableData; rawHeader: ApiHeader }> {
  console.log("[getFinancialData] GET", url);
  const res = await authFetch(cfg, url, (token) => ({
    // Always go to the server: without this the browser revalidates repeat
    // GETs of the same URL against its HTTP cache (the 304s in the network tab).
    cache: "no-store",
    headers: {
      Accept:        "application/json",
      Authorization: `Bearer ${token}`,
      user_email:    cfg.app_user,
      role:          cfg.app_roles,
    },
  }));
  console.log("[getFinancialData] status:", res.status);
  if (!res.ok) {
    const msg = await extractApiError(res, `Failed to load financial data (${res.status}).`);
    throw new Error(msg);
  }

  // Response format: { apiStatus, apiMessage, data: { items: ApiHeader } }
  const raw = await res.json() as Record<string, unknown>;

  // API may return HTTP 200 with apiStatus "E" for business-logic errors
  const rawStatus = (raw.apiStatus || raw.api_status || "") as string;
  if (rawStatus && rawStatus !== "S" && rawStatus !== "SUCCESS") {
    const rawMsg = (raw.apiMessage || raw.api_message || "") as string;
    throw new Error(rawMsg || "Failed to load financial data.");
  }

  const items = (raw.data as Record<string, unknown> | null)?.items;
  const dataArray: unknown[] = items != null ? [items] : [];

  const json: ApiResponse = { data: dataArray as ApiHeader[] };
  console.log("[getFinancialData] data array length:", dataArray.length, dataArray[0]);

  const result = transformApiData(json);
  console.log("[getFinancialData] transformApiData result:", result ? `${result.table.groups.length} groups, ${result.table.years.length} years` : "null → using createEmptyTable");

  if (!result) return { table: createEmptyTable(), rawHeader: createEmptyHeader(cfg) };
  return result;
}

/**
 * Fetch the live USD→local exchange rate for the given local currency.
 *
 *   POST {api_endpoint}/GIS/proposalAuthoring/currencyExchangeRates
 *   Body: { year_period: "YYYYMM", currency: "<local currency code>" }
 *   Response: { apiStatus, apiMessage, data: { usd_fbr, ... } }
 *
 * `usd_fbr` means "1 USD = usd_fbr <currency>" (e.g. usd_fbr: 84.57 for INR
 * means 1 USD = 84.57 INR). Callers should treat a thrown error / missing
 * rate as "no live rate available" and fall back to a ×1 multiplier.
 */
export async function getCurrencyExchangeRate(cfg: AppConfig, currency: string): Promise<number> {
  const url   = `${cfg.api_endpoint}/GIS/proposalAuthoring/currencyExchangeRates`;
  const now   = new Date();
  const year_period = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;

  console.log("[getCurrencyExchangeRate] POST", url, { year_period, currency });

  const res = await authFetch(cfg, url, (token) => ({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept:         "application/json",
      Authorization:  `Bearer ${token}`,
      user_email:     cfg.app_user,
      role:           cfg.app_roles,
    },
    body: JSON.stringify({ year_period, currency: currency.toUpperCase() }),
  }));

  if (!res.ok) {
    const msg = await extractApiError(res, `Failed to fetch exchange rate (${res.status}).`);
    throw new Error(msg);
  }

  const raw = await res.json() as Record<string, unknown>;
  const apiStatus = (raw.apiStatus || raw.api_status || "") as string;
  if (apiStatus && apiStatus !== "S" && apiStatus !== "SUCCESS") {
    const apiMsg = (raw.apiMessage || raw.api_message || "") as string;
    throw new Error(apiMsg || "Failed to fetch exchange rate.");
  }

  const data = raw.data as Record<string, unknown> | undefined;
  const rate = data?.usd_fbr;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
    throw new Error("Exchange rate unavailable.");
  }
  return rate;
}

export type SaveResponse = {
  api_status?:  string;
  api_message?: string;
  [k: string]:  unknown;
};

async function sendJson(
  method:  "POST" | "PUT",
  cfg:     AppConfig,
  url:     string,
  payload: object,
): Promise<SaveResponse> {
  console.log(`[financial-api] → ${method}`, url);
  console.log(`[financial-api] → ${method} body:`, JSON.stringify(payload, null, 2));

  const res = await authFetch(cfg, url, (token) => ({
    method,
    headers: {
      "Content-Type": "application/json",
      Accept:         "application/json",
      Authorization:  `Bearer ${token}`,
      user_email:     cfg.app_user,
      role:           cfg.app_roles,
    },
    body: JSON.stringify(payload),
  }));

  const text = await res.text().catch(() => "");
  let json: SaveResponse = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON */ }

  //console.log(`[financial-api] ← ${method} response`, res.status, json || text);

  const apiMsg = (json as any).apiMessage || json.api_message || text || res.statusText;
  const apiStatus = (json as any).apiStatus || json.api_status || "";

  if (!res.ok) {
    throw new Error(apiMsg || `Save failed (${res.status}).`);
  }
  if (apiStatus && apiStatus !== "S" && apiStatus !== "SUCCESS") {
    throw new Error(apiMsg || "Save failed on server.");
  }
  return json;
}

/**
 * Save the proposal.
 *
 * The front-end ALWAYS uses PUT — the initial POST (creating the header)
 * is handled inside APEX, so by the time this widget saves, the header
 * already exists. The full table (all sections + all lines) is sent in
 * the body via buildPutPayload.
 *
 * Callers should reload data afterwards so newly-created section/line ids
 * come back into local state.
 */
export async function saveFinancialData(
  cfg: AppConfig,
  data: PivotTableData,
  rawHeader: ApiHeader
): Promise<{ method: "POST" | "PUT"; response: SaveResponse }> {
  const url     = buildFinancialPutUrl(cfg, rawHeader);
  const payload = buildPutPayload(data, rawHeader, cfg.app_user);
  const response = await sendJson("PUT", cfg, url, payload);
  return { method: "PUT", response };
}

/* ─────────────────────────── Row TOTAL ─────────────────────────── */
/** True for rows mapped from the API response (id "val-…"); rows the user
    added in this session (generateId → "id-…") are not yet saved. */
export const isBackendRow = (value: ValueRow): boolean => value.id.startsWith("val-");

/** Row TOTAL. Backend rows use the backend year_values.total as-is
    (undefined when the API sent none) — never recomputed on the front end,
    even after a cell edit; Save/Validate re-fetches it. Rows the user added
    and has not saved yet have no backend total, so their own year values are
    summed here. */
export function lineTotal(value: ValueRow, years: number[]): number | undefined {
  if (isBackendRow(value)) return value.rowTotal;
  return years.reduce((s, y) => s + (value.yearValues[y] || 0), 0);
}
