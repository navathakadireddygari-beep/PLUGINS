import React, { useState, useEffect, useMemo, useRef } from "react";
import { useCurrencyFormat } from "@/context/CurrencyFormatContext";
import SpreadsheetCell from "@/components/SpreadsheetCell";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  clampPercent,
  isNoTotalRow,
  isNonFinancialRow,
  isPercentRow,
  type RowIdentity,
} from "@/lib/row-rules";
import { scaleDecimals, type NumberFormatId } from "@/config/formats";
import Toast, { type ToastState } from "@/components/Toast";
import { emitDeleted, emitSaved, onHostRefresh } from "@/lib/app-bridge";
import {
  SpreadsheetProvider,
  type CellPos,
  type SpreadsheetApi,
} from "@/components/spreadsheetContext";
import {
  cellExists,
  focusCell,
  nextNavCell,
  parseClipboardMatrix,
  readClipboard,
  readSelectionTSV,
  writeClipboard,
} from "@/lib/spreadsheet";
import useFinancialEvaluation from "@/hooks/useFinancialEvaluation";
import useSaveFinancialEvaluation from "@/hooks/useSaveFinancialEvaluation";
import useMigrateFinEvalStaging from "@/hooks/useMigrateFinEvalStaging";
import useDeleteFinEvalLine from "@/hooks/useDeleteFinEvalLine";
import useDeleteFinEvalSection from "@/hooks/useDeleteFinEvalSection";
import { useSaveModel } from "@/context/SaveModelContext";
import { DARK_HEADER } from "@/components/strip-styles";
import {
  formatNonFinancial,
  formatNumber,
  isPartialNumberInput,
  nonFinancialPlain,
  parseDisplayInput,
  toLocalDecimal,
  trimNonFinancial,
} from "@/lib/number-format";
import {
  actualsCountOf,
  currentFiscalYear,
  fyNumberOf,
} from "@/lib/fiscal-years";
import { collectGridRows, type NewSectionDraft } from "@/lib/save-collect";
import {
  buildFinancialEvaluationPayload,
  getFileId,
  getProposalId,
  isHostReadonly,
  isProposalStatusReadonly,
  sectionIndexOfKey,
} from "@/api";
import type {
  FinancialEvaluationEdits,
  FinEvalGridRow,
  FinEvalNpvRow,
  NewLineEdit,
  NewSectionEdit,
  ValidationIssue,
} from "@/api";

type Row = {
  id: string;
  label: string;
  bg?: "yellow" | "blue" | undefined;
  values: string[];
  /** Locked row: cells are navigable but not editable. */
  readOnly?: boolean;
  /**
   * Key of the template line this row came from, used to write the row's
   * values back into the save payload. Absent on rows the user added, which
   * the endpoint has no slot for yet and which are therefore not saved.
   */
  apiKey?: string;
  /**
   * Server-side id of the line this row came from (`fin_eval_line_id`). Present
   * only on rows the server already knows about — those are the ones the trash
   * icon can DELETE. Rows added locally have none and are simply dropped from
   * state.
   */
  lineId?: number | null;
  /** Stable server-side row type, for the percentage / tax-rate rules. */
  lineType?: string | null;
  /** Owning section's `section_type` — drives the section subtotal sums. */
  sectionType?: string | null;
  /** Owning section's `section_name`, rendered as the group header bar. */
  sectionName?: string | null;
  /**
   * Identity of the owning SECTION — `s3` for a section the response carried,
   * `new:<id>` for one added on screen. Every grouping decision keys on this
   * rather than on `sectionType`, which two custom sections share.
   */
  sectionKey?: string;
  /** Owning section's server id, when it has one. Null on an added section. */
  sectionId?: number | null;
  /** True when the owning section is the USER's (renameable, deletable). */
  sectionIsCustom?: boolean;
  /**
   * Local id of the section this row was added into THIS SESSION. Present only
   * on rows of a section that has no server identity yet; it is what routes the
   * row into `newSections` on save instead of under the section above it.
   */
  newSectionId?: string;
  /** Owning section's `is_new_line_required` — server-driven add/delete rule. */
  allowsNewLines?: boolean;
  /** Template identifier for the line, same purpose as `lineType`. */
  lineIdentifier?: string | null;
  /** The line's `is_percentage` is "Y": shown unscaled, without FX. */
  isPercentage?: boolean;
  /** True when server computes/owns this row. */
  isCalculated?: boolean;
  /** Mandatory rows should not show delete icon. */
  isMandatory?: boolean;
  /** Non-custom template rows should not show delete icon. */
  isCustom?: boolean;
  /** Server-computed CAGR (`cagr_percent`); shown as "—" when absent. */
  cagrPercent?: number | null;
  /**
   * Always a money row (FX + K/M/B scale), whatever its label says. Set on the
   * NPV block, whose labels carry the discount rate ("NPV @ 10% Discount
   * Rate") — a "%" that would otherwise mark the row as a percentage.
   */
  money?: boolean;
};

// The year columns come from the response's own `fiscalYears` (see `fyKeys`),
// NOT from the calendar. `display_years` says how many of them are projections;
// the rest, at the front, are the actuals. The "N Years" control in the header
// adjusts that split. Anchoring to `new Date()` instead used to shift the whole
// grid whenever the backend's window disagreed with the browser's year.
// The NPV table's three columns (Target standalone / Experian factor / Total)
// are the shape of `m_a_npv_calculation.components`, not a display choice.
const NPV_COLS = 3;

/**
 * Projection columns shown before the response arrives. Replaced by the
 * response's `display_years` the moment it lands — this only covers the gap
 * while the GET is in flight.
 */
const DEFAULT_DISPLAY_YEARS = 6;

// Pad/truncate a values array to `size` slots, so every column the response
// defines is addressable and nothing beyond it is.
const toCapacity = (size: number, values?: string[]): string[] => {
  const out = (values ?? []).slice(0, size);
  while (out.length < size) out.push("");
  return out;
};

const makeRow = (
  size: number,
  label = "",
  bg?: Row["bg"],
  values?: string[],
): Row => ({
  id: String(Math.random()).slice(2),
  label,
  bg,
  values: toCapacity(size, values),
});

// Column index for each "fy26"-style bucket, derived from the ORDER the
// response lists its fiscal years in. Built per load rather than from the
// clock, so a value always lands under its own year.
const colIndexOf = (fiscalYears: string[]): Record<string, number> =>
  Object.fromEntries(fiscalYears.map((fy, i) => [fy, i]));


/**
 * Template line -> grid row. `yearValues` are already stored base values (the
 * service converts them), so they are placed into the row untouched.
 */
// Row ids carry the position as well as the template code so that a code
// repeated across two sections of the same grid still yields unique keys.
const rowFromApi = (
  line: FinEvalGridRow,
  index: number,
  colByFy: Record<string, number>,
  size: number,
): Row => {
  const values = toCapacity(size);
  Object.entries(line.yearValues).forEach(([fy, value]) => {
    const col = colByFy[fy];
    if (col !== undefined) values[col] = value;
  });
  return {
    id: `${line.code}#${index}`,
    label: line.label,
    bg: line.tint,
    values,
    readOnly: line.readOnly,
    isCalculated: line.isCalculated,
    isMandatory: line.isMandatory,
    isCustom: line.isCustom,
    apiKey: line.key,
    lineId: line.lineId,
    lineType: line.lineType,
    lineIdentifier: line.lineIdentifier,
    isPercentage: line.isPercentage,
    sectionType: line.sectionType,
    sectionName: line.sectionName,
    sectionKey: line.sectionKey,
    sectionId: line.sectionId,
    sectionIsCustom: line.sectionIsCustom,
    allowsNewLines: line.allowsNewLines,
    cagrPercent: line.cagrPercent,
  };
};

/** NPV component -> grid row (three fixed columns). */
const npvRowFromApi = (component: FinEvalNpvRow, index: number): Row => ({
  id: `${component.code}#${index}`,
  label: component.label,
  bg: component.tint,
  values: toCapacity(NPV_COLS, component.values),
  readOnly: component.isCalculated,
  isCalculated: component.isCalculated,
  isMandatory: component.isMandatory,
  isCustom: false,
  apiKey: component.key,
  money: true,
});

// The reference renders every table row on white with a faint grey hover
// (.t-Report tbody tr { background: #fff } / tr:hover { #fafbfc }) and defines
// no tinted or striped row backgrounds, so `bg` no longer changes the surface.
/* ─────────────────────────── Column widths ───────────────────────────
 * Every grid is `table-fixed`, which splits the width equally across columns
 * unless it is told otherwise. With no <colgroup> the label column got the same
 * share as a year column, so rows like "Standalone operating cashflow" were
 * ellipsed halfway through while the figure columns sat half empty.
 *
 * The numbers are the reference project's colgroup verbatim (Prod Dev ->
 * Table.tsx): 36 actions / 180 LINE ITEM / 240 ACCOUNT / years at 120 / 140
 * TOTAL, on a table with `minWidth: 700`.
 *
 * The label column is 180 — the reference's LINE ITEM width, nothing added.
 * Prod Dev only reaches a wider label by MERGING the account column into it
 * (`colSpan={group.isAccountRequired !== "Y" ? 2 : 1}`), and that merge is
 * about reclaiming a column M&A never renders in the first place, not about the
 * label needing the room. Long labels are handled the way the reference handles
 * them: ellipsis plus the full text in the cell's `title`.
 */
const LABEL_COL_WIDTH = 180;

/** Row-actions (trash) column — the reference's 36px. */
const ACTION_COL_WIDTH = 36;
/** Year column — the reference's 120px. */
const YEAR_COL_MIN_WIDTH = 120;
/** Trailing summary column — the reference's 140px on its TOTAL column. */
const CAGR_COL_WIDTH = 140;

/**
 * The only lines that show a CAGR value (by `line_item_code`), per the M&A
 * wireframe: Standalone Revenues, Revenue (Total), Total Costs, EBIT, EBITDA.
 */
const CAGR_LINE_CODES = new Set([
  "STANDALONE_REVENUES",
  "REVENUE_TOTAL",
  "COSTS_TOTAL",
  "EBIT",
  "EBITDA",
]);

/**
 * The <colgroup> shared by every year-by-year grid: actions (when the screen is
 * editable), the wide label column, one column per visible year, and optionally
 * the trailing CAGR column.
 */
const GridColgroup: React.FC<{
  showActions: boolean;
  yearCount: number;
  cagr?: boolean;
}> = ({ showActions, yearCount, cagr = false }) => (
  <colgroup>
    {showActions && <col style={{ width: ACTION_COL_WIDTH }} />}
    <col style={{ width: LABEL_COL_WIDTH }} />
    {Array.from({ length: yearCount }, (_, i) => (
      <col key={i} style={{ minWidth: YEAR_COL_MIN_WIDTH }} />
    ))}
    {cagr && <col style={{ width: CAGR_COL_WIDTH }} />}
  </colgroup>
);

/** The strings the percentage / tax-rate rules match a row on. */
const identityOf = (row: Row): RowIdentity => ({
  lineIdentifier: row.lineIdentifier,
  lineType: row.lineType,
  name: row.money ? undefined : row.label,
  // A money row (NPV) is never a percentage.
  isPercentage: row.money ? false : row.isPercentage,
});

/**
 * `lineIdentifier` for a line the user adds to `section`. A user-added (custom)
 * section holds counts and metrics, so its lines are NON_FINANCIAL from the
 * start and display / edit / save that way before the first save too. Lines
 * added to a template section keep no identifier (saved as FINANCIAL).
 */
const newRowIdentifier = (section: Row): string | undefined =>
  // `sectionIsCustom` already covers a saved section typed "CUSTOM".
  section.sectionIsCustom || section.newSectionId ? "NON_FINANCIAL" : undefined;

/* ───────────────────── Row styling (Prod Dev parity) ─────────────────
 * The reference renders a CALCULATED line as a grey band with bold near-black
 * text, and an EDITABLE line on white. Transcribed from Prod Dev's
 * `renderCalcRow` / `renderEditable`:
 *
 *   calc row   <tr background #f3f4f6>
 *              label  8px 12px · 12px · 700 · #111
 *              value  8px 12px · 13px · 700 · #111  (negatives #DC2626)
 *   edit row   <tr white>
 *              label  4px 12px · 12px · 700 template / 400 custom · #1f2937
 *              value  4px 12px · 13px · 400 · #1f2937  (negatives #DC2626)
 *   both       td 40px tall, 1px #e5e7eb rules
 *
 * MA previously greyed the calculated CELLS but left the row white and rendered
 * the calculated LABEL in #6b7280, so a computed line read as a disabled input
 * rather than as a figure the system owns.
 */
/**
 * A row is LOCKED when the user cannot type into it — either the server owns
 * the figure (`is_calculated`), the line itself is flagged read-only, or the
 * whole screen is view-only.
 *
 * This is the single predicate behind BOTH visible rules: a locked row is
 * greyed out, and a locked row carries no delete icon. Deriving them from one
 * function is what keeps them from disagreeing — the state where a row looks
 * editable but offers no delete, or looks locked but offers one, cannot occur.
 */
const isRowLocked = (row: Row, isReadonly: boolean): boolean =>
  isReadonly || !!row.isCalculated || !!row.readOnly;

/**
 * Surface for a locked row: #f3f4f6, as in Prod Dev. Applied to the whole
 * `<tr>` so the label column and the figures beside it are one continuous
 * block (see SpreadsheetCell, whose resting state is transparent so this shows
 * through). Rows have no hover colour — Prod Dev has none.
 *
 * Written as a literal, never interpolated: Tailwind generates utilities by
 * scanning source TEXT, so a `bg-[${...}]` built at runtime produces no class
 * at all and the row silently renders unpainted.
 */
const rowBgClass = (locked: boolean): string =>
  locked ? "mna:bg-[#f3f4f6]" : "mna:bg-white";

/**
 * Label cell text. Bold near-black marks a COMPUTED line specifically — not
 * merely a locked one — so a view-only screen still reads as inputs and
 * derived figures rather than one undifferentiated grey slab.
 */
const labelTextClass = (isCalculated: boolean | undefined): string =>
  isCalculated
    ? "mna:text-[12px] mna:font-bold mna:text-[#111]"
    : "mna:text-[12px] mna:font-normal mna:text-[#1f2937]";

/** Template (non-custom) line names are bold #111827, as in Prod Dev. */
const TEMPLATE_LABEL_CLASS = "mna:text-[12px] mna:font-bold mna:text-[#111827]";

