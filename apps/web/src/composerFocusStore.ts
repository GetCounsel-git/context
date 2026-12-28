import { create } from "zustand";

/** Which of the main chat and its open thread holds the app's one message input. */
export const useMainInputClaimStore = create<{
  /** The open thread whose input a click in the main chat took; null leaves it with the thread. */
  readonly claimedFor: string | null;
  readonly claim: (rootId: string | null) => void;
}>((set) => ({
  claimedFor: null,
  claim: (claimedFor) => set({ claimedFor }),
}));
