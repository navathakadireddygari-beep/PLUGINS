/**
 * Financial evaluation API
 *
 * Endpoint:  {api_endpoint}/Financial/get_data/{proposal_id}
 * GET  → fetches current financial data for a proposal
 * PUT  → saves the edited table back (ORDS routes by HTTP method)
 *
 * Both calls attach a Bearer token obtained via `fetchAuthToken` (auth-api.ts).
 * `proposal_id`, `app_user`, `api_endpoint` come from window.__SPC_SALES_CONFIG__
 * (set in index.html) and are read via `getAppConfig`.
 */
import type { AppConfig } from "../config/app-config";
import { fetchAuthToken, extractToken } from "./auth-api";

/* ─────────────────────────── UI-side types ──────────────────────── */
export type YearValues = Record<number, number>;

export type ValueRow = {
  id:                 string;
  name:               string;
  yearValues:         YearValues;
  rowTotal?:          number;
  accountId?:         string;
  targetGoLiveDate?:  string;
  lineType:           string;
  lineId?:            number;
  sectionId?:         number;
  lineIdentifier?:    string;
  isCalculated?:      string;
  isMandatory?:       string;
  isCustom?:          string;
  /** "Y" = percentage line: no FX, no K/M/B scale. "N" / null = money. */
  isPercentage?:      string;
  /** "Y" = the API marks this line read-only: greyed out, not editable. */
  isReadOnly?:        string;
  displayOrder?:      number;
  status?:            string;
  languageCode?:      string;
};

export type Group = {
  id:                  string;
  name:                string;
  expanded:            boolean;
  values:              ValueRow[];
  sectionId?:          number;
  sectionType?:        string;
  isCustom?:           string;
  isMandatory?:        string;
  isNewLineRequired?:  string;
  isAccountRequired?:  string;
  isGoLiveReq?:        string;
  /** "Y" = the API marks this section read-only: greyed out, not editable. */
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
  is_read_only?:              string;
  is_custom?:                 string;
  is_percentage?:             string | null;
  account:                    string | null;
  target_go_live_date:        string | null;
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
  is_custom:             string;
  is_mandatory?:         string;
  is_new_line_required?: string;
  is_account_required?:  string;
  is_go_live_req?:       string;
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
  pass?:         boolean;
};

