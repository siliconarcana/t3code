import { create } from "zustand";

import type { CustomSnoozeOptions, SnoozeChoice } from "./CustomSnoozeDialog.logic";

export type { SnoozeChoice };
type Request = {
  // Fork: keys the dialog per request, so a replacing request starts from its own options.
  readonly id: number;
  readonly options: CustomSnoozeOptions;
  readonly resolve: (choice: SnoozeChoice | null) => void;
};

let nextRequestId = 0;

export const useCustomSnoozeRequest = create<{ request: Request | null }>(() => ({
  request: null,
}));

export function requestCustomSnooze(
  options: CustomSnoozeOptions = {},
): Promise<SnoozeChoice | null> {
  useCustomSnoozeRequest.getState().request?.resolve(null);
  return new Promise((resolve) =>
    useCustomSnoozeRequest.setState({ request: { id: nextRequestId++, options, resolve } }),
  );
}

export function finishCustomSnooze(choice: SnoozeChoice | null) {
  const request = useCustomSnoozeRequest.getState().request;
  useCustomSnoozeRequest.setState({ request: null });
  request?.resolve(choice);
}
