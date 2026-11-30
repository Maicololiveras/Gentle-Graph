export function protocolLiterals(intent: string): string[] {
  const words = intent.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g) ?? [];
  return [...new Set(words.filter(term=>term.length>=10 || term.split("_").length>=3))].slice(0,4);
}
export function protocolLiteral(intent: string) { return protocolLiterals(intent)[0]; }