export type ApiHeader = {
  planned_go_live_date?:      string | null;
  fin_eval_header_id:        number;
  proposal_id:               number;
  proposal_title:            string;
  proposal_status?:          string;
  local_currency:            string;
  display_currency:          string;
  exchange_rate:             number;
  hurdle_rate_percent:       number;
  discount_rate_percent:     number;
  share_repurchase_percent:  number;
  amortisation_period_years: number;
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
  contribution_margin_percent: number | null;
  total_contract_value:      number | null;
  number_of_years:           number | null;
  contract_duration?:        number | null;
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

/* ─────────────────────────── URL helpers ────────────────────────── */
// GET  →  {api_endpoint}/GIS/proposalAuthoring/financialEvaluation?proposal_id=X[&template_type_id=Y]
//         {api_endpoint}/GIS/proposalAuthoring/financialEvaluation?spc_type_id=X[&template_type_id=Y]
// PUT  →  {api_endpoint}/GIS/proposalAuthoring/{proposal_id}/financialEvaluation
export function buildFinancialUrl(cfg: AppConfig): string {
  if (!cfg.api_endpoint) throw new Error("Missing api_endpoint in window.__SPC_SALES_CONFIG__");
  const base = `${cfg.api_endpoint}/GIS/proposalAuthoring/financialEvaluation`;
  if (cfg.proposal_id != null) {
    return `${base}?proposal_id=${cfg.proposal_id}`;
  }
  const spc  = cfg.spc_type_id      != null ? `spc_type_id=${cfg.spc_type_id}`           : "";
  const tmpl = cfg.template_type_id != null ? `template_type_id=${cfg.template_type_id}` : "";
  const qs   = [spc, tmpl].filter(Boolean).join("&");
  if (qs) return `${base}?${qs}`;
  throw new Error("Missing proposal_id or spc_type_id in window.__SPC_SALES_CONFIG__");
}

export function buildFinancialPutUrl(cfg: AppConfig, rawHeader: ApiHeader): string {
  if (!cfg.api_endpoint) throw new Error("Missing api_endpoint in window.__SPC_SALES_CONFIG__");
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
    local_currency:            "",
    display_currency:          "",
    exchange_rate:             0,
    hurdle_rate_percent:       0,
    discount_rate_percent:     0,
    share_repurchase_percent:  0,
    amortisation_period_years: 0,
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
    contribution_margin_percent: null,
    total_contract_value:      null,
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
            accountId:          line.account               ?? undefined,
            targetGoLiveDate:   line.target_go_live_date   ?? undefined,
            lineType:           line.line_type              ?? "",
            lineId:         line.fin_eval_line_id ?? undefined,
            sectionId:      line.fin_eval_section_id ?? undefined,
            lineIdentifier: (line.line_identifier ?? "FINANCIAL").toUpperCase(),
            isCalculated:   line.is_calculated    ?? "N",
            isMandatory:    line.is_mandatory     ?? "N",
            // Default missing is_custom to "Y" so only lines the backend
            // explicitly marks "N" become locked (preserves existing behavior).
            isCustom:       line.is_custom         ?? "Y",
            isPercentage:   line.is_percentage    ?? "N",
            isReadOnly:     line.is_read_only     ?? "N",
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
        isCustom:           section.is_custom             ?? "N",
        isMandatory:        section.is_mandatory          ?? "N",
        isNewLineRequired:  section.is_new_line_required  ?? "Y",
        isAccountRequired:  section.is_account_required   ?? "N",
        isGoLiveReq:        section.is_go_live_req        ?? "N",
        isReadOnly:         section.is_read_only          ?? "N",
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

/** True for a line created in the UI that has not come back from the backend yet
    (backend lines are keyed `val-…` in the GET mapping; new UI rows use generateId()).
    Only such lines may have their TOTAL summed on the front-end. */
export const isNewLine = (v: ValueRow): boolean => !v.id.startsWith("val-");

/* ─────────────────────────── PUT payload builder ────────────────── */
export function buildPutPayload(
  tableData: PivotTableData,
  rawHeader: ApiHeader,
  cfg: AppConfig
): object {
  const appUser = cfg.app_user;
  const toFyKey = (year: number): string =>
    (tableData.columnLabels[year] || `FY${String(year).slice(2)}`).toLowerCase();

  const sections = tableData.groups.map((group, grpIdx) => {
    const isCustomSection = group.isCustom === "Y";
    const lines = group.values.map((value, lineIdx) => {
      const year_values: Record<string, object> = {};
      tableData.years.forEach((y) => {
        year_values[toFyKey(y)] = isCustomSection
          ? { spc_projected_amount: value.yearValues[y] || null, actual: null }
          : {
              spc_projected_amount:  value.yearValues[y] || null,
              ytd_budgeted_forecast: null,
              ytd_actuals:           null,
              variance:              null,
            };
      });
      // Backend lines send the backend total as-is; only new UI lines (no backend total) are summed here.
      const totalAmt = isNewLine(value)
        ? tableData.years.reduce((s, y) => s + (value.yearValues[y] || 0), 0) || null
        : (value.rowTotal || null);
      year_values["total"] = isCustomSection
        ? { spc_projected_amount: totalAmt, actual: null }
        : {
            spc_projected_amount:  totalAmt,
            ytd_budgeted_forecast: null,
            ytd_actuals:           null,
            variance:              null,
          };

      return {
        fin_eval_line_id:    value.lineId    ?? null,
        fin_eval_section_id: value.sectionId ?? group.sectionId ?? null,
        line_type:           value.lineType  || "CUSTOM",
        line_item_name:        value.name,
        line_identifier:       (value.lineIdentifier ?? "FINANCIAL").toUpperCase(),
        is_calculated:         value.isCalculated      ?? "N",
        is_custom:             value.isCustom          ?? "Y",
        is_percentage:       value.isPercentage   ?? "N",
        account:               value.accountId         ?? null,
        target_go_live_date:   value.targetGoLiveDate  ?? null,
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
    proposal_id:               cfg.proposal_id,
    user_email:                appUser,
    display_currency:          rawHeader.display_currency,
    hurdle_rate_percent:       rawHeader.hurdle_rate_percent,
    discount_rate_percent:     rawHeader.discount_rate_percent,
    share_repurchase_percent:  rawHeader.share_repurchase_percent,
    amortisation_period_years: rawHeader.amortisation_period_years,
    date_placed_in_service:    rawHeader.date_placed_in_service,
    performance_metrics:       rawHeader.performance_metrics,
    sections,
  };
}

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

/* ─────────────────────────── Currency exchange rate ─────────────── */
// POST {api_endpoint}/GIS/proposalAuthoring/currencyExchangeRates
// Body: { year_period: "YYYYMM", currency: "<local currency code>" }
// Response: { apiStatus, apiMessage, data: { usd_fbr, ... } }
// usd_fbr means "1 USD = X <local currency>" (e.g. 84.57 for INR).
function currentYearPeriod(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `${now.getFullYear()}${month}`;
}

/** Fetch the live USD → local-currency rate. Returns null if the backend
    has no rate available (caller should fall back to a 1x multiplier). */
export async function getCurrencyExchangeRate(cfg: AppConfig, localCurrency: string): Promise<number | null> {
  const url   = `${cfg.api_endpoint}/GIS/proposalAuthoring/currencyExchangeRates`;

  const res = await authFetch(cfg, url, (token) => ({
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept:         "application/json",
      Authorization:  `Bearer ${token}`,
      user_email:     cfg.app_user,
      role:           cfg.app_roles,
    },
    body: JSON.stringify({ year_period: currentYearPeriod(), currency: localCurrency }),
  }));

  if (!res.ok) {
    const msg = await extractApiError(res, `Failed to load exchange rate (${res.status}).`);
    throw new Error(msg);
  }

  const json = await res.json() as { apiStatus?: string; apiMessage?: string; data?: { usd_fbr?: number } };
  const status = json.apiStatus || "";
  if (status && status !== "S" && status !== "SUCCESS") {
    throw new Error(json.apiMessage || "Failed to load exchange rate.");
  }

  const rate = json.data?.usd_fbr;
  return rate != null && rate > 0 ? Number(rate) : null;
}

/* ─────────────────────────── Account codes ──────────────────────── */
export type AccountCode = {
  account_code: string;
  account_name: string;
};

// Account codes don't change during a page session — cache one request per
// section type (the promise itself, so concurrent callers share it). A failed
// request is evicted so the next dropdown open can retry.
const accountCodesCache = new Map<string, Promise<AccountCode[]>>();

export function getAccountCodes(cfg: AppConfig, sectionType: string): Promise<AccountCode[]> {
  const cached = accountCodesCache.get(sectionType);
  if (cached) return cached;
  const request = fetchAccountCodes(cfg, sectionType);
  accountCodesCache.set(sectionType, request);
  request.catch(() => accountCodesCache.delete(sectionType));
  return request;
}

async function fetchAccountCodes(cfg: AppConfig, sectionType: string): Promise<AccountCode[]> {
  const url   = `${cfg.api_endpoint}/GIS/proposalAuthoring/finEvaluation/accountCategoryCodes?account_category_type=${encodeURIComponent(sectionType)}`;

  //console.log("[account-codes] section_type:", sectionType);
  //console.log("[account-codes] api:", url);

  const res = await authFetch(cfg, url, (token) => ({
    headers: { Accept: "application/json", Authorization: `Bearer ${token}`, user_email: cfg.app_user, role: cfg.app_roles },
  }));

  if (!res.ok) {
    const msg = await extractApiError(res, `Failed to load account codes (${res.status}).`);
    throw new Error(msg);
  }

  const json = await res.json();
  //console.log("[account-codes] response:", json);

  const rows: Record<string, unknown>[] =
    Array.isArray(json)        ? json        :
    Array.isArray(json.items)  ? json.items  :
    Array.isArray(json.data)   ? json.data   :
    Array.isArray(json.rows)   ? json.rows   : [];

  return rows
    .map((r) => ({
      account_code: r.account_code != null ? String(r.account_code) : "",
      account_name: r.account_name != null ? String(r.account_name) : "",
    }))
    .filter((ac) => ac.account_code !== "");
}

/* ─────────────────────────── Network calls ──────────────────────── */
// Identical GETs fired at the same moment (mount + APEX refresh event +
// AppBridge message) share one in-flight request instead of hitting ORDS
// several times. `force` skips sharing — used right after a save, where an
// older in-flight GET would return pre-save data.
const inflightFinancialGets = new Map<string, Promise<{ table: PivotTableData; rawHeader: ApiHeader }>>();

export function getFinancialData(
  cfg: AppConfig,
  opts: { force?: boolean } = {},
): Promise<{ table: PivotTableData; rawHeader: ApiHeader }> {
  const url = buildFinancialUrl(cfg);
  if (!opts.force) {
    const inflight = inflightFinancialGets.get(url);
    if (inflight) return inflight;
  }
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
  //console.log("[getFinancialData] GET", url);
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
  //console.log("[getFinancialData] status:", res.status);
  if (!res.ok) {
    const msg = await extractApiError(res, `Failed to load financial data (${res.status}).`);
    throw new Error(msg);
  }

  // Accept multiple response shapes:
  //   { data: [...] }                  — original ORDS array
  //   { items: [...] }                 — ORDS items array at root
  //   { data: { items: [...] } }       — nested items array
  //   { data: { items: { … } } }       — NEW: single-object items (not an array)
  const raw = await res.json() as Record<string, unknown>;
  //console.log("[getFinancialData] raw keys:", Object.keys(raw));

  // Handle ORDS/APEX error responses that return HTTP 200 with an error body
  // e.g. { "error": "Application not found.", "unsafe": false }
  if (raw.error) {
    throw new Error(String(raw.error));
  }

  const rawStatus = (raw.apiStatus || raw.api_status || "") as string;
  if (rawStatus && rawStatus !== "S" && rawStatus !== "SUCCESS") {
    const rawMsg = (raw.apiMessage || raw.api_message || "") as string;
    throw new Error(rawMsg || "Failed to load financial data.");
  }

  const rawData = raw.data as Record<string, unknown> | undefined;
  const nestedItems = rawData?.items;
  const dataArray: unknown[] =
    Array.isArray(raw.data)                                            ? raw.data as unknown[]     :
    Array.isArray(raw.items)                                           ? raw.items as unknown[]    :
    Array.isArray(nestedItems)                                         ? nestedItems as unknown[]  :
    nestedItems != null && typeof nestedItems === "object"             ? [nestedItems]             :
    [];

  const json: ApiResponse = { data: dataArray as ApiHeader[] };
  //console.log("[getFinancialData] data array length:", dataArray.length, dataArray[0]);

  const result = transformApiData(json);
  //console.log("[getFinancialData] transformApiData result:", result ? `${result.table.groups.length} groups, ${result.table.years.length} years` : "null → using createEmptyTable");

  if (!result) return { table: createEmptyTable(), rawHeader: createEmptyHeader(cfg) };
  return result;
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
  //console.log(`[financial-api] → ${method}`, url, payload);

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

  const apiMsg    = (json as any).apiMessage || json.api_message || text || res.statusText;
  const apiStatus = (json as any).apiStatus  || json.api_status  || "";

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
 * Routing rule:
 *  - First save of a brand-new proposal (GET returned `{data: []}`, so
 *    `rawHeader.fin_eval_header_id` is 0 from createEmptyHeader) → POST
 *  - Every subsequent save                                        → PUT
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
  const payload = buildPutPayload(data, rawHeader, cfg);
  const method: "POST" | "PUT" = rawHeader.fin_eval_header_id ? "PUT" : "POST";
  const response = await sendJson(method, cfg, url, payload);
  return { method, response };
}
