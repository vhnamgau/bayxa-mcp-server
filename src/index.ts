#!/usr/bin/env node
/**
 * Bayxa MCP Server
 * -----------------
 * Exposes the five Bayxa AI APIs as Model Context Protocol (MCP) tools:
 *
 *   1. bayxa_web_reader   -> Web Reader (Markdown/HTML/text extraction + LLM extract)
 *   2. bayxa_ai_auditor   -> AI Readiness & llms.txt Auditor
 *   3. bayxa_web_search   -> AI Web Search (web + news, optional RAG grounding)
 *   4. bayxa_screenshot   -> Web Screenshot & PDF Generator
 *   5. bayxa_doc_parser   -> Document Parser (PDF/DOCX/... -> Markdown/JSON + LLM extract)
 *
 * The server is intentionally config-driven: every tool is one entry in the
 * `TOOLS` array below. Adding a sixth API only requires appending one object.
 *
 * Transport : stdio (usable from Claude Desktop, Cursor, Cline, Roo Code, ...)
 * Auth      : BAYXA_API_KEY is sent as `x-api-market-key` (API.market) or as
 *             `x-rapidapi-key` + `x-rapidapi-host` (RapidAPI).
 */

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Configuration (environment)
// ---------------------------------------------------------------------------

const SERVER_NAME = "bayxa-mcp-server";
const SERVER_VERSION = "1.1.0";

/** API.market unified base. API.market publishes web-screenshot as `/shot`. */
const APIMARKET_BASE_URL = (
  process.env.BAYXA_APIMARKET_BASE_URL ??
  "https://prod.api.market/api/v1/bayxa"
).replace(/\/+$/, "");

/** RapidAPI host, e.g. `bayxa.p.rapidapi.com` (shown on the RapidAPI Hub page). */
const RAPIDAPI_HOST = process.env.BAYXA_RAPIDAPI_HOST ?? "bayxa.p.rapidapi.com";

/** Optional full base override for RapidAPI (defaults to https://<host>). */
const RAPIDAPI_BASE_URL = (
  process.env.BAYXA_RAPIDAPI_BASE_URL ?? `https://${RAPIDAPI_HOST}`
).replace(/\/+$/, "");

/** Header carrying the API.market key (legacy alias: x-magicapi-key). */
const APIMARKET_KEY_HEADER = process.env.BAYXA_API_KEY_HEADER ?? "x-api-market-key";

/** Per-request timeout. Several tools (LLM extraction, PDF) can be slow. */
const REQUEST_TIMEOUT_MS = Number(process.env.BAYXA_TIMEOUT_MS ?? 180_000);

type Provider = "apimarket" | "rapidapi";

const rawProvider = (process.env.BAYXA_PROVIDER ?? "apimarket").trim().toLowerCase();
const PROVIDER: Provider = rawProvider === "rapidapi" ? "rapidapi" : "apimarket";

if (rawProvider !== "apimarket" && rawProvider !== "rapidapi") {
  console.error(
    `[${SERVER_NAME}] Invalid BAYXA_PROVIDER="${rawProvider}". ` +
      `Use "apimarket" (default) or "rapidapi".`
  );
  process.exit(1);
}

const API_KEY = (process.env.BAYXA_API_KEY ?? "").trim();
if (!API_KEY) {
  console.error(
    `[${SERVER_NAME}] Missing BAYXA_API_KEY. ` +
      `Get a free key at https://api.market/store/bayxa and set it in the MCP client config.`
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ToolArgs = Record<string, unknown>;

interface ResolvedRequest {
  /** Path relative to the API.market base, e.g. `/web-reader/v1/scrape`. */
  apiMarketPath: string;
  /** Path relative to the RapidAPI base, e.g. `/web-reader/v1/scrape`. */
  rapidapiPath: string;
  /** JSON body sent with the POST request. */
  body: Record<string, unknown>;
}

interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  /** Zod raw shape used by the MCP tool input schema. */
  inputSchema: z.ZodRawShape;
  /** Optional synchronous argument validation. Return an error message or null. */
  validate?: (args: ToolArgs) => string | null;
  /** Map validated MCP arguments to the provider-independent HTTP request. */
  resolve: (args: ToolArgs) => ResolvedRequest;
  /** Optional custom result formatter (used for images / PDFs). */
  formatResult?: (
    payload: unknown,
    args: ToolArgs
  ) => Promise<CallToolResult> | CallToolResult;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function compact(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function jsonText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], isError };
}

