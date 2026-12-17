export class TransportError extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
    message: string,
    readonly body?: unknown,
    readonly operation: string = message,
    readonly traceId?: string,
  ) {
    super(message);
    this.name = "TransportError";
  }
}

export function responseTransportError(
  service: string,
  operation: string,
  response: Response,
  body?: unknown,
  message = `${service} ${operation} failed: ${response.status}`,
): TransportError {
  return new TransportError(
    service,
    response.status,
    message,
    body,
    operation,
    traceIdFromTraceParent(response.headers.get("traceparent")),
  );
}

function traceIdFromTraceParent(value: string | null): string | undefined {
  const traceId = value?.trim().split("-")[1];
  return traceId && /^[0-9a-f]{32}$/i.test(traceId) ? traceId.toLowerCase() : undefined;
}

export interface InternalClientOptions {
  baseUrl: string;
  internalToken: string;
  service: string;
  callerService: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  propagatedHeaders?: () => Record<string, string> | undefined;
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
  headers?: RequestInit["headers"];
  signal?: AbortSignal;
}

export class InternalHttpClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: InternalClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async requestJson<T>(options: RequestOptions, retryOnce?: (error: unknown) => boolean): Promise<T> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const call = async () => {
      signal.throwIfAborted();
      const response = await this.request(options, signal);
      const data = await readJson(response);
      signal.throwIfAborted();
      if (!response.ok) {
        throw responseTransportError(
          this.options.service,
          `${options.method ?? "GET"} ${options.path}`,
          response,
          data,
        );
      }
      return data as T;
    };
    try {
      return await call();
    } catch (error) {
      signal.throwIfAborted();
      if (!retryOnce?.(error)) throw error;
      return call();
    }
  }

  private request(options: RequestOptions, signal: AbortSignal): Promise<Response> {
    const url = new URL(`${this.baseUrl}${options.path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }

    const headers = new Headers(options.headers);
    for (const [key, value] of Object.entries(this.options.propagatedHeaders?.() ?? {})) {
      if (!isCredentialHeader(key) && !headers.has(key)) headers.set(key, value);
    }
    if (options.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    // Workload identity is configured at startup and cannot be overridden by
    // application call sites or inbound propagation headers.
    headers.set("X-Internal-Token", this.options.internalToken);
    headers.set("X-Caller-Service", this.options.callerService);
    return this.fetchImpl(url, {
      method: options.method ?? "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal,
      redirect: "error",
    });
  }
}

function isCredentialHeader(name: string): boolean {
  const normalized = name.toLowerCase();
  return normalized === "x-internal-token" || normalized === "x-caller-service";
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
