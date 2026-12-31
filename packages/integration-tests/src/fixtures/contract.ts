import { Ajv } from "ajv";
import schema from "./fixture.schema.json";

interface Scenario {
  given?: { subscribedThreadId: string };
  handlers: { name: string; threadId?: string }[];
  name: string;
  response: { status: number };
}

export interface Fixture {
  expected: { parser?: { kind: string }; sdk?: Scenario[] };
  input: { body: Record<string, unknown> | string; contentType: string };
  name: string;
}

const ajv = new Ajv({ strict: true, allErrors: true });
const validate = ajv.compile<{ cases: Fixture[] }>(schema);

function checkNames(items: { name: string }[], path: string) {
  const names = new Set<string>();
  for (const { name } of items) {
    if (names.has(name)) {
      throw new Error(`${path}: duplicate name: ${name}`);
    }
    names.add(name);
  }
}

export function readCases(data: unknown, path: string) {
  if (!validate(data)) {
    throw new Error(
      `${path}: ${ajv.errorsText(validate.errors, { separator: "\n" })}`
    );
  }
  checkNames(data.cases, path);
  for (const test of data.cases) {
    checkNames(test.expected.sdk ?? [], `${path}: ${test.name}`);
  }
  return data.cases;
}
