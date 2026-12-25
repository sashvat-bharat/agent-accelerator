import { z } from "zod";
import { ValidationError } from "../types/errors.ts";

/** A JSON Schema fragment. */
type Json = Record<string, unknown>;

// Reads one property of an unknown value, `undefined` when it is not an object; in: the Zod fallback below, out: the property.
const at = (o: unknown, key: string): unknown =>
  o !== null && (typeof o === "object" || typeof o === "function") ? (o as Json)[key] : undefined;
// Calls a method of an unknown value when it has one; in: the Zod fallback below, out: its result.
const call = (o: unknown, key: string): unknown => {
  const f = at(o, key);
  return typeof f === "function" ? (f as () => unknown).call(o) : undefined;
};
// A plain, non-array object; in: the schema helpers, out: a type guard.
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Converts a Zod schema or JSON Schema object into provider-compatible JSON Schema. A schema that cannot be converted
 * (a Zod type JSON cannot carry, such as a date, or a schema whose shape cannot be read) throws a `ValidationError`
 * naming `where` it is used, instead of sending the model a wrong schema.
 *
 * @example `const parameters = zodToJsonSchema(z.object({ query: z.string() }));`
 */
export function zodToJsonSchema(schema: unknown, where = "a schema"): Json {
  if (!schema) {
    return {
      type: "object",
      properties: {},
    };
  }

  // If already a plain JSON Schema object
  if (isJson(schema) && !("parse" in schema) && !("safeParse" in schema) && !("_def" in schema)) {
    return cleanJsonSchema(schema);
  }

  // Check if Zod schema
  if (isJson(schema) && ("parse" in schema || "_def" in schema || "~standard" in schema)) {
    // A Zod 4 schema: Zod's own converter decides, and a type it cannot represent is refused, never guessed.
    if ("_zod" in schema) return cleanJsonSchema(zod4JsonSchema(schema, where));
    try {
      const own = call(schema, "toJSONSchema");
      if (isJson(own)) return cleanJsonSchema(own);
    } catch {
      // why: another schema library's own converter failed; the shape reader below is the fallback
    }
    const extracted = extractZodObjectSchema(schema);
    if (extracted) return extracted;
    throw new ValidationError(
      `[Agent Accelerator] The schema of ${where} cannot be converted to JSON Schema: it is not a Zod 4 schema and its object shape cannot be read. Use a Zod 4 schema, or give a JSON Schema yourself (a tool's \`parameters\`, or a JSON Schema as the output schema).`
    );
  }

  return {
    type: "object",
    properties: {},
  };
}

/**
 * Recursively removes $schema/$defs/definitions but preserves additionalProperties when explicitly set (S4 fix)
 * S10: resolves $ref against $defs before stripping (agent-accel typebox-helpers inline)
 */
/**
 * Removes unsupported schema metadata and resolves local `$ref` definitions.
 *
 * @example `const clean = cleanJsonSchema(rawSchema);`
 */
export function cleanJsonSchema(schema: Json, rootDefs?: Json, seenRefs: Set<string> = new Set()): Json {
  if (typeof schema !== "object" || schema === null) {
    return schema;
  }
  // Capture defs at root for $ref resolution
  const defs = rootDefs ?? (schema["$defs"] as Json | undefined) ?? (schema["definitions"] as Json | undefined);
  // Handle $ref first
  if (typeof schema["$ref"] === "string" && defs) {
    const refName = schema["$ref"].replace(/^#\/\$defs\//, "").replace(/^#\/definitions\//, "");
    const target = defs[refName];
    if (isJson(target)) {
      // Merge sibling props (e.g. description) with target
      const { $ref: _ref, ...siblings } = schema;
      if (seenRefs.has(refName)) {
        // Recursive schema (AST nodes, trees, nested categories): stop
        // expanding to avoid overflowing the stack; keep siblings.
        return { type: "object", ...cleanJsonSchema(siblings, defs, seenRefs) };
      }
      seenRefs.add(refName);
      try {
        const resolved = cleanJsonSchema(target, defs, seenRefs);
        return { ...resolved, ...cleanJsonSchema(siblings, defs, seenRefs) };
      } finally {
        seenRefs.delete(refName);
      }
    }
  }
  const { $schema: _schema, $defs: _defs, definitions: _definitions, ...rest } = schema;

  // Preserve additionalProperties if it was explicitly false, otherwise omit if undefined to keep strictness opt-in
  // (previous version stripped it unconditionally, breaking strict schemas)

  if (rest["type"] === "object" && !rest["properties"]) {
    rest["properties"] = {};
  }

  if (isJson(rest["properties"])) {
    const cleanedProps: Json = {};
    for (const [key, value] of Object.entries(rest["properties"])) {
      cleanedProps[key] = isJson(value) ? cleanJsonSchema(value, defs, seenRefs) : value;
    }
    rest["properties"] = cleanedProps;
  }

  if (isJson(rest["items"])) {
    rest["items"] = cleanJsonSchema(rest["items"], defs, seenRefs);
  }
  for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
    const list = rest[key];
    if (Array.isArray(list)) rest[key] = list.map((v) => (isJson(v) ? cleanJsonSchema(v, defs, seenRefs) : v));
  }
  // Recursively clean nested $ref inside properties that were not top-level
  for (const k of Object.keys(rest)) {
    const v = rest[k];
    if (isJson(v) && v["$ref"]) {
      rest[k] = cleanJsonSchema(v, defs, seenRefs);
    }
  }
  return rest;
}

