#!/usr/bin/env node
// Server MCP di prova (Streamable HTTP, senza stato): strumenti `echo` e `add`.
// Uso: node tools/mcp-echo-server/index.mjs [--port 4790]
import http from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const TOOLS = [
  { name: 'echo', description: 'Restituisce il testo ricevuto.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
  { name: 'add', description: 'Somma due numeri.', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false } },
]

function build() {
  const s = new Server({ name: 'routerly-echo', version: '1.0.0' }, { capabilities: { tools: {} } })
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
  s.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const a = params.arguments ?? {}
    if (params.name === 'echo') return { content: [{ type: 'text', text: String(a.text) }] }
    if (params.name === 'add') return { content: [{ type: 'text', text: String(Number(a.a) + Number(a.b)) }] }
    return { content: [{ type: 'text', text: `Strumento sconosciuto: ${params.name}` }], isError: true }
  })
  return s
}

const arg = process.argv.indexOf('--port')
const port = Number(arg > 0 ? process.argv[arg + 1] : process.env.PORT ?? 4790)
http.createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url?.startsWith('/mcp')) { res.writeHead(405).end(); return }
  let body = ''
  for await (const c of req) body += c
  const t = new StreamableHTTPServerTransport({ enableJsonResponse: true })
  await build().connect(t)
  await t.handleRequest(req, res, JSON.parse(body || '{}'))
}).listen(port, () => console.log(`routerly-mcp-echo: http://localhost:${port}/mcp`))
