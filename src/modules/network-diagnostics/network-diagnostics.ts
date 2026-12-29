export const HOST_LOGS_UNAVAILABLE =
  "Network request logs are unavailable with host enforcement. Edit allow_network in config.toml for the next VM. Running VMs keep their current policy.";

export type NetworkConnectionStatus = "ALLOWED" | "BLOCKED";

export interface NetworkDiagnostic {
  output: string;
  error?: string;
}

export interface NetworkLogEntry {
  container: string;
  image: string;
  destination: string;
  dstIp: string;
  port: number;
  count: number;
  lastSeen: number;
  status: NetworkConnectionStatus;
}