// Zod 4's JSON Schema of a schema: its output side, else its input side (a transform or pipe has no JSON form on its output side, and the model writes what the schema parses), else a ValidationError naming `where` and Zod's reason; in: zodToJsonSchema, out: the raw schema.
function zod4JsonSchema(schema: Json, where: string): Json {
  // why: `schema` carries `_zod`, so it is a Zod 4 schema; toJSONSchema only needs the narrower ZodType type here.
  const zodSchema = schema as unknown as z.ZodType;
  try {
    return z.toJSONSchema(zodSchema);
  } catch {
    try {
      return z.toJSONSchema(zodSchema, { io: "input" });
    } catch (error) {
      const relaxed = coercedJsonSchema(zodSchema);
      if ("schema" in relaxed) return relaxed.schema;
      // Name the part that really cannot be carried (Zod's own message may name a coerced date, which is fine).
      const reason = relaxed.refused
        ? `a z.${relaxed.refused}() part cannot be represented in JSON Schema`
        : error instanceof Error
          ? error.message
          : String(error);
      throw new ValidationError(
        `[Agent Accelerator] The Zod schema of ${where} cannot be converted to JSON Schema for the model: ${reason}. Use types JSON can carry (a date as z.iso.datetime() or z.string(), a bigint as z.number() or z.string(), no z.custom, z.map or z.set), or give a JSON Schema yourself (a tool's \`parameters\`, or a JSON Schema as the output schema).`
      );
    }
  }
}

/** Keys that describe a schema without constraining it: a part with only these says nothing about its type. */
const METADATA_KEYS = new Set([
  "description",
  "title",
  "examples",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$comment",
  "$id",
  "id",
]);

// The input-side JSON Schema of a Zod 4 schema whose only parts JSON cannot carry are coerced dates and bigints (`z.coerce.date()`, `z.coerce.bigint()`): they parse a string, so the model is asked for one (an ISO date-time for a date); else `refused` names the first other part that cannot be carried (a part Zod left without a type, other than z.any and z.unknown); in: zod4JsonSchema, after both strict passes failed, out: the schema or the refused part's Zod type.
function coercedJsonSchema(zodSchema: z.ZodType): { schema: Json } | { refused: string } {
  let refused: string | undefined;
  const converted = z.toJSONSchema(zodSchema, {
    io: "input",
    unrepresentable: "any",
    override: (ctx) => {
      const def = at(at(ctx.zodSchema, "_zod"), "def");
      const type = String(at(def, "type"));
      const target = ctx.jsonSchema as Json;
      if ((type === "date" || type === "bigint") && at(def, "coerce") === true) {
        const kept = Object.fromEntries(Object.entries(target).filter(([key]) => METADATA_KEYS.has(key)));
        for (const key of Object.keys(target)) delete target[key];
        Object.assign(target, type === "date" ? { type: "string", format: "date-time" } : { type: "string" }, kept);
        return;
      }
      // Zod leaves a part it cannot carry without a type ({} plus any description); z.any and z.unknown are typeless on purpose.
      const typeless = Object.keys(target).every((key) => METADATA_KEYS.has(key));
      if (refused === undefined && typeless && !["any", "unknown", "lazy"].includes(type)) refused = type;
    },
  });
  return refused === undefined ? { schema: converted } : { refused };
}

