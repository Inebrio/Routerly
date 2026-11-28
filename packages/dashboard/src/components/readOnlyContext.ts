import { createContext } from 'react';

/**
 * Set by read-only wrappers (ReadOnlyFieldset and the like), which block clicks: the section then shows its
 * content open, so whoever can only read still sees thresholds and parameters (ROUT-879).
 */
export const ReadOnlyContext = createContext(false);
