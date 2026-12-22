export declare const DEFAULT_TTL_S: number;
export declare const TOKEN_SKEW_MS: number;

export declare function parseTicketFromHash(hash: string): string | null;
export declare function classifyRedeemFailure(status: number): 'replayed' | 'expired' | 'bad_sig' | 'error';

export interface HubClientOptions {
  hubBase: string;
  clientId?: string;
  systemId?: string;
  clientSecret: string;
  fetchImpl?: (url: string, init?: unknown) => Promise<{ status: number; ok?: boolean; json: () => Promise<any> }>;
  now?: () => number;
  tokenSkewMs?: number;
  timeoutMs?: number;
}

export type RedeemResult =
  | { ok: true; status: number; sub: string; sys: string; appCount: number; showBackToHub: boolean }
  | { ok: false; status: number; reason: 'replayed' | 'expired' | 'bad_sig' | 'error'; bizCode: string | null; message: string };

export type DeepLinkResult =
  | (RedeemResult & { clearHash: boolean })
  | { ok: false; status: 0; reason: 'no_ticket'; clearHash: false };

export interface HubClient {
  getToken(opts?: { force?: boolean }): Promise<string>;
  api(
    method: string,
    path: string,
    opts?: { body?: unknown; headers?: Record<string, string>; auth?: boolean; retryOn401?: boolean },
  ): Promise<{ status: number; ok?: boolean; json: () => Promise<any> }>;
  redeemTicket(ticket: string): Promise<RedeemResult>;
  handleDeepLink(hash: string): Promise<DeepLinkResult>;
  stats(): { tokenFetches: number };
}

export declare function createHubClient(options: HubClientOptions): HubClient;
export declare function createHubClientFromEnv(env?: Record<string, string | undefined>): HubClient;
