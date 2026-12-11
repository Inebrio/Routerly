/**
 * Configuration export file (ROUT-1308): a versioned JSON document with the configuration a caller may read.
 * Without an explicit request it carries no secret; requested secrets (router and experiment tokens, connection
 * credentials) travel only inside `secrets`, encrypted with a passphrase the user chose (scrypt + AES-256-GCM).
 */

import type { ExperimentConfig } from './experiments.js';
import type { ModelInstance, Permission, Profile, ProviderConnection, RouterConfig, RouterToken } from './config.js';
import type { SpendGroupConfig } from './spend-groups.js';

export const CONFIG_EXPORT_FORMAT = 'routerly-config';
export const CONFIG_EXPORT_VERSION = 1;
export const CONFIG_EXPORT_SECTIONS = ['connections', 'models', 'spendGroups', 'profiles', 'routers', 'experiments'] as const;
export type ConfigExportSection = (typeof CONFIG_EXPORT_SECTIONS)[number];
/** Shortest passphrase accepted to encrypt the secrets block, in Unicode code points after NFC normalisation. */
export const CONFIG_PASSPHRASE_MIN_LENGTH = 12;

/** Length in code points after NFC: an emoji counts once, the same phrase typed composed or decomposed counts the same. */
export const configPassphraseLength = (passphrase: string): number => [...passphrase.normalize('NFC')].length;

/** Read permission of each section: export and import never show more than the GET routes of the same data. */
export const CONFIG_SECTION_PERMISSION: Record<ConfigExportSection, Permission> = {
  connections: 'connections:read',
  models: 'connections:read',
  spendGroups: 'spend-groups:read',
  profiles: 'profiles:read',
  routers: 'router:read',
  experiments: 'experiments:read',
};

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

/** Largest import body accepted (`POST /api/config/import*`): above it the route answers 413 `payload_too_large`. */
export const CONFIG_IMPORT_MAX_BYTES = 10 * 1024 * 1024;

/** One changed top-level field. `redacted` entries name the field and carry no values (audit log, import preview). */
export interface FieldChange { field: string; before?: unknown; after?: unknown; redacted?: true }

/** Body of `POST /api/config/import/preview` (ROUT-1318). */
export interface ConfigImportPreviewRequest {
  /** The export file as parsed JSON. */
  document: unknown;
  /** Opens the file's `secrets` block; never stored, logged or returned. */
  passphrase?: string;
  /** Import the clear part of a file with secrets without opening them. */
  ignoreSecrets?: boolean;
}

export type ConfigImportAction = 'create' | 'update' | 'unchanged' | 'conflict';
export const CONFIG_IMPORT_CONFLICT_CODES = ['invalid', 'not_in_scope', 'reference_missing', 'name_exists', 'router_in_other_group'] as const;
/** The element a conflict points at: a missing reference, or the router already held by another spend group. */
export interface ConfigImportRef { section: ConfigExportSection; id: string }
/** Why an element cannot be imported; one per element, the first in this order. */
export type ConfigImportConflictCode = (typeof CONFIG_IMPORT_CONFLICT_CODES)[number];
/**
 * What the import will do differently from the file: a connection created disabled (`credentials_required`), fields
 * no route writes (`not_importable`), tokens left out (`token_in_use`), fields an update cannot empty (`not_clearable`,
 * reported by the import itself when it replaces, ROUT-1320; the preview never emits it).
 */
export type ConfigImportNote = 'credentials_required' | 'not_clearable' | 'not_importable' | 'token_in_use';

export interface ConfigImportItem {
  section: ConfigExportSection;
  /** The id in the file (`<section>[<index>]` when the element has no usable id). */
  id: string;
  name?: string;
  action: ConfigImportAction;
  code?: ConfigImportConflictCode;
  /** Where the conflict is: field path, a fixed English message and, when another element is the cause, which one. */
  detail?: { path: string; message: string; ref?: ConfigImportRef }[];
  /** Fields that differ from the instance (`update`); secret fields only named, never valued. */
  changes?: FieldChange[];
  notes?: { note: ConfigImportNote; fields?: string[] }[];
  /** Tokens of a router or experiment: how many will be added, which are left out and why. Never a value. */
  tokens?: { add: number; skipped: { id: string; code: 'token_in_use' }[] };
}

/** Answer of `POST /api/config/import/preview`: nothing is written. */
export interface ConfigImportPreview {
  items: ConfigImportItem[];
  counts: Record<ConfigImportAction, number>;
  /** Fingerprint of the instance state the preview was computed on; the import refuses a different one (409). */
  baseRevision: string;
  /** `none` = the file has no secrets block, `opened` = decrypted with the passphrase, `ignored` = left out on request. */
  secrets: 'none' | 'opened' | 'ignored';
}

/**
 * Body of `POST /api/config/import` (ROUT-1319): the preview request plus the `baseRevision` the preview answered.
 * `replace` updates the elements the preview marks `update` (ROUT-1320); `skip`, the default, leaves them as they are.
 */
export interface ConfigImportRequest extends ConfigImportPreviewRequest {
  baseRevision: string;
  onConflict?: 'skip' | 'replace';
  /**
   * Per element, keyed `<section>:<id>`, wins over `onConflict`: `skip` leaves a new element out (its dependents become
   * `reference_missing`) or an existing one as it is; `replace` updates an existing element. A conflicting element is
   * never written, whatever the choice.
   */
  resolutions?: Record<string, 'skip' | 'replace'>;
}

/** Why an element of the file was not written. */
export type ConfigImportSkipReason = ConfigImportConflictCode | 'update_needs_replace' | 'not_selected';

export interface ConfigImportResult {
  /** `success` = no step failed; `rolled_back` = a step failed and every creation was undone; `partial` = some could not be. */
  outcome: 'success' | 'rolled_back' | 'partial';
  /**
   * Elements created or replaced, with the route steps done (`POST`, `PUT`, `PATCH`, `PUT profiles`, `POST state`,
   * `POST token`). `updated` marks an existing element that was replaced (ROUT-1320); `notClearable` lists its fields
   * the update route cannot write or empty, left as they are on the instance.
   */
  applied: { section: ConfigExportSection; id: string; name?: string; steps: string[]; updated?: true; notClearable?: string[] }[];
  /** Elements left out; the `unchanged` ones are only counted. */
  skipped: { section: ConfigExportSection; id: string; name?: string; reason: ConfigImportSkipReason; detail?: { path: string; message: string }[] }[];
  /** Tokens left out of a created router or experiment because their value or id is held elsewhere. */
  tokensSkipped: { section: 'routers' | 'experiments'; owner: string; id: string; code: 'token_in_use' }[];
  /** The step that stopped the import: the route's status and error body. */
  failed?: { section: ConfigExportSection; id: string; name?: string; step: string; status: number; error: unknown };
  rolledBack: { section: ConfigExportSection; id: string }[];
  /**
   * Changes left in place: the element was changed by someone else since the import wrote it (`changed_since_import`),
   * the DELETE of a creation was refused (`delete_failed`), or an update could not be put back (`restore_failed`:
   * a refused write, or a field the route cannot empty; `fields` names them).
   */
  notRolledBack: { section: ConfigExportSection; id: string; reason: 'changed_since_import' | 'delete_failed' | 'restore_failed'; status?: number; fields?: string[]; /** Copy of the element's file taken before the import. */ backup?: string }[];
  /** Copies of the configuration files taken before the first write (paths on the server). */
  backups: string[];
  counts: { applied: number; skipped: number; unchanged: number; failed: number; rolledBack: number; notRolledBack: number };
}
