// The one place the backend talks to Claude. The API key lives in Secrets
// Manager (ANTHROPIC_SECRET_ID names it); without it, `claudeFromEnv` returns
// undefined and every AI-written post falls back to its fixed text.

import Anthropic from "@anthropic-ai/sdk";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

export const CLAUDE_MODEL = "claude-opus-5-5";

export interface AskOptions {
  system: string;
  prompt: string;
  /** Give up after this long; the caller then uses its fallback. */
  timeoutMs: number;
  maxTokens: number;
  /** When set, the reply is JSON matching this schema (structured outputs). */
  schema?: Record<string, unknown>;
}

export interface Claude {
  /** The reply's text. Rejects on any failure, refusal or cut-off reply. */
  ask(options: AskOptions): Promise<string>;
}

function claudeWithSecret(secretId: string): Claude {
  let client: Promise<Anthropic> | undefined;
  const getClient = (): Promise<Anthropic> => {
    client ??= (async () => {
      const res = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretId }));
      const apiKey = (res.SecretString ?? "").trim();
      if (!apiKey.startsWith("sk-ant-")) throw new Error("The Anthropic API key secret isn't set.");
      return new Anthropic({ apiKey, maxRetries: 0 });
    })();
    client.catch(() => {
      client = undefined; // read the secret again next time
    });
    return client;
  };

  return {
    async ask({ system, prompt, timeoutMs, maxTokens, schema }) {
      const anthropic = await getClient();
      const response = await anthropic.beta.messages.create(
        {
          model: CLAUDE_MODEL,
          max_tokens: maxTokens,
          output_config: { effort: "low", ...(schema ? { format: { type: "json_schema" as const, schema } } : {}) },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system,
          messages: [{ role: "user", content: prompt }],
        },
        { timeout: timeoutMs },
      );
      if (response.stop_reason !== "end_turn") throw new Error(`No usable reply (stop reason ${response.stop_reason}).`);
      return response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
    },
  };
}

let fromEnv: Claude | undefined;

/** The Lambdas' Claude, or undefined when no key is configured (tests, local). */
export function claudeFromEnv(): Claude | undefined {
  const secretId = process.env.ANTHROPIC_SECRET_ID;
  if (!secretId) return undefined;
  fromEnv ??= claudeWithSecret(secretId);
  return fromEnv;
}