// The object schema read from a non-Zod-4 schema's shape (Zod 3 and look-alikes), best effort; undefined when it has no readable object shape; in: zodToJsonSchema, out: a schema or undefined.
function extractZodObjectSchema(zodSchema: unknown): Json | undefined {
  const def = at(zodSchema, "_def");
  const rawShape = at(zodSchema, "shape") || call(def, "shape") || at(def, "shape");
  const shape = isJson(rawShape) ? rawShape : undefined;
  if (!shape) return undefined;

  const properties: Json = {};
  const required: string[] = [];

  for (const [key, propSchema] of Object.entries(shape)) {
    const propDef = at(propSchema, "_def");
    const isOptional =
      call(propSchema, "isOptional") === true ||
      at(propDef, "typeName") === "ZodOptional" ||
      at(propDef, "type") === "optional";

    if (!isOptional) {
      required.push(key);
    }

    properties[key] = inferZodPropertyType(propSchema);
  }

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

// Best-effort JSON Schema for one Zod property when toJSONSchema is unavailable; in: extractZodObjectSchema, out: a schema fragment.
function inferZodPropertyType(prop: unknown): Json {
  const propDef = at(prop, "_def");
  const unwrapped = call(prop, "unwrap") || at(propDef, "innerType") || prop;
  const def = at(unwrapped, "_def");
  const description = at(prop, "description") || at(unwrapped, "description") || at(propDef, "description");
  const described = description ? { description } : {};

  const typeName = at(def, "typeName") || at(def, "type") || at(at(unwrapped, "constructor"), "name") || "";
  const tn = String(typeName).toLowerCase();

  if (tn.includes("number") || tn === "zodnumber") return { type: "number", ...described };
  if (tn.includes("boolean") || tn === "zodboolean") return { type: "boolean", ...described };
  if (tn.includes("integer")) return { type: "integer", ...described };
  if (tn.includes("enum") || tn === "zodenum") {
    const vals = at(def, "values") || at(def, "entries") || [];
    const arr = Array.isArray(vals) ? vals : Object.values(vals as Json);
    return { type: "string", enum: arr, ...described };
  }
  if (tn.includes("literal")) {
    const val = at(def, "value");
    return { type: val === null ? "null" : typeof val, enum: [val], ...described };
  }
  if (tn.includes("array") || tn === "zodarray") {
    const elem = at(def, "type") || at(def, "element") || at(def, "valueType") || {};
    return {
      type: "array",
      items: inferZodPropertyType(elem),
      ...described,
    };
  }
  if (tn.includes("object") || tn === "zodobject") {
    return {
      ...extractZodObjectSchema(unwrapped),
      ...described,
    };
  }
  if (tn.includes("union") || tn === "zodunion") {
    const opts = at(def, "options");
    return { anyOf: (Array.isArray(opts) ? opts : []).map((o) => inferZodPropertyType(o)), ...described };
  }

  return {
    type: "string",
    ...described,
  };
}

// Removes JSON Schema keywords rejected by Google OpenAPI 3 schemas, deeply; in: stripSchemaForGoogle, out: the cleaned value.
function stripKeywords(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stripKeywords);
  if (!isJson(schema)) return schema;
  const {
    $schema: _schema,
    $defs: _defs,
    definitions: _definitions,
    additionalProperties: _additional,
    ...rest
  } = schema;
  const out: Json = { ...rest };
  if (isJson(out["properties"])) {
    const cleaned: Json = {};
    for (const [k, v] of Object.entries(out["properties"])) cleaned[k] = stripKeywords(v);
    out["properties"] = cleaned;
  }
  if (out["items"]) out["items"] = stripKeywords(out["items"]);
  for (const key of ["anyOf", "oneOf", "allOf"])
    if (Array.isArray(out[key])) out[key] = (out[key] as unknown[]).map(stripKeywords);
  return out;
}

/**
 * Google uses OpenAPI 3.0 Schema and strictly rejects JSON Schema keywords
 * such as $schema, $defs, definitions, and additionalProperties.
 */
/** Removes JSON Schema keywords rejected by Google OpenAPI 3 schemas. */
export function stripSchemaForGoogle(schema: Json): Json {
  return stripKeywords(cleanJsonSchema(schema)) as Json;
}

// Checks whether a value matches a single JSON Schema primitive/container type name; in: validateJsonSchemaNode, out: boolean.
function matchesSchemaType(value: unknown, type: string): boolean {
  if (type === "null") return value === null;
  if (type === "boolean") return typeof value === "boolean";
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isJson(value);
  return true;
}