/**
 * The divider between the ACTUALS block and the PROJECTIONS block — a 2px
 * #4b5563 right border, defined as `.mna_partition` in globals.css.
 *
 * A class rather than an inline style: every utility is `!important` (so the
 * host page's global CSS cannot override the widget), and an `!important`
 * `border-r` would beat an inline border. `.mna_partition` is element-qualified
 * so it out-ranks the cell's own `border-r` / `border-[...]` classes.
 */
const PARTITION_CLASS = "mna_partition";

/** Right-hand partition on the last ACTUALS column, else nothing. */
const partitionClass = (col: number, actualsCount: number): string =>
  actualsCount > 0 && col === actualsCount - 1 ? ` ${PARTITION_CLASS}` : "";

/** Flash on the target of a validation-error click, defined in globals.css. */
const FLASH_CLASS = "mna_flash";
/** Ring-only flash for a dark section bar, where the fill would hide its white text. */
const RING_CLASS = "mna_ring";

/**
 * Which panel a template section the upload is MISSING belongs in, keyed by
 * its tokenised name ("Total Costs" -> "TOTALCOSTS"). The backend names the
 * section, not its type, so this is by name; anything unlisted is one of the
 * Combined Operating Results sections (Revenue, Total Costs, Returns
 * Analysis), which is where the template keeps every other year-based section.
 */
const MISSING_SECTION_GRID: Record<string, "con" | "cor" | "fcf" | "ptr" | "npv"> = {
  CONSIDERATION: "con",
  COMBINEDFREECASHFLOWS: "fcf",
  FREECASHFLOWS: "fcf",
  POSTTAXRETURN: "ptr",
  POSTTAXRETURNS: "ptr",
  NPVCALCULATION: "npv",
};

const gridOfMissing = (name: string) => MISSING_SECTION_GRID[tok(name)] ?? "cor";

/* ─────────────────── Which rows can be added / deleted ───────────────
 * Per SECTION, not per table, because the first grid renders three sections
 * back to back (Revenue, Costs, Returns Analysis) with different rules:
 *
 *   REVENUE                   input lines deletable · "+ Add Row" beneath
 *   COSTS                     input lines deletable · "+ Add Row" beneath
 *   RETURNS_ANALYSIS          all computed — no delete, no add
 *   COMBINED_FREE_CASH_FLOWS  input lines deletable · "+ Add Row" beneath
 *   POST_TAX_RETURN           no delete, no add
 *   (NPV block)               no delete, no add
 */
const tok = (s: string | null | undefined): string =>
  (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * The section a row belongs to, as one comparable string.
 *
 * Grouping used to compare `sectionType`, which works only while every section
 * has a distinct one. It stops working the moment the screen can ADD sections:
 * two of those both carry "CUSTOM" and would be drawn, collapsed and saved as a
 * single merged block. `sectionKey` is unique per section — `s3` by position in
 * the payload, `new:<id>` before the section has been saved — and the
 * `section_type` fall-back only covers rows built before this field existed.
 */
const sectionKeyOf = (row: Row): string =>
  row.sectionKey ?? `type:${tok(row.sectionType)}`;

/**
 * Whether `row`'s section is NON-FINANCIAL: every editable (non-calculated)
 * line in it is NON_FINANCIAL. With no editable line left it follows
 * `newRowIdentifier`, so a user-added section stays non-financial even once
 * emptied, while an all-calculated template block (Returns Analysis) does not.
 */
const isNonFinancialSection = (rows: Row[], row: Row): boolean => {
  const key = sectionKeyOf(row);
  const editable = rows.filter(
    (r) => sectionKeyOf(r) === key && !r.isCalculated,
  );
  if (editable.length === 0) return newRowIdentifier(row) === "NON_FINANCIAL";
  return editable.every((r) => isNonFinancialRow(identityOf(r)));
};

/**
 * Ids of the rows a grid does NOT render: the calculated (total) lines of a
 * non-financial section, which shows no totals at all. They stay in state —
 * so row indices, navigation and the save payload are untouched — and are only
 * skipped when drawing, copying and pasting.
 */
const hiddenTotalIds = (rows: Row[]): Set<string> =>
  new Set(
    rows
      .filter((r) => r.isCalculated && isNonFinancialSection(rows, r))
      .map((r) => r.id),
  );

const SECTIONS_ALLOWING_ROWS: ReadonlySet<string> = new Set([
  "REVENUE",
  "COSTS",
  "COMBINEDFREECASHFLOWS",
]);

/**
 * True when this row's section may gain and lose lines.
 *
 * The SERVER's `is_new_line_required` is the authority — it already says "Y" on
 * Revenue and Costs and "N" on Returns Analysis, and the reference gates on
 * exactly that flag. The section-name list is only a fallback for payloads that
 * omit it (an unsaved template), so the screen still behaves sensibly rather
 * than offering "+ Add Row" on every computed block.
 */
const rowAllowsRows = (row: Row): boolean =>
  row.allowsNewLines ?? SECTIONS_ALLOWING_ROWS.has(tok(row.sectionType));

/**
 * Whether the trash icon shows for a row.
 *
 *  1. A CALCULATED line is never deletable, whatever its section says. The
 *     server owns it, the grid renders it as a read-only figure, and offering
 *     to remove a cell the user cannot even type into reads as broken.
 *  2. Its SECTION must be one that takes lines at all (Revenue, Costs, Combined
 *     Free Cash Flows). Returns Analysis, Post Tax Return and the NPV block are
 *     computed blocks and never show the icon.
 *  3. A TEMPLATE line (`is_custom: "N"`) is never deletable — only lines the
 *     user added. Same rule as Prod Dev (`value.isCustom !== "N"`).
 *     `isCustom` is `false` only for lines the response marks "N"; rows added
 *     on screen leave it unset, so they keep the icon.
 */
const canDeleteRow = (row: Row, isReadonly: boolean): boolean =>
  !isRowLocked(row, isReadonly) && rowAllowsRows(row) && row.isCustom !== false;

/** Most decimals a Key Input accepts while typing (WACC 10.875 must fit). */
const KEY_INPUT_DECIMALS = 4;

/**
 * Key Inputs that may legitimately go below zero. A terminal growth rate can be
 * negative; WACC / discount and tax rates cannot.
 */
const keyInputAllowsNegative = (code: string): boolean => /GROWTH/i.test(code);

/**
 * A percentage input for the Key Inputs panel, built the way Prod Dev builds
 * its grid cells (`editingCell`):
 *
 *   not focused   the stored value, formatted in the active number format
 *   on focus      a local raw-string draft is seeded from the stored value
 *   typing        the draft changes only if the new text is a valid partial
 *                 number (digits, one decimal separator of the active format,
 *                 a leading "-" where the input allows negatives, magnitude
 *                 <= 100); anything else is REJECTED, never rewritten, so the
 *                 caret stays where it was
 *   blur / Enter  the draft is parsed and committed once (an untouched draft
 *                 is not committed at all)
 *   Escape        the draft is dropped and the stored value comes back
 *
 * The old input was fully controlled and pushed every keystroke through a
 * sanitiser that stripped "-" and ",", force-replaced anything over 100 with
 * "100" and reset the caret — and because each keystroke was a commit, a
 * background refetch landing mid-edit overwrote what was being typed. The
 * draft lives here, so a refetch only changes what shows once the field is
 * left.
 *
 * `onValueChange` receives a canonical string ("10.5", "-2", "" for cleared).
 */
const PercentInput: React.FC<{
  value: string;
  onValueChange: (value: string) => void;
  numberFormat: NumberFormatId;
  allowNegative?: boolean;
  /** View-only mode: the value is shown on the locked surface, not editable. */
  readOnly?: boolean;
  /** Target for validation-error navigation. */
  inputCode?: string;
}> = ({
  value,
  onValueChange,
  numberFormat,
  allowNegative = false,
  readOnly = false,
  inputCode,
}) => {
  const [draft, setDraft] = useState<string | null>(null);
  const seedRef = useRef<string>("");

  const canonical = (() => {
    const n = Number(value);
    return value.trim() === "" || !Number.isFinite(n) ? "" : nonFinancialPlain(n);
  })();
  const shown =
    canonical === "" ? "" : formatNonFinancial(Number(canonical), numberFormat);

  const commit = () => {
    if (draft === null) return;
    const text = draft;
    setDraft(null);
    if (text === seedRef.current) return; // untouched — keep the stored value
    const parsed = parseDisplayInput(text, numberFormat);
    if (parsed.value === null) {
      onValueChange("");
      return;
    }
    const bounded = Math.min(
      100,
      Math.max(allowNegative ? -100 : 0, parsed.value),
    );
    onValueChange(nonFinancialPlain(bounded));
  };

  const negative =
    draft !== null ? /^-.*[1-9]/.test(draft) : canonical !== "" && Number(canonical) < 0;
  const surface = readOnly
    ? "mna:cursor-default mna:bg-[#f3f4f6] mna:text-[#6b7280]"
    : `mna:bg-transparent ${negative ? "mna:text-[#DC2626]" : "mna:text-[#1f2937]"}`;

  return (
    <input
      type="text"
      readOnly={readOnly}
      data-key-input-field={inputCode}
      className={`mna:w-20 mna:text-right mna:text-[13px] mna:outline-none ${surface}`}
      value={draft ?? shown}
      placeholder="—"
      inputMode="decimal"
      onFocus={() => {
        if (readOnly) return;
        const seed = toLocalDecimal(canonical, numberFormat);
        seedRef.current = seed;
        setDraft(seed);
      }}
      onChange={(e) => {
        if (readOnly || draft === null) return;
        const next = e.target.value;
        // Deleting is always allowed (a stored value with more decimals than
        // the typing rule permits must still be editable).
        const deleting =
          next.length < draft.length && /^-?[0-9.,]*$/.test(next);
        if (
          !deleting &&
          !isPartialNumberInput(next, numberFormat, {
            allowNegative,
            maxDecimals: KEY_INPUT_DECIMALS,
            maxAbs: 100,
          })
        ) {
          return; // reject the keystroke
        }
        setDraft(next);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur(); // onBlur commits
        } else if (e.key === "Escape") {
          // Cancel: back to the seed, which blur will not commit.
          e.preventDefault();
          if (draft !== null) setDraft(seedRef.current);
        }
      }}
    />
  );
};

