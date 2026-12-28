/**
 * Steps through the main chat's threads for the next/previous update shortcut. The timeline knows
 * the threads and registers the stepper here while mounted; the shortcut runs in ChatView.
 */
const steppers = new Map<string, (step: 1 | -1 | "latest") => void>();

export function setActivityStepper(
  threadKey: string,
  stepper: ((step: 1 | -1 | "latest") => void) | null,
) {
  if (stepper) steppers.set(threadKey, stepper);
  else steppers.delete(threadKey);
}

export function stepActivity(threadKey: string, step: 1 | -1 | "latest") {
  steppers.get(threadKey)?.(step);
}
