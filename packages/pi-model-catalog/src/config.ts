import { readFile } from "node:fs/promises";
import { Type, type Static, type TSchema } from "typebox";
import * as Value from "typebox/value";

const NonEmptyString = Type.String({ minLength: 1 });
const SourceSchema = Type.Object(
  {
    inherit: Type.Optional(NonEmptyString),
    catalogUrl: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);
const ConfigSchema = Type.Object(
  { providers: Type.Record(NonEmptyString, SourceSchema) },
  { additionalProperties: false },
);
export type Config = Static<typeof ConfigSchema>;

export function parse<S extends TSchema>(
  schema: S,
  value: unknown,
  field: string,
): Static<S> {
  if (!Value.Check(schema, value)) {
    const issue = [...Value.Errors(schema, value)][0];
    throw new Error(
      `${field}${issue?.instancePath ?? ""}: ${issue?.message ?? "invalid value"}`,
    );
  }
  return value;
}

export async function readJson(
  path: string,
  decode: (content: string) => unknown,
): Promise<unknown | undefined> {
  try {
    return decode(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

export function parseConfig(value: unknown): Config {
  const config = parse(ConfigSchema, value, "model-catalog");
  for (const [provider, source] of Object.entries(config.providers)) {
    if (source.catalogUrl) {
      const url = new URL(source.catalogUrl);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      ) {
        throw new Error(
          `providers.${provider}.catalogUrl: expected an HTTP(S) URL without credentials`,
        );
      }
    }
    const visited = new Set<string>([provider]);
    let parent = source.inherit;
    while (parent) {
      if (visited.has(parent))
        throw new Error(
          `providers.${provider}.inherit: inheritance cycles are not allowed`,
        );
      visited.add(parent);
      parent = config.providers[parent]?.inherit;
    }
  }
  return config;
}