const Table: React.FC = () => {
  // Projection columns currently shown, and how many leading fiscal years the
  // response treats as actuals. Both start at 0 — unknown until the GET lands —
  // and are derived from `fiscalYears` + `display_years`, never hardcoded.
  const [years, setYears] = useState<number>(DEFAULT_DISPLAY_YEARS);
  const [actualsCount, setActualsCount] = useState<number>(0);
  // Fiscal-year buckets for the loaded evaluation, in order (e.g. fy24..fy33).
  // Empty until the response lands — the grid has no columns before then.
  const [fyKeys, setFyKeys] = useState<string[]>([]);
  /** Sections the user has collapsed, keyed `${gridId}:${sectionKey}`. */
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(
    () => new Set(),
  );
  /**
   * Whole GRIDS the user has collapsed, by grid id.
   *
   * Combined Free Cash Flows, Post Tax Return and the NPV block each render a
   * single section, so a header bar inside them would only repeat the title
   * above it — their title bar IS the collapse control. Combined Operating
   * Results is deliberately absent: it already collapses per section (Revenue,
   * Total Costs, Returns Analysis), and a second control over the top of those
   * would leave two different things called "collapsed".
   */
  const [collapsedPanels, setCollapsedPanels] = useState<Set<string>>(
    () => new Set(),
  );
  /**
   * Collapse key of a section to scroll to once it has rendered. Set when a
   * section is added: it lands at the BOTTOM of the first grid, which on a
   * populated evaluation is well below the fold.
   */
  const [pendingScroll, setPendingScroll] = useState<string | null>(null);

  // Global currency / FX / scale state + shared formatters (single source of
  // truth — the primary controls live in the Header). This component only reads
  // the shared formatters; it no longer renders a duplicate currency toolbar.
  const {
    currency,
    fxRateNumber,
    fxRateKnown,
    formatBaseToDisplayed,
    formatBaseToEditable,
    parseDisplayedToBase,
    numberFormat,
    scale,
    setProposalCurrencies,
  } = useCurrencyFormat();

  // Transient success/error notice, and the pending delete awaiting
  // confirmation — both ported from the reference project.
  const [toast, setToast] = useState<ToastState>(null);
  const [confirmDelete, setConfirmDelete] = useState<{
    name: string;
    run: () => void;
  } | null>(null);
  /**
   * Lines already DELETED on the server this session.
   *
   * The PUT is assembled by echoing back what the last GET returned, and that
   * response still contains the deleted row — so without this list the next
   * save sends it straight back and it reappears on the following reload.
   * Cleared whenever a fresh response lands, because by then the server's own
   * answer no longer contains them.
   */
  const [deletedLineIds, setDeletedLineIds] = useState<number[]>([]);
  /** Same, for whole sections removed through the delete endpoint. */
  const [deletedSectionIds, setDeletedSectionIds] = useState<number[]>([]);

  // Every grid starts EMPTY and is filled from the GET response. There is no
  // seed data: invented rows are indistinguishable from the proposal's own once
  // rendered, so a failed load must show nothing rather than a plausible
  // fiction. Section -> grid routing lives in SECTION_GRID (api/financial-api).
  /** Consideration (Cash / Deferred / Contingent) — its own panel beside Key Inputs. */
  const [conRows, setConRows] = useState<Row[]>([]);
  /** Fiscal-year buckets the Consideration lines carry — its column set. */
  const [conFyKeys, setConFyKeys] = useState<string[]>([]);
  const [corRows, setCorRows] = useState<Row[]>([]);
  const [fcfRows, setFcfRows] = useState<Row[]>([]);
  const [ptrRows, setPtrRows] = useState<Row[]>([]);
  const [npvRows, setNpvRows] = useState<Row[]>([]);
  /**
   * Sections the USER added, rendered as their own block below the NPV table.
   *
   * Deliberately NOT part of `corRows`. An added section is not part of
   * Combined Operating Results — it feeds none of its subtotals and belongs to
   * none of its sections — and holding it there put it between Returns Analysis
   * and the cash-flow tables, which is neither where it was asked for nor where
   * the payload's `display_order` brings it back.
   */
  const [cusRows, setCusRows] = useState<Row[]>([]);

  // Key Inputs come wholesale from `m_a_key_inputs.inputs` — labels included,
  // so the panel reflects whatever the template defines rather than a list
  // hardcoded here.
  type KeyInput = { code: string; label: string; value: string };
  const [keyInputs, setKeyInputs] = useState<KeyInput[]>([]);

  const setKeyInputValue = (code: string, value: string) =>
    setKeyInputs((prev) =>
      prev.map((k) => (k.code === code ? { ...k, value } : k)),
    );

  // Column layout comes from the response's own fiscal years. `display_years`
  // says how many of them are PROJECTIONS; whatever precedes them are the
  // actuals. Deriving it this way means the grid spans exactly the years the
  // backend stores — no invented leading column, no trailing year left
  // unreachable.
  const fyLabel = (i: number): string => (fyKeys[i] ?? "").toUpperCase();
  // The +/- control can only reach years the response actually carries: one
  // projection at minimum, and at most every fiscal year after the actuals.
  // Going past that would need a column the payload has no bucket for.

  const visibleCols = Math.min(fyKeys.length, actualsCount + years);
  const allYearIdx = Array.from({ length: visibleCols }, (_, i) => i);
  const projYearIdx = allYearIdx.slice(actualsCount); // projection-only
  /**
   * Consideration columns: the fiscal years its own lines carry (e.g. fy26-fy29),
   * not the full grid — starting at the CURRENT fiscal year. Consideration has
   * no actuals, so years before the current one are never shown, and the grid
   * draws no actuals/projections partition. Falls back to the first three years
   * from the current one when the response sends no Consideration buckets.
   */
  const conYearIdx = (() => {
    const currentFy = currentFiscalYear();
    const fromCurrent = (i: number) => {
      const fy = fyNumberOf(fyKeys[i] ?? "");
      return fy === null || fy >= currentFy;
    };
    const idx = conFyKeys
      .map((fy) => fyKeys.indexOf(fy))
      .filter((i) => i >= 0 && fromCurrent(i))
      .sort((a, b) => a - b);
    return idx.length > 0 ? idx : allYearIdx.filter(fromCurrent).slice(0, 3);
  })();
  /**
   * Projection columns actually on screen. This — not the raw `years` state —
   * is what the stepper reports and what "-" is gated on, so the number in the
   * box always equals the columns to the right of the partition.
   *
   * They can differ: `years` starts from the response's `display_years`, which
   * is computed against the BACKEND's actuals split. Ours puts the current
   * fiscal year on the actuals side, so the two can disagree by a column, and
   * that slack used to swallow the first press of "-".
   */
  /**
   * Grid column index of the trailing CAGR cell: one past every fiscal-year
   * bucket, so it can never collide with a real value slot (see the cell
   * itself for why that matters).
   */
  const cagrCol = fyKeys.length;
  /**
   * Span of the ACTUALS banner, in columns that actually EXIST.
   *
   * `years` is what the +/- control asks for and `actualsCount` what the
   * response reports; the grid renders `visibleCols`, which is the smaller of
   * the two against the response's own fiscal years. Spanning the banners by
   * the requested counts instead let the header claim columns the body never
   * rendered - while the GET was still in flight that was six phantom
   * projection columns, which pushed the rowSpan'd CAGR header clean off the
   * end of the table and left the column looking unbounded.
   *
   * A zero colSpan is not "no columns" in HTML - it means "to the end of the
   * column group" - so the banner is omitted entirely when there are no
   * actuals rather than rendered empty.
   */
  const actualsColSpan = Math.min(actualsCount, allYearIdx.length);

  // Every figure on screen is the server's: calculated lines, the NPV block
  // and CAGR all come from the staging GET (the backend recalculates on
  // validate / save and the forced reload brings the new numbers back).
  // Nothing is recomputed locally - an edit changes only the cell that was
  // edited.

  // ----- template load -----
  // The grids are empty until this resolves; every row on screen comes from the
  // response. Values from the service are already in stored base units, so they
  // are placed as-is. A failed fetch leaves the grids empty and surfaces the
  // error (see the loadError effect below).
  const {
    data: template,
    loading,
    error: loadError,
    reload,
  } = useFinancialEvaluation();

  // The host APEX page can ask the widget to re-fetch after it changed
  // something the evaluation depends on.
  //
  // SILENT. The widget emits `tool:fin_eval_saved` / `tool:fin_eval_deleted`,
  // and a host wired to answer those with a refresh turns every save and every
  // delete into a spinner and a blank grid. There are already numbers on
  // screen; swapping them for the server's when they arrive is the whole point
  // of the reference's "silent re-fetch".
  useEffect(() => onHostRefresh(() => reload(true)), [reload]);

  // View-only mode. Mirrors the reference project: a host-declared read-only
  // flag locks the screen outright, and otherwise the proposal's own workflow
  // status decides — once it has left drafting, the numbers are frozen.
  const isReadonly =
    isHostReadonly() || isProposalStatusReadonly(template?.proposalStatus);

  useEffect(() => {
    if (!template) return;
    const colByFy = colIndexOf(template.fiscalYears);
    const size = template.fiscalYears.length;
    setFyKeys(template.fiscalYears);
    // PROJECTIONS come from the response's `display_years` — that one number
    // drives both the PROJECTIONS banner and the "N Years" stepper, so the two
    // can never disagree.
    // Clamped to the projections our own actuals split leaves room for. The
    // response computes `display_years` against ITS split, which puts the
    // current fiscal year on the projections side; ours does not, so the raw
    // value can overshoot the buckets available and is not what gets rendered.
    const actuals = actualsCountOf(template.fiscalYears);
    setYears(
      Math.max(1, Math.min(template.displayYears ?? size, size - actuals)),
    );
    // ACTUALS are the fiscal years BEFORE the current one — the reported window
    // is "current financial year − 3", i.e. FY23/24/25 against a current FY26.
    // Derived from the response's own buckets rather than assumed to be
    // "whatever display_years does not cover": those two are independent facts,
    // and subtracting one from the other silently relabelled a projection as an
    // actual whenever the response carried more years than it displayed.
    setActualsCount(actuals);
    setConRows(template.con.map((l, i) => rowFromApi(l, i, colByFy, size)));
    setConFyKeys([
      ...new Set(template.con.flatMap((l) => Object.keys(l.yearValues))),
    ]);
    const cor = template.cor.map((l, i) => rowFromApi(l, i, colByFy, size));
    const fcf = template.fcf.map((l, i) => rowFromApi(l, i, colByFy, size));
    const ptr = template.ptr.map((l, i) => rowFromApi(l, i, colByFy, size));
    setCorRows(cor);
    setFcfRows(fcf);
    setPtrRows(ptr);
    setCusRows(template.cus.map((l, i) => rowFromApi(l, i, colByFy, size)));
    setNpvRows(template.npv.map(npvRowFromApi));
    // Always take the response's Key Inputs, even when it has none. The old
    // `length > 0` guard left the hardcoded seed values (WACC 10, Terminal
    // growth 4, Discount 10, Tax 27) on screen for any proposal the endpoint
    // returns `m_a_key_inputs: null` for — invented numbers presented as the
    // proposal's own, the same failure mode as the USD currency default.
    setKeyInputs(template.keyInputs);
    // The response no longer carries the deleted lines or sections, so both
    // lists have done their job. Holding on to them would filter ids the server
    // may later reuse.
    setDeletedLineIds([]);
    setDeletedSectionIds([]);
    // Rows for the added sections came back from the server with real ids and
    // are rebuilt above, so nothing is left pointing at the local block.
    setPendingScroll(null);
    // The template also fixes the column count, so drop any stale selection.
    setSelection(null);

    // Hand the proposal's local currency to the shared context; it derives the
    // toggle options, decides whether the FX strip is shown at all, and fetches
    // the live rate — skipping the call entirely for USD-only proposals.
    setProposalCurrencies(
      template.localCurrency,
      template.displayCurrency,
      template.exchangeRate,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [template]);

  /**
   * Bring a newly added section into view.
   *
   * It lands below the NPV table, i.e. at the very bottom of a screen or two
   * of grids — without this the button looks like it did nothing.
   * `scrollMarginTop` clears the host page's sticky navbar, the same 80px the
   * reference uses.
   *
   * Depends on `cusRows` so it runs on the commit that actually put the bar in
   * the DOM, not on the render before it.
   */
  useEffect(() => {
    if (!pendingScroll) return;
    const el = document.querySelector<HTMLElement>(
      `[data-section-key="${pendingScroll}"]`,
    );
    if (el) {
      el.style.scrollMarginTop = "80px";
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      // Straight into the name field: an unnamed section is not saved, so
      // naming it is the very next thing to do.
      el.querySelector("input")?.focus();
    }
    setPendingScroll(null);
  }, [pendingScroll, cusRows]);

  // ----- template save -----
  // The endpoint round-trips the whole evaluation, so the payload is the
  // loaded template with this screen's edits applied (see
  // buildFinancialEvaluationPayload). Rows the user added locally carry no
  // template key and are skipped — the payload has no slot for them.
  const {
    save,
    saving,
    error: saveError,
    saved,
    message: validateMessage,
  } = useSaveFinancialEvaluation();
  const {
    migrate,
    migrating,
    error: migrateError,
    clearError: clearMigrateError,
  } = useMigrateFinEvalStaging();
  const {
    remove: deleteLine,
    error: deleteError,
    clearError: clearDeleteError,
  } = useDeleteFinEvalLine();
  const {
    remove: deleteSection,
    error: deleteSectionError,
    clearError: clearDeleteSectionError,
  } = useDeleteFinEvalSection();

  /**
   * Grid rows -> save payload, via the extracted (and directly tested) helper
   * in lib/save-collect. This is where a row the user added either reaches the
   * PUT or is silently dropped, so it does not live inline in the component.
   */
  const collectRows = (
    rows: Row[],
    cols: number[],
    into: Record<string, Record<string, string>>,
    added: NewLineEdit[],
    newSections?: Record<string, NewSectionDraft>,
  ) =>
    collectGridRows(
      rows,
      cols,
      fyKeys,
      sectionIndexOfKey,
      into,
      added,
      newSections,
    );

  // Validate: PUT the screen's edits to finEvaluationStaging/{file_id} so the
  // backend re-runs validation, then re-fetch the refreshed error messages.
  // Extracted from `onSave` so "Save Model" can stage the same edits before
  // migrating (see `onMigrate`) without duplicating this assembly.
  const buildEdits = (): FinancialEvaluationEdits | null => {
    if (!getFileId()) {
      setToast({
        kind: "error",
        message: "Cannot validate — File ID is required.",
      });
      return null;
    }
    return assembleEdits();
  };

  /** The screen's state as payload edits. Pure: no toasts, no state. */
  const assembleEdits = (): FinancialEvaluationEdits => {
    const yearValues: Record<string, Record<string, string>> = {};
    const newLines: NewLineEdit[] = [];
    // Sections the user added this session, gathered by their local id. Only
    // the first grid can hold them, but every grid is passed the accumulator so
    // a row can never be silently dropped for being in the "wrong" one.
    const sectionDrafts: Record<string, NewSectionDraft> = {};
    // Consideration is never calculated, so its state IS what is on screen.
    collectRows(conRows, conYearIdx, yearValues, newLines, sectionDrafts);
    // Calculated lines go out as loaded (last-fetched backend values); the
    // server recomputes them on validate / save.
    collectRows(corRows, allYearIdx, yearValues, newLines, sectionDrafts);
    collectRows(fcfRows, allYearIdx, yearValues, newLines, sectionDrafts);
    // Post Tax Return only renders the projection columns.
    collectRows(ptrRows, projYearIdx, yearValues, newLines, sectionDrafts);
    // The user's own block.
    collectRows(cusRows, allYearIdx, yearValues, newLines, sectionDrafts);

    const newSections: NewSectionEdit[] = Object.entries(sectionDrafts).map(
      ([id, draft]) => ({ id, name: draft.name, lines: draft.lines }),
    );

    // Names of the CUSTOM sections already on the server, so a rename reaches
    // the PUT. Template sections are the backend's and are never sent.
    const sectionNames: Record<string, string> = {};
    cusRows.forEach((row) => {
      if (!row.sectionIsCustom || !row.apiKey) return;
      const index = sectionIndexOfKey(row.apiKey);
      if (index !== null) sectionNames[String(index)] = row.sectionName ?? "";
    });

    // Line names as on screen, for every line the server already knows about,
    // so a renamed — or cleared — label reaches the PUT instead of the builder
    // echoing the name from the GET.
    const lineNames: Record<string, string> = {};
    [conRows, corRows, fcfRows, ptrRows, cusRows].forEach((rows) =>
      rows.forEach((row) => {
        if (row.apiKey && typeof row.label === "string") lineNames[row.apiKey] = row.label;
      }),
    );

    const npv: Record<string, [string, string, string]> = {};
    const npvNames: Record<string, string> = {};
    // The NPV components as loaded from the server (the backend recomputes
    // them on validate / save; nothing is previewed locally).
    npvRows.forEach((row) => {
      if (!row.apiKey) return;
      npv[row.apiKey] = [
        row.values[0] ?? "",
        row.values[1] ?? "",
        row.values[2] ?? "",
      ];
      if (typeof row.label === "string") npvNames[row.apiKey] = row.label;
    });

    const edits: FinancialEvaluationEdits = {
      yearValues,
      lineNames,
      npv,
      npvNames,
      keyInputs: Object.fromEntries(keyInputs.map((k) => [k.code, k.value])),
      newLines,
      newSections,
      sectionNames,
      // Undefined (not null) when the proposal never stated a currency, so the
      // payload builder echoes back `raw.display_currency` instead of writing
      // a guess into the saved proposal.
      displayCurrency: currency ?? undefined,
      // Only write a rate we actually have. Sending the pinned placeholder here
      // silently overwrote the proposal's stored `exchange_rate` on every save.
      exchangeRate: fxRateKnown ? fxRateNumber : undefined,
      displayYears: years,
      deletedLineIds,
      deletedSectionIds,
    };

    return edits;
  };

  /* ── Validate → Save Model gating (Prod Dev parity) ────────────────
   * Save Model is enabled only while the data on screen is EXACTLY what the
   * last clean validate sent: the Validate PUT succeeded AND the re-fetch that
   * followed came back with zero issues. While that holds, Validate is
   * disabled (there is nothing new to validate); any edit — a cell, a label, an
   * added or deleted row, a Key Input — changes the snapshot, which re-enables
   * Validate and locks Save Model again.
   *
   * The snapshot is the payload the Validate PUT is built from, serialised.
   * Pure VIEW settings are left out of it — the display currency, the FX rate
   * shown and the number of projection years on screen — so switching those
   * does not force a re-validate.
   */
  const currentSnapshot = useMemo(
    () =>
      template?.raw
        ? JSON.stringify(
            buildFinancialEvaluationPayload(template.raw, {
              ...assembleEdits(),
              displayCurrency: undefined,
              exchangeRate: undefined,
              displayYears: undefined,
            }),
          )
        : null,
    // assembleEdits reads exactly these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      template,
      conRows,
      corRows,
      fcfRows,
      ptrRows,
      cusRows,
      npvRows,
      keyInputs,
      deletedLineIds,
      deletedSectionIds,
      fyKeys,
      conFyKeys,
      actualsCount,
      years,
    ],
  );
  /** Snapshot of the last clean validate; null = not validated. */
  const [validatedSnapshot, setValidatedSnapshot] = useState<string | null>(
    null,
  );
  /**
   * Set when a clean re-fetch lands. The snapshot is taken on the NEXT render,
   * once the grids have been rebuilt from that response — taking it in the
   * same effect would capture the rows from before the re-fetch.
   */
  const [captureSnapshot, setCaptureSnapshot] = useState(false);
  useEffect(() => {
    if (!captureSnapshot || currentSnapshot === null) return;
    setValidatedSnapshot(currentSnapshot);
    setCaptureSnapshot(false);
  }, [captureSnapshot, currentSnapshot]);

  /** Typing in any editable field un-validates right away (see the root wrapper). */
  const onAnyInput = (e: React.FormEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest?.("[data-no-revalidate]")) return;
    if ((target as HTMLInputElement).readOnly) return;
    setValidatedSnapshot(null);
  };

  const onSave = () => {
    if (!template?.raw) return;
    const edits = buildEdits();
    if (!edits) return;
    // A new attempt: whatever was validated before no longer counts, and the
    // header should stop showing failures from earlier actions.
    setValidatedSnapshot(null);
    setCaptureSnapshot(false);
    reportIssuesRef.current = null;
    clearDeleteError();
    clearDeleteSectionError();
    clearMigrateError();
    void save(template.raw, edits);
  };

  // The header owns the only save control ("Save Model"), so hand it this
  // screen's save handler and keep it informed of the request's state. The
  // handler is re-registered whenever it changes, since it closes over the
  // current edits.
  const { registerSave, publishStatus } = useSaveModel();

  // Re-registered every render because `onSave` closes over the current edits.
  // Safe without a dependency array only because registerSave sets no state.
  useEffect(() => {
    registerSave(template?.raw ? onSave : null);
  });
  useEffect(() => () => registerSave(null), [registerSave]);

  // Save Model: migrate staging → proposal (POST finEvalStagingMigrate). Like
  // Prod Dev's own Save Model, it sends no body — Validate is what pushes
  // edits into staging — so it needs a proposal to migrate into and a file
  // to read. The header keeps it disabled while validation issues remain.
  const onMigrate = async () => {
    // Same rule the header's button follows, enforced here too so nothing
    // that reaches the handler can migrate unvalidated (or since-edited) data.
    if (!validated) {
      setToast({
        kind: "error",
        message: "Please validate the data successfully before saving the model.",
      });
      return;
    }
    if (!getProposalId() && !template?.raw?.proposal_id) {
      setToast({
        kind: "error",
        message:
          "Cannot save — Proposal ID is required. Please create a Proposal and click Save Model.",
      });
      return;
    }
    if (!getFileId()) {
      setToast({
        kind: "error",
        message: "Cannot save — no file_id available for this proposal.",
      });
      return;
    }
    clearDeleteError();
    clearDeleteSectionError();
    const result = await migrate();
    if (!result) return;
    setToast({
      kind: "success",
      message: result.message || "Financial evaluation saved successfully.",
    });
    emitSaved();
    // Forced, so it can't share a GET that started before the migrate.
    reload(true, true);
    // Return to Page 31 once the model is saved.
    window.__GIS_MNA_RETURN_TO_P31__ && window.__GIS_MNA_RETURN_TO_P31__();
  };
  const { registerMigrate } = useSaveModel();
  // Re-registered every render for the same reason as the save handler.
  useEffect(() => {
    registerMigrate(template?.raw ? () => void onMigrate() : null);
  });
  useEffect(() => () => registerMigrate(null), [registerMigrate]);

  const validationIssues: ValidationIssue[] = template?.validationIssues ?? [];

  /**
   * True while the data on screen is exactly what the last clean validate
   * sent (see `currentSnapshot`). Drives both header buttons: Validate is
   * disabled and Save Model enabled only while this holds.
   */
  const validated =
    validatedSnapshot !== null &&
    validatedSnapshot === currentSnapshot &&
    validationIssues.length === 0;

  /**
   * Where the last validation-error click should land, as selectors tried in
   * order (the exact row first, then its panel). Prod Dev parity: the target is
   * found once it has rendered — the click also expands whatever was collapsed
   * over it — scrolled to the centre, and flashed for 3s. `seq` makes a second
   * click on the same error re-run the effect.
   */
  const [errorFocus, setErrorFocus] = useState<{
    selectors: string[];
    seq: number;
  } | null>(null);
  useEffect(() => {
    if (!errorFocus) return;
    // Polls for up to ~2s. The MOST specific selector gets the first stretch
    // to itself — the expand that accompanies the click can take a render or
    // two to put the row in the DOM, and the panel (always present) must not
    // win just because it was found first. Each later stretch admits the next
    // fallback, so a target that never renders still lands near the problem.
    const MAX_ATTEMPTS = 40;
    const STEP_MS = 50;
    const PER_TIER = 8;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let flashed: HTMLElement | null = null;
    let flashClass = FLASH_CLASS;
    /** Present AND drawn (a collapsed / display:none node has no boxes). */
    const visible = (e: HTMLElement | null): e is HTMLElement =>
      !!e && e.getClientRects().length > 0;
    const tryScroll = (): void => {
      const tiers = Math.min(
        errorFocus.selectors.length,
        1 + Math.floor(attempts / PER_TIER),
      );
      const last = attempts >= MAX_ATTEMPTS;
      const el =
        errorFocus.selectors
          .slice(0, last ? errorFocus.selectors.length : tiers)
          .map((s) => document.querySelector<HTMLElement>(s))
          .find(visible) ?? null;
      if (!el) {
        if (!last) {
          attempts += 1;
          timer = setTimeout(tryScroll, STEP_MS);
        } else {
          setToast({
            kind: "error",
            message: "That row is not on screen — try adding years or expanding its section.",
          });
        }
        return;
      }
      // Clears the APEX sticky navbar, as Prod Dev does.
      el.style.scrollMarginTop = "120px";
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      flashClass = el.matches("[data-section-key]") ? RING_CLASS : FLASH_CLASS;
      el.classList.add(flashClass);
      flashed = el;
      // A Key Input target: put the caret in the field too.
      if (el.matches("[data-key-input]")) {
        el.querySelector<HTMLInputElement>("input[data-key-input-field]")
          ?.focus({ preventScroll: true });
      }
      timer = setTimeout(() => el.classList.remove(flashClass), 3000);
    };
    tryScroll();
    return () => {
      if (timer) clearTimeout(timer);
      flashed?.classList.remove(flashClass);
    };
  }, [errorFocus]);

  // A failed delete has no error slot of its own, so it reports through the
  // header's status line alongside save failures.
  const ready = Boolean(template?.raw);
  useEffect(() => {
    publishStatus({
      saving,
      error: saveError ?? migrateError ?? deleteError ?? deleteSectionError,
      saved,
      ready,
      readonly: isReadonly,
      migrating,
      issueCount: validationIssues.length,
      validated,
    });
  }, [
    publishStatus,
    saving,
    saveError,
    migrateError,
    migrating,
    validationIssues.length,
    validated,
    deleteError,
    deleteSectionError,
    saved,
    ready,
    isReadonly,
  ]);

  // Toast the save outcome and tell the host page, once per transition.
  //
  // The re-fetch is part of the outcome, not a nicety: the PUT answers with an
  // acknowledgement, not with the stored evaluation, so until the GET comes
  // back the screen is showing what the user typed rather than what the server
  // kept. Reloading here means server-assigned ids for newly added lines and
  // any backend-calculated rows land straight away, and a save the backend
  // silently dropped shows up immediately instead of at the next page reload.
  //
  // ONE toast per validate, shown once the re-fetch has landed (Prod Dev
  // parity): the PUT's own apiMessage when it sent one, as an error if issues
  // remain and a success otherwise. Toasting success on the PUT and then
  // overwriting it with an issue count lost the server's message.
  //
  // Holds the PUT's message while its re-fetch is outstanding; null otherwise.
  const reportIssuesRef = useRef<{ message: string | null } | null>(null);
  useEffect(() => {
    if (saved) {
      reportIssuesRef.current = { message: validateMessage };
      emitSaved();
      // Silent, matching the reference project's post-save re-fetch: the grid
      // keeps the numbers on screen and swaps them for the server's when they
      // arrive, rather than blanking to a spinner after every save. Forced, so
      // it can't share a GET that started before the save.
      reload(true, true);
    }
    // validateMessage is set in the same update as `saved`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved, reload]);

  useEffect(() => {
    const pending = reportIssuesRef.current;
    if (!template || !pending) return;
    reportIssuesRef.current = null;
    const count = template.validationIssues.length;
    setToast({
      kind: count ? "error" : "success",
      message:
        pending.message ||
        (count
          ? `Validation completed with ${count} error${count === 1 ? "" : "s"}.`
          : "Validation completed successfully."),
    });
    // Save Model unlocks only on a clean result; the snapshot is taken once
    // the grids have been rebuilt from this response (next render).
    if (count === 0) setCaptureSnapshot(true);
  }, [template]);

  useEffect(() => {
    if (migrateError) setToast({ kind: "error", message: migrateError });
  }, [migrateError]);

  useEffect(() => {
    if (saveError) setToast({ kind: "error", message: saveError });
  }, [saveError]);

  // A failed LOAD used to be swallowed entirely: the screen fell back to the
  // seed rows and said nothing, so a 401 / CORS / bad-id failure was
  // indistinguishable from a proposal that genuinely has no data. That is what
  // makes the currency toggle look broken — with no template there is no
  // `local_currency`, so it collapses to the USD-only default while the grid
  // shows demo numbers that look real.
  useEffect(() => {
    if (!loadError) return;
    const pending = reportIssuesRef.current;
    if (pending) {
      // The re-fetch after a validate failed: report it as the validate's
      // outcome, and stop waiting for a response that is not coming (the flag
      // used to stay set and fire on the next unrelated load).
      reportIssuesRef.current = null;
      setToast({
        kind: "error",
        message:
          pending.message ||
          "Validation completed, but the refreshed data could not be loaded.",
      });
      return;
    }
    setToast({ kind: "error", message: loadError });
  }, [loadError]);

  /**
   * Cell text for one row — Prod Dev's `cellDisplay` / `rawFmt` / `displayFmt`.
   *
   * Money rows: FX + K/M/B scale, K = 0 / M = 1 / B = 2 decimals, negatives in
   * parentheses.
   *
   * Percentage rows bypass FX and are not divided by the scale (25% is 25% in
   * any currency or denomination), but show the scale's decimals like money
   * rows — K 0, M 1, B 2 — with no "%" sign. NON_FINANCIAL rows show exactly
   * as stored.
   *
   * An empty or zero cell shows "—", as in Prod Dev.
   */
  const cellText = (row: Row, raw: string | undefined): string => {
    const value = raw ?? "";
    if (value.trim() === "") return "—";
    const n = Number(value);
    if (Number.isFinite(n) && n === 0) return "—";
    // Percentage rows (is_percentage = "Y"): no FX and not divided by the scale,
    // but shown with the scale's decimals — K → 0, M → 1, B → 2. ("K" divides by 1.)
    // A NON_FINANCIAL row that is also a percentage keeps the exact value below.
    if (isPercentRow(identityOf(row)) && !isNonFinancialRow(identityOf(row))) {
      if (!Number.isFinite(n)) return "—";
      const decimals = scaleDecimals(scale);
      if (Number(Math.abs(n).toFixed(decimals)) === 0) return "—";
      return formatNumber(n, "K", numberFormat, decimals);
    }
    // NON_FINANCIAL rows (custom counts/metrics) bypass FX + scale entirely, and
    // are shown exactly as stored (2.35 stays 2.35) — never rounded.
    if (isPercentRow(identityOf(row)) || isNonFinancialRow(identityOf(row))) {
      if (!Number.isFinite(n) || trimNonFinancial(n) === 0) return "—";
      return formatNonFinancial(n, numberFormat);
    }
    const shown = formatBaseToDisplayed(value);
    return shown === "" ? "—" : shown;
  };

  /* ----- section grouping ----- */
  /**
   * A grid can render several API sections back to back (Revenue, Total Costs
   * and Returns Analysis all feed the first table). The reference renders one
   * dark header bar per section using `section_name`; without it the rows are
   * flattened together and there is no way to tell which section a line belongs
   * to. Sections are contiguous because `mapFinancialEvaluation` emits them in
   * `display_order`, so a change of `sectionName` marks a boundary.
   */
  const collapseKey = (gridId: string, row: Row): string =>
    `${gridId}:${sectionKeyOf(row)}`;

  /**
   * Whether a row is hidden by its own section being collapsed. A grid that
   * collapses as a WHOLE (see `collapsedPanels`) hides its body above this, so
   * only the per-section rule is applied here.
   */
  const isSectionCollapsed = (gridId: string, row: Row): boolean =>
    collapsedSections.has(collapseKey(gridId, row));

  const toggleSection = (gridId: string, row: Row): void =>
    setCollapsedSections((prev) => {
      const next = new Set(prev);
      const key = collapseKey(gridId, row);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  /* ─────────────────── Collapse all / expand all ───────────────────
   * One control over both kinds of collapsible block: the sections inside
   * Combined Operating Results, and the three single-section grids below it.
   * "All expanded" means neither set holds anything, so the button's label can
   * never disagree with what is on screen.
   */
  const COLLAPSIBLE_PANELS = ["fcf", "ptr", "npv"] as const;

  /**
   * Collapse keys of every section bar on screen: the first grid's sections
   * (Revenue, Total Costs, Returns Analysis) and the user's own block below.
   */
  const sectionBarKeys = useMemo(
    () => [
      ...new Set([
        ...corRows.map((row) => `cor:${sectionKeyOf(row)}`),
        ...cusRows.map((row) => `cus:${sectionKeyOf(row)}`),
      ]),
    ],
    [corRows, cusRows],
  );

  const allExpanded = collapsedSections.size === 0 && collapsedPanels.size === 0;

  const toggleAll = (): void => {
    if (allExpanded) {
      setCollapsedSections(new Set(sectionBarKeys));
      setCollapsedPanels(new Set(COLLAPSIBLE_PANELS));
      return;
    }
    setCollapsedSections(new Set());
    setCollapsedPanels(new Set());
  };

  const isPanelCollapsed = (gridId: string): boolean =>
    collapsedPanels.has(gridId);

  const togglePanel = (gridId: string): void =>
    setCollapsedPanels((prev) => {
      const next = new Set(prev);
      if (next.has(gridId)) next.delete(gridId);
      else next.add(gridId);
      return next;
    });

  /* ───────────────────────── Section CRUD ───────────────────────── */

  /** Rename a section — every row carries the name, so all of them move. */
  const renameSection = (key: string, name: string): void =>
    setCusRows((prev) =>
      prev.map((row) =>
        sectionKeyOf(row) === key ? { ...row, sectionName: name } : row,
      ),
    );

  /**
   * Remove a whole section and the lines under it.
   *
   * A section the SERVER knows about is DELETEd through the endpoint and
   * recorded, so the next save does not echo it — and every line under it —
   * straight back; that is the same trap `deletedLineIds` exists for. A section
   * that only ever existed on screen is simply dropped.
   */
  const removeSection = (key: string): void => {
    const rows = cusRows.filter((row) => sectionKeyOf(row) === key);
    if (!rows.length) return;
    const name = rows[0].sectionName ?? "";
    const sectionId = rows[0].sectionId ?? null;
    const drop = () =>
      setCusRows((prev) => prev.filter((row) => sectionKeyOf(row) !== key));
    setConfirmDelete({
      name,
      run: () => {
        if (sectionId == null) {
          // Local-only section — nothing on the server to delete.
          drop();
          setToast({ kind: "success", message: "Section removed." });
          return;
        }
        const snapshot = cusRows;
        drop();
        void deleteSection(sectionId).then(({ ok, message }) => {
          if (!ok) {
            setCusRows(snapshot); // put it back; the server still has it
            setToast({ kind: "error", message: message || "Failed to delete section." });
            return;
          }
          // Remember it, so the next save does not echo the section — and every
          // line under it — straight back.
          setDeletedSectionIds((prev) =>
            prev.includes(sectionId) ? prev : [...prev, sectionId],
          );
          setToast({
            kind: "success",
            message: message || "Section deleted successfully.",
          });
          emitDeleted();
        });
      },
    });
  };

  /**
   * The header bar, emitted before the FIRST row of each section. Styled as the
   * reference styles it (Prod Dev -> the group `<tr>`): #2d3748, uppercase bold
   * white, 0.5 letter-spacing, with a chevron that collapses the section.
   */
  const sectionHeaderRow = (
    gridId: string,
    rows: Row[],
    rowIdx: number,
    colSpan: number,
  ) => {
    const row = rows[rowIdx];
    const name = row.sectionName ?? "";
    const key = sectionKeyOf(row);
    const isCustom = !!row.sectionIsCustom;
    // A section the user just added has no name yet and still needs its bar —
    // that bar is where the name gets typed.
    if (!name && !isCustom) return null;
    // A grid holding a SINGLE section already carries that section's name in
    // its own title bar (Combined Free Cash Flows, Post Tax Return) — a header
    // row would just repeat it, and there is nothing to distinguish by
    // collapsing. Bars are only useful where several sections share a table,
    // as Revenue / Total Costs / Returns Analysis do.
    const sectionCount = new Set(rows.map(sectionKeyOf)).size;
    // ... unless the section is the user's, in which case it needs the bar for
    // its name and its delete control however many sections share the grid.
    if (sectionCount < 2 && !isCustom) return null;
    const prev = rowIdx > 0 ? rows[rowIdx - 1] : undefined;
    if (prev && sectionKeyOf(prev) === key) return null; // not a boundary
    const collapsed = collapsedSections.has(collapseKey(gridId, row));
    return (
      <tr
        data-section-type={row.sectionType ?? undefined}
        data-section-key={collapseKey(gridId, row)}
        data-section-id={row.sectionId ?? undefined}
        style={{ background: DARK_HEADER, cursor: "pointer" }}
        onClick={() => toggleSection(gridId, row)}
      >
        <td
          colSpan={colSpan}
          style={{
            padding: "10px 14px",
            fontSize: 12,
            fontWeight: 700,
            color: "#fff",
            letterSpacing: 0.5,
            textTransform: "uppercase",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {collapsed ? (
              <ChevronDown size={16} style={{ flexShrink: 0 }} />
            ) : (
              <ChevronUp size={16} style={{ flexShrink: 0 }} />
            )}
            {isCustom && !isReadonly ? (
              // Always an input, not click-to-edit: every editable label on
              // this screen is already a plain input sitting in the cell (see
              // the row labels), and a second idiom for the same act would be
              // one more thing to discover.
              <input
                value={name}
                placeholder="Enter section name"
                onChange={(e) => renameSection(key, e.target.value)}
                // The bar itself toggles the section; typing in it must not.
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
                style={{
                  flex: 1,
                  minWidth: 0,
                  padding: "2px 8px",
                  fontSize: 12,
                  fontWeight: 700,
                  letterSpacing: 0.5,
                  background: "#fff",
                  color: "#111",
                  border: "1px solid #3b82f6",
                  borderRadius: 3,
                  outline: "none",
                }}
              />
            ) : (
              <span style={{ flex: 1, minWidth: 0 }}>{name}</span>
            )}
            {isCustom && !isReadonly && (
              <button
                type="button"
                title="Delete section"
                aria-label="Delete section"
                onClick={(e) => {
                  e.stopPropagation();
                  removeSection(key);
                }}
                style={{
                  display: "flex",
                  padding: 2,
                  border: "none",
                  background: "none",
                  color: "#f87171",
                  cursor: "pointer",
                }}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </td>
      </tr>
    );
  };

  const cagrText = (row: Row): string => {
    // As in the wireframe, CAGR is shown only on these five lines; every
    // other row keeps an empty CAGR cell (blank, not "—").
    if (!CAGR_LINE_CODES.has(row.lineType ?? "")) return "";
    if (isNoTotalRow(identityOf(row)) || isPercentRow(identityOf(row))) {
      return "—";
    }
    // A cross-year growth of a count / metric is no more meaningful than a
    // total of one — NON_FINANCIAL rows show no CAGR either.
    if (isNonFinancialRow(identityOf(row))) return "—";
    // Only the server's `cagr_percent` is shown; a null means no CAGR, so the
    // client never derives one from the year values.
    if (row.cagrPercent !== undefined && row.cagrPercent !== null) {
      // No "%" sign in the cell; K/M/B decimals like the rest of the row.
      return formatNumber(row.cagrPercent, "K", numberFormat, scaleDecimals(scale));
    }
    return "—";
  };

  /** Editor seed for one row — percentage and NON_FINANCIAL rows are seeded unconverted. */
  // Every seed is spelled with the ACTIVE format's decimal separator, because
  // that is how the commit parses it back (`parseDisplayInput`): a "." seed
  // under a "," format reads as grouping, so 12.5 would come back as 125.
  const cellSeed = (row: Row, raw: string | undefined): string => {
    const value = raw ?? "";
    if (isPercentRow(identityOf(row)) || isNonFinancialRow(identityOf(row))) {
      // The exact stored value (2.35 reopens as 2.35) — no 3-decimal editor
      // rounding, only float noise trimmed. Percentages are never scaled.
      const n = Number(value);
      if (value.trim() === "" || !Number.isFinite(n)) return "";
      return trimNonFinancial(n) === 0
        ? ""
        : toLocalDecimal(nonFinancialPlain(n), numberFormat);
    }
    return toLocalDecimal(formatBaseToEditable(value), numberFormat);
  };

  /**
   * Keystroke filter for a row's cells (Prod Dev: reject, don't rewrite).
   * Percentage rows: digits, one decimal separator of the active format, an
   * optional leading "-", at most 2 decimals and magnitude <= 100.
   * NON_FINANCIAL rows: digits, one decimal separator, optional leading "-".
   * Money rows keep the default filter (number characters only), since their
   * typed text may legitimately carry grouping or accounting parentheses.
   */
  const cellAccept = (row: Row): ((text: string) => boolean) | undefined => {
    if (isPercentRow(identityOf(row))) {
      return (text) =>
        isPartialNumberInput(text, numberFormat, {
          allowNegative: true,
          maxDecimals: 2,
          maxAbs: 100,
        });
    }
    if (isNonFinancialRow(identityOf(row))) {
      return (text) =>
        isPartialNumberInput(text, numberFormat, { allowNegative: true });
    }
    return undefined;
  };

  /* ─────────────────────── Shared grid body renderer ───────────────────
   * All four grids render the same row shape, and every rule the screen has
   * about deleting, adding, greying and partitioning is a property of the ROW
   * (its section, whether it is calculated), not of the table it happens to sit
   * in. Rendering them through one function is what keeps those rules from
   * drifting apart between four hand-maintained copies — which is how the grids
   * ended up with a delete icon on calculated lines and a single "+ Add Row"
   * stranded under Returns Analysis.
   */

  /**
   * The two-row column header the year-by-year grids share: the ACTUALS /
   * PROJECTIONS banners over the fiscal-year labels. As in the wireframe, the
   * CAGR column reads "<n>YR" in the banner row and "CAGR" in the year row,
   * where <n> is the number of projection years shown (the PROJECTIONS span),
   * e.g. "7YR" for FY26–FY32.
   *
   * One copy, because `actualsColSpan`, `partitionClass` and the read-only
   * gutter all have to agree with the BODY those grids render through
   * `gridRows` — three hand-maintained copies is how a header ends up claiming
   * a column the body never draws.
   *
   * `yearsInSections`: the grid repeats the LINE ITEM / fiscal-year row under
   * every section bar instead (see `sectionYearRow`), as the other plugins do,
   * so the header keeps only the ACTUALS / PROJECTIONS / <n>YR banner row.
   */
  const gridHead = (cagr: boolean, yearsInSections = false) => (
    <thead>
      <tr className="mna:h-[35px] mna:bg-[#e5e7eb] mna:text-xs mna:font-semibold mna:text-[#374151]">
        {!isReadonly && <th className="mna:border-b mna:border-r mna:border-[#d1d5db]" />}
        <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-left mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]"></th>
        {actualsColSpan > 0 && (
          <th
            colSpan={actualsColSpan}
            className={`mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-center mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151] ${PARTITION_CLASS}`}
          >
            ACTUALS
          </th>
        )}
        {projYearIdx.length > 0 && (
          <th
            colSpan={projYearIdx.length}
            className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-center mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]"
          >
            PROJECTIONS
          </th>
        )}
        {cagr && (
          <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">
            {projYearIdx.length > 0 ? `${projYearIdx.length}YR` : ""}
          </th>
        )}
      </tr>
      {!yearsInSections && sectionYearRow(allYearIdx, cagr)}
    </thead>
  );

  /**
   * The LINE ITEM / fiscal-year column row. In the grid header it sits under
   * the ACTUALS / PROJECTIONS banner; with `gridRows(..., yearsInSections)` it
   * is repeated under each section's bar, as Prod Dev's per-section column
   * sub-header does, so every section shows which column is which year.
   * `cagr` ends the row with the "CAGR" heading, under the banner's "<n>YR",
   * exactly where the wireframe puts it.
   */
  const sectionYearRow = (cols: number[], cagr: boolean) => (
    <tr className="mna:h-[35px] mna:bg-[#e5e7eb] mna:text-xs mna:font-semibold mna:text-[#374151]">
      {!isReadonly && <th className="mna:border-b mna:border-r mna:border-[#d1d5db]" />}
      <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-left mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">
        LINE ITEM
      </th>
      {cols.map((i) => (
        <th
          key={i}
          className={`mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-right mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]${partitionClass(i, actualsCount)}`}
        >
          {fyLabel(i)}
        </th>
      ))}
      {cagr && (
        <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">
          CAGR
        </th>
      )}
    </tr>
  );

  /**
   * The dark title bar above a grid, doubling as its collapse control.
   *
   * Used by the three single-section grids only. Combined Operating Results
   * keeps a plain bar: its Revenue / Total Costs / Returns Analysis blocks
   * already collapse individually, and a fold over the top of those would mean
   * two different things could each call the grid "collapsed".
   */
  const panelTitle = (gridId: string, title: string) => {
    const collapsed = isPanelCollapsed(gridId);
    return (
      <button
        type="button"
        onClick={() => togglePanel(gridId)}
        aria-expanded={!collapsed}
        // Inline color forces white text — browser default <button> styling
        // can otherwise override the `text-white` utility class, which is
        // why this title showed black while the plain-<div> bars didn't.
        style={{ color: "#fff", cursor: "pointer" }}
        className="mna:flex mna:w-full mna:items-center mna:gap-2 mna:rounded-t mna:bg-[#2d3748] mna:px-3 mna:py-2 mna:text-left mna:text-xs mna:font-bold mna:text-white"
      >
        {collapsed ? (
          <ChevronDown size={16} className="mna:shrink-0" />
        ) : (
          <ChevronUp size={16} className="mna:shrink-0" />
        )}
        {title}
      </button>
    );
  };

  /** Column count for a full-width row (section bar, add-row). */
  const gridColSpan = (cols: number[], cagr: boolean): number =>
    (isReadonly ? 0 : 1) + 1 + cols.length + (cagr ? 1 : 0);

  const gridRows = (
    gridId: string,
    rows: Row[],
    source: Row[],
    setRows: (r: Row[]) => void,
    cols: number[],
    cagr = false,
    yearsInSections = false,
  ) => {
    const span = gridColSpan(cols, cagr);
    const hidden = hiddenTotalIds(rows);
    return rows.map((row, rowIdx) => {
      const collapsed = isSectionCollapsed(gridId, row);
      const locked = isRowLocked(row, isReadonly);
      // The "+ Add ... Line" belongs to the section, so it is emitted beneath
      // that section's LAST row rather than at the foot of the table.
      const next = rows[rowIdx + 1];
      const endsSection = !next || sectionKeyOf(next) !== sectionKeyOf(row);
      const prev = rowIdx > 0 ? rows[rowIdx - 1] : undefined;
      const startsSection = !prev || sectionKeyOf(prev) !== sectionKeyOf(row);
      const showAdd =
        !isReadonly &&
        !collapsed &&
        endsSection &&
        rowAllowsRows(row);

      return (
        <React.Fragment key={row.id}>
          {sectionHeaderRow(gridId, rows, rowIdx, span)}
          {/* Per-section LINE ITEM / year row, under the section's bar. */}
          {yearsInSections && startsSection && !collapsed && sectionYearRow(cols, cagr)}
          {/* Only the line itself is dropped: the bar above and the
              "+ Add Row" below still key off this row's index. */}
          {!collapsed && !hidden.has(row.id) && (
            <tr
              className={rowBgClass(locked)}
              data-line-id={row.lineId ?? undefined}
              // Lets a SECTION error land on the section's first row in grids
              // that draw no section bar (Free Cash Flows, Post Tax Return).
              data-section-row={
                startsSection ? (row.sectionId ?? undefined) : undefined
              }
              title={issueTextFor(row.lineId) ?? undefined}
              style={
                issueTextFor(row.lineId)
                  ? { boxShadow: "inset 3px 0 0 #DC2626" }
                  : undefined
              }
            >
              {!isReadonly && (
                <td className="mna:h-10 mna:border-b mna:border-r mna:border-[#e5e7eb] mna:p-0 mna:text-center mna:align-middle">
                  {canDeleteRow(row, isReadonly) && (
                    <button
                      type="button"
                      className="mna:inline-flex mna:cursor-pointer mna:items-center mna:justify-center mna:text-[#9ca3af]"
                      onClick={() => removeRow(setRows, source, row.id)}
                      aria-label="Remove row"
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </td>
              )}
              <td className="mna:h-10 mna:overflow-hidden mna:border-b mna:border-r mna:border-[#e5e7eb] mna:px-3 mna:align-middle">
                {locked ? (
                  // A locked line is a LABEL, not a disabled field — the
                  // reference renders it as plain bold text, and an input box
                  // the user cannot type into only invites them to try.
                  <div
                    title={row.label}
                    className={`mna:overflow-hidden mna:text-ellipsis mna:whitespace-nowrap ${labelTextClass(row.isCalculated)}`}
                  >
                    {row.label}
                  </div>
                ) : (
                  <input
                    title={row.label}
                    className={`mna:w-full mna:overflow-hidden mna:bg-transparent mna:text-ellipsis mna:whitespace-nowrap mna:outline-none ${row.isCustom === false ? TEMPLATE_LABEL_CLASS : labelTextClass(false)}`}
                    value={row.label}
                    placeholder="New row label..."
                    onChange={(e) =>
                      updateRowLabel(source, setRows, row.id, e.target.value)
                    }
                  />
                )}
              </td>
              {cols.map((i) => (
                <td
                  key={i}
                  className={`mna:h-10 mna:border-b mna:border-r mna:border-[#e5e7eb] mna:p-0 mna:text-right mna:align-middle${gridId === "con" ? "" : partitionClass(i, actualsCount)}`}
                >
                  <SpreadsheetCell
                    gridId={gridId}
                    row={rowIdx}
                    col={i}
                    value={cellText(row, row.values[i])}
                    editValue={cellSeed(row, row.values[i])}
                    accept={cellAccept(row)}
                    readOnly={locked}
                    calculated={!!row.isCalculated}
                  />
                </td>
              ))}
              {cagr && (
                // Navigable, like the reference's TOTAL cell: arrows reach it
                // so the figure can be read and copied with the row, and Tab
                // skips it (tabIndex -1) rather than making every row one stop
                // longer.
                //
                // Its column index is `fyKeys.length` — one past EVERY fiscal
                // year bucket, not merely past the last VISIBLE one. That gap
                // matters: `writeCells` guards with `cc < row.values.length`,
                // so an index inside the array would let a paste land here and
                // silently overwrite a year the user had scrolled out of view.
                // Past the end, the guard rejects it and the cell is read-only
                // in the only sense that counts.
                <td className="mna:h-10 mna:border-b mna:border-r mna:border-[#e5e7eb] mna:p-0 mna:text-right mna:align-middle">
                  <SpreadsheetCell
                    gridId={gridId}
                    row={rowIdx}
                    col={cagrCol}
                    value={cagrText(row)}
                    readOnly
                    calculated
                    skipNav={false}
                    tabIndex={-1}
                  />
                </td>
              )}
            </tr>
          )}
          {showAdd && (
            <tr className="mna:bg-white">
              <td
                colSpan={span}
                className="mna:border-b mna:border-[#e5e7eb] mna:px-[10px] mna:py-1.5"
              >
                <button
                  type="button"
                  // Matches Prod Dev's "+ Add ... Line": 11px / 600 / black,
                  // bottom rule only.
                  className="mna:flex mna:cursor-pointer mna:items-center mna:gap-1 mna:px-2 mna:py-[3px] mna:text-[11px] mna:font-semibold mna:text-black"
                  onClick={() =>
                    addRowInSection(
                      setRows,
                      source,
                      sectionInsertIndex(source, rowIdx),
                      row,
                    )
                  }
                >
                  + Add Row
                </button>
              </td>
            </tr>
          )}
        </React.Fragment>
      );
    });
  };

  // ----- shared editing helpers (inline editing only) -----

  /**
   * Insert a blank line directly BELOW `index`, i.e. at the foot of the section
   * whose last row that is.
   *
   * Position is not cosmetic here. `collectRows` attributes a user-added row to
   * the section of the nearest template row ABOVE it, so a row appended to the
   * end of the whole grid was filed under whichever section happened to come
   * last — Returns Analysis for the first table, which owns no input lines at
   * all. Splicing it in under its own section is what makes "+ Add Revenue
   * Line" actually add a revenue line.
   */
  const addRowInSection = (
    setRows: (r: Row[]) => void,
    rows: Row[],
    insertAfter: number,
    section: Row,
  ) => {
    if (isReadonly) return;
    const next = [...rows];
    next.splice(insertAfter + 1, 0, {
      // Sized to EVERY fiscal year the response carries, not just the visible
      // ones. Sizing to `visibleCols` left the row short, so widening the year
      // count afterwards produced cells that rendered "-" and silently refused
      // edits — `writeCells` bounds-checks against the row's own length.
      ...makeRow(Math.max(fyKeys.length, visibleCols), "", "yellow"),
      // The new line carries its SECTION explicitly. Three things read it:
      // `sumSection` adds the row to REVENUE_TOTAL / COSTS_TOTAL by
      // `sectionType`; `canDeleteRow` uses it to show the trash icon; and
      // `collectRows` files the row under the right section on save.
      sectionType: section.sectionType,
      sectionName: section.sectionName,
      // The full section identity travels with the row, not just its type:
      // grouping, collapsing and — for a section that is itself new —
      // ATTRIBUTION on save all key on it. A row that lost `newSectionId` here
      // would be saved under whichever template section sat above the block.
      sectionKey: section.sectionKey,
      sectionId: section.sectionId,
      sectionIsCustom: section.sectionIsCustom,
      newSectionId: section.newSectionId,
      allowsNewLines: section.allowsNewLines,
      lineIdentifier: newRowIdentifier(section),
    });
    setRows(next);
  };

  /**
   * Where a new line belongs within its section: after the last EDITABLE row,
   * i.e. ABOVE the computed subtotal that closes the block.
   *
   * "+ Add Row" sits at the foot of the section, and appending there put the
   * new line UNDER "Revenue (Total)" / "Total Costs" — visually detached from
   * the inputs it belongs with, and reading as though it fell outside the very
   * total it feeds. (It was counted either way: `sumSection` matches on
   * `sectionType`, not on position. But a row that adds to a total has to sit
   * above it, or the arithmetic on screen looks wrong.)
   *
   * Walks back over the section's trailing calculated rows. A section that is
   * entirely calculated yields the index before its first row, so the new line
   * lands at the top of the block rather than outside it.
   */
  const sectionInsertIndex = (rows: Row[], sectionEnd: number): number => {
    const section = rows[sectionEnd] ? sectionKeyOf(rows[sectionEnd]) : "";
    let i = sectionEnd;
    while (i >= 0 && sectionKeyOf(rows[i]) === section && rows[i].isCalculated) {
      i -= 1;
    }
    return i;
  };

  const updateRowLabel = (
    rows: Row[],
    setRows: (r: Row[]) => void,
    id: string,
    label: string,
  ) => {
    setRows(rows.map((r) => (r.id === id && !r.isCalculated ? { ...r, label } : r)));
  };

  /**
   * Remove a row. Rows that exist on the server (they carry a `lineId`) are
   * deleted through the API; rows the user added locally are just dropped.
   *
   * The row disappears immediately and is put back if the DELETE fails, so the
   * grid stays responsive without ever claiming a delete the server rejected.
   */
  /**
   * Ask before deleting. The reference confirms every line delete by name, so
   * a mis-click on the trash icon cannot silently drop a row — there is no
   * undo once the server call has gone out.
   */
  const removeRow = (setRows: (r: Row[]) => void, rows: Row[], id: string) => {
    const row = rows.find((r) => r.id === id);
    if (!row) return;
    setConfirmDelete({
      name: row.label,
      run: () => {
        let remaining = rows.filter((r) => r.id !== id);
        // A section the user added exists only as its rows, so removing the
        // last one would take the whole block — name, header bar and all —
        // with it, which is not what a row's trash icon says it does. Leave a
        // fresh blank row behind; the section's own trash icon is how the
        // section goes.
        if (
          row.newSectionId &&
          !remaining.some((r) => r.newSectionId === row.newSectionId)
        ) {
          const blank: Row = {
            ...makeRow(Math.max(fyKeys.length, visibleCols), "", "yellow"),
            sectionType: row.sectionType,
            sectionName: row.sectionName,
            sectionKey: row.sectionKey,
            sectionId: row.sectionId,
            sectionIsCustom: row.sectionIsCustom,
            newSectionId: row.newSectionId,
            allowsNewLines: row.allowsNewLines,
            lineIdentifier: newRowIdentifier(row),
          };
          const at = rows.findIndex((r) => r.id === id);
          remaining = [
            ...remaining.slice(0, at),
            blank,
            ...remaining.slice(at),
          ];
        }
        setRows(remaining);

        if (row.lineId == null) {
          // Local-only row — nothing on the server to delete.
          setToast({ kind: "success", message: "Line removed." });
          return;
        }

        const deletedId = row.lineId;
        void deleteLine(deletedId).then(({ ok, message }) => {
          if (ok) {
            // Remember it, so the next save does not echo it back.
            setDeletedLineIds((prev) =>
              prev.includes(deletedId) ? prev : [...prev, deletedId],
            );
            setToast({
              kind: "success",
              message: message || "Line deleted successfully.",
            });
            emitDeleted();
          } else {
            setRows(rows); // restore the pre-delete order
            setToast({ kind: "error", message: message || "Failed to delete line." });
          }
        });
      },
    });
  };

  // ----- grid data adapters: route generic cell ops to the right table -----
  // Every grid stores currency values, so they all share the FX/unit parser.
  const gridAdapters: Record<
    string,
    { rows: Row[]; setRows: (r: Row[]) => void; parse: (v: string) => string }
  > = {
    con: { rows: conRows, setRows: setConRows, parse: parseDisplayedToBase },
    cor: { rows: corRows, setRows: setCorRows, parse: parseDisplayedToBase },
    fcf: { rows: fcfRows, setRows: setFcfRows, parse: parseDisplayedToBase },
    ptr: { rows: ptrRows, setRows: setPtrRows, parse: parseDisplayedToBase },
    cus: { rows: cusRows, setRows: setCusRows, parse: parseDisplayedToBase },
    npv: { rows: npvRows, setRows: setNpvRows, parse: parseDisplayedToBase },
  };

  /**
   * Write a matrix of display strings into a grid starting at (startRow,
   * startCol), preserving row/column alignment and ignoring out-of-range
   * targets. Used for single-cell commits, paste, and clearing.
   */
  const writeCells = (
    gridId: string,
    startRow: number,
    startCol: number,
    matrix: string[][],
  ) => {
    // View-only mode blocks every write path that funnels through here —
    // single-cell commits, paste, cut and clear alike.
    if (isReadonly) return;
    const a = gridAdapters[gridId];
    if (!a) return;
    const next = a.rows.map((r) => ({ ...r, values: [...r.values] }));
    matrix.forEach((line, r) =>
      line.forEach((cell, c) => {
        const rr = startRow + r;
        const cc = startCol + c;
        if (
          next[rr] &&
          !next[rr].readOnly &&
          cc >= 0 &&
          cc < next[rr].values.length
        ) {
          const target = next[rr];
          if (isPercentRow(identityOf(target))) {
            // Percentages bypass the currency/scale parse. Parsed in the
            // ACTIVE number format — "12,5" under EU is 12.5, not 125 — with
            // accounting parentheses read as negative ("(5)" is -5), a "%"
            // tolerated, then bounded to ±100 at 2dp as a safety net for paste.
            // Only edited cells get here: an untouched cell is not
            // re-committed (SpreadsheetCell), so tabbing through a row no
            // longer rewrites it.
            const parsed = parseDisplayInput(
              String(cell).replace(/%/g, ""),
              numberFormat,
            );
            target.values[cc] =
              parsed.value === null ? "" : String(clampPercent(parsed.value));
          } else if (isNonFinancialRow(identityOf(target))) {
            // NON_FINANCIAL bypasses the currency/scale parse — stored as the
            // raw number, parsed in the active number format like the rest.
            const parsed = parseDisplayInput(
              String(cell).replace(/%/g, ""),
              numberFormat,
            );
            target.values[cc] =
              parsed.value === null ? "" : String(parsed.value);
          } else {
            target.values[cc] = a.parse(cell);
          }
        }
      }),
    );
    a.setRows(next);
  };

  // ----- Excel-like selection / editing / clipboard -----
  // Selection is a rectangle within one grid; (r1,c1) is the anchor and
  // (r2,c2) is the active cell. Single click selects, double-click / Enter /
  // typing edits, Shift+Click / Shift+Arrow extend the range, and
  // Ctrl/Cmd+C / V / X copy / paste / cut through the clipboard as TSV.
  type GridSelection = {
    gridId: string;
    r1: number;
    c1: number;
    r2: number;
    c2: number;
  };
  const [selection, setSelection] = useState<GridSelection | null>(null);
  // True while the mouse button is held down for a click-and-drag selection.
  const dragging = useRef(false);
  /**
   * The pending selection change came from the KEYBOARD, so the newly focused
   * cell should have its text selected — the reference does `target.focus();
   * target.select();` in its arrow handler.
   *
   * A mouse click must not do this. The click has already placed the caret
   * where the user aimed, and selecting the contents afterwards throws that
   * away, which is what made cells impossible to click into.
   */
  const navByKeyboard = useRef(false);

  // Keep the active cell focused after navigation. Every cell is a live input,
  // so focusing it IS entering it — there is no separate editor to open.
  useEffect(() => {
    if (!selection) return;
    focusCell(
      selection.gridId,
      selection.r2,
      selection.c2,
      navByKeyboard.current,
    );
    navByKeyboard.current = false;
  }, [selection]);

  // End any drag selection when the mouse is released anywhere on the page.
  useEffect(() => {
    const onUp = () => {
      dragging.current = false;
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);

  const within = (p: CellPos): boolean => {
    if (!selection || selection.gridId !== p.gridId) return false;
    const { r1, c1, r2, c2 } = selection;
    return (
      p.row >= Math.min(r1, r2) &&
      p.row <= Math.max(r1, r2) &&
      p.col >= Math.min(c1, c2) &&
      p.col <= Math.max(c1, c2)
    );
  };

  const isActive = (p: CellPos): boolean =>
    !!selection &&
    selection.gridId === p.gridId &&
    p.row === selection.r2 &&
    p.col === selection.c2;

  const moveActive = (dRow: number, dCol: number, extend: boolean) => {
    if (!selection) return;
    navByKeyboard.current = true;
    const { gridId, r1, c1, r2, c2 } = selection;
    if (extend) {
      const nr = r2 + dRow;
      const nc = c2 + dCol;
      if (cellExists(gridId, nr, nc))
        setSelection({ gridId, r1, c1, r2: nr, c2: nc });
    } else {
      // Prod Dev's navigation: same-column Up/Down across every table (except
      // the NPV block, whose columns are not fiscal years), skipping
      // calculated cells.
      const t = nextNavCell(gridId, r2, c2, dRow, dCol, ["npv"]);
      if (t)
        setSelection({ gridId: t.gridId, r1: t.r, c1: t.c, r2: t.r, c2: t.c });
    }
  };

  const clearSelectionCells = () => {
    if (!selection) return;
    const { gridId, r1, c1, r2, c2 } = selection;
    const rows = Math.abs(r2 - r1) + 1;
    const cols = Math.abs(c2 - c1) + 1;
    const blank = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => ""),
    );
    writeCells(gridId, Math.min(r1, r2), Math.min(c1, c2), blank);
  };

  /** Rows of `gridId` that are not drawn (see `hiddenTotalIds`), by index. */
  const hiddenRowIndexes = (gridId: string): Set<number> => {
    const rows = gridAdapters[gridId]?.rows ?? [];
    const hidden = hiddenTotalIds(rows);
    return new Set(
      rows.flatMap((r, i) => (hidden.has(r.id) ? [i] : [])),
    );
  };

  /** NPV block's hidden rows; it is drawn outside `gridRows`. */
  const npvHidden = hiddenTotalIds(npvRows);

  const copySelection = () => {
    if (!selection) return;
    const hidden = hiddenRowIndexes(selection.gridId);
    void writeClipboard(
      readSelectionTSV(
        selection.gridId,
        selection.r1,
        selection.c1,
        selection.r2,
        selection.c2,
        (r) => hidden.has(r),
      ),
    );
  };

  const pasteInto = (p: CellPos) => {
    void readClipboard().then((text) => {
      if (!text) return;
      // Pasted lines go onto the rows the user SEES: an empty line is slotted
      // in for every hidden total it would otherwise land on (they are
      // calculated, so `writeCells` would have dropped the values anyway).
      const hidden = hiddenRowIndexes(p.gridId);
      const matrix: string[][] = [];
      let r = p.row;
      parseClipboardMatrix(text).forEach((line) => {
        while (hidden.has(r)) {
          matrix.push([]);
          r += 1;
        }
        matrix.push(line);
        r += 1;
      });
      writeCells(p.gridId, p.row, p.col, matrix);
    });
  };

  const spreadsheetApi: SpreadsheetApi = {
    isSelected: within,
    isActive,
    select: (e, p) => {
      if (e.shiftKey && selection && selection.gridId === p.gridId) {
        e.preventDefault(); // extend range without starting a text selection
        setSelection({ ...selection, r2: p.row, c2: p.col });
      } else {
        // Start a single-cell selection and begin a potential drag-select.
        dragging.current = true;
        setSelection({
          gridId: p.gridId,
          r1: p.row,
          c1: p.col,
          r2: p.row,
          c2: p.col,
        });
      }
    },
    focus: (p) => {
      // Returning the SAME object when the cell is already active matters:
      // this fires from the cell's own onFocus, and handing back a fresh
      // object would re-run the focus effect, which focuses the cell, which
      // fires onFocus again.
      setSelection((sel) =>
        sel && sel.gridId === p.gridId && sel.r2 === p.row && sel.c2 === p.col
          ? sel
          : { gridId: p.gridId, r1: p.row, c1: p.col, r2: p.row, c2: p.col },
      );
    },
    hover: (p) => {
      if (!dragging.current) return;
      // Extend the range to the hovered cell as the mouse drags over the grid.
      setSelection((sel) =>
        sel && sel.gridId === p.gridId ? { ...sel, r2: p.row, c2: p.col } : sel,
      );
    },
    keyDown: (e, p, keyOverride) => {
      // Some callers (e.g. Enter committing and dropping to the next row) need
      // to route through this like an ArrowDown without having to fake up a
      // whole synthetic event — spreading `e` loses preventDefault/stopPropagation,
      // which live on the SyntheticEvent prototype, not as own properties.
      const key = keyOverride ?? e.key;
      if (e.ctrlKey || e.metaKey) {
        const k = key.toLowerCase();
        if (k === "c") {
          e.preventDefault();
          copySelection();
        } else if (k === "v") {
          e.preventDefault();
          pasteInto(p);
        } else if (k === "x") {
          e.preventDefault();
          copySelection();
          clearSelectionCells();
        }
        return;
      }
      switch (key) {
        case "ArrowUp":
          e.preventDefault();
          moveActive(-1, 0, e.shiftKey);
          return;
        case "ArrowDown":
          e.preventDefault();
          moveActive(1, 0, e.shiftKey);
          return;
        case "ArrowLeft":
          e.preventDefault();
          moveActive(0, -1, e.shiftKey);
          return;
        case "ArrowRight":
          e.preventDefault();
          moveActive(0, 1, e.shiftKey);
          return;
        case "Backspace":
        case "Delete":
          // Only reaches here when the cell is NOT mid-edit (SpreadsheetCell
          // keeps the keystroke while there is a draft), so it clears the
          // selected range rather than a character.
          e.preventDefault();
          clearSelectionCells();
          return;
        case "Tab":
          return; // let the browser move focus
        default:
          // Nothing else to do: every cell is a live input, so an ordinary
          // keystroke is simply typed into it.
          return;
      }
    },
    commit: (p, text) => writeCells(p.gridId, p.row, p.col, [[text]]),
  };

  /** Messages for one staged line, joined for its row tooltip. */
  const issueTextFor = (lineId: number | null | undefined): string | null => {
    if (lineId == null) return null;
    const msgs = validationIssues
      .filter((i) => i.lineId === lineId)
      .map((i) => i.message);
    return msgs.length ? msgs.join("\n") : null;
  };

  /** Whether a validation error has anything on screen to navigate to. */
  const issueHasTarget = (issue: ValidationIssue): boolean =>
    issue.lineId != null ||
    issue.sectionId != null ||
    !!issue.missingSection ||
    !!issue.header;

  /** Sections the uploaded file does not contain, as the backend names them. */
  const missingSections = [
    ...new Set(
      validationIssues
        .map((i) => i.missingSection)
        .filter((n): n is string => !!n),
    ),
  ];

  /**
   * Validation-error click -> the offending control (Prod Dev's `goToError`).
   * Whatever is collapsed over the target is expanded first, so the row is in
   * the DOM by the time the scroll effect looks for it.
   */
  const goToIssue = (issue: ValidationIssue): void => {
    const grids: Array<[string, Row[]]> = [
      ["con", conRows],
      ["cor", corRows],
      ["fcf", fcfRows],
      ["ptr", ptrRows],
      ["cus", cusRows],
      ["npv", npvRows],
    ];
    const expand = (gridId: string, row?: Row) => {
      setCollapsedPanels((prev) => {
        if (!prev.has(gridId)) return prev;
        const next = new Set(prev);
        next.delete(gridId);
        return next;
      });
      if (!row) return;
      const key = collapseKey(gridId, row);
      setCollapsedSections((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    };
    const focus = (selectors: string[]) =>
      setErrorFocus((prev) => ({ selectors, seq: (prev?.seq ?? 0) + 1 }));

    if (issue.lineId != null) {
      let panel: string | null = null;
      for (const [gridId, rows] of grids) {
        const row =
          rows.find((r) => r.lineId === issue.lineId) ??
          (issue.sectionId != null
            ? rows.find((r) => r.sectionId === issue.sectionId)
            : undefined);
        if (row) {
          expand(gridId, row);
          panel = gridId;
          break;
        }
      }
      // The row itself first; failing that (a line the grid does not draw),
      // its section bar, then its panel — landing near the problem beats a
      // "not on screen" toast.
      focus([
        `[data-line-id="${issue.lineId}"]`,
        ...(issue.sectionId != null
          ? [
              `[data-section-id="${issue.sectionId}"]`,
              `[data-section-row="${issue.sectionId}"]`,
            ]
          : []),
        ...(panel ? [`[data-panel="${panel}"]`] : []),
      ]);
      return;
    }
    if (issue.sectionId != null) {
      let panel: string | null = null;
      for (const [gridId, rows] of grids) {
        const row = rows.find((r) => r.sectionId === issue.sectionId);
        if (row) {
          expand(gridId, row);
          panel = gridId;
          break;
        }
      }
      // Single-section grids (Free Cash Flows, Post Tax Return) draw no
      // section bar of their own: the section's first row is the target
      // there, and the panel after that.
      focus([
        `[data-section-id="${issue.sectionId}"]`,
        `[data-section-row="${issue.sectionId}"]`,
        ...(panel ? [`[data-panel="${panel}"]`] : []),
      ]);
      return;
    }
    if (issue.missingSection) {
      const gridId = gridOfMissing(issue.missingSection);
      expand(gridId);
      focus([
        `[data-missing-section="${tok(issue.missingSection)}"]`,
        `[data-panel="${gridId}"]`,
      ]);
      return;
    }
    if (issue.header) {
      // A header error usually names one Key Input ("Discount rate …",
      // "WACC …"): land on that field, else on the panel.
      const input = keyInputOfMessage(issue.message);
      focus([
        ...(input ? [`[data-key-input="${input}"]`] : []),
        `[data-panel="key"]`,
      ]);
    }
  };

  /**
   * The Key Input a header-level message is about, by its label or its code
   * spelled as words ("DISCOUNT_RATE" -> "discount rate"), longest match first
   * so "Terminal growth rate" wins over a shorter label it contains.
   */
  const keyInputOfMessage = (message: string): string | null => {
    const text = ` ${message.toLowerCase().replace(/[^a-z0-9%]+/g, " ")} `;
    const words = (s: string) =>
      ` ${s.toLowerCase().replace(/[^a-z0-9%]+/g, " ").trim()} `;
    let best: { code: string; len: number } | null = null;
    keyInputs.forEach((k) => {
      [k.label, k.code].forEach((name) => {
        const w = words(name ?? "");
        if (w.trim() && text.includes(w) && (!best || w.length > best.len)) {
          best = { code: k.code, len: w.length };
        }
      });
    });
    return (best as { code: string; len: number } | null)?.code ?? null;
  };

  /**
   * Placeholder rows for template sections the upload is missing, so the
   * screen keeps the FinEval layout (a Consideration table, a Revenue bar, …)
   * and a "Section X is missing" error has somewhere to land. Rendered after
   * the grid's own rows: the section has no lines of its own to sit among.
   */
  const missingSectionRows = (gridId: string, colSpan: number, withBar: boolean) =>
    missingSections
      .filter((name) => gridOfMissing(name) === gridId)
      .map((name) => (
        <React.Fragment key={`missing:${name}`}>
          {withBar && (
            <tr
              data-missing-section={tok(name)}
              style={{ background: DARK_HEADER }}
            >
              <td
                colSpan={colSpan}
                style={{
                  padding: "10px 14px",
                  fontSize: 12,
                  fontWeight: 700,
                  color: "#fff",
                  letterSpacing: 0.5,
                  textTransform: "uppercase",
                }}
              >
                {name}
              </td>
            </tr>
          )}
          <tr
            data-missing-section={withBar ? undefined : tok(name)}
            className="mna:bg-white"
          >
            <td
              colSpan={colSpan}
              className="mna:h-10 mna:border-b mna:border-[#e5e7eb] mna:px-3 mna:align-middle mna:text-[12px] mna:italic mna:text-[#b91c1c]"
            >
              <span className="mna:inline-flex mna:items-center mna:gap-1.5">
                <AlertTriangle size={13} className="mna:shrink-0" />
                Section &quot;{name}&quot; is missing from the uploaded file.
              </span>
            </td>
          </tr>
        </React.Fragment>
      ));

  /** One full-width muted row for a panel with nothing to show. */
  const emptyRow = (colSpan: number, text: string) => (
    <tr className="mna:bg-white">
      <td
        colSpan={colSpan}
        className="mna:h-10 mna:border-b mna:border-[#e5e7eb] mna:px-3 mna:align-middle mna:text-[12px] mna:italic mna:text-[#6b7280]"
      >
        {text}
      </td>
    </tr>
  );

  return (
    <SpreadsheetProvider value={spreadsheetApi}>
      {/* Any typing anywhere in the widget un-validates immediately — Validate
          re-enables and Save Model locks before the edit is even committed
          (cells / Key Inputs only commit on blur). display:contents keeps the
          wrapper out of the layout. */}
      <div style={{ display: "contents" }} onInputCapture={onAnyInput}>
      <Toast toast={toast} onClose={() => setToast(null)} />

      {confirmDelete && (
        <div
          onClick={() => setConfirmDelete(null)}
          className="mna:fixed mna:inset-0 mna:z-[300] mna:flex mna:items-center mna:justify-center mna:bg-black/45"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="mna:max-w-[420px] mna:min-w-[340px] mna:rounded-lg mna:bg-white mna:px-[22px] mna:py-5 mna:shadow-[0_10px_30px_rgba(0,0,0,.2)]"
          >
            <div className="mna:mb-2 mna:text-[14px] mna:font-bold mna:text-[#111827]">
              Delete line item
            </div>
            <div className="mna:mb-[18px] mna:text-[13px] mna:text-[#374151]">
              Are you sure you want to delete
              {confirmDelete.name ? (
                <>
                  {" "}
                  <strong>&quot;{confirmDelete.name}&quot;</strong>
                </>
              ) : (
                ""
              )}
              ?
            </div>
            <div className="mna:flex mna:justify-end mna:gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                className="mna:rounded-md mna:border mna:border-black mna:bg-white mna:px-3.5 mna:py-1.5 mna:text-[12px] mna:font-semibold mna:text-black"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  confirmDelete.run();
                  setConfirmDelete(null);
                }}
                className="mna:rounded-md mna:border mna:border-black mna:bg-white mna:px-3.5 mna:py-1.5 mna:text-[12px] mna:font-bold mna:text-black"
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Validation errors from the staging GET — Prod Dev's list: one entry
          per "|"-separated message, numbered, and clicking one jumps to the
          line / section / missing-section placeholder it belongs to. */}
      {validationIssues.length > 0 && (
        <div
          style={{
            margin: "0 0 12px",
            border: "1px solid #fecaca",
            background: "#fef2f2",
            borderRadius: 8,
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "8px 14px",
              background: "#fee2e2",
              color: "#b91c1c",
              fontSize: 12,
              fontWeight: 700,
              display: "flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            <X size={14} />
            {validationIssues.length} validation{" "}
            {validationIssues.length === 1 ? "error" : "errors"}
          </div>
          <div style={{ minHeight: 88, maxHeight: 200, overflowY: "auto" }}>
            {validationIssues.map((issue, i) => {
              const hasTarget = issueHasTarget(issue);
              return (
                <div
                  key={i}
                  role={hasTarget ? "button" : undefined}
                  tabIndex={hasTarget ? 0 : undefined}
                  onClick={() => hasTarget && goToIssue(issue)}
                  onKeyDown={(e) => {
                    if (hasTarget && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      goToIssue(issue);
                    }
                  }}
                  title={hasTarget ? "Go to field" : undefined}
                  style={{
                    display: "flex",
                    gap: 8,
                    padding: "8px 14px",
                    fontSize: 12,
                    color: "#991b1b",
                    borderTop: i === 0 ? "none" : "1px solid #fecaca",
                    cursor: hasTarget ? "pointer" : "default",
                  }}
                  onMouseEnter={(e) => {
                    if (hasTarget) e.currentTarget.style.background = "#fee2e2";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = "transparent";
                  }}
                >
                  <span style={{ fontWeight: 700, minWidth: 18, flexShrink: 0 }}>
                    {i + 1}.
                  </span>
                  <span style={{ flex: 1 }}>{issue.message}</span>
                  {hasTarget && (
                    <ChevronRight
                      size={14}
                      style={{ flexShrink: 0, color: "#dc2626" }}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="mna:rounded-[10px] mna:border mna:border-slate-200 mna:bg-white mna:shadow-sm">
        <div className="mna:flex mna:items-center mna:justify-between mna:border-b mna:p-3">
          <div className="mna:flex mna:items-center mna:gap-2">
            {loading && (
              <span className="mna:flex mna:items-center mna:gap-2 mna:text-[13px] mna:text-[#6b7280]">
                <RefreshCw size={14} className="mna:animate-spin" />
                Loading financial data…
              </span>
            )}
          </div>
          {/* Right-aligned group: just the collapse toggle, matching Prod
              Dev's toolbar (no year stepper, no "+ Add Section" control). */}
          <div className="mna:flex mna:items-center mna:gap-2">
            <button
              type="button"
              onClick={toggleAll}
              className="mna:rounded mna:border mna:border-[#d1d5db] mna:bg-white mna:px-3 mna:py-1.5 mna:text-[12px] mna:text-[#374151]"
            >
              {allExpanded ? "Collapse All" : "Expand All"}
            </button>
          </div>
        </div>

        <div className="mna:p-4">
          {/* Key Inputs (left) and Consideration (right), side by side above
              Combined Operating Results, as in the wireframe. */}
          <div className="mna:flex mna:items-start mna:gap-6">
            {/* Key inputs — one input per row: INPUT | VALUE */}
            <div className="mna:w-1/3 mna:shrink-0" data-panel="key">
              <div className="mna:rounded-t mna:bg-[#2d3748] mna:px-3 mna:py-2 mna:text-xs mna:font-bold mna:uppercase mna:text-white">
                Key Inputs
              </div>
              <div data-hscroll className="mna:overflow-auto mna:rounded-b">
                <table className="mna:w-full mna:table-fixed mna:border-collapse mna:text-sm">
                  <thead>
                    <tr className="mna:h-[35px] mna:bg-[#e5e7eb] mna:text-xs mna:font-semibold mna:text-[#374151]">
                      <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-left mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">
                        INPUT
                      </th>
                      <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-right mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">
                        VALUE
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {keyInputs.map((input) => (
                      <tr
                        key={input.code}
                        className={rowBgClass(false)}
                        data-key-input={input.code}
                      >
                        <td className={`mna:h-10 mna:border-b mna:border-r mna:border-[#e5e7eb] mna:px-3 mna:align-middle ${TEMPLATE_LABEL_CLASS}`}>
                          {input.label}
                        </td>
                        <td className="mna:h-10 mna:border-b mna:border-r mna:border-[#e5e7eb] mna:px-3 mna:text-right mna:align-middle">
                          <div className="mna:flex mna:items-center mna:justify-end mna:gap-2">
                            <PercentInput
                              value={input.value}
                              onValueChange={(v) => setKeyInputValue(input.code, v)}
                              numberFormat={numberFormat}
                              allowNegative={keyInputAllowsNegative(input.code)}
                              readOnly={isReadonly}
                              inputCode={input.code}
                            />
                            <span className="mna:text-sm mna:text-slate-500">%</span>
                          </div>
                        </td>
                      </tr>
                    ))}
                    {keyInputs.length === 0 &&
                      emptyRow(2, "No key inputs in the uploaded file.")}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Consideration — Cash / Deferred / Contingent, moved out of
                Combined Operating Results into its own panel. Always shown,
                as on FinEval: an upload without it gets a placeholder that
                its "Section 'Consideration' is missing" error points at. */}
              <div className="mna:min-w-0 mna:flex-1" data-panel="con">
                <div className="mna:rounded-t mna:bg-[#2d3748] mna:px-3 mna:py-2 mna:text-xs mna:font-bold mna:uppercase mna:text-white">
                  Consideration
                </div>
                <div data-hscroll className="mna:overflow-auto mna:rounded-b">
                  <table className="mna:w-full mna:table-fixed mna:border-collapse mna:text-sm">
                    <GridColgroup showActions={!isReadonly} yearCount={conYearIdx.length} />
                    <thead>
                      <tr className="mna:h-[35px] mna:bg-[#e5e7eb] mna:text-xs mna:font-semibold mna:text-[#374151]">
                        {!isReadonly && <th className="mna:border-b mna:border-r mna:border-[#d1d5db]" />}
                        <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-left mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">TYPE</th>
                        {conYearIdx.map((i) => (
                          <th key={i} className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-right mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">
                            {fyLabel(i)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {gridRows("con", conRows, conRows, setConRows, conYearIdx)}
                      {missingSectionRows("con", gridColSpan(conYearIdx, false), false)}
                      {conRows.length === 0 &&
                        !missingSections.some((n) => gridOfMissing(n) === "con") &&
                        emptyRow(
                          gridColSpan(conYearIdx, false),
                          "No consideration lines in the uploaded file.",
                        )}
                    </tbody>
                  </table>
                </div>
              </div>
          </div>

          {/* Combined Operating Results */}
          <div className="mna:mt-6" data-panel="cor">
            <div className="mna:rounded-t mna:bg-[#2d3748] mna:px-3 mna:py-2 mna:text-xs mna:font-bold mna:text-white">
              Combined Operating Results
            </div>
            <div data-hscroll className="mna:overflow-auto mna:rounded-b">
              <table className="mna:w-full mna:min-w-[700px] mna:table-fixed mna:border-collapse mna:text-sm">
                <GridColgroup showActions={!isReadonly} yearCount={allYearIdx.length} cagr />
                {gridHead(true, true)}
                <tbody>
                  {gridRows("cor", corRows, corRows, setCorRows, allYearIdx, true, true)}
                  {missingSectionRows("cor", gridColSpan(allYearIdx, true), true)}
                </tbody>
              </table>
            </div>
          </div>

          {/* Combined Free Cash Flows */}
          <div className="mna:mt-6" data-panel="fcf">
            {panelTitle("fcf", "Combined Free Cash Flows")}
            {!isPanelCollapsed("fcf") && (
            <div data-hscroll className="mna:overflow-auto mna:rounded-b">
              <table className="mna:w-full mna:min-w-[700px] mna:table-fixed mna:border-collapse mna:text-sm">
                <GridColgroup showActions={!isReadonly} yearCount={allYearIdx.length} />
                {gridHead(false)}
                <tbody>
                  {gridRows("fcf", fcfRows, fcfRows, setFcfRows, allYearIdx)}
                  {missingSectionRows("fcf", gridColSpan(allYearIdx, false), false)}
                </tbody>
              </table>
            </div>
            )}
          </div>

          {/* Post Tax Return */}
          <div className="mna:mt-6" data-panel="ptr">
            {panelTitle("ptr", "Post Tax Return")}
            {!isPanelCollapsed("ptr") && (
            <div data-hscroll className="mna:overflow-auto mna:rounded-b">
              <table className="mna:w-full mna:min-w-[700px] mna:table-fixed mna:border-collapse mna:text-sm">
                <GridColgroup showActions={!isReadonly} yearCount={projYearIdx.length} />
                <thead>
                  <tr className="mna:h-[35px] mna:bg-[#e5e7eb] mna:text-xs mna:font-semibold mna:text-[#374151]">
                    {!isReadonly && <th className="mna:border-b mna:border-r mna:border-[#d1d5db]" />}
                    <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-left mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">LINE ITEM</th>
                    {projYearIdx.map((i) => (
                      <th key={i} className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-right mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">
                        {fyLabel(i)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {gridRows("ptr", ptrRows, ptrRows, setPtrRows, projYearIdx)}
                </tbody>
              </table>
            </div>
            )}
          </div>

          {/* NPV Calculation */}
          <div className="mna:mt-6 mna:w-full" data-panel="npv">
            {panelTitle("npv", "NPV Calculation")}
            {!isPanelCollapsed("npv") && (
            <div className="mna:overflow-hidden mna:rounded-b mna:bg-white">
              <table className="mna:w-full mna:table-fixed mna:border-collapse mna:text-sm">
                {/* No actions column: the NPV block takes neither new rows
                    nor deletions, so a permanently empty 36px gutter would be
                    dead space. */}
                <colgroup>
                  <col style={{ width: LABEL_COL_WIDTH }} />
                  {[0, 1, 2].map((c) => (
                    <col key={c} style={{ minWidth: 120 }} />
                  ))}
                </colgroup>
                <thead>
                  <tr className="mna:h-[35px] mna:bg-[#e5e7eb] mna:text-xs mna:font-semibold mna:text-[#374151]">
                    <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-left mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">Component</th>
                    <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-right mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">Target (Standalone)</th>
                    <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-right mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">Experian Factor</th>
                    <th className="mna:border-b mna:border-r mna:border-[#d1d5db] mna:px-2 mna:py-1.5 mna:text-right mna:text-[10px] mna:font-bold mna:uppercase mna:text-[#374151]">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {npvRows.map((row, rowIdx) => {
                    const locked = isRowLocked(row, isReadonly);
                    if (npvHidden.has(row.id)) return null;
                    return (
                      <tr
                        key={row.id}
                        className={rowBgClass(locked)}
                        data-line-id={row.lineId ?? undefined}
                        data-npv-key={row.apiKey}
                      >
                        <td className="mna:h-10 mna:overflow-hidden mna:border-b mna:border-r mna:border-[#e5e7eb] mna:px-3 mna:align-middle">
                          {locked ? (
                            <div
                              title={row.label}
                              className={`mna:overflow-hidden mna:text-ellipsis mna:whitespace-nowrap ${labelTextClass(row.isCalculated)}`}
                            >
                              {row.label}
                            </div>
                          ) : (
                            <input
                              title={row.label}
                              className={`mna:w-full mna:overflow-hidden mna:bg-transparent mna:text-ellipsis mna:whitespace-nowrap mna:outline-none ${row.isCustom === false ? TEMPLATE_LABEL_CLASS : labelTextClass(false)}`}
                              value={row.label}
                              placeholder="New component..."
                              onChange={(e) =>
                                updateRowLabel(npvRows, setNpvRows, row.id, e.target.value)
                              }
                            />
                          )}
                        </td>
                        {[0, 1, 2].map((c) => (
                          <td key={c} className="mna:h-10 mna:border-b mna:border-r mna:border-[#e5e7eb] mna:p-0 mna:text-right mna:align-middle">
                            <SpreadsheetCell
                              gridId="npv"
                              row={rowIdx}
                              col={c}
                              className="mna:w-full mna:text-right"
                              value={cellText(row, row.values[c])}
                              editValue={cellSeed(row, row.values[c])}
                              accept={cellAccept(row)}
                              readOnly={locked}
                              calculated={!!row.isCalculated}
                            />
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            )}
          </div>

          {/* Sections the user added — below everything the template defines.
              No panel title of its own: each section carries its own dark bar,
              and a wrapper would be a title for a block that has no name. */}
          {cusRows.length > 0 && (
            <div className="mna:mt-6">
              <div data-hscroll className="mna:overflow-auto mna:rounded">
                <table className="mna:w-full mna:min-w-[700px] mna:table-fixed mna:border-collapse mna:text-sm">
                  <GridColgroup
                    showActions={!isReadonly}
                    yearCount={allYearIdx.length}
                    cagr
                  />
                  {gridHead(true, true)}
                  <tbody>
                    {gridRows("cus", cusRows, cusRows, setCusRows, allYearIdx, true, true)}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
      </div>
    </SpreadsheetProvider>
  );
};

export default Table;