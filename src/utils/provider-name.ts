/**
 * Provider names as the SDK keys them. Users write `OpenAI`, ` groq ` or `gemini` (Google's other prefix); the model
 * list, the settings, routing and the generator tables all compare one form: trimmed, lower-cased, `gemini` read as
 * `google`.
 */

/** The SDK's name for a provider or custom prefix: trimmed, lower-cased, `gemini` read as `google`; in: the model list, the settings, routing and the generator tables, out: the key they store and look up. */
export function canonicalProvider(name: string): string {
  const lower = name.trim().toLowerCase();
  return lower === "gemini" ? "google" : lower;
}

/** A `provider/model` string with its provider part in the SDK's form (`Gemini/x` -> `google/x`); a bare id is only trimmed; in: the model list's defaults and the saved model choice, out: the string compared with the list. */
export function canonicalModelId(model: string): string {
  const text = model.trim();
  const slash = text.indexOf("/");
  return slash > 0 ? `${canonicalProvider(text.slice(0, slash))}/${text.slice(slash + 1)}` : text;
}

/** The model id to hand an adapter. Adapters drop one `provider/`, so an id that itself starts with it (`openrouter/free`, `groq/compound`) is given the prefix again. */
export function adapterModelId(provider: string, id: string): string {
  return id.toLowerCase().startsWith(`${provider}/`) ? `${provider}/${id}` : id;
}
