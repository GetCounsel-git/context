/** To the next thread with an update (older), the previous one, or straight to the newest. */
export type ActivityStep = 1 | -1 | "latest";

/**
 * The thread the next/previous update shortcut opens, from the threads newest update first and the
 * one that's open. It stops at the ends rather than wrapping, and with nothing open it starts from
 * the matching end.
 */
export function activityStepTarget<T extends { readonly id: string }>(
  items: readonly T[],
  currentId: string | null,
  step: ActivityStep,
): T | null {
  if (step === "latest") return items.at(0) ?? null;
  const at = currentId === null ? -1 : items.findIndex((item) => item.id === currentId);
  if (at === -1) return (step === 1 ? items.at(0) : items.at(-1)) ?? null;
  return items[at + step] ?? null;
}
