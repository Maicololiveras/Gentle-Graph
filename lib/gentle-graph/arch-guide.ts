import {markdownSection} from "./markdown-section.ts";
import fs from "node:fs";
import path from "node:path";
import { guideTest, resolveImport } from "./languages/registry.ts";
import { loadArchGuide, updateArchGuide } from "./store.ts";
import type { GraphIndex, GuideRecommendation, ModuleRecommendation, PatternEntry } from "./types.ts";

const STOP_WORDS = new Set([
  "para", "como", "con", "los", "las", "una", "uno", "del", "que", "por", "sin",
  "the", "and", "for", "with", "from", "into", "that", "this", "add", "new", "use",
  "get", "set", "run", "has", "find", "locate", "exact", "only", "test", "tests"
]);

const TECHNICAL_PHRASES = new Map<string, readonly string[]>([
  ["sin actividad", ["dormant"]],
  ["lista de espera", ["waitlist"]],
  ["cadena de frio", ["cold", "chain"]],
  ["envio refrigerado", ["cold", "chain"]],
  ["peso dimensional", ["dimensional", "volumetric", "weight"]],
  ["peso volumetrico", ["volumetric", "weight"]],
  ["peso facturable", ["billable", "weight"]],
]);

const TECHNICAL_WORDS = new Map(Object.entries({
  emitir: "issue", emite: "issue", emision: "issue",
  comprobante: "receipt", comprobantes: "receipt", recibo: "receipt", recibos: "receipt",
  autorizar: "authorize", autorizacion: "authorize", factura: "invoice", facturas: "invoice",
  pago: "payment", pagos: "payment", cobro: "payment", cobros: "payment",
  liquidado: "settled", liquidada: "settled", liquidados: "settled", liquidadas: "settled",
  depurar: "purge", depuran: "purge", purgar: "purge",
  inactivo: "dormant", inactiva: "dormant", inactivos: "dormant", inactivas: "dormant",
  ficha: "profile", fichas: "profile", perfil: "profile", perfiles: "profile",
  contrato: "contract", contratos: "contract",
  apartado: "hold", apartados: "hold", retencion: "hold", retenciones: "hold",
  reserva: "reservation", reservas: "reservation", inventario: "inventory", inventarios: "inventory",
  turno: "slot", turnos: "slot", cita: "appointment", citas: "appointment", vacante: "vacancy",
  temperatura: "temperature", temperaturas: "temperature",
  paquete: "parcel", paquetes: "parcel", dimensiones: "dimensional", peso: "weight",
}));

const MAX_SECONDARY_WORDS = 64;
const MAX_SECONDARY_TOKENS = 8;

function secondaryIntentTokens(text: string, primary: string[]): string[] {
  const words: { word: string; adjacent: boolean }[] = [];
  let end = 0;
  // Unlike the primary tokenizer, do not split code-shaped words into aliases.
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_$]+(?:-[\p{L}\p{M}\p{N}_$]+)*/gu)) {
    const literal = match[0];
    const word = /^\p{L}[\p{Ll}\p{M}]*$/u.test(literal)
      ? literal.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      : "";
    words.push({ word, adjacent: /^\s+$/.test(text.slice(end, match.index)) });
    end = match.index + literal.length;
    if (words.length === MAX_SECONDARY_WORDS) break;
  }
  // A bare word may be an exact symbol, including one spelled in Spanish.
  if (words.length < 2) return [];

  const secondary: string[] = [];
  const seen = new Set(primary);
  const add = (token: string) => {
    if (secondary.length === MAX_SECONDARY_TOKENS || seen.has(token)) return;
    seen.add(token);
    secondary.push(token);
  };

  // Match phrases before isolated words; don't join across punctuation.
  for (const [i, { word }] of words.entries()) {
    const next = words[i + 1], last = words[i + 2];
    if (!word || !next?.adjacent || !next.word) continue;
    const pair = `${word} ${next.word}`;
    const phrase = (last?.adjacent && TECHNICAL_PHRASES.get(`${pair} ${last.word}`))
      || TECHNICAL_PHRASES.get(pair);
    phrase?.forEach(add);
  }
  for (const { word } of words) {
    const alias = TECHNICAL_WORDS.get(word);
    if (alias) add(alias);
  }
  return secondary;
}

/**
 * Tokeniza texto natural e identificadores camelCase / snake_case / kebab-case.
 * Con secondary: true, devuelve además evidencia léxica ES→EN separada.
 */
export function tokenizeIntent(text: string): string[];
export function tokenizeIntent(text: string, options: { secondary: true }): { primary: string[]; secondary: string[] };
export function tokenizeIntent(text: string, options?: { secondary: true }): string[] | { primary: string[]; secondary: string[] } {
  const expanded = text.replace(/([a-z])([A-Z])/g, "$1 $2");
  const raw = expanded
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  const aliases: Record<string, string> = { pantalla: "view", vista: "view", comando: "command", ordenes: "order", servicio: "service" };
  const primary = [...new Set(raw.flatMap(word => aliases[word] ? [word, aliases[word]] : [word]))];
  return options?.secondary ? { primary, secondary: secondaryIntentTokens(text, primary) } : primary;
}

