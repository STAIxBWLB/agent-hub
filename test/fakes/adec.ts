/**
 * An offline fake of adec's `/v1/systemone` and `/v1/shadow/label` (#554 H4a), as a `fetch` port: no socket is opened,
 * so the observation tests run in a sandbox that refuses a loopback listener.
 */
export interface FakeAdecCall { url: string; body: any }
export interface FakeAdec {
  seen: FakeAdecCall[];
  endpoint: string;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
}

/** `answer` builds the systemone reply; the label path always answers `{ ok: true }`. */
export function fakeAdec(answer: (body: any) => Response | object): FakeAdec {
  const seen: FakeAdecCall[] = [];
  const send = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body ?? "{}"));
    seen.push({ url, body });
    if (url === "/v1/shadow/label") return Response.json({ ok: true });
    const out = answer(body);
    return out instanceof Response ? out : Response.json(out);
  };
  return { seen, endpoint: "http://127.0.0.1:8740/v1/systemone", fetch: send };
}

/** A systemone answer: one choice id (or an abstention) and adec's decision id. */
export const adecReply = (choice: string | null, abstain = false, id = "dec-1") =>
  ({ answers: { decision: { choice } }, adec: { id, abstain } });
