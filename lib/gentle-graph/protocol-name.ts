export function protocolLiteral(intent: string) {
  return intent.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)?.find(
    term => term.length >= 10 || term.split("_").length >= 3
  );
}