export const isFixturePath = (file:string) => /(?:^|[\s\/\\])fixtures[\/\\]|\.fixture\.json\b|\.snap\b/i.test(file);
export const isLowSignalGeneratedPath = (file:string) => /(?:^|\/)migrations\//i.test(file) || /(?:^|\/)(?:applyconfigurations|__generated__|generated)\//i.test(file) || /\.d\.ts$/i.test(file);

function findRelevantDocs(projectRoot: string, tokens: string[]): string[] {
  const candidates: string[] = [];
  for (const top of ["AGENTS.md", "README.md"]) {
    if (fs.existsSync(path.join(projectRoot, top))) {
      candidates.push(top);
    }
  }

  for (const dir of ["contracts", "docs", "odd/notes", "odd/tasks"]) {
    const full = path.join(projectRoot, dir);
    if (!fs.existsSync(full)) continue;
    try {
      for (const entry of fs.readdirSync(full)) {
        if (entry.endsWith(".md")) {
          candidates.push(`${dir}/${entry}`);
        }
      }
    } catch {
      // Ignorar directorios no legibles
    }
  }

  const documentary=tokens.some(t=>["docs","documentation","documentacion","markdown","readme"].includes(t));
  return candidates.filter(doc => !isFixturePath(doc)).map(doc=>{
    const words = tokenizeIntent(path.posix.basename(doc, ".md"));
    return { doc, matches:words.filter(w=>tokens.includes(w)).length };
  }).filter(row=>row.matches>0 || documentary).sort((a,b)=>b.matches-a.matches || a.doc.localeCompare(b.doc)).slice(0,2).map(row=>row.doc);
}

export function testsOnly(intent: string) {
  return /\b(?:only\s+(?:the\s+)?tests?|tests?\s+only|solo\s+(?:las?\s+)?pruebas?)\b/i.test(intent);
}

// Keep exact word matches. A shared stem contributes at most once per field.
export function guideMatcher(tokens: string[]) {
  const seen = new Set(tokens);
  const stems = tokens.map(token => {
    if (token.endsWith("ss")) return;
    const stem = token.endsWith("ies") ? token.slice(0, -3) + "y" : token.replace(/(?:ing|ed|es|s)$/, "");
    if (stem.length < 4 || seen.has(stem)) return;
    seen.add(stem);
    return stem;
  });
  return (text: string, i: number) => text.includes(tokens[i]) ||
    (stems[i] !== undefined && text.includes(stems[i]));
}

export function rankModules(index: GraphIndex, tokens: string[], limit: number, onlyTests = false, priorities = new Map<string, number>()): ModuleRecommendation[] {
  const matches = guideMatcher(tokens);
  const ranked: ModuleRecommendation[] = Object.values(index.files)
    .filter(file => guideTest(file.path) === onlyTests)
    .map((fileNode) => {
      const pathLower = fileNode.path.toLowerCase();
      const symbolText = fileNode.symbols
        .map((s) => `${s.name} ${s.reuseTag ?? ""} ${s.domainTag ?? ""} ${s.boundaryTag ?? ""}`)
        .join(" ")
        .toLowerCase();

      let score = priorities.get(fileNode.path) ?? Number(onlyTests && !tokens.length);
      for (let i = 0; i < tokens.length; i++) {
        if (matches(pathLower, i)) score += 4;
        if (fileNode.exports.some((e) => matches(e.toLowerCase(), i))) score += 3;
        if (matches(symbolText, i)) score += 2;
      }

      const reuseNotes = fileNode.symbols
        .filter((s) => s.reuseTag)
        .map((s) => `${s.name}: ${s.reuseTag}`);

      const boundaries = fileNode.symbols
        .filter((s) => s.boundaryTag && !isFixturePath(s.boundaryTag))
        .map((s) => `${s.name}: ${s.boundaryTag}`);

      if (reuseNotes.length > 0 && score > 0) score += 2;
      if (score > 0 && isLowSignalGeneratedPath(fileNode.path) && !tokens.some(t => t === "migration" || t === "migrations" || t === "generated" || t === "types" || t === "dts")) {
        score = Math.max(1, score - 2);
      }

      return {
        file: fileNode.path,
        score,
        exports: fileNode.exports.slice(0, 10),
        reuseNotes,
        boundaries
      };
    })
    .filter((m) => m.score > 0);

  // Limit is bounded by the public schema. Keep the same stable tie order
  // without sorting the complete inventory.
  const scoredModules:ModuleRecommendation[]=[];
  for(const module of ranked){
    if(limit<=0 || scoredModules.length===limit && module.score<=scoredModules.at(-1).score)continue;
    const before=scoredModules.findIndex(other=>other.score<module.score);
    scoredModules.splice(before<0?scoredModules.length:before,0,module);
    if(scoredModules.length>limit)scoredModules.pop();
  }
  const entry = index.files[scoredModules[0]?.file];
  if (scoredModules.length > 1 && entry?.imports.length) {
    const paths = new Set(Object.keys(index.files));
    const imports = new Set(entry.imports.map(spec => resolveImport(entry.path, spec, paths,index.projectRoot)));
    const calls = new Set(entry.symbols.flatMap(symbol => symbol.calls));
    // Reserve one visible slot for the strongest intent-matching dependency
    // whose exported operation is actually called by the leading module.
    // Rank the called operation first. Whole-module relevance breaks ties.
    const intent = new Set(tokens);
    let implementation: ModuleRecommendation | undefined;
    let bestMatches = 0, bestOperations = 0;
    const counted = new Set<string>();
    for (const module of ranked) {
      if (module.file === entry.path || !imports.has(module.file)) continue;
      let strongest = 0, operations = 0;
      counted.clear();
      for (const name of index.files[module.file].exports) {
        if (!calls.has(name) || counted.has(name)) continue;
        const matches = tokenizeIntent(name).filter(word =>
          intent.has(word) || intent.has(word + "ing") ||
          (word.endsWith("e") && intent.has(word.slice(0, -1) + "ing"))
        ).length;
        if (matches) { counted.add(name); strongest = Math.max(strongest, matches); operations++; }
      }
      // When the strongest operation ties, prefer evidence from additional
      // called operations before falling back to whole-module relevance.
      if (operations && (strongest > bestMatches || strongest === bestMatches &&
          (operations > bestOperations || operations === bestOperations && module.score > (implementation?.score ?? 0)))) {
        bestMatches = strongest;
        bestOperations = operations;
        implementation = module;
      }
    }
    const slot = Math.min(2, scoredModules.length - 1);
    if (implementation && !scoredModules.slice(0, slot + 1).includes(implementation)) {
      scoredModules.splice(slot, 0, implementation);
      const duplicate = scoredModules.indexOf(implementation, slot + 1);
      scoredModules.splice(duplicate < 0 ? scoredModules.length - 1 : duplicate, 1);
    }
  }

  return scoredModules;
}

