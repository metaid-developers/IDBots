import { createContext, useContext } from 'react';

// Only the transcript that created a link can choose its destination.
// Browser events from unrelated panels retain the Studio default.
export const WorkbenchLinkContext = createContext<((uri: string) => void) | undefined>(undefined);
export const useWorkbenchLink = () => useContext(WorkbenchLinkContext);
