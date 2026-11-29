/** Only known, local production destinations can be used as return links. */
export function trustedProductionReturn(value: string | null): string {
  if (!value || /[\\\r\n#]/.test(value)) return "/prod-errors/incidents";
  const [path] = value.split("?");
  return /^\/prod-errors(?:\/(?:overview|incidents|services|service|settings))?$/.test(path)
    ? value
    : "/prod-errors/incidents";
}
