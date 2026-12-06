import { readFileSync } from "node:fs";

export interface AccessServiceTokenConfig {
  access_hosts: string[];
  cf_client_id_file?: string;
  cf_client_secret_file?: string;
}

export function readSecretFile(file?: string): string {
  try {
    return file ? readFileSync(file, "utf8").trim() : "";
  } catch {
    return "";
  }
}

/** Read on demand and return only a complete pair for an explicitly authorized host. */
export function accessServiceHeaders(config: AccessServiceTokenConfig, url: URL): Record<string, string> {
  if (!config.access_hosts.includes(url.hostname)) return {};
  const id = readSecretFile(config.cf_client_id_file), secret = readSecretFile(config.cf_client_secret_file);
  return id && secret ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } : {};
}
