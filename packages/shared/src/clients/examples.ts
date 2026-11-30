import { AUTO_MODEL } from './registry.js';

export type ExampleLanguage = 'curl' | 'python' | 'node' | 'browser' | 'java' | 'go' | 'csharp' | 'php' | 'ruby';
export type ExampleVariant = 'simple' | 'streaming' | 'tools';

export const EXAMPLE_LANGUAGES: readonly { id: ExampleLanguage; label: string }[] = [
  { id: 'curl', label: 'curl' },
  { id: 'python', label: 'Python' },
  { id: 'node', label: 'Node.js' },
  { id: 'browser', label: 'Browser' },
  { id: 'java', label: 'Java' },
  { id: 'go', label: 'Go' },
  { id: 'csharp', label: 'C#' },
  { id: 'php', label: 'PHP' },
  { id: 'ruby', label: 'Ruby' },
];
export const EXAMPLE_VARIANTS: readonly ExampleVariant[] = ['simple', 'streaming', 'tools'];

export const EXAMPLE_PLACEHOLDER_TOKEN = 'sk-rt-YOUR_TOKEN';

export interface ExampleOptions {
  /** Gateway root, e.g. http://localhost:3000 (the OpenAI base is `<root>/v1`). */
  baseUrl: string;
  /** Router name, written in the header comment. Omit when no router is chosen. */
  routerName?: string | undefined;
  /** Token placeholder; the dashboard never holds a raw token. */
  token?: string | undefined;
  model?: string | undefined;
}

const TOOL = '{"type":"function","function":{"name":"get_weather","description":"Current weather for a city","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}';

function body(model: string, variant: ExampleVariant): string {
  const prompt = variant === 'tools' ? 'What is the weather in Rome?' : 'Hello!';
  const extra = variant === 'streaming' ? ',"stream":true' : variant === 'tools' ? `,"tools":[${TOOL}]` : '';
  return `{"model":"${model}","messages":[{"role":"user","content":"${prompt}"}]${extra}}`;
}

const COMMENT: Record<ExampleLanguage, string> = {
  curl: '#', python: '#', ruby: '#', node: '//', browser: '//', java: '//', go: '//', csharp: '//', php: '//',
};

/** Code for one language and variant, ready to paste: endpoint, model and a token placeholder. */
export function buildExample(lang: ExampleLanguage, variant: ExampleVariant, o: ExampleOptions): string {
  const root = o.baseUrl.replace(/\/$/, '');
  const v1 = `${root}/v1`;
  const url = `${v1}/chat/completions`;
  const token = o.token ?? EXAMPLE_PLACEHOLDER_TOKEN;
  const model = o.model ?? AUTO_MODEL;
  const b = body(model, variant);
  const c = COMMENT[lang];
  const head = o.routerName
    ? `${c} Router: ${o.routerName}. Replace the token with one from Routers > ${o.routerName} > Token.\n`
    : `${c} Replace the token with one of your router tokens (Routers > your router > Token).\n`;
  const stream = variant === 'streaming';
  const code = BODY[lang]({ v1, url, token, model, b, stream, variant });
  // PHP: the comment goes inside the opening tag, or it is printed as text.
  return lang === 'php' ? code.replace('<?php\n', `<?php\n${head}`) : head + code;
}

interface Ctx { v1: string; url: string; token: string; model: string; b: string; stream: boolean; variant: ExampleVariant }

const PY_TOOLS = `tools = [{
    "type": "function",
    "function": {
        "name": "get_weather",
        "description": "Current weather for a city",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
    },
}]
`;
const JS_TOOLS = `const tools = [{
  type: "function",
  function: {
    name: "get_weather",
    description: "Current weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
}];
`;

