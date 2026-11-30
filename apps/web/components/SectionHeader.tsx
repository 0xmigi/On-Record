/**
 * Uppercase, letter-spaced section header with a small circled-i
 * affordance explaining what the section is.
 */
import { statAnchor } from "@/lib/stat-routes";

export function SectionHeader({ title, info }: { title: string; info: string }) {
  return (
    // the id is what a stat share route (app/[stat]) scrolls to
    <h2 className="section-header" id={statAnchor(title)}>
      <span>{title}</span>
      <span className="info-dot" data-tip={info} tabIndex={0} aria-label={info} role="note">
        i
      </span>
    </h2>
  );
}
