import React from 'react';
import {
  Company,
  Site,
  Department,
  Employee,
  Vendor,
  AssetCategory,
  AssetClass,
  AssetCatalogItem,
  User,
} from '../types/inasset.ts';
import { AssetFormModal } from './AssetFormModal.tsx';

interface RegisterAssetModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  companies: Company[];
  sites: Site[];
  departments: Department[];
  employees: Employee[];
  vendors: Vendor[];
  categories: AssetCategory[];
  classes: AssetClass[];
  selectedCompanyId: number | null;
  initialCatalogItem?: AssetCatalogItem | null;
  currentUser?: User | null;
  domain?: 'ITAM' | 'EAM' | 'ALL';
}

export const RegisterAssetModal: React.FC<RegisterAssetModalProps> = (props) => {
  return <AssetFormModal {...props} mode="create" />;
};
