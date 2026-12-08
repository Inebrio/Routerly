import type { EmbeddingProvider, EmbedResult } from './types.js';

interface OllamaEmbedResponse {
  embeddings: number[][];
}

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  private readonly baseURL: string;

  constructor(endpoint?: string, private readonly apiKey?: string) {
    // Chat uses the OpenAI-compatible endpoint (.../v1); /api/embed lives at the server root.
    this.baseURL = (endpoint ?? 'http://localhost:11434').replace(/\/+$/, '').replace(/\/v1$/, '');
  }

  async embed(texts: string[], model: string): Promise<EmbedResult> {
    const url = `${this.baseURL}/api/embed`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model, input: texts }),
    });

    if (!response.ok) {
      const text = await response.text();
      let body: unknown;
      try { body = JSON.parse(text); } catch { body = { error: { message: text } }; }
      // Status, headers and body travel with the error, as for a completion: the resilience layer
      // classifies a 400 as a bad request (not a connection fault), a 404 as a missing model and
      // honours a 429's retry-after (ROUT-1086).
      throw Object.assign(new Error(`Ollama embedding request failed (${response.status}): ${text}`), {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        error: body,
      });
    }

    const json = (await response.json()) as OllamaEmbedResponse;
    // Ollama does not report token counts for embedding calls.
    return { embeddings: json.embeddings, inputTokens: 0 };
  }
}
