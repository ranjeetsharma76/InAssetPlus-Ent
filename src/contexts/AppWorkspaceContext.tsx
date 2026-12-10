import React, { createContext, useContext } from 'react';
import { User } from '../types/inasset.ts';
import { EditionProfile, getEditionProfile } from '../../shared/editionProfile.ts';

export interface AppWorkspaceContextValue {
  currentUser: User | null;
  edition: EditionProfile;
  selectedCompanyId: number | null;
  selectedSiteId: number | null;
  asOfDate: string;
}

const DEFAULT_VALUE: AppWorkspaceContextValue = {
  currentUser: null,
  edition: getEditionProfile('ENTERPRISE'),
  selectedCompanyId: null,
  selectedSiteId: null,
  asOfDate: new Date().toISOString().slice(0, 10),
};

const AppWorkspaceContext = createContext<AppWorkspaceContextValue>(DEFAULT_VALUE);

export const AppWorkspaceProvider: React.FC<{
  value: AppWorkspaceContextValue;
  children: React.ReactNode;
}> = ({ value, children }) => (
  <AppWorkspaceContext.Provider value={value}>{children}</AppWorkspaceContext.Provider>
);

export function useAppWorkspace(): AppWorkspaceContextValue {
  return useContext(AppWorkspaceContext);
}
