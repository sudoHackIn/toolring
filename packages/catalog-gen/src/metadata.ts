import ts from "typescript";

type ParamType = "string" | "string[]" | "number" | "boolean";
interface Param {
  name: string;
  type: ParamType;
  required: boolean;
  enum?: string[];
  description?: string;
  default?: unknown;
}

function description(symbol: ts.Symbol, checker: ts.TypeChecker) {
  return ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim();
}

function tag(symbol: ts.Symbol, name: string) {
  const tags = symbol.getJsDocTags().filter(tag => tag.name === name);
  if (tags.length > 1) throw new Error(`${symbol.name}: expected a single @${name}`);
  if (tags.length) return ts.displayPartsToString(tags[0].text).trim();
}

function parseJson(text: string, label: string): unknown {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/u.exec(text);
  try { return JSON.parse(fenced?.[1] ?? text); }
  catch { throw new Error(`${label}: expected valid JSON`); }
}

function parameterType(checker: ts.TypeChecker, input: ts.Type, label: string): Pick<Param, "type" | "enum"> {
  const types = (input.isUnion() ? input.types : [input]).filter(t => !(t.flags & ts.TypeFlags.Undefined));
  if (types.length) {
    if (types.every(t => t.isStringLiteral())) return { type: "string", enum: types.map(t => t.value) };
    if (types.length === 1 && types[0].flags === ts.TypeFlags.String) return { type: "string" };
    if (types.length === 1 && types[0].flags === ts.TypeFlags.Number) return { type: "number" };
    if (types.every(t => t.flags & ts.TypeFlags.BooleanLike)) return { type: "boolean" };
    if (types.length === 1 && checker.isArrayType(types[0]) &&
        checker.getIndexTypeOfType(types[0], ts.IndexKind.Number)?.flags === ts.TypeFlags.String) {
      return { type: "string[]" };
    }
  }
  throw new Error(`${label}: unsupported parameter type ${checker.typeToString(input)}`);
}

function matches(param: Param, value: unknown) {
  if (param.type === "string[]") return Array.isArray(value) && value.length > 0 && value.every(v => typeof v === "string");
  return typeof value === param.type && (!param.enum || param.enum.includes(String(value)));
}

function parameters(checker: ts.TypeChecker, sig: ts.Signature, operation: string) {
  const first = sig.parameters[0];
  if (!first) return [];
  const input = checker.getTypeOfSymbolAtLocation(first, first.valueDeclaration!);
  if (!(input.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || checker.isArrayType(input) ||
      checker.isTupleType(input) || input.getCallSignatures().length || checker.getIndexInfosOfType(input).length) {
    throw new Error(`${operation}: expected a first argument with named fields, got ${checker.typeToString(input)}`);
  }

  return input.getProperties().map(field => {
    const label = `${operation}.${field.name}`;
    if (!/^[a-z][a-zA-Z0-9_]*$/u.test(field.name)) throw new Error(`${label}: invalid toolring parameter name`);
    const type = checker.getTypeOfSymbolAtLocation(field, field.valueDeclaration ?? first.valueDeclaration!);
    const projection = tag(field, "catalogType");
    if (projection !== undefined && projection !== "string" && projection !== "number" &&
        projection !== "boolean" && projection !== "string[]") {
      throw new Error(`${label}: unknown @catalogType ${projection}`);
    }
    const shape: Pick<Param, "type" | "enum"> = projection === undefined ? parameterType(checker, type, label) : { type: projection };
    const param: Param = { name: field.name, ...shape, required: !(field.flags & ts.SymbolFlags.Optional) };
    const doc = description(field, checker);
    if (doc) param.description = doc;
    const value = tag(field, "defaultValue");
    if (value !== undefined) {
      param.default = parseJson(value, label + " @defaultValue");
      if (!matches(param, param.default)) throw new Error(`${label}: default does not match parameter type`);
    }
    return param;
  });
}

export function collectOperations(checker: ts.TypeChecker, entry: ts.SourceFile) {
  const module = checker.getSymbolAtLocation(entry);
  if (!module) throw new Error(`${entry.fileName} is not a module`);
  const operations = new Map<string, object>();
  for (const exported of checker.getExportsOfModule(module)) {
    const name = exported.name;
    if (name === "default" || name === "operationMetadata") continue;
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    if (!symbol.valueDeclaration || !(symbol.flags & ts.SymbolFlags.Value)) continue;
    if (exported.declarations?.some(ts.isTypeOnlyExportDeclaration)) continue;
    const signatures = checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration).getCallSignatures();
    const summary = description(symbol, checker);
    if (!signatures.length || !summary) continue;
    if (signatures.length !== 1) throw new Error(`${name}: overloaded operations need a single public signature`);
    const params = parameters(checker, signatures[0], name);
    const source = tag(symbol, "example");
    let example: unknown;
    if (source !== undefined) {
      example = parseJson(source, name + " @example");
      if (!example || typeof example !== "object" || Array.isArray(example)) throw new Error(`${name}: expected @example argument object`);
      for (const [key, value] of Object.entries(example)) {
        const param = params.find(p => p.name === key);
        if (!param || !matches(param, value)) throw new Error(`${name}: invalid @example parameter ${key}`);
      }
      for (const param of params) {
        if (param.required && !Object.hasOwn(example, param.name)) throw new Error(`${name}: missing @example parameter ${param.name}`);
      }
    }
    operations.set(name, { description: summary, params, example });
  }
  return Object.fromEntries(operations);
}
