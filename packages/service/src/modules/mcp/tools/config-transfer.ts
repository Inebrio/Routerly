import { CONFIG_EXPORT_SECTIONS, type ConfigImportPreview, type ConfigImportResult } from '@routerly/shared'
import { CONFIG_STORE } from '../../../core/tokens.js'
import type { McpToolEntry } from '../registry.js'
import { apiResult, errorResult } from './context.js'

/**
 * Export and import of the configuration (ROUT-1310): thin clients of the three routes. No tool takes a passphrase,
 * which would pass through the model's context, so MCP only handles files without secrets (or ignores them).
 */

const DOCUMENT_PROPERTY = { type: 'object', description: 'The export file as parsed JSON, as returned by export_config.' }
const IGNORE_SECRETS_PROPERTY = {
  type: 'boolean',
  description: 'Import a file that holds secrets without opening them: routers and experiments arrive with no token, connections with no credentials (disabled). Without it such a file is refused. Use `routerly import` to import the secrets.',
}
const ROUTE_PERMISSIONS = 'The token scope must also name the read permission of every section of the file.'

/** The audit keeps what happened, not the whole preview or result: they can be as large as the configuration. */
const countsOnly = (result: unknown) => {
  const { counts, outcome } = result as Partial<ConfigImportResult>
  return { ...(outcome ? { outcome } : {}), counts }
}

export const exportConfigTool: McpToolEntry = {
  name: 'export_config',
  description: "Export the configuration as a routerly-config file, without any secret (no token, no provider credential). Needs the read permission of each section asked. Requires the 'config:export' permission.",
  inputSchema: {
    type: 'object',
    properties: { sections: { type: 'array', items: { type: 'string', enum: [...CONFIG_EXPORT_SECTIONS] }, minItems: 1, description: 'Sections to export. All of them when omitted.' } },
    additionalProperties: false,
  },
  scope: 'read',
  permission: 'config:export',
  requires: CONFIG_STORE,
  async handler(input, _authCtx, api) {
    const { sections } = (input ?? {}) as { sections?: unknown }
    // The body is built here: includeTokens, includeCredentials and passphrase are never forwarded.
    return apiResult(await api.request('POST', '/api/config/export', { body: sections === undefined ? {} : { sections } }))
  },
}

export const previewConfigImportTool: McpToolEntry = {
  name: 'preview_config_import',
  description: `What importing a configuration file would do, element by element, without writing anything. Answers the baseRevision apply_config_import needs. ${ROUTE_PERMISSIONS} Requires the 'config:import' permission.`,
  inputSchema: {
    type: 'object',
    properties: { document: DOCUMENT_PROPERTY, ignoreSecrets: IGNORE_SECRETS_PROPERTY },
    required: ['document'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'config:import',
  requires: CONFIG_STORE,
  auditResult: (preview) => ({ counts: (preview as ConfigImportPreview).counts }),
  async handler(input, _authCtx, api) {
    const { document, ignoreSecrets } = (input ?? {}) as { document?: unknown; ignoreSecrets?: unknown }
    return apiResult(await api.request('POST', '/api/config/import/preview', { body: { document, ...(ignoreSecrets !== undefined ? { ignoreSecrets } : {}) } }))
  },
}

export const applyConfigImportTool: McpToolEntry = {
  name: 'apply_config_import',
  description: `Import a configuration file previewed with preview_config_import. Existing elements are left as they are unless onConflict or resolutions say replace. A failed step undoes what it can and reports the rest. ${ROUTE_PERMISSIONS} It also needs the write permissions of what it creates. Requires the 'config:import' permission.`,
  inputSchema: {
    type: 'object',
    properties: {
      document: DOCUMENT_PROPERTY,
      baseRevision: { type: 'string', description: 'The baseRevision of the preview. If the configuration changed since, nothing is written.' },
      onConflict: { type: 'string', enum: ['skip', 'replace'], description: "Existing elements that differ: leave them ('skip', the default) or update them ('replace')." },
      resolutions: { type: 'object', additionalProperties: { type: 'string', enum: ['skip', 'replace'] }, description: 'Per element, keyed <section>:<id>; wins over onConflict.' },
      ignoreSecrets: IGNORE_SECRETS_PROPERTY,
    },
    required: ['document', 'baseRevision'],
    additionalProperties: false,
  },
  scope: 'write',
  permission: 'config:import',
  requires: CONFIG_STORE,
  auditResult: countsOnly,
  async handler(input, _authCtx, api) {
    const { document, baseRevision, onConflict, resolutions, ignoreSecrets } = (input ?? {}) as Record<string, unknown>
    const res = await api.request('POST', '/api/config/import', {
      body: Object.fromEntries(Object.entries({ document, baseRevision, onConflict, resolutions, ignoreSecrets }).filter(([, v]) => v !== undefined)),
    })
    const body = res.body as { error?: string; message?: string }
    // A failed import carries what was left in place: the usual one-line error would drop it.
    if (res.status === 422 && body.error === 'config_import_failed') return errorResult(`422 ${body.error}: ${body.message}\n${JSON.stringify(body, null, 2)}`)
    return apiResult(res)
  },
}