function stripDataUri(base64: string): string {
  return base64.replace(/^data:[^;]+;base64,/, "");
}

async function saveBase64(
  base64: string,
  extension: string,
  outputPath?: string
): Promise<string> {
  const target = outputPath
    ? path.resolve(outputPath)
    : path.join(
        tmpdir(),
        `bayxa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${extension}`
      );

  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, Buffer.from(stripDataUri(base64), "base64"));
  return target;
}

// ---------------------------------------------------------------------------
// HTTP layer
// ---------------------------------------------------------------------------

function buildUrl(request: ResolvedRequest): string {
  return PROVIDER === "rapidapi"
    ? `${RAPIDAPI_BASE_URL}${request.rapidapiPath}`
    : `${APIMARKET_BASE_URL}${request.apiMarketPath}`;
}

function buildHeaders(): Record<string, string> {
  const base: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}`,
  };

  if (PROVIDER === "rapidapi") {
    return {
      ...base,
      "x-rapidapi-key": API_KEY,
      "x-rapidapi-host": RAPIDAPI_HOST,
    };
  }

  return { ...base, [APIMARKET_KEY_HEADER]: API_KEY };
}

async function callApi(request: ResolvedRequest): Promise<unknown> {
  const url = buildUrl(request);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: buildHeaders(),
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Network error while calling ${url} (${PROVIDER}): ${reason}. ` +
        `Check your connection, BAYXA_PROVIDER and the API key.`
    );
  }

  const raw = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  let payload: unknown = raw;

  if (contentType.includes("application/json") && raw.length > 0) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = raw;
    }
  }

  if (!response.ok) {
    const body = asRecord(payload);
    const upstreamMessage =
      body.message ?? body.detail ?? body.error ?? raw.slice(0, 600) ?? "";

    let hint = "";
    if (response.status === 401 || response.status === 403) {
      hint =
        " The API key is missing, invalid, or not subscribed to this product.";
    } else if (response.status === 429) {
      hint =
        " Rate limit reached. API.market free plans allow roughly 1 request/second.";
    } else if (
      String(upstreamMessage).toLowerCase().includes("no active subscription")
    ) {
      hint =
        " Subscribe/activate the product in your API.market or RapidAPI dashboard.";
    }

    throw new Error(
      `HTTP ${response.status} ${response.statusText} from ${url}.${hint}\n\n` +
        `Upstream response:\n${jsonText(payload)}`
    );
  }

  return payload;
}

// ---------------------------------------------------------------------------
// Image / PDF result formatting
// ---------------------------------------------------------------------------

async function formatScreenshotResult(
  payload: unknown,
  args: ToolArgs
): Promise<CallToolResult> {
  const data = asRecord(asRecord(payload).data);
  const outputType = args.output_type === "pdf" ? "pdf" : "screenshot";
  const outputPath =
    typeof args.output_path === "string" ? args.output_path : undefined;

  if (outputType === "pdf") {
    const base64 = data.pdf_base64;
    if (typeof base64 === "string" && base64.length > 0) {
      const file = await saveBase64(base64, "pdf", outputPath);
      return textResult(
        `PDF generated successfully and saved to: ${file}\n` +
          `Size: ${data.file_size_bytes ?? "unknown"} bytes\n` +
          `Meta: ${jsonText(asRecord(payload).meta ?? {})}`
      );
    }
    return textResult(jsonText(payload));
  }

  const format = typeof data.format === "string" ? data.format : "png";
  const mimeFormat = format === "jpg" ? "jpeg" : format;
  const base64 = data.image_base64;

  if (typeof base64 === "string" && base64.length > 0) {
    if (outputPath) {
      const file = await saveBase64(base64, mimeFormat, outputPath);
      return textResult(
        `Screenshot captured (${data.width ?? "?"}x${data.height ?? "?"}) and saved to: ${file}\n` +
          `Size: ${data.file_size_bytes ?? "unknown"} bytes`
      );
    }

    return {
      content: [
        {
          type: "image",
          data: stripDataUri(base64),
          mimeType: `image/${mimeFormat}`,
        },
        {
          type: "text",
          text:
            `Screenshot captured: ${data.width ?? "?"}x${data.height ?? "?"} ` +
            `${format}, ${data.file_size_bytes ?? "unknown"} bytes.`,
        },
      ],
    };
  }

  return textResult(jsonText(payload));
}

