import { useEffect, useState } from 'react';

/**
 * What a router is bound to for one kind. Three visible states, no sentinel strings:
 * `undefined` = custom (the router's own settings), a string = that profile,
 * `null` = profile mode with no profile (optimizer and security only).
 */
export type ProfileChoice = string | null | undefined;

/**
 * Local (unsaved) choice between a shared profile, no profile and the router's
 * own custom settings. Nothing here reaches the service: the tab persists the
 * draft only when the user saves. `assigned` is the stored binding.
 */
export function useProfileDraft(assigned: ProfileChoice) {
  // Boxed so that "no draft" is distinguishable from a draft of undefined (custom).
  const [draft, setDraft] = useState<{ value: ProfileChoice } | null>(null);
  // A refreshed router means the stored binding changed (a save): drop the draft.
  useEffect(() => setDraft(null), [assigned]);
  const selected = draft ? draft.value : assigned;
  return {
    selected,
    isCustom: selected === undefined,
    isNone: selected === null,
    isPending: selected !== assigned,
    selectProfile: (id: string) => setDraft({ value: id }),
    selectNone: () => setDraft({ value: null }),
    selectCustom: () => setDraft({ value: undefined }),
    discard: () => setDraft(null),
  };
}
