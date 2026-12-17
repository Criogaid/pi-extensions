export function isLongOptionPrefix(arg: string, canonical: string, minLen: number): boolean {
  const eqIdx = arg.indexOf("=");
  const opt = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
  return opt.length >= minLen && canonical.startsWith(opt);
}