// ---------------------------------------------------------------------------
// TOOLS — the single source of truth. Append one object to add an API.
// ---------------------------------------------------------------------------

const TOOLS: ToolDefinition[] = [
  // -------------------------------------------------------------------------
  // 1. Web Reader
  // -------------------------------------------------------------------------
  {
    name: "bayxa_web_reader",
    title: "Bayxa Web Reader",
    description:
      "Fetch any webpage and return clean LLM-ready content: Markdown (default), HTML, " +
      "cleaned HTML, plain text, links, images and screenshots. Uses smart hybrid routing " +
      "(fast HTTP first, pre-warmed Chromium for JavaScript-heavy or anti-bot pages). " +
      "Optionally run structured LLM extraction over the page with a JSON Schema. " +
      "Use this when you need the actual content of a URL rather than a search snippet.",
    inputSchema: {
      url: z.string().url().describe("Absolute http(s) URL of the page to read."),
      formats: z
        .array(
          z.enum([
            "markdown",
            "html",
            "cleaned_html",
            "text",
            "links",
            "images",
            "screenshot",
          ])
        )
        .optional()
        .describe("Output formats. Defaults to ['markdown']."),
      render_js: z
        .union([z.boolean(), z.literal("auto")])
        .optional()
        .describe(
          "'auto' (default) tries HTTP then falls back to Chromium; true forces the browser; false forces HTTP only."
        ),
      only_main_content: z
        .boolean()
        .optional()
        .describe("Keep only the main article content (default true)."),
      wait_for: z
        .string()
        .optional()
        .describe("CSS selector to wait for before capturing (browser path only)."),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(60000)
        .optional()
        .describe("Fixed delay in milliseconds after page load (browser path only)."),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("Maximum render time in milliseconds."),
      device: z
        .enum(["desktop", "mobile"])
        .optional()
        .describe("Device profile: desktop (1920x1080) or mobile (390x844)."),
      headers: z
        .record(z.string())
        .optional()
        .describe("Extra HTTP headers sent to the target site."),
      actions: z
        .array(z.record(z.unknown()))
        .optional()
        .describe("Browser interactions, e.g. [{'type':'scroll_bottom'}]."),
      include_tags: z
        .array(z.string())
        .optional()
        .describe("Allow-list of HTML tag names to keep."),
      exclude_tags: z
        .array(z.string())
        .optional()
        .describe("Deny-list of HTML tag names to remove."),
      extract: z
        .object({
          prompt: z
            .string()
            .describe("Natural-language instruction for the LLM extraction."),
          schema: z
            .record(z.unknown())
            .describe("JSON Schema the extracted object must conform to."),
        })
        .optional()
        .describe("Run LLM structured extraction and return data.extracted_json."),
      max_age: z
        .number()
        .int()
        .min(0)
        .max(86400)
        .optional()
        .describe("Cache TTL in seconds. 0 bypasses the cache."),
    },
    resolve: (args) => ({
      apiMarketPath: "/web-reader/v1/scrape",
      rapidapiPath: "/web-reader/v1/scrape",
      body: compact({
        url: args.url,
        formats: args.formats,
        render_js: args.render_js,
        only_main_content: args.only_main_content,
        wait_for: args.wait_for,
        wait_ms: args.wait_ms,
        timeout_ms: args.timeout_ms,
        device: args.device,
        headers: args.headers,
        actions: args.actions,
        include_tags: args.include_tags,
        exclude_tags: args.exclude_tags,
        extract: args.extract,
        max_age: args.max_age,
      }),
    }),
  },

  // -------------------------------------------------------------------------
  // 2. AI Readiness & llms.txt Auditor
  // -------------------------------------------------------------------------
  {
    name: "bayxa_ai_auditor",
    title: "Bayxa AI Readiness & llms.txt Auditor",
    description:
      "Audit how AI-ready a webpage is. Checks AI crawler access in robots.txt, the presence " +
      "and quality of /llms.txt, main-content extractability, metadata quality, structured " +
      "data (JSON-LD, microdata, OpenGraph, RDFa) and semantic structure. Returns a weighted " +
      "score from 0 to 100, an A-F grade, per-check details and prioritized fixes. " +
      "Use this to diagnose why an AI agent may struggle to read or cite a site.",
    inputSchema: {
      url: z.string().url().describe("Absolute http(s) URL of the page to audit."),
      max_age: z
        .number()
        .int()
        .min(0)
        .max(86400)
        .optional()
        .describe("Cache TTL in seconds. 0 bypasses the cache."),
    },
    resolve: (args) => ({
      apiMarketPath: "/ai-auditor/v1/audit",
      rapidapiPath: "/ai-auditor/v1/audit",
      body: compact({ url: args.url, max_age: args.max_age }),
    }),
  },

  // -------------------------------------------------------------------------
  // 3. AI Web Search
  // -------------------------------------------------------------------------
  {
    name: "bayxa_web_search",
    title: "Bayxa AI Web Search",
    description:
      "Search the live web or the latest news through a self-hosted SearXNG engine. Returns " +
      "titles, URLs, snippets and a ready-to-paste `llm_context` block for grounding. " +
      "Set scrape_top_n to 1-3 to fetch the top result pages and attach their full Markdown. " +
      "Use this whenever you need fresh facts, sources or citations beyond your training data.",
    inputSchema: {
      query: z
        .string()
        .min(1)
        .max(500)
        .describe("The search query (plain text, 1-500 characters)."),
      kind: z
        .enum(["web", "news"])
        .optional()
        .describe("'web' (default) for general search or 'news' for fresh news results."),
      category: z
        .enum(["general", "news", "it", "science"])
        .optional()
        .describe("Search category (web search only)."),
      time_range: z
        .enum(["day", "week", "month", "year"])
        .optional()
        .describe("Only return results published within this time range."),
      language: z
        .enum(["en", "vi", "all"])
        .optional()
        .describe("Preferred result language."),
      safesearch: z
        .number()
        .int()
        .min(0)
        .max(2)
        .optional()
        .describe("SafeSearch: 0=off, 1=moderate, 2=strict."),
      max_results: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe("Maximum number of results (1-20, default 10)."),
      scrape_top_n: z
        .number()
        .int()
        .min(0)
        .max(3)
        .optional()
        .describe(
          "RAG grounding depth: scrape the top N pages and attach their Markdown (0-3)."
        ),
      max_age: z
        .number()
        .int()
        .min(0)
        .max(86400)
        .optional()
        .describe("Cache TTL in seconds. 0 bypasses the cache."),
    },
    resolve: (args) => {
      const isNews = args.kind === "news";
      return {
        apiMarketPath: isNews ? "/web-search/v1/news" : "/web-search/v1/search",
        rapidapiPath: isNews ? "/web-search/v1/news" : "/web-search/v1/search",
        body: compact({
          q: args.query,
          category: isNews ? undefined : args.category,
          time_range: args.time_range,
          language: args.language,
          safesearch: args.safesearch,
          max_results: args.max_results,
          scrape_top_n: args.scrape_top_n,
          max_age: args.max_age,
        }),
      };
    },
  },

  // -------------------------------------------------------------------------
  // 4. Web Screenshot & PDF Generator
  // -------------------------------------------------------------------------
  {
    name: "bayxa_screenshot",
    title: "Bayxa Web Screenshot & PDF Generator",
    description:
      "Capture any webpage as a PNG, JPEG or WebP image (full-page or a single CSS element) " +
      "or render a webpage / raw HTML into a print-ready PDF. Supports desktop and mobile " +
      "profiles, device scale factor, dark mode, ad/tracker blocking, cookie-banner hiding " +
      "and pre-capture interactions. Set output_type='pdf' for documents. Screenshots are " +
      "returned as image content unless output_path is provided.",
    inputSchema: {
      output_type: z
        .enum(["screenshot", "pdf"])
        .optional()
        .describe("'screenshot' (default) or 'pdf'."),
      url: z
        .string()
        .url()
        .optional()
        .describe("Absolute http(s) URL to capture. Required for screenshots."),
      html: z
        .string()
        .optional()
        .describe("Raw HTML to render as PDF (ignored when url is also supplied)."),
      output_path: z
        .string()
        .optional()
        .describe(
          "Optional filesystem path to save the binary output. When omitted, screenshots are returned as image content and PDFs are written to the OS temp directory."
        ),
      format: z
        .enum(["png", "jpeg", "webp"])
        .optional()
        .describe("Screenshot image format (default png)."),
      quality: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Compression quality for jpeg/webp (1-100)."),
      full_page: z
        .boolean()
        .optional()
        .describe("Capture the full scrollable page (default true)."),
      selector: z
        .string()
        .optional()
        .describe("Capture only the element matching this CSS selector."),
      paper_format: z
        .enum(["A4", "Letter", "Legal"])
        .optional()
        .describe("PDF paper format (default A4)."),
      landscape: z
        .boolean()
        .optional()
        .describe("Render the PDF in landscape orientation."),
      margin_mm: z
        .number()
        .int()
        .min(0)
        .max(50)
        .optional()
        .describe("Uniform PDF page margin in millimetres (default 10)."),
      print_background: z
        .boolean()
        .optional()
        .describe("Include page background colours and images in the PDF."),
      device: z
        .enum(["desktop", "mobile"])
        .optional()
        .describe("Device profile: desktop (1920x1080) or mobile (390x844)."),
      device_scale_factor: z
        .number()
        .min(0.5)
        .max(3)
        .optional()
        .describe("Device pixel ratio (0.5-3.0, default 1)."),
      dark_mode: z
        .boolean()
        .optional()
        .describe("Force the page to render in dark mode."),
      block_ads: z
        .boolean()
        .optional()
        .describe("Block advertising, analytics and tracking requests."),
      hide_cookie_banners: z
        .boolean()
        .optional()
        .describe("Hide cookie-consent popups before capture."),
      wait_for: z
        .string()
        .optional()
        .describe("CSS selector to wait for before capturing."),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(30000)
        .optional()
        .describe("Fixed delay in milliseconds after page load (max 30000)."),
      actions: z
        .array(z.record(z.unknown()))
        .optional()
        .describe("Browser interactions, e.g. [{'type':'scroll_bottom'}]."),
      headers: z
        .record(z.string())
        .optional()
        .describe("Extra HTTP headers sent to the target site."),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(120000)
        .optional()
        .describe("Maximum page load time in milliseconds."),
      max_age: z
        .number()
        .int()
        .min(0)
        .max(86400)
        .optional()
        .describe("Cache TTL in seconds. 0 bypasses the cache."),
    },
    validate: (args) => {
      const isPdf = args.output_type === "pdf";
      if (!isPdf && typeof args.url !== "string") {
        return "`url` is required when output_type is 'screenshot'.";
      }
      if (isPdf && typeof args.url !== "string" && typeof args.html !== "string") {
        return "Provide either `url` or `html` when output_type is 'pdf'.";
      }
      return null;
    },
    resolve: (args) => {
      const isPdf = args.output_type === "pdf";
      return {
        apiMarketPath: isPdf ? "/shot/v1/pdf" : "/shot/v1/screenshot",
        rapidapiPath: isPdf ? "/shot/v1/pdf" : "/shot/v1/screenshot",
        body: isPdf
          ? compact({
              url: args.url,
              html: args.html,
              paper_format: args.paper_format,
              landscape: args.landscape,
              margin_mm: args.margin_mm,
              print_background: args.print_background,
              device: args.device,
              device_scale_factor: args.device_scale_factor,
              dark_mode: args.dark_mode,
              block_ads: args.block_ads,
              hide_cookie_banners: args.hide_cookie_banners,
              wait_for: args.wait_for,
              wait_ms: args.wait_ms,
              actions: args.actions,
              headers: args.headers,
              timeout_ms: args.timeout_ms,
              max_age: args.max_age,
            })
          : compact({
              url: args.url,
              format: args.format,
              quality: args.quality,
              full_page: args.full_page,
              selector: args.selector,
              device: args.device,
              device_scale_factor: args.device_scale_factor,
              dark_mode: args.dark_mode,
              block_ads: args.block_ads,
              hide_cookie_banners: args.hide_cookie_banners,
              wait_for: args.wait_for,
              wait_ms: args.wait_ms,
              actions: args.actions,
              headers: args.headers,
              timeout_ms: args.timeout_ms,
              max_age: args.max_age,
            }),
      };
    },
    formatResult: formatScreenshotResult,
  },

  // -------------------------------------------------------------------------
  // 5. Document Parser
  // -------------------------------------------------------------------------
  {
    name: "bayxa_doc_parser",
    title: "Bayxa Document Parser",
    description:
      "Parse a document (PDF, DOCX, PPTX, XLSX, HTML, PNG, JPG, WEBP) from an absolute URL into " +
      "clean, LLM-ready content. Returns Markdown by default, or Docling document JSON. Two " +
      "modes: 'fast' runs Docling on CPU only; 'vlm' additionally calls a local qwen2.5vl model " +
      "for schema extraction or chart descriptions (auto-upgraded when extract_schema is set or " +
      "describe_charts is true). Use this when the source you need is a document file rather " +
      "than a webpage. Documents are capped at 20 MB (30 pages in fast mode, 5 in vlm mode).",
    inputSchema: {
      url: z
        .string()
        .url()
        .describe("Absolute http(s) URL of a downloadable document to parse."),
      mode: z
        .enum(["fast", "vlm"])
        .optional()
        .describe(
          "'fast' (default) = Docling on CPU only; 'vlm' also uses the qwen2.5vl model. Auto-upgraded to 'vlm' when extract_schema is set or options.describe_charts is true."
        ),
      output_format: z
        .enum(["markdown", "json"])
        .optional()
        .describe("'markdown' (default) returns cleaned Markdown; 'json' returns Docling document JSON."),
      extract_schema: z
        .record(z.unknown())
        .optional()
        .describe(
          "JSON Schema (object of field -> JSON type, or a full schema) describing structured data to extract with the VLM. A non-empty value forces mode='vlm' and returns data in content.structured_data."
        ),
      options: z
        .object({
          ocr_lang: z
            .array(z.string())
            .optional()
            .describe(
              "OCR languages for scanned docs/images (e.g. ['en','vi']). RapidOCR handles en/zh; other languages use EasyOCR. Omit for text PDFs."
            ),
          describe_charts: z
            .boolean()
            .optional()
            .describe("Describe charts, figures and diagrams with the VLM (forces mode='vlm')."),
          max_pages: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe(
              "Maximum pages to process (1-50); additionally capped to 30 (fast) / 5 (vlm)."
            ),
        })
        .optional()
        .describe("Optional conversion knobs (OCR language, chart descriptions, page cap)."),
    },
    validate: (args) => {
      if (typeof args.url !== "string" || args.url.length === 0) {
        return "`url` is required and must be the document's absolute http(s) URL.";
      }
      return null;
    },
    resolve: (args) => ({
      apiMarketPath: "/doc-parser/v1/parse",
      rapidapiPath: "/doc-parser/v1/parse",
      body: compact({
        url: args.url,
        mode: args.mode,
        output_format: args.output_format,
        extract_schema: args.extract_schema,
        options:
          args.options && typeof args.options === "object"
            ? compact(args.options as Record<string, unknown>)
            : undefined,
      }),
    }),
  },
];

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

async function executeTool(
  tool: ToolDefinition,
  args: ToolArgs
): Promise<CallToolResult> {
  const validationError = tool.validate?.(args);
  if (validationError) {
    return textResult(`Invalid arguments for ${tool.name}: ${validationError}`, true);
  }

  try {
    const payload = await callApi(tool.resolve(args));

    if (tool.formatResult) {
      return await tool.formatResult(payload, args);
    }

    return textResult(jsonText(payload));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return textResult(`${tool.name} failed.\n\n${message}`, true);
  }
}

// ---------------------------------------------------------------------------
// Server bootstrap
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
      },
      async (args) => executeTool(tool, args as ToolArgs)
    );
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Diagnostics go to stderr: stdout is reserved for the MCP protocol.
  console.error(
    `[${SERVER_NAME}] v${SERVER_VERSION} ready — provider=${PROVIDER}, ` +
      `tools=${TOOLS.map((tool) => tool.name).join(", ")}`
  );
}

main().catch((error) => {
  console.error(
    `[${SERVER_NAME}] Fatal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`
  );
  process.exit(1);
});
