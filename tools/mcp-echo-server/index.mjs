#!/usr/bin/env node
// Server MCP di prova: strumenti `echo` e `add`.
// Uso: node tools/mcp-echo-server/index.mjs [--port 4790]   Streamable HTTP, senza stato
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

if (stdio) {
  await build().connect(new StdioServerTransport())
} else {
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
}
