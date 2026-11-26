#!/usr/bin/env node
// Server MCP di prova: strumenti `echo` e `add`.
// Uso: node tools/mcp-echo-server/index.mjs [--port 4790]   Streamable HTTP, senza stato
//      node tools/mcp-echo-server/index.mjs --oauth [--port 4791] [--token-ttl <s>] [--no-dcr] [--redirect-uri <url>]
//      node tools/mcp-echo-server/index.mjs --stdio         trasporto stdio, in più `sleep` (prove di timeout)
import http from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const stdio = process.argv.includes('--stdio')
const TOOLS = [
  { name: 'echo', description: 'Restituisce il testo ricevuto.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
  { name: 'add', description: 'Somma due numeri.', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false } },
  ...(stdio ? [{ name: 'sleep', description: 'Risponde dopo i millisecondi indicati.', inputSchema: { type: 'object', properties: { ms: { type: 'number' } }, required: ['ms'], additionalProperties: false } }] : []),
]

function build() {
  const s = new Server({ name: 'routerly-echo', version: '1.0.0' }, { capabilities: { tools: {} } })
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
  s.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const a = params.arguments ?? {}
    const text = (t) => ({ content: [{ type: 'text', text: t }] })
    if (params.name === 'echo') return text(String(a.text))
    if (params.name === 'add') return text(String(Number(a.a) + Number(a.b)))
    if (params.name === 'sleep' && stdio) {
      await new Promise((r) => setTimeout(r, Number(a.ms)))
      return text('slept')
    }
    return { ...text(`Strumento sconosciuto: ${params.name}`), isError: true }
  })
  return s
}

const opt = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined }
const oauth = process.argv.includes('--oauth')
const port = Number(opt('--port') ?? process.env.PORT ?? (oauth ? 4791 : 4790))

async function mcp(req, res, body) {
  if (req.method !== 'POST') { res.writeHead(405).end(); return }
  const t = new StreamableHTTPServerTransport({ enableJsonResponse: true })
  await build().connect(t)
  await t.handleRequest(req, res, body)
}
const ready = () => console.log(`routerly-mcp-echo: http://localhost:${port}/mcp${oauth ? ' (OAuth)' : ''}`)

if (stdio) {
  await build().connect(new StdioServerTransport())
} else if (oauth) {
  const { oauthApp } = await import('./oauth.mjs')
  oauthApp({
    port, ttl: Number(opt('--token-ttl') ?? 3600), dcr: !process.argv.includes('--no-dcr'),
    redirectUri: opt('--redirect-uri') ?? 'http://localhost:3000/api/mcp-servers/oauth/callback',
    handleMcp: (req, res) => mcp(req, res, req.body),
  }).listen(port, ready)
} else {
  http.createServer(async (req, res) => {
    if (!req.url?.startsWith('/mcp')) { res.writeHead(405).end(); return }
    let body = ''
    for await (const c of req) body += c
    await mcp(req, res, JSON.parse(body || '{}'))
  }).listen(port, ready)
}
