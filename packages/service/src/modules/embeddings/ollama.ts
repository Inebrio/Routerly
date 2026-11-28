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
      const body = await response.text();
      throw new Error(`Ollama embedding request failed (${response.status}): ${body}`);
    }

    const json = (await response.json()) as OllamaEmbedResponse;
    // Ollama does not report token counts for embedding calls.
    return { embeddings: json.embeddings, inputTokens: 0 };
  }
}
