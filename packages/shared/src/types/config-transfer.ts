/**
 * Configuration export file (ROUT-1308): a versioned JSON document with the configuration a caller may read.
 * Without an explicit request it carries no secret; requested secrets (router and experiment tokens, connection
 * credentials) travel only inside `secrets`, encrypted with a passphrase the user chose (scrypt + AES-256-GCM).
 */

import type { ExperimentConfig } from './experiments.js';
import type { ModelInstance, Profile, ProviderConnection, RouterConfig, RouterToken } from './config.js';
import type { SpendGroupConfig } from './spend-groups.js';

export const CONFIG_EXPORT_FORMAT = 'routerly-config';
export const CONFIG_EXPORT_VERSION = 1;
export const CONFIG_EXPORT_SECTIONS = ['connections', 'models', 'spendGroups', 'profiles', 'routers', 'experiments'] as const;
export type ConfigExportSection = (typeof CONFIG_EXPORT_SECTIONS)[number];
/** Shortest passphrase accepted to encrypt the secrets block, in Unicode code points after NFC normalisation. */
export const CONFIG_PASSPHRASE_MIN_LENGTH = 12;

/** Body of `POST /api/config/export`. */
export interface ConfigExportRequest {
  /** Absent = every section. */
  sections?: ConfigExportSection[];
  includeTokens?: boolean;
  includeCredentials?: boolean;
  /** Required when a secret is included; never stored, logged or returned. */
  passphrase?: string;
}

export interface ConfigExportSecrets {
  /** What the encrypted payload holds. */
  contains: { tokens: boolean; credentials: boolean };
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string };
  /** Base64 ciphertext of a `ConfigExportSecretPayload`. */
  data: string;
}

/** A router or experiment token as exported: the stored token without the fields that move with its use. */
export type ExportedToken = Omit<RouterToken, 'lastUsedAt' | 'revision'>;

/** Plain text of `secrets.data`, keyed by the id of the router, experiment or connection. */
export interface ConfigExportSecretPayload {
  routerTokens?: Record<string, ExportedToken[]>;
  experimentTokens?: Record<string, ExportedToken[]>;
  /** Credentials in the input shape of `POST /api/connections` (instance-encrypted fields decrypted to `*Plain`). */
  connectionCredentials?: Record<string, Record<string, unknown>>;
}

export interface ConfigExportDocument {
  format: typeof CONFIG_EXPORT_FORMAT;
  version: typeof CONFIG_EXPORT_VERSION;
  exportedAt: string;
  routerlyVersion: string;
  /** Sections present in the file; an empty section is `[]`, a section not asked for is absent. */
  sections: ConfigExportSection[];
  connections?: Array<Partial<ProviderConnection>>;
  models?: Array<Partial<ModelInstance>>;
  spendGroups?: Array<Partial<SpendGroupConfig>>;
  profiles?: Array<Partial<Profile>>;
  routers?: Array<Partial<RouterConfig>>;
  experiments?: Array<Partial<ExperimentConfig>>;
  secrets?: ConfigExportSecrets;
}
