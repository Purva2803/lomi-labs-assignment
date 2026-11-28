import OpenAI from "openai";
import { zodResponseFormat } from "openai/helpers/zod";
import {
  SYSTEM_PROMPT,
  buildUserPrompt,
  extractionSchemaFor,
  type LlmExtraction,
} from "@lomi/core";
import { ExtractionError } from "./errors.js";

export interface ExtractionResult {
  output: LlmExtraction;
  rawResponse: string;
}

/** Provider-agnostic seam: the worker only depends on this. */
export interface Extractor {
  readonly model: string;
  extract(type: string, text: string, prompt: { system: string; user: string }): Promise<ExtractionResult>;
}

export function buildPrompt(type: string, text: string) {
  return { system: SYSTEM_PROMPT, user: buildUserPrompt(type, text) };
}

export class OpenAIExtractor implements Extractor {
  private client: OpenAI | null;

  constructor(
    apiKey: string | undefined,
    readonly model: string,
  ) {
    // SDK retries 429/5xx itself (maxRetries); our own retries are per attempt on top.
    this.client = apiKey ? new OpenAI({ apiKey, maxRetries: 2, timeout: 60_000 }) : null;
  }

  async extract(type: string, _text: string, prompt: { system: string; user: string }): Promise<ExtractionResult> {
    if (!this.client) throw new ExtractionError("OPENAI_API_KEY is not set — add it to .env and retry", false);
    let completion;
    try {
      completion = await this.client.beta.chat.completions.parse({
        model: this.model,
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        response_format: zodResponseFormat(extractionSchemaFor(type), "extraction"),
      });
    } catch (err) {
      if (err instanceof OpenAI.APIError) {
        const status = err.status ?? 0;
        const retryable = status === 0 || status === 408 || status === 409 || status === 429 || status >= 500;
        throw new ExtractionError(`OpenAI API error ${status}: ${err.message}`, retryable);
      }
      // zod/JSON parse failure of the model output: try again.
      throw new ExtractionError(`model output could not be parsed: ${(err as Error).message}`, true);
    }
    const raw = JSON.stringify(completion);
    const message = completion.choices[0]?.message;
    if (message?.refusal) throw new ExtractionError(`model refused: ${message.refusal}`, false, raw);
    if (!message?.parsed) throw new ExtractionError("model returned no structured output", true, raw);
    return { output: message.parsed as LlmExtraction, rawResponse: raw };
  }
}