export function recommendPath(
  projectRoot: string,
  index: GraphIndex,
  intent: string,
  limit = 5,
  guide = loadArchGuide(projectRoot),
  priorities?: Map<string, number>,
  totalFiles = Object.keys(index.files).length
): GuideRecommendation {
  const tokens = tokenizeIntent(intent);
  const scoredModules = rankModules(index, tokens, limit, testsOnly(intent), priorities);
  const matchingPatterns = guide.patterns.filter((p) => {
    if (p.stale) return false;
    const blob = `${p.domain} ${p.entry} ${p.guidance} ${p.files.join(" ")}`.toLowerCase();
    return tokens.some((t) => blob.includes(t));
  });

  const stalePatternsWarning = guide.patterns
    .filter((p) => p.stale)
    .map((p) => `${p.id} (${p.staleReason ?? "desactualizado"})`);

  const relevantDocs = findRelevantDocs(projectRoot, [...tokens, ...matchingPatterns.flatMap((pattern) => tokenizeIntent(pattern.domain))]);

  const docSections=relevantDocs.map(file=>markdownSection(projectRoot,file,tokens,tokenizeIntent));
  const suggestedPath: string[] = [];
  if (matchingPatterns.length > 0) {
    suggestedPath.push(
      `Reutiliza primero los patrones registrados: ${matchingPatterns.map((p) => p.entry).join(", ")}.`
    );
  }
  if (scoredModules.length > 0) {
    suggestedPath.push(
      `Inspecciona antes de crear archivos nuevos: ${scoredModules.slice(0, 3).map((m) => m.file).join(", ")}.`
    );
  }
  if (relevantDocs.length > 0) {
    suggestedPath.push(`Respeta los contratos/reglas en: ${relevantDocs.join(", ")}.`);
  }
  if (suggestedPath.length === 0) {
    suggestedPath.push(
      totalFiles < 5
        ? "Proyecto nuevo o con pocos archivos: consulta tu project-brief/decisiones en Memory Cards si existe, crea el primer módulo core y regístralo con graph_register_pattern."
        : "No se encontraron módulos cercanos por nombre; inspecciona la estructura raíz y registra el patrón con graph_register_pattern al finalizar."
    );
  }

  return {
    intent,
    projectRoot: path.resolve(projectRoot),
    recommendedModules: scoredModules,
    matchingPatterns,
    relevantDocs,docSections,
    suggestedPath,
    stalePatternsWarning
  };
}

export function registerPattern(
  projectRoot: string,
  domain: string,
  entry: string,
  guidance: string,
  files: string[] = []
): PatternEntry {
  const resolved = path.resolve(projectRoot);
  const id = `${domain.trim().toLowerCase()}:${entry.trim()}`;
  const record: PatternEntry = {
    id,
    domain: domain.trim(),
    entry: entry.trim(),
    guidance: guidance.trim(),
    files: [...new Set(files)],
    updatedAt: new Date().toISOString(),
    stale: false
  };

  updateArchGuide(resolved, guide => {
    const existingIdx = guide.patterns.findIndex((p) => p.id === id);
    if (existingIdx >= 0) guide.patterns[existingIdx] = record;
    else guide.patterns.push(record);
  });
  return record;
}