// Recursively validates a value against a cleaned JSON Schema fragment, collecting human-readable errors; in: validateJsonSchema, out: errors array.
function validateJsonSchemaNode(value: unknown, schema: Json, label: string, errors: string[]): void {
  if (errors.length >= 20) return;
  if (Array.isArray(schema["allOf"])) {
    for (const sub of schema["allOf"]) {
      if (isJson(sub)) validateJsonSchemaNode(value, sub, label, errors);
    }
  }
  if (Array.isArray(schema["anyOf"]) && schema["anyOf"].length > 0) {
    const matched = schema["anyOf"].some((sub) => {
      if (!isJson(sub)) return false;
      const subErrs: string[] = [];
      validateJsonSchemaNode(value, sub, label, subErrs);
      return subErrs.length === 0;
    });
    if (!matched) {
      errors.push(`${label}: did not match any allowed schema in anyOf`);
      return;
    }
  }
  if (Array.isArray(schema["oneOf"]) && schema["oneOf"].length > 0) {
    let matches = 0;
    for (const sub of schema["oneOf"]) {
      if (!isJson(sub)) continue;
      const subErrs: string[] = [];
      validateJsonSchemaNode(value, sub, label, subErrs);
      if (subErrs.length === 0) matches++;
    }
    if (matches !== 1) {
      errors.push(`${label}: expected exactly one schema in oneOf to match (matched ${matches})`);
      return;
    }
  }
  if ("const" in schema && JSON.stringify(value) !== JSON.stringify(schema["const"])) {
    errors.push(`${label}: expected ${JSON.stringify(schema["const"])}`);
    return;
  }
  if (Array.isArray(schema["enum"])) {
    const encoded = JSON.stringify(value);
    if (!schema["enum"].some((v) => JSON.stringify(v) === encoded)) {
      errors.push(`${label}: must be one of ${JSON.stringify(schema["enum"])}`);
      return;
    }
  }
  const typeSpec = schema["type"];
  if (typeof typeSpec === "string") {
    if (!matchesSchemaType(value, typeSpec)) {
      errors.push(
        `${label}: expected ${typeSpec}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`
      );
      return;
    }
  } else if (Array.isArray(typeSpec)) {
    const allowed = typeSpec.filter((t): t is string => typeof t === "string");
    if (allowed.length > 0 && !allowed.some((t) => matchesSchemaType(value, t))) {
      errors.push(`${label}: expected ${allowed.join(" | ")}`);
      return;
    }
  }
  if (typeof value === "string") {
    if (typeof schema["minLength"] === "number" && value.length < schema["minLength"]) {
      errors.push(`${label}: length must be >= ${schema["minLength"]}`);
    }
    if (typeof schema["maxLength"] === "number" && value.length > schema["maxLength"]) {
      errors.push(`${label}: length must be <= ${schema["maxLength"]}`);
    }
    if (typeof schema["pattern"] === "string") {
      try {
        if (!new RegExp(schema["pattern"]).test(value))
          errors.push(`${label}: does not match pattern ${schema["pattern"]}`);
      } catch {
        // why: ignore invalid regex patterns authored in a raw schema
      }
    }
  } else if (typeof value === "number") {
    if (typeof schema["minimum"] === "number" && value < schema["minimum"]) {
      errors.push(`${label}: must be >= ${schema["minimum"]}`);
    }
    if (typeof schema["maximum"] === "number" && value > schema["maximum"]) {
      errors.push(`${label}: must be <= ${schema["maximum"]}`);
    }
    if (typeof schema["exclusiveMinimum"] === "number" && value <= schema["exclusiveMinimum"]) {
      errors.push(`${label}: must be > ${schema["exclusiveMinimum"]}`);
    }
    if (typeof schema["exclusiveMaximum"] === "number" && value >= schema["exclusiveMaximum"]) {
      errors.push(`${label}: must be < ${schema["exclusiveMaximum"]}`);
    }
  } else if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < schema["minItems"]) {
      errors.push(`${label}: must have at least ${schema["minItems"]} items`);
    }
    if (typeof schema["maxItems"] === "number" && value.length > schema["maxItems"]) {
      errors.push(`${label}: must have at most ${schema["maxItems"]} items`);
    }
    if (isJson(schema["items"])) {
      for (let i = 0; i < value.length; i++) {
        validateJsonSchemaNode(value[i], schema["items"], `${label}[${i}]`, errors);
      }
    }
  } else if (isJson(value)) {
    const props = isJson(schema["properties"]) ? schema["properties"] : undefined;
    if (Array.isArray(schema["required"])) {
      for (const req of schema["required"]) {
        if (typeof req === "string" && !(req in value)) {
          errors.push(`${label === "input" ? req : `${label}.${req}`}: required property is missing`);
        }
      }
    }
    const extra = schema["additionalProperties"];
    for (const [k, v] of Object.entries(value)) {
      const childLabel = label === "input" ? k : `${label}.${k}`;
      if (props && Object.hasOwn(props, k)) {
        const propSchema = props[k];
        if (isJson(propSchema)) validateJsonSchemaNode(v, propSchema, childLabel, errors);
      } else if (extra === false) {
        errors.push(`${childLabel}: unexpected property`);
      } else if (isJson(extra)) {
        validateJsonSchemaNode(v, extra, childLabel, errors);
      }
    }
  }
}

/** Validates a value against a plain JSON Schema (after inlining local `$ref` definitions); returns error messages (empty when valid). */
export function validateJsonSchema(value: unknown, schema: Json): string[] {
  const errors: string[] = [];
  validateJsonSchemaNode(value, cleanJsonSchema(schema), "input", errors);
  return errors;
}