const BODY: Record<ExampleLanguage, (x: Ctx) => string> = {
  curl: x => `curl ${x.stream ? '-N ' : ''}${x.url} \\
  -H "Authorization: Bearer ${x.token}" \\
  -H "Content-Type: application/json" \\
  -d '${x.b}'`,

  python: x => `from openai import OpenAI

client = OpenAI(base_url="${x.v1}", api_key="${x.token}")
${x.variant === 'tools' ? PY_TOOLS : ''}
${x.stream ? `stream = client.chat.completions.create(
    model="${x.model}",
    messages=[{"role": "user", "content": "Hello!"}],
    stream=True,
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)`
  : `response = client.chat.completions.create(
    model="${x.model}",
    messages=[{"role": "user", "content": "${x.variant === 'tools' ? 'What is the weather in Rome?' : 'Hello!'}"}],${x.variant === 'tools' ? '\n    tools=tools,' : ''}
)
message = response.choices[0].message
print(message.tool_calls if message.tool_calls else message.content)`}`,

  node: x => `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${x.v1}", apiKey: "${x.token}" });
${x.variant === 'tools' ? JS_TOOLS : ''}
${x.stream ? `const stream = await client.chat.completions.create({
  model: "${x.model}",
  messages: [{ role: "user", content: "Hello!" }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}`
  : `const response = await client.chat.completions.create({
  model: "${x.model}",
  messages: [{ role: "user", content: "${x.variant === 'tools' ? 'What is the weather in Rome?' : 'Hello!'}" }],${x.variant === 'tools' ? '\n  tools,' : ''}
});
const message = response.choices[0].message;
console.log(message.tool_calls ?? message.content);`}`,

  browser: x => `${x.stream
  ? `const res = await fetch("${x.url}", {
  method: "POST",
  headers: { Authorization: "Bearer ${x.token}", "Content-Type": "application/json" },
  body: JSON.stringify(${x.b}),
});
const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
let buffer = "";
while (true) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += value;
  const lines = buffer.split("\\n");
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    console.log(JSON.parse(line.slice(6)).choices[0]?.delta?.content ?? "");
  }
}`
  : `const res = await fetch("${x.url}", {
  method: "POST",
  headers: { Authorization: "Bearer ${x.token}", "Content-Type": "application/json" },
  body: JSON.stringify(${x.b}),
});
const data = await res.json();
console.log(data.choices[0].message);`}`,

  java: x => `import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;

public class Main {
    public static void main(String[] args) throws Exception {
        String body = """
            ${x.b}
            """;
        HttpRequest request = HttpRequest.newBuilder(URI.create("${x.url}"))
            .header("Authorization", "Bearer ${x.token}")
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(body))
            .build();
        HttpClient client = HttpClient.newHttpClient();
${x.stream
  ? `        client.send(request, HttpResponse.BodyHandlers.ofLines())
            .body()
            .filter(line -> line.startsWith("data: ") && !line.equals("data: [DONE]"))
            .forEach(System.out::println);`
  : `        HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
        System.out.println(response.body());`}
    }
}`,

  go: x => `package main

import (
${x.stream ? '\t"bufio"\n' : ''}\t"fmt"
${x.stream ? '' : '\t"io"\n'}\t"net/http"
	"strings"
)

func main() {
	body := \`${x.b}\`
	req, _ := http.NewRequest("POST", "${x.url}", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer ${x.token}")
	req.Header.Set("Content-Type", "application/json")

	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	defer res.Body.Close()
${x.stream
  ? `
	scanner := bufio.NewScanner(res.Body)
	for scanner.Scan() {
		if line := scanner.Text(); strings.HasPrefix(line, "data: ") && line != "data: [DONE]" {
			fmt.Println(line)
		}
	}`
  : `
	out, _ := io.ReadAll(res.Body)
	fmt.Println(string(out))`}
}`,

  csharp: x => `using System.Net.Http.Headers;
using System.Text;

using var client = new HttpClient();
client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", "${x.token}");

var json = """
${x.b}
""";
var request = new HttpRequestMessage(HttpMethod.Post, "${x.url}")
{
    Content = new StringContent(json, Encoding.UTF8, "application/json"),
};
${x.stream
  ? `using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
using var reader = new StreamReader(await response.Content.ReadAsStreamAsync());
while (await reader.ReadLineAsync() is { } line)
{
    if (line.StartsWith("data: ") && line != "data: [DONE]") Console.WriteLine(line);
}`
  : `var response = await client.SendAsync(request);
Console.WriteLine(await response.Content.ReadAsStringAsync());`}`,

  php: x => `<?php
$ch = curl_init("${x.url}");
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_HTTPHEADER => ["Authorization: Bearer ${x.token}", "Content-Type: application/json"],
    CURLOPT_POSTFIELDS => '${x.b}',
${x.stream
  ? `    CURLOPT_WRITEFUNCTION => function ($ch, $chunk) {
        echo $chunk; // lines "data: {...}", ending with "data: [DONE]"
        return strlen($chunk);
    },
]);
curl_exec($ch);`
  : `    CURLOPT_RETURNTRANSFER => true,
]);
echo curl_exec($ch);`}
curl_close($ch);`,

  ruby: x => `require "net/http"
require "json"

uri = URI("${x.url}")
request = Net::HTTP::Post.new(uri, "Authorization" => "Bearer ${x.token}", "Content-Type" => "application/json")
request.body = '${x.b}'

Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https") do |http|
${x.stream
  ? `  http.request(request) do |response|
    response.read_body { |chunk| print chunk } # lines "data: {...}", ending with "data: [DONE]"
  end`
  : `  puts http.request(request).body`}
end`,
};
