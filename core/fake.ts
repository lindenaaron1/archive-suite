/** A made-up service: what comes in and what it answers. Used by the tests and by the local mode. */

export interface FakeRequest {
  readonly method: string;
  readonly url: URL;
  /** Host and path: "api.example.com/v1/messages". */
  readonly at: string;
  readonly path: string;
  /** One value for each name; use `url.searchParams` for repeated ones. */
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
  /** The body as JSON, or undefined. */
  readonly json: any;
  /** The body as a form. */
  readonly form: Readonly<Record<string, string>>;
}

export interface FakeAnswer {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
}

export const answerJson = (body: unknown, status = 200, headers: Record<string, string> = {}): FakeAnswer => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
export const answerFile = (body: Uint8Array | string, type = 'application/octet-stream', headers: Record<string, string> = {}): FakeAnswer => ({ status: 200, headers: { 'content-type': type, ...headers }, body });

/** The service, made up. Keeps its messages in fields of its own and answers like the real one, from its documentation. */
export interface World {
  /** Answers one request. Return undefined for an address the service doesn't have; the test then fails and names it. */
  answer(request: FakeRequest): FakeAnswer | undefined | Promise<FakeAnswer | undefined>;
  /** The time of the test, moved forward by waiting. Set by the kit; read it for time stamps. */
  now?: Date;
}
