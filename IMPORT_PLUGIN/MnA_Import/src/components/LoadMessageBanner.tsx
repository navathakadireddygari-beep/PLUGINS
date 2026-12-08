import { useEffect, useState } from "react";
import { Info } from "lucide-react";
import { getAdminMessage, IMPORT_FE_LOAD_MSG } from "@/api/messages-api";

/**
 * Admin-maintained hint shown beside Back / Validate / Save Model.
 * Renders nothing until the text loads, or if the request fails — the hint is
 * optional and must never block the action bar.
 */
export default function LoadMessageBanner() {
  const [text, setText] = useState("");

  useEffect(() => {
    let alive = true;
    getAdminMessage(IMPORT_FE_LOAD_MSG)
      .then((t) => { if (alive) setText(t); })
      .catch(() => { /* optional hint — leave the bar as it was */ });
    return () => { alive = false; };
  }, []);

  if (!text) return null;

  // The first sentence (what Validate checks) stays plain. The rest — when
  // totals and KPIs get calculated — is what users miss, so it is bold and
  // underlined. Text with a single sentence shows as-is.
  const cut  = text.search(/[.!?]\s+\S/);
  const lead = cut < 0 ? text : text.slice(0, cut + 1);
  const rest = cut < 0 ? "" : text.slice(cut + 1).trimStart();

  return (
    <div
      role="note"
      // Colours match the success toast (Toast.tsx).
      className="mna:flex mna:min-w-0 mna:items-center mna:gap-2 mna:rounded-md mna:border-l-4 mna:border-[#436b1d] mna:bg-[#f4fceb] mna:px-3 mna:py-[7px] mna:text-[14px] mna:font-medium mna:leading-snug mna:text-[#436b1d]"
    >
      <Info size={16} className="mna:shrink-0" />
      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}><strong style={{ fontWeight: 700 }}>Note:</strong> {lead}{rest && <> <strong style={{ fontWeight: 700, textDecoration: "underline" }}>{rest}</strong></>}</span>
    </div>
  );
}
