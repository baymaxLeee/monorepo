import { attachAxios, type MinimalAxiosInstance } from "@repo/observability";
import { getPlatformAuth, emit, Events } from "@repo/shared/platform";
import axios, { type AxiosError, type AxiosInstance, type AxiosRequestConfig } from "axios";

declare const process: { env: { API_BASE_URL?: string } } | undefined;

export const API_BASE_URL =
  (typeof window !== "undefined" && (window as { __API_BASE__?: string }).__API_BASE__) ||
  (typeof process !== "undefined" ? process.env.API_BASE_URL : undefined) ||
  "";

/**
 * Per-request options layered on top of axios config.
 *
 * `skipErrorNotify` suppresses the interceptor's global error toast — used by
 * background probes (token refresh, account-availability) and by reads that
 * render their own inline error UI, so the same failure is never surfaced
 * twice.
 */
export interface ApiRequestConfig extends AxiosRequestConfig {
  skipErrorNotify?: boolean;
  /** Serialize only the HTTP exchange, after preflight and before 401 recovery. */
  requestLock?: string;
}

export const apiHttp: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
});

attachAxios(apiHttp as unknown as MinimalAxiosInstance);

// 401 on these paths is an auth outcome (bad credentials / no session), not an
// expired access token — refreshing would be a pointless extra round-trip.
const NO_REFRESH_PATHS = [
  "/api/iam-server/login",
  "/api/iam-server/register",
  "/api/iam-server/refresh",
  "/api/iam-server/logout",
  "/api/iam-server/account-availability",
];

apiHttp.interceptors.request.use(async (config) => {
  const skipProactiveRefresh = NO_REFRESH_PATHS.some((path) => config.url?.includes(path));
  if (!skipProactiveRefresh && !getPlatformAuth()?.isAccessTokenValid()) {
    await getPlatformAuth()?.refreshAccessToken();
  }

  const token = getPlatformAuth()?.getAccessToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  } else {
    config.headers.delete("Authorization");
  }
  return config;
});

apiHttp.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const config = error.config as (ApiRequestConfig & { __retried?: boolean }) | undefined;

    const canRefresh =
      error.response?.status === 401 &&
      !!config &&
      !config.__retried &&
      !NO_REFRESH_PATHS.some((path) => config.url?.includes(path));

    if (canRefresh && config) {
      config.__retried = true;
      const authorization = config.headers?.Authorization;
      const rejected = typeof authorization === "string" ? authorization.match(/^Bearer (.+)$/i)?.[1] : undefined;
      const refreshed = await getPlatformAuth()?.refreshAccessToken(rejected);
      if (refreshed) {
        return apiHttp(config);
      }
    }

    const apiError = toApiError(error);
    if (!config?.skipErrorNotify) {
      emit(Events.ApiError, apiError.message);
    }
    throw apiError;
  },
);

export async function request<T>(config: ApiRequestConfig): Promise<T> {
  const { requestLock, ...options } = config;
  const locks = globalThis.navigator?.locks;
  if (requestLock && locks) {
    const send = axios.getAdapter(options.adapter ?? apiHttp.defaults.adapter);
    options.adapter = (request) => locks.request(requestLock, () => send(request));
  }
  const response = await apiHttp.request<T>(options);
  return response.data;
}

export type ApiProblem = {
  code?: string;
  detail?: string;
  message?: string;
  title?: string;
};

/**
 * Normalized API error. Carries the backend `status`/`code` so callers can
 * branch on them (e.g. 403 → "no access") while the human message is already
 * unwrapped from the RFC7807 problem body.
 */
export class ApiError extends Error {
  readonly status?: number;
  readonly code?: string;

  constructor(message: string, options?: { status?: number; code?: string }) {
    super(message);
    this.name = "ApiError";
    this.status = options?.status;
    this.code = options?.code;
  }
}

export function toApiError(error: unknown): ApiError {
  if (!axios.isAxiosError<ApiProblem>(error)) {
    const message = error instanceof Error ? error.message : String(error);
    return new ApiError(message);
  }
  const data = error.response?.data;
  const message = data?.detail ?? data?.message ?? data?.title ?? error.message;
  return new ApiError(message, {
    status: error.response?.status,
    code: data?.code ?? data?.title,
  });
}
