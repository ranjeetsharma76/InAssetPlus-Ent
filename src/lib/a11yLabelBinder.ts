/**
 * Accessible form labels (audit A-17).
 *
 * Most forms render a visible <label> next to its field without linking them, so screen readers
 * announce unnamed fields and clicking the label does nothing. Rather than editing hundreds of
 * forms, this binder links each unlinked label to the single field that directly follows it.
 * Nothing changes visually: it only adds ids / htmlFor attributes.
 *
 * A label is linked only when all of these hold:
 *  - it has no htmlFor and contains no field of its own;
 *  - its next element sibling is a field, or contains exactly one field;
 *  - that field has no accessible name yet (no aria-label, aria-labelledby or linked label).
 */

const FIELD_SELECTOR = 'input:not([type="hidden"]):not([type="button"]):not([type="submit"]):not([type="reset"]), select, textarea';
const DONE_ATTR = 'data-a11y-label-bound';
let counter = 0;

function isField(el: Element | null): el is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  return !!el && el.matches(FIELD_SELECTOR);
}

function findTargetField(label: HTMLLabelElement): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null {
  const next = label.nextElementSibling;
  if (!next) return null;
  if (isField(next)) return next;
  const nested = next.querySelectorAll(FIELD_SELECTOR);
  return nested.length === 1 ? (nested[0] as HTMLInputElement) : null;
}

function hasAccessibleName(field: HTMLElement): boolean {
  if (field.getAttribute('aria-label') || field.getAttribute('aria-labelledby')) return true;
  const labels = (field as HTMLInputElement).labels;
  return !!labels && labels.length > 0;
}

export function bindUnlinkedLabels(root: ParentNode = document): void {
  // Re-link labels whose field was replaced by a re-render
  root.querySelectorAll<HTMLLabelElement>(`label[${DONE_ATTR}="linked"]`).forEach((label) => {
    if (!label.htmlFor || !document.getElementById(label.htmlFor)) {
      label.removeAttribute('for');
      label.removeAttribute(DONE_ATTR);
    }
  });
  const labels = root.querySelectorAll<HTMLLabelElement>(`label:not([for]):not([${DONE_ATTR}])`);
  labels.forEach((label) => {
    label.setAttribute(DONE_ATTR, '1');
    if (label.querySelector(FIELD_SELECTOR)) return; // already wraps its field
    if (!label.textContent || !label.textContent.trim()) return;
    const field = findTargetField(label);
    if (!field || hasAccessibleName(field)) return;
    if (!field.id) {
      counter += 1;
      field.id = `ap-field-${counter}`;
    }
    label.htmlFor = field.id;
    label.setAttribute(DONE_ATTR, 'linked');
  });
}

/** Watches the document and links labels as forms and modals render. */
export function startAccessibleLabelBinder(): () => void {
  if (typeof window === 'undefined' || typeof MutationObserver === 'undefined') return () => {};
  let scheduled = false;
  const run = () => {
    scheduled = false;
    try {
      bindUnlinkedLabels(document);
    } catch {
      // Accessibility enhancement only; never break the page
    }
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(run);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true });
  schedule();
  return () => observer.disconnect();
}
